import { readFile as fsReadFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  KERNEL_DEPENDENCY_PIN,
  RELEASE_STATUS,
  SPEC_VERSION,
  UNKERNEL_RUNTIME_VERSION,
} from "../packages/protocol/dist/index.js";

async function defaultReadFile(path) {
  try {
    return await fsReadFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function status(condition, detail) {
  return condition ? { status: "ok", detail } : { status: "missing", detail };
}

export async function checkReleaseReadiness(root, options = {}) {
  const location = resolve(root);
  const readFile = options.readFile ?? defaultReadFile;
  const read = (relative) => readFile(join(location, relative));
  const checks = [];

  const packageSource = await read("package.json");
  let packageJson;
  try {
    packageJson = packageSource ? JSON.parse(packageSource) : undefined;
  } catch {
    packageJson = undefined;
  }
  checks.push({
    id: "npm-private",
    ...status(
      packageJson?.private === true,
      packageJson?.private === true
        ? "Repository package is private; no npm release is implied."
        : "Repository package is not marked private.",
    ),
  });

  const changelog = (await read("CHANGELOG.md")) ?? "";
  let releaseChangelogPresent = false;
  if (typeof packageJson?.version === "string") {
    const escapedVersion = packageJson.version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const heading = new RegExp(`^## \\[${escapedVersion}\\] — (\\d{4}-\\d{2}-\\d{2})$`, "m").exec(
      changelog,
    );
    if (heading) {
      const releaseDate = heading[1];
      const releaseTimestamp = releaseDate
        ? Date.parse(`${releaseDate}T00:00:00.000Z`)
        : Number.NaN;
      const validDate =
        Number.isFinite(releaseTimestamp) &&
        new Date(releaseTimestamp).toISOString().slice(0, 10) === releaseDate;
      const sectionStart = heading.index + heading[0].length;
      const sectionContent = changelog.slice(sectionStart);
      const nextHeading = sectionContent.search(/^## /m);
      const section = nextHeading < 0 ? sectionContent : sectionContent.slice(0, nextHeading);
      releaseChangelogPresent =
        validDate && /^### \S.*$/m.test(section) && /^- \S.*$/m.test(section);
    }
  }
  checks.push({
    id: "npm-changelog",
    ...status(
      releaseChangelogPresent,
      releaseChangelogPresent
        ? `CHANGELOG.md contains dated release notes for npm version ${packageJson.version}.`
        : `CHANGELOG.md must contain a dated section with categorized notes for npm version ${packageJson?.version ?? "unknown"}.`,
    ),
  });

  const security = (await read("SECURITY.md")) ?? "";
  checks.push({
    id: "release-status",
    ...status(
      RELEASE_STATUS === "published" && !security.includes("not yet a public release"),
      RELEASE_STATUS === "published"
        ? "Published release status agrees with SECURITY.md."
        : "Published release status contradicts SECURITY.md.",
    ),
  });
  checks.push({
    id: "security-reporting",
    ...status(
      security.includes("Reporting a vulnerability"),
      security.includes("Reporting a vulnerability")
        ? "Vulnerability reporting channel is documented."
        : "SECURITY.md has no vulnerability reporting section.",
    ),
  });

  const manifestSource = await read("images/unkernel-aarch64-v1/manifest.json");
  let manifest;
  try {
    manifest = manifestSource ? JSON.parse(manifestSource) : undefined;
  } catch {
    manifest = undefined;
  }
  checks.push({
    id: "image-manifest",
    ...status(
      manifest?.id === "bocal-unkernel-aarch64-v1",
      manifest?.id === "bocal-unkernel-aarch64-v1"
        ? "Pinned image manifest is present."
        : "Pinned image manifest is absent or invalid.",
    ),
  });

  const runtimePackageSource = await read("packages/runtime-unkernel/package.json");
  let runtimePackage;
  try {
    runtimePackage = runtimePackageSource ? JSON.parse(runtimePackageSource) : undefined;
  } catch {
    runtimePackage = undefined;
  }
  const pinsAligned =
    Boolean(manifest) &&
    manifest.runtime_version === UNKERNEL_RUNTIME_VERSION &&
    runtimePackage?.dependencies?.unkernel === KERNEL_DEPENDENCY_PIN &&
    SPEC_VERSION === "0.2.0";
  checks.push({
    id: "pin-alignment",
    ...status(
      pinsAligned,
      pinsAligned
        ? "Protocol constants, image manifest and runtime dependency pin agree."
        : "Protocol constants, image manifest and runtime dependency pin diverge.",
    ),
  });

  const npmNotices = await read("docs/licenses/npm/THIRD-PARTY.md");
  const unkernelNotices = await read("docs/licenses/unkernel/THIRD-PARTY.md");
  checks.push({
    id: "third-party-notices",
    ...status(
      Boolean(npmNotices && unkernelNotices),
      npmNotices && unkernelNotices
        ? "Npm and Unkernel third-party notices are present."
        : "Third-party notices are incomplete.",
    ),
  });

  const sbom = await read("docs/sbom/bocal-guest.cdx.json");
  checks.push({
    id: "guest-sbom",
    ...status(Boolean(sbom), sbom ? "Guest SBOM is present." : "Guest SBOM is absent."),
  });

  const privilegedDocs = security;
  const privilegedDocumented = [
    "allow_packages",
    "allow_guest_root",
    "allow_tunnel",
    "weakened isolation",
  ].every((term) => privilegedDocs.includes(term));
  checks.push({
    id: "privileged-mode-docs",
    ...status(
      privilegedDocumented,
      privilegedDocumented
        ? "Privileged opt-ins and their isolation warning are documented."
        : "Privileged opt-ins or their isolation warning are missing from SECURITY.md.",
    ),
  });

  const lockfile = await read("pnpm-lock.yaml");
  checks.push({
    id: "lockfile",
    ...status(Boolean(lockfile), lockfile ? "Pinned lockfile is present." : "Lockfile is absent."),
  });

  return {
    ready: checks.every((check) => check.status === "ok"),
    checks,
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""))) {
  const report = await checkReleaseReadiness(process.cwd());
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ready) process.exitCode = 1;
}
