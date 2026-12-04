import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workflowPath = resolve(root, ".github/workflows/ci.yml");
const pinnedActions = new Map([
  ["actions/checkout", "3d3c42e5aac5ba805825da76410c181273ba90b1"],
  ["actions/setup-node", "949feb2413d6458794dcd2491c4babbbce0c15c1"],
  ["pnpm/action-setup", "ea17c68df8912ef543352723c149a84f56e3d413"],
  ["actions/cache", "cdf6c1fa76f9f475f3d7449005a359c84ca0f306"],
]);
const requiredCommands = [
  "pnpm install --frozen-lockfile",
  "pnpm build:image:unkernel",
  "pnpm test:image:unkernel",
  "pnpm lint",
  "pnpm typecheck",
  "pnpm test",
  "pnpm test:guest:unit",
  "pnpm test:guest:unkernel:real",
  "pnpm test:unkernel:smoke",
  "pnpm test:conformance:unkernel",
  "pnpm test:runtime-unkernel:real",
  "pnpm test:runtime-unkernel:systemd",
  "pnpm test:host-isolation:real",
  "pnpm test:seccomp:real",
  "pnpm test:terminal:unkernel:real",
  "pnpm test:runtime-unkernel:gate3",
  "pnpm test:mcp",
  "pnpm test:security",
  "pnpm test:third-party",
  "pnpm licenses:check-image-source-lock",
  "pnpm licenses:check-image-source-inputs",
  "pnpm licenses:prepare-image-source-bundle",
  "pnpm licenses:prepare-image-release",
  "pnpm sbom --sbom-format cyclonedx --lockfile-only --out /tmp/bocal-node.cdx.json",
  "pnpm sbom:record-guest",
  "pnpm test:ci-policy",
  "pnpm test:release-readiness",
  "pnpm schemas:check",
  "pnpm check:package-edges",
  "pnpm test:portable",
];

