import assert from "node:assert/strict";
import { readFile as fsReadFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkReleaseReadiness } from "./check-release-readiness.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("release readiness records the current distribution gates", async () => {
  const report = await checkReleaseReadiness(root);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get("npm-private")?.status, "ok");
  assert.equal(byId.get("npm-changelog")?.status, "ok");
  assert.equal(byId.get("security-reporting")?.status, "ok");
  assert.equal(byId.get("image-manifest")?.status, "ok");
  assert.equal(byId.get("third-party-notices")?.status, "ok");
  assert.equal(byId.get("guest-sbom")?.status, "ok");
  assert.equal(byId.get("privileged-mode-docs")?.status, "ok");
  assert.equal(report.ready, true);
});

test("release readiness requires a dated, non-empty changelog entry for the npm version", async () => {
  const packageJson = JSON.parse(await fsReadFile(resolve(root, "package.json"), "utf8"));
  const emptyChangelogs = [
    "# Changelog\n\n## [Unreleased]\n",
    `# Changelog\n\n## [Unreleased]\n\n## [${packageJson.version}]\n\n### Fixed\n- A note without a release date.\n`,
    `# Changelog\n\n## [Unreleased]\n\n## [${packageJson.version}] — 2026-12-05\n\n### Fixed\n`,
  ];

  for (const changelog of emptyChangelogs) {
    const report = await checkReleaseReadiness(root, {
      readFile: async (path) => {
        if (String(path).endsWith("/CHANGELOG.md")) return changelog;
        return await fsReadFile(path, "utf8").catch((error) => {
          if (error?.code === "ENOENT") return null;
          throw error;
        });
      },
    });
    const check = report.checks.find((item) => item.id === "npm-changelog");
    assert.equal(check?.status, "missing");
    assert.match(check?.detail ?? "", new RegExp(packageJson.version));
  }
});

test("npm tarball preparation runs release readiness before packing", async () => {
  const packageJson = JSON.parse(await fsReadFile(resolve(root, "package.json"), "utf8"));
  const command = packageJson.scripts["release:npm:prepare"];
  const readinessIndex = command.indexOf("pnpm test:release-readiness");
  const packIndex = command.indexOf("node scripts/package-npm-cli.mjs");

  assert.ok(readinessIndex >= 0);
  assert.ok(packIndex > readinessIndex);
});

test("release status agrees with the published security policy", async () => {
  const report = await checkReleaseReadiness(root);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get("release-status")?.status, "ok");
});

test("release readiness rejects a missing security policy", async () => {
  const report = await checkReleaseReadiness(root, {
    readFile: async (path) => {
      if (String(path).endsWith("SECURITY.md")) return "no reporting section\n";
      return null;
    },
  });
  assert.equal(report.ready, false);
  assert.equal(report.checks.find((check) => check.id === "security-reporting")?.status, "missing");
});
