import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const checker = await import("./check-ci-policy.mjs").catch(() => ({}));
const workflow = await readFile(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
).catch(() => "");
const rootPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

function expectViolation(source, pattern) {
  const violations = checker.checkCiWorkflow(source);
  assert.ok(
    violations.some((violation) => pattern.test(violation)),
    `Expected ${pattern}; got ${JSON.stringify(violations)}`,
  );
}

test("CI policy checker is exported for workflow validation", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
});

test("repository workflow uses the required read-only validation policy", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  assert.deepEqual(checker.checkCiWorkflow(workflow), []);
});

test("workflow runs the pinned Unkernel image build and manifest check", () => {
  assert.match(workflow, /^\s*run:\s*pnpm build:image:unkernel\s*$/m);
  assert.match(workflow, /^\s*run:\s*pnpm test:image:unkernel\s*$/m);
});

test("image build compiles the protocol before loading its manifest schema", () => {
  assert.equal(
    rootPackage.scripts["build:image:unkernel"],
    "pnpm --filter @bocal/protocol build && bash scripts/build-unkernel-image.sh",
  );
});

test("workflow cancels superseded runs per pull request or branch", () => {
  assert.match(
    workflow,
    /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n {2}cancel-in-progress: true$/m,
  );
});

test("CI policy rejects mutable action version tags", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(
    workflow.replace(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "actions/checkout@v7",
    ),
    /40-character commit SHA/,
  );
});

test("CI policy rejects write permissions", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(
    workflow.replace("  contents: read", "  contents: write"),
    /read-only contents permission/,
  );
});

test("CI policy requires pull requests and rejects pull_request_target", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(
    workflow.replace("  pull_request:\n", "  pull_request_target:\n"),
    /pull_request event/,
  );
  expectViolation(`${workflow}\n  pull_request_target:\n`, /pull_request_target/);
});

test("CI policy rejects secrets in the workflow", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  const secretExpression = `${String.fromCharCode(36)}{{ secrets.CI_TOKEN }}`;
  expectViolation(
    workflow.replace(
      "run: pnpm lint",
      `run: pnpm lint\n\n      - name: Forbidden secret\n        run: echo ${secretExpression}`,
    ),
    /secret reference/i,
  );
});

test("CI policy rejects publishing or deployment commands", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(
    workflow.replace(
      "run: pnpm lint",
      "run: pnpm lint\n\n      - name: Forbidden publish\n        run: pnpm publish --dry-run",
    ),
    /publishing or deployment command/i,
  );
});

test("CI cache key covers pinned Unkernel image, source, and guest build inputs", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(
    workflow.replace(
      "images/unkernel-aarch64-v1/distro/pins.sh",
      "images/unkernel-aarch64-v1/distro/other.sh",
    ),
    /pinned image, source, and guest build inputs/,
  );
  expectViolation(
    workflow.replace("guest/agent/go.sum", "guest/agent/unused.sum"),
    /pinned image, source, and guest build inputs/,
  );
});

test("CI policy requires all planned validation commands", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(
    workflow.replace("run: pnpm test:security", "run: pnpm test:unit"),
    /pnpm test:security/,
  );
  expectViolation(
    workflow.replace("run: pnpm test:ci-policy", "run: pnpm test:unit"),
    /pnpm test:ci-policy/,
  );
  expectViolation(
    workflow.replace("run: pnpm test:image:unkernel", "run: pnpm test:unit"),
    /pnpm test:image:unkernel/,
  );
  expectViolation(
    workflow.replace("run: pnpm test:host-isolation:real", "run: pnpm test:unit"),
    /pnpm test:host-isolation:real/,
  );
  expectViolation(
    workflow.replace("run: pnpm test:seccomp:real", "run: pnpm test:unit"),
    /pnpm test:seccomp:real/,
  );
  expectViolation(
    workflow.replace("run: pnpm test:release-readiness", "run: pnpm test:unit"),
    /pnpm test:release-readiness/,
  );
});

test("CI builds and gates the pinned Unkernel guest rather than the retired v86 image", () => {
  const requiredUnkernelCommands = [
    "pnpm build:image:unkernel",
    "pnpm test:image:unkernel",
    "pnpm test:guest:unit",
    "pnpm test:guest:unkernel:real",
    "pnpm test:conformance:unkernel",
    "pnpm test:runtime-unkernel:systemd",
    "pnpm test:host-isolation:real",
    "pnpm test:seccomp:real",
    "pnpm test:runtime-unkernel:gate3",
    "pnpm test:mcp",
    "pnpm test:security",
    "pnpm sbom:record-guest",
  ];
  for (const command of requiredUnkernelCommands) {
    assert.ok(workflow.includes(`run: ${command}`), command);
  }
  assert.doesNotMatch(workflow, /buildroot|runtime-v86|v86|test:guest:real/i);
});

test("CI cache is keyed by the exact Unkernel image, source, and guest build inputs", () => {
  const requiredInputs = [
    "images/unkernel-aarch64-v1/manifest.json",
    "images/unkernel-aarch64-v1/distro/build.sh",
    "scripts/build-unkernel-image.sh",
    "guest/agent/go.mod",
    "guest/agent/go.sum",
  ];
  for (const input of requiredInputs) assert.ok(workflow.includes(input), input);
  assert.doesNotMatch(workflow, /\.build\/phase2\/dl|buildroot-|scripts\/fetch-busybox/i);
});

