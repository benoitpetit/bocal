import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { auditThirdPartyDistribution } from "./third-party-audit.mjs";

test("audits the exact Unkernel package, lock integrity, Go modules, and built Alpine inventory", async () => {
  const report = await auditThirdPartyDistribution();

  assert.equal(report.image_id, "bocal-unkernel-aarch64-v1");
  assert.equal(report.runtime.version, "0.2.0-261128-df6d726");
  assert.equal(report.runtime.source_commit, "df6d726178d9f37b141a8f3af5f355cc36590f67");
  assert.equal(report.runtime.license, "MIT AND GPL-2.0-only");
  assert.match(report.runtime.lockfile_integrity, /^sha512-[A-Za-z0-9+/=]+$/);
  assert.equal(report.runtime.notices_verified, true);
  assert.ok(
    Object.values(report.runtime.notice_sha256).every((digest) => /^[a-f0-9]{64}$/.test(digest)),
  );
  assert.equal(report.go_modules.verified, true);
  assert.equal(report.go_modules.module_count, 5);
  assert.equal(report.alpine.package_count, 20);
  assert.equal(report.alpine.package_inventory_matches, true);
  assert.equal(report.image_distribution.status, "ready");
  assert.equal(report.runtime_package_distribution.status, "out_of_scope");
  assert.equal(report.status, "ready");
});

test("a runtime package version mismatch blocks distribution readiness", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "bocal-runtime-license-audit-"));
  const packageManifestPath = resolve(directory, "package.json");
  try {
    const packageManifest = JSON.parse(
      await readFile(
        new URL("../packages/runtime-unkernel/node_modules/unkernel/package.json", import.meta.url),
        "utf8",
      ),
    );
    packageManifest.version = "0.0.0-unpinned";
    await writeFile(packageManifestPath, `${JSON.stringify(packageManifest)}\n`);

    const report = await auditThirdPartyDistribution({
      runtimePackageManifestPath: packageManifestPath,
    });
    assert.equal(report.status, "pending");
    assert.ok(report.blockers.some((blocker) => /runtime package version/i.test(blocker)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing build evidence stays pending rather than being treated as audited", async () => {
  const report = await auditThirdPartyDistribution({
    imagePath: "/tmp/bocal-missing-untrusted-image.erofs",
    alpineInstalledPath: "/tmp/bocal-missing-apk-installed",
  });

  assert.equal(report.status, "pending");
  assert.equal(report.rootfs.verified, false);
  assert.equal(report.alpine.package_inventory_matches, false);
  assert.ok(report.blockers.some((blocker) => /rootfs|image/i.test(blocker)));
  assert.ok(report.blockers.some((blocker) => /APK package inventory/i.test(blocker)));
});

test("missing image corresponding sources stay pending", async () => {
  const report = await auditThirdPartyDistribution({
    sourceArchivePath: "/tmp/bocal-missing-corresponding-source.tar.zst",
    sourceReportPath: "/tmp/bocal-missing-corresponding-source.json",
  });

  assert.equal(report.status, "pending");
  assert.equal(report.image_distribution.status, "pending");
  assert.ok(report.blockers.some((blocker) => /corresponding-source bundle/i.test(blocker)));
});
