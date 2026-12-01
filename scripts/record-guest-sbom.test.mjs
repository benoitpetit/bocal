import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { buildGuestSbom } from "./record-guest-sbom.mjs";

const root = resolve(import.meta.dirname, "..");

test("guest SBOM reflects the built image, guest module graph and Alpine APK database", async () => {
  const [bom, manifestBytes, lockSource] = await Promise.all([
    buildGuestSbom({ repoRoot: root }),
    readFile(resolve(root, "images/unkernel-aarch64-v1/manifest.json")),
    readFile(resolve(root, "pnpm-lock.yaml"), "utf8"),
  ]);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const rootProperties = new Map(
    bom.metadata.component.properties.map(({ name, value }) => [name, value]),
  );
  const refs = new Set(bom.components.map((item) => item["bom-ref"]));
  assert.equal(refs.size, bom.components.length, "CycloneDX bom-ref values must be unique");

  assert.equal(bom.bomFormat, "CycloneDX");
  assert.equal(bom.specVersion, "1.7");
  assert.equal(bom.metadata.component.name, manifest.id);
  assert.equal(bom.metadata.component.hashes[0].content, manifest.image_digest);
  assert.equal(rootProperties.get("bocal:rootfs-sha256"), manifest.rootfs.sha256);
  assert.ok(bom.components.length > manifest.dependencies.length);
  assert.ok(bom.components.some((item) => item.name === "Alpine busybox"));
  const busybox = bom.components.find((item) => item.name === "Alpine busybox");
  assert.ok(
    busybox.properties.some(
      ({ name, value }) =>
        name === "bocal:alpine-build-commit" &&
        value === "c3ef5d10e6ef6528852c51f0564963e2f8c1be19",
    ),
    "Alpine SBOM rows must point to the exact build commit",
  );
  assert.ok(
    busybox.properties.some(({ name }) => name.startsWith("bocal:upstream-source-sha512:")),
  );
  assert.ok(
    busybox.externalReferences.some(
      ({ type, url }) =>
        type === "vcs" &&
        url.includes("/-/tree/c3ef5d10e6ef6528852c51f0564963e2f8c1be19/main/busybox"),
    ),
  );
  assert.ok(bom.components.some((item) => item.name === "github.com/mdlayher/vsock"));
  assert.ok(bom.components.some((item) => item.name === "unkernel"));
  assert.ok(
    bom.components.every(
      (item) => item.licenses?.every(({ license }) => !/mixed/i.test(license.expression)) ?? true,
    ),
    "mixed rootfs licenses must remain in package-level records, not fake SPDX expressions",
  );
  assert.ok(bom.components.every((item) => !/v86|buildroot-i686/i.test(item.name)));
  assert.ok(!lockSource.includes("v86@"), "retired v86 must not appear in the dependency lockfile");

  for (const dependency of bom.dependencies) {
    assert.ok(dependency.ref === bom.metadata.component["bom-ref"] || refs.has(dependency.ref));
    for (const ref of dependency.dependsOn)
      assert.ok(refs.has(ref), `unresolved SBOM reference ${ref}`);
  }
});
