import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkUnkernelImageManifest } from "./check-unkernel-image-manifest.mjs";
import { computeUnkernelImageDigest } from "./unkernel-image-identity.mjs";

const SOURCE_COMMIT = "df6d726178d9f37b141a8f3af5f355cc36590f67";
const imageBytes = Buffer.from("real EROFS bytes are supplied by the image build", "utf8");
const imageDigest = await computeUnkernelImageDigest();
const pinnedManifest = JSON.parse(
  await readFile(new URL("../images/unkernel-aarch64-v1/manifest.json", import.meta.url), "utf8"),
);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function manifestFor(bytes = imageBytes) {
  const digest = sha256(bytes);
  return {
    id: "bocal-unkernel-aarch64-v1",
    image_digest: imageDigest,
    arch: "aarch64",
    runtime: "unkernel",
    runtime_version: "0.2.0-261128-df6d726",
    guest_protocol: "GSP/0.2",
    rootfs: {
      file: "bocal.erofs",
      size_bytes: bytes.length,
      sha256: digest,
      source:
        "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/alpine-minirootfs-3.24.4-aarch64.tar.gz",
      version: "Alpine minirootfs 3.24.4 aarch64",
      license: "Mixed Alpine Linux rootfs; see docs/licenses/unkernel/THIRD-PARTY.md",
    },
    source_commits: [SOURCE_COMMIT],
    licenses: [
      {
        component: "Alpine minirootfs",
        license: "Mixed; see docs/licenses/unkernel/THIRD-PARTY.md",
        source:
          "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/alpine-minirootfs-3.24.4-aarch64.tar.gz",
      },
    ],
    recipe: "images/unkernel-aarch64-v1/distro/build.sh; scripts/build-unkernel-image.sh",
    dependencies: pinnedManifest.dependencies,
  };
}

test("checks the pinned manifest against a regular image file and its actual bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "bocal-unkernel-manifest-"));
  try {
    const imageDirectory = join(root, "distro");
    await mkdir(imageDirectory);
    const imagePath = join(imageDirectory, "bocal-unkernel-aarch64-v1.erofs");
    const manifestPath = join(root, "manifest.json");
    await writeFile(imagePath, imageBytes);
    await writeFile(manifestPath, `${JSON.stringify(manifestFor(), null, 2)}\n`);

    const result = await checkUnkernelImageManifest({ manifestPath, imagePath });
    assert.deepEqual(result, {
      image_id: "bocal-unkernel-aarch64-v1",
      image_digest: imageDigest,
      rootfs_bytes: imageBytes.length,
      rootfs_sha256: sha256(imageBytes),
    });

    const mismatch = manifestFor(Buffer.from("different bytes"));
    await writeFile(manifestPath, `${JSON.stringify(mismatch, null, 2)}\n`);
    await assert.rejects(
      checkUnkernelImageManifest({ manifestPath, imagePath }),
      /rootfs (size|SHA-256) mismatch/i,
    );

    const unknownField = manifestFor();
    unknownField.unexpected = true;
    await writeFile(manifestPath, `${JSON.stringify(unknownField, null, 2)}\n`);
    await assert.rejects(
      checkUnkernelImageManifest({ manifestPath, imagePath }),
      /manifest|schema/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a symlink as the trusted image asset", async () => {
  const root = await mkdtemp(join(tmpdir(), "bocal-unkernel-manifest-link-"));
  try {
    const imageDirectory = join(root, "distro");
    await mkdir(imageDirectory);
    const target = join(root, "image-target");
    const imagePath = join(imageDirectory, "bocal-unkernel-aarch64-v1.erofs");
    const manifestPath = join(root, "manifest.json");
    await writeFile(target, imageBytes);
    await writeFile(manifestPath, `${JSON.stringify(manifestFor(), null, 2)}\n`);
    await (await import("node:fs/promises")).symlink(target, imagePath);

    await assert.rejects(
      checkUnkernelImageManifest({ manifestPath, imagePath }),
      /regular file|symlink/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