test("CI fetches pinned Alpine recipes before checking their source lock", () => {
  const sourceBundleStep = workflow.indexOf("run: pnpm licenses:prepare-image-source-bundle");
  const sourceLockCheckStep = workflow.indexOf("run: pnpm licenses:check-image-source-inputs");

  assert.ok(sourceBundleStep >= 0, "CI must assemble corresponding image sources");
  assert.ok(sourceLockCheckStep > sourceBundleStep, "CI must fetch recipes before checking them");
});

test("CI policy rejects shell commands outside the approved validation list", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(
    workflow.replace(
      "run: pnpm lint",
      "run: pnpm lint\n\n      - name: Unapproved command\n        run: curl https://example.invalid/upload",
    ),
    /unapproved run command/,
  );
});

test("CI pins the supported Node and pnpm toolchain", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  expectViolation(workflow.replace("node-version: 24", "node-version: 22"), /Node 24/);
  expectViolation(workflow.replace("version: 11.29.0", "version: 11.28.0"), /pnpm 11\.29\.0/);
});

test("CI policy parses valid flow-style events and permissions", () => {
  const flowWorkflow = workflow
    .replace(
      '"on":\n  pull_request:\n  push:\n    branches:\n      - main\n  workflow_dispatch:',
      "on: { pull_request: {}, push: { branches: [main] }, workflow_dispatch: {} }",
    )
    .replace("permissions:\n  contents: read", "permissions: { contents: read }");
  assert.deepEqual(checker.checkCiWorkflow(flowWorkflow), []);
});

test("CI policy rejects job-level write permissions in flow-style YAML", () => {
  const changed = workflow.replace(
    "    runs-on: ubuntu-24.04",
    "    permissions: { contents: write }\n    runs-on: ubuntu-24.04",
  );
  expectViolation(changed, /write permission|read-only/i);
});

test("CI policy validates every list-item action and run step", () => {
  const action = "a".repeat(40);
  const withAction = workflow.replace(
    "      - name: Set up Node.js",
    `      - uses: unapproved/action@${action}\n      - name: Set up Node.js`,
  );
  expectViolation(withAction, /not on the approved list/i);

  const withRun = workflow.replace(
    "      - name: Set up Node.js",
    "      - run: curl https://example.invalid/upload\n      - name: Set up Node.js",
  );
  expectViolation(withRun, /unapproved run command/i);
});

test("CI requires the real guest egress probe to fail if its listener cannot bind", () => {
  expectViolation(
    workflow.replace('      BOCAL_REQUIRE_REAL_EGRESS_TEST: "1"\n', ""),
    /BOCAL_REQUIRE_REAL_EGRESS_TEST/,
  );
});

test("CI policy admits a macOS arm64 job running the portable suite", () => {
  assert.equal(typeof checker.checkCiWorkflow, "function");
  if (typeof checker.checkCiWorkflow !== "function") return;
  assert.match(workflow, /^  macos:\n    runs-on: macos-latest$/m);
  assert.match(workflow, /^\s*run:\s*pnpm test:portable\s*$/m);
  // the workflow with the macos job must pass the policy as a whole
  assert.deepEqual(checker.checkCiWorkflow(workflow), []);
});

test("CI policy scopes command and action duplication per job", () => {
  const source = [
    "name: CI",
    '"on":',
    "  push:",
    "    branches:",
    "      - main",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  validate:",
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 240",
    "    env:",
    "      BOCAL_REQUIRE_REAL_EGRESS_TEST: \"1\"",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "      - run: pnpm test",
    "      - run: pnpm test",
    "  macos:",
    "    runs-on: macos-latest",
    "    timeout-minutes: 240",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "      - run: pnpm test",
  ].join("\n");
  // duplication within one job is a violation; the same command in another
  // job is not
  expectViolation(source, /must not be duplicated/);
  const source2 = [
    "name: CI",
    '"on":',
    "  push:",
    "    branches:",
    "      - main",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  validate:",
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 240",
    "    env:",
    "      BOCAL_REQUIRE_REAL_EGRESS_TEST: \"1\"",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "      - run: pnpm test",
    "  macos:",
    "    runs-on: macos-latest",
    "    timeout-minutes: 240",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "      - run: pnpm test",
  ].join("\n");
  // the same command in another job is not a duplication violation
  const violations = checker.checkCiWorkflow(source2);
  assert.ok(!violations.some((violation) => /duplicated/i.test(violation)));
});

test("CI policy refuses Linux-only commands on the macOS runner", () => {
  // the macos job must run the portable suite: swapping it for the image
  // build breaks the required-command set (the image build stays Linux-only)
  const source = workflow.replace("run: pnpm test:portable", "run: pnpm build:image:unkernel");
  expectViolation(source, /missing required command: pnpm test:portable/);

  // adding a Linux-only command to the macos job is refused outright
  const withImageBuild = workflow.replace(
    "        run: pnpm test:portable",
    "        run: pnpm test:portable\n\n      - name: Linux-only image build\n        run: pnpm build:image:unkernel",
  );
  expectViolation(withImageBuild, /not approved for the macos runner/);
});
