import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as sourceBundle from "./prepare-image-source-bundle.mjs";

const { validateImageSourceInputs, verifySpdxLicenseTexts } = sourceBundle;

const MANIFEST = {
  id: "bocal-unkernel-aarch64-v1",
  image_digest: "1".repeat(64),
  rootfs: { sha256: "2".repeat(64) },
};
const PACKAGE_LOCK = {
  image_id: MANIFEST.id,
  image_digest: MANIFEST.image_digest,
  rootfs_sha256: MANIFEST.rootfs.sha256,
  aports_repository: "https://gitlab.alpinelinux.org/alpine/aports",
  packages: [
    {
      name: "busybox",
      version: "1.2-r3",
      license: "GPL-2.0-only",
      origin: "busybox",
      source_commit: "c".repeat(40),
    },
  ],
};
const SOURCE_INPUTS = {
  schema_version: 1,
  image_id: MANIFEST.id,
  image_digest: MANIFEST.image_digest,
  rootfs_sha256: MANIFEST.rootfs.sha256,
  aports_repository: "https://gitlab.alpinelinux.org/alpine/aports",
  recipes: [
    {
      origin: "busybox",
      commit: "c".repeat(40),
      packages: [{ name: "busybox", version: "1.2-r3", license: "GPL-2.0-only" }],
      package_version: "1.2-r3",
      recipe_files: [{ path: "APKBUILD", type: "file", size_bytes: 1, sha256: "3".repeat(64) }],
      upstream_sources: [
        {
          file: "busybox.tar.gz",
          url: "https://busybox.net/busybox.tar.gz",
          sha512: "a".repeat(128),
        },
      ],
    },
  ],
};

test("accepts source evidence tied to the image and every GPL package origin", () => {
  assert.deepEqual(
    validateImageSourceInputs({
      packageLock: PACKAGE_LOCK,
      sourceInputs: SOURCE_INPUTS,
      manifest: MANIFEST,
    }),
    { recipe_count: 1, gpl_package_count: 1, upstream_source_count: 1 },
  );
});

test("rejects an image mismatch and a missing GPL source recipe", () => {
  assert.throws(
    () =>
      validateImageSourceInputs({
        packageLock: PACKAGE_LOCK,
        sourceInputs: SOURCE_INPUTS,
        manifest: { ...MANIFEST, image_digest: "4".repeat(64) },
      }),
    /image digest/i,
  );
  assert.throws(
    () =>
      validateImageSourceInputs({
        packageLock: PACKAGE_LOCK,
        sourceInputs: { ...SOURCE_INPUTS, recipes: [] },
        manifest: MANIFEST,
      }),
    /Alpine package source is missing/i,
  );
});

test("rejects unpinned or non-HTTPS source archives", () => {
  const changed = structuredClone(SOURCE_INPUTS);
  changed.recipes[0].upstream_sources[0].url = "http://busybox.net/busybox.tar.gz";

  assert.throws(
    () =>
      validateImageSourceInputs({
        packageLock: PACKAGE_LOCK,
        sourceInputs: changed,
        manifest: MANIFEST,
      }),
    /HTTPS/i,
  );
});

test("falls back to the official Alpine distfiles branch for a missing ncurses archive", () => {
  assert.deepEqual(
    sourceBundle.alpineSourceFallbackUrls(
      {
        file: "ncurses-6.6-20260516.tgz",
        url: "https://invisible-mirror.net/archives/ncurses/current/ncurses-6.6-20260516.tgz",
      },
      "3.24",
    ),
    [
      "https://distfiles.alpinelinux.org/distfiles/v3.24/ncurses-6.6-20260516.tgz",
      "https://distfiles.alpinelinux.org/distfiles/edge/ncurses-6.6-20260516.tgz",
    ],
  );
});

test("tries an Alpine mirror when the primary source URL returns bytes with the wrong hash", async () => {
  const expectedBytes = Buffer.from("pinned ncurses source archive");
  const expectedSha512 = createHash("sha512").update(expectedBytes).digest("hex");
  const primaryUrl = "https://invisible-mirror.net/archives/ncurses/current/ncurses.tgz";
  const mirrorUrl = "https://distfiles.alpinelinux.org/distfiles/v3.24/ncurses.tgz";
  const attemptedUrls = [];
  const root = await mkdtemp(join(tmpdir(), "bocal-source-fallback-"));
  const destination = resolve(root, "ncurses.tgz");

  try {
    assert.equal(typeof sourceBundle.fetchVerifiedSourceArchive, "function");
    const selectedUrl = await sourceBundle.fetchVerifiedSourceArchive({
      urls: [primaryUrl, mirrorUrl],
      expectedSha512,
      destination,
      temporary: resolve(root, "ncurses.tgz.part"),
      download: async (url, path) => {
        attemptedUrls.push(url);
        await writeFile(path, url === primaryUrl ? "wrong archive contents" : expectedBytes);
      },
    });

    assert.equal(selectedUrl, mirrorUrl);
    assert.deepEqual(attemptedUrls, [primaryUrl, mirrorUrl]);
    assert.deepEqual(await readFile(destination), expectedBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses the official Alpine distfiles mirror only for Alpine GitLab archives", () => {
  assert.deepEqual(
    sourceBundle.alpineSourceFallbackUrls({
      file: "apk-tools-v3.0.9.tar.gz",
      url: "https://gitlab.alpinelinux.org/alpine/apk-tools/-/archive/v3.0.9/apk-tools-v3.0.9.tar.gz",
    }),
    ["https://distfiles.alpinelinux.org/distfiles/edge/apk-tools-v3.0.9.tar.gz"],
  );
  assert.deepEqual(
    sourceBundle.alpineSourceFallbackUrls({
      file: "busybox-1.37.0.tar.bz2",
      url: "https://busybox.net/downloads/busybox-1.37.0.tar.bz2",
    }),
    [],
  );
  assert.deepEqual(
    sourceBundle.alpineSourceFallbackUrls({
      file: "archive.tar.gz",
      url: "https://gitlab.alpinelinux.org/api/v4/projects/alpine%2Fapk-tools/archive.tar.gz",
    }),
    [],
  );
  assert.deepEqual(
    sourceBundle.alpineSourceFallbackUrls({
      file: "../unexpected.tar.gz",
      url: "https://gitlab.alpinelinux.org/alpine/apk-tools/-/archive/v3.0.9/unexpected.tar.gz",
    }),
    [],
  );
});

test("verifies canonical SPDX texts for the image and rejects a missing license ID", async () => {
  const root = resolve(import.meta.dirname, "..");
  const packageLock = JSON.parse(
    await readFile(resolve(root, "images/unkernel-aarch64-v1/alpine-packages.lock.json"), "utf8"),
  );
  const manifest = JSON.parse(
    await readFile(resolve(root, "images/unkernel-aarch64-v1/manifest.json"), "utf8"),
  );
  const licenseIds = await verifySpdxLicenseTexts({ packageLock, manifest });
  assert.ok(licenseIds.includes("GPL-2.0-only"));
  assert.ok(licenseIds.includes("BSD-3-Clause"));
  await assert.rejects(
    () =>
      verifySpdxLicenseTexts({
        packageLock: { packages: [] },
        manifest: { dependencies: [{ license: "Unknown-License-1.0" }] },
      }),
    /SPDX license text is not recorded/i,
  );
});
