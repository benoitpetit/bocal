import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkReleaseReadiness } from "./check-release-readiness.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("release readiness records the current distribution gates", async () => {
  const report = await checkReleaseReadiness(root);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get("npm-private")?.status, "ok");
  assert.equal(byId.get("security-reporting")?.status, "ok");
  assert.equal(byId.get("image-manifest")?.status, "ok");
  assert.equal(byId.get("third-party-notices")?.status, "ok");
  assert.equal(byId.get("guest-sbom")?.status, "ok");
  assert.equal(byId.get("privileged-mode-docs")?.status, "ok");
  assert.equal(report.ready, true);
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
