import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createImageSourceInputs, verifyImageSourceInputs } from "./record-image-source-inputs.mjs";

const COMMIT = "c".repeat(40);
const SHA512 = "a".repeat(128);
const MANIFEST = {
  id: "bocal-unkernel-aarch64-v1",
  image_digest: "1".repeat(64),
  rootfs: { sha256: "2".repeat(64) },
};
const PACKAGE_LOCK = {
  image_id: MANIFEST.id,
  image_digest: MANIFEST.image_digest,
  rootfs_sha256: MANIFEST.rootfs.sha256,
  packages: [
    {
      name: "busybox",
      version: "1.2-r3",
      license: "GPL-2.0-only",
      origin: "busybox",
      source_commit: COMMIT,
    },
  ],
  sources: [{ origin: "busybox", commit: COMMIT, packages: ["busybox"] }],
};
const APKBUILD = `pkgname=busybox
pkgver=1.2
pkgrel=3
source="https://example.test/busybox-$pkgver.tar.gz
  config
  "
sha512sums="
${SHA512}  busybox-1.2.tar.gz
${SHA512}  config
"
`;

async function fixture() {
  const directory = await mkdtemp(resolve(tmpdir(), "bocal-image-source-inputs-"));
  const recipeRoot = resolve(directory, "recipes");
  const recipeDirectory = resolve(recipeRoot, `busybox-${COMMIT}`);
  await mkdir(recipeDirectory, { recursive: true });
  await writeFile(resolve(recipeDirectory, "APKBUILD"), APKBUILD);
  await writeFile(resolve(recipeDirectory, "config"), "CONFIG_BUSYBOX=y\n");
  return { directory, recipeRoot, recipeDirectory };
}

test("records exact recipe files, package versions, and hashed upstream sources", async () => {
  const { directory, recipeRoot } = await fixture();
  try {
    const result = await createImageSourceInputs({
      packageLock: PACKAGE_LOCK,
      manifest: MANIFEST,
      recipeRoot,
    });

    assert.equal(result.image_id, MANIFEST.id);
    assert.equal(result.recipes.length, 1);
    assert.deepEqual(result.recipes[0]?.packages, [
      { name: "busybox", version: "1.2-r3", license: "GPL-2.0-only" },
    ]);
    assert.deepEqual(result.recipes[0]?.upstream_sources, [
      {
        file: "busybox-1.2.tar.gz",
        url: "https://example.test/busybox-1.2.tar.gz",
        sha512: SHA512,
      },
    ]);
    assert.deepEqual(
      result.recipes[0]?.recipe_files.map(({ path }) => path),
      ["APKBUILD", "config"],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a recipe that does not match the installed package source lock", async () => {
  const { directory, recipeRoot } = await fixture();
  try {
    await assert.rejects(
      createImageSourceInputs({
        packageLock: {
          ...PACKAGE_LOCK,
          packages: PACKAGE_LOCK.packages.map((pkg) => ({ ...pkg, version: "9.9-r0" })),
        },
        manifest: MANIFEST,
        recipeRoot,
      }),
      /recipe version/i,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("checks the source-input lock against exact recipe files", async () => {
  const { directory, recipeRoot } = await fixture();
  try {
    const packageLockPath = resolve(directory, "packages.json");
    const manifestPath = resolve(directory, "manifest.json");
    const sourceLockPath = resolve(directory, "sources.json");
    const measured = await createImageSourceInputs({
      packageLock: PACKAGE_LOCK,
      manifest: MANIFEST,
      recipeRoot,
    });
    await writeFile(packageLockPath, JSON.stringify(PACKAGE_LOCK));
    await writeFile(manifestPath, JSON.stringify(MANIFEST));
    await writeFile(sourceLockPath, JSON.stringify(measured));
    assert.deepEqual(
      await verifyImageSourceInputs({ packageLockPath, manifestPath, sourceLockPath, recipeRoot }),
      measured,
    );

    await writeFile(resolve(recipeRoot, `busybox-${COMMIT}`, "config"), "tampered\n");
    await assert.rejects(
      verifyImageSourceInputs({ packageLockPath, manifestPath, sourceLockPath, recipeRoot }),
      /differs from the checked-in source lock/i,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