function permissionValues(permissions) {
  if (typeof permissions === "string") return [permissions];
  if (!isRecord(permissions)) return ["invalid"];
  return Object.values(permissions).map((permission) => String(permission).toLowerCase());
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function visitValues(value, visitor) {
  if (typeof value === "string") {
    visitor(value);
  } else if (Array.isArray(value)) {
    for (const child of value) visitValues(child, visitor);
  } else if (isRecord(value)) {
    for (const child of Object.values(value)) visitValues(child, visitor);
  }
}

export function checkCiWorkflow(source) {
  if (typeof source !== "string" || source.trim() === "") return ["Workflow source is empty"];

  const document = parseDocument(source, { uniqueKeys: true, version: "1.2" });
  if (document.errors.length > 0) {
    return document.errors.map((error) => `Workflow YAML is invalid: ${error.message}`);
  }
  const workflow = document.toJS();
  if (!isRecord(workflow)) return ["Workflow must be a YAML mapping"];

  const violations = [];
  const events = workflow.on;
  if (!isRecord(events)) {
    violations.push('Workflow must have a top-level "on" event mapping');
  } else {
    const allowedEvents = new Set(["pull_request", "push", "workflow_dispatch"]);
    for (const event of ["pull_request", "push", "workflow_dispatch"]) {
      if (!(event in events)) violations.push(`Workflow is missing the ${event} event`);
    }
    if (Object.keys(events).some((event) => !allowedEvents.has(event))) {
      if ("pull_request_target" in events) {
        violations.push("The pull_request_target event is forbidden");
      } else {
        violations.push("Workflow contains an unapproved event");
      }
    }
    const branches = events.push?.branches;
    if (!Array.isArray(branches) || branches.length !== 1 || branches[0] !== "main") {
      violations.push("Push validation must target only main");
    }
  }

  if (!isRecord(workflow.permissions)) {
    violations.push("Workflow must define a single top-level read-only contents permission");
  } else {
    const permissions = Object.entries(workflow.permissions);
    if (
      permissions.length !== 1 ||
      permissions[0][0] !== "contents" ||
      String(permissions[0][1]).toLowerCase() !== "read"
    ) {
      violations.push("Workflow permissions must be read-only contents permission");
    }
  }

  visitValues(workflow, (value) => {
    if (/\$\{\{\s*secrets(?:\.|\s)/i.test(value)) {
      violations.push("Secret references are forbidden in this validation workflow");
    }
  });

  const jobs = workflow.jobs;
  if (!isRecord(jobs) || Object.keys(jobs).length === 0) {
    violations.push("Workflow must define at least one validation job");
    return [...new Set(violations)];
  }

  const runCommands = [];
  const allActions = new Set();
  let requiredEgressFailure = false;
  let hasRequiredCache = false;
  let hasNode24 = false;
  let hasPinnedPnpm = false;
  for (const [jobName, job] of Object.entries(jobs)) {
    if (!isRecord(job)) {
      violations.push(`Workflow job ${jobName} must be a mapping`);
      continue;
    }
    if (permissionValues(job.permissions).some((permission) => permission.includes("write"))) {
      violations.push(`Workflow job ${jobName} grants a write permission`);
    }
    const jobProfiles = new Map([
      ["validate", { runsOn: "ubuntu-24.04" }],
      [
        "macos",
        {
          runsOn: "macos-latest",
          allowedCommands: new Set([
            "pnpm install --frozen-lockfile",
            "pnpm typecheck",
            "pnpm test:portable",
            "pnpm schemas:check",
            "pnpm check:package-edges",
          ]),
        },
      ],
    ]);
    const profile = jobProfiles.get(jobName);
    if (profile === undefined) {
      violations.push(`Workflow job ${jobName} is not on the approved job list`);
    } else if (job["runs-on"] !== profile.runsOn) {
      violations.push(`Workflow job ${jobName} must use ${profile.runsOn}`);
    }
    const jobActions = new Set();
    const jobCommands = new Set();
    let jobNode24 = false;
    let jobPinnedPnpm = false;
    const timeout = job["timeout-minutes"];
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 360) {
      violations.push("Workflow must set a bounded job timeout of at most 360 minutes");
    }
    requiredEgressFailure ||= job.env?.BOCAL_REQUIRE_REAL_EGRESS_TEST === "1";
    const steps = job.steps;
    if (!Array.isArray(steps)) {
      violations.push(`Workflow job ${jobName} must declare steps`);
      continue;
    }

    for (const [index, step] of steps.entries()) {
      if (!isRecord(step)) {
        violations.push(`Workflow step ${jobName}[${index}] must be a mapping`);
        continue;
      }
      if (typeof step.uses === "string") {
        const match = step.uses.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([a-f0-9]{40})$/);
        if (!match) {
          violations.push(`GitHub Action must use a 40-character commit SHA: ${step.uses}`);
        } else {
          const [, action, sha] = match;
          if (!pinnedActions.has(action)) {
            violations.push(`GitHub Action is not on the approved list: ${action}`);
          } else if (pinnedActions.get(action) !== sha) {
            violations.push(
              `GitHub Action ${action} must use its verified 40-character commit SHA`,
            );
          }
          if (jobActions.has(action))
            violations.push(`GitHub Action appears more than once in ${jobName}: ${action}`);
          jobActions.add(action);
          allActions.add(action);
          if (action === "actions/cache") {
            const cachePaths = String(step.with?.path ?? "")
              .split(/\s+/)
              .filter(Boolean)
              .sort();
            const cacheKey = String(step.with?.key ?? "");
            const expectedPaths = [
              "images/unkernel-aarch64-v1/manifest.json",
              "images/unkernel-aarch64-v1/distro/pins.sh",
              "images/unkernel-aarch64-v1/distro/build.sh",
              "images/unkernel-aarch64-v1/distro/rootfs/sbin/init",
              "scripts/build-unkernel-image.sh",
              "scripts/build-unkernel-image.mjs",
              "scripts/build-guest-arm64.mjs",
              "guest/agent/go.mod",
              "guest/agent/go.sum",
              "packages/runtime-unkernel/package.json",
              "images/unkernel-aarch64-v1/alpine-packages.lock.json",
              "images/unkernel-aarch64-v1/alpine-source-inputs.lock.json",
            ].sort();
            if (
              JSON.stringify(cachePaths) !==
                JSON.stringify(
                  [
                    ".build/unkernel-toolchains",
                    ".build/legal/alpine-aports",
                    ".build/legal/upstream",
                  ].sort(),
                ) ||
              !cacheKey.includes("hashFiles(") ||
              !expectedPaths.every((path) => cacheKey.includes(path)) ||
              "restore-keys" in (step.with ?? {})
            ) {
              violations.push(
                "Unkernel cache must use pinned image, source, and guest build inputs without a fallback key",
              );
            } else {
              hasRequiredCache = true;
            }
          }
          if (action === "actions/setup-node") {
            hasNode24 ||= [24, "24"].includes(step.with?.["node-version"]);
          jobNode24 ||= [24, "24"].includes(step.with?.["node-version"]);
          }
          if (action === "pnpm/action-setup") {
            hasPinnedPnpm ||= step.with?.version === "11.29.0";
          jobPinnedPnpm ||= step.with?.version === "11.29.0";
          }
        }
      }
      if (step.run !== undefined) {
        if (typeof step.run !== "string") {
          violations.push(`Workflow run command in ${jobName}[${index}] must be a string`);
          continue;
        }
        const command = step.run.trim();
        runCommands.push(command);
        if (jobCommands.has(command)) {
          violations.push(`Workflow run commands must not be duplicated in ${jobName}`);
        }
        jobCommands.add(command);
        if (!requiredCommands.includes(command)) {
          violations.push(`Workflow contains an unapproved run command: ${command}`);
        }
        // Linux-only commands must never migrate onto the macOS runner: the
        // image builder and the systemd/seccomp suites cannot run there.
        if (
          profile?.allowedCommands !== undefined &&
          !profile.allowedCommands.has(command)
        ) {
          violations.push(
            `Workflow command ${command} is not approved for the ${jobName} runner`,
          );
        }
        if (
          /\b(?:pnpm|npm|yarn|bun)\s+(?:publish|deploy)\b|\b(?:gh\s+release\s+(?:create|upload)|wrangler\s+deploy|vercel\s+deploy)\b/i.test(
            command,
          )
        ) {
          violations.push("Publishing or deployment commands are forbidden");
        }
      }
    }
    if (!jobNode24) violations.push(`Workflow job ${jobName} must use Node 24`);
    if (!jobPinnedPnpm) violations.push(`Workflow job ${jobName} must use pnpm 11.29.0`);
  }

  for (const action of pinnedActions.keys()) {
    if (!allActions.has(action)) violations.push(`Workflow is missing pinned action ${action}`);
  }
  if (!hasRequiredCache) violations.push("Workflow is missing the required pinned Unkernel cache");
  if (!hasNode24) violations.push("Workflow must use Node 24");
  if (!hasPinnedPnpm) violations.push("Workflow must use pnpm 11.29.0");
  if (!requiredEgressFailure) {
    violations.push("Workflow must set BOCAL_REQUIRE_REAL_EGRESS_TEST to 1");
  }
  for (const command of requiredCommands) {
    if (!runCommands.includes(command))
      violations.push(`Workflow is missing required command: ${command}`);
  }
  return [...new Set(violations)];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const source = await readFile(process.argv[2] ?? workflowPath, "utf8");
    const violations = checkCiWorkflow(source);
    if (violations.length > 0) {
      process.stderr.write(`${violations.map((violation) => `- ${violation}`).join("\n")}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write("CI workflow policy passed\n");
    }
  } catch (error) {
    process.stderr.write(`Unable to check CI workflow: ${error.message}\n`);
    process.exitCode = 1;
  }
}
