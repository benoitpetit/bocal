import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { packageImageRelease } from "./package-image-release.mjs";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("stages a pinned image with its corresponding source and checksums", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "bocal-image-release-"));
  const releaseDirectory = resolve(root, ".build/release/image");
  const imageBytes = Buffer.from("verified image bytes");
  const sourceBytes = Buffer.from("corresponding source archive bytes");
  const manifest = {
    id: "bocal-test-aarch64-v1",
    arch: "aarch64",
    runtime: "unkernel",
    image_digest: "a".repeat(64),
    rootfs: { file: "bocal.erofs", size_bytes: imageBytes.length, sha256: sha256(imageBytes) },
  };

  async function put(path, bytes) {
    await mkdir(resolve(root, path, ".."), { recursive: true });
    await writeFile(resolve(root, path), bytes);
  }

  try {
    await put("images/unkernel-aarch64-v1/manifest.json", `${JSON.stringify(manifest)}\n`);
    await put(".build/unkernel-image/distro/bocal.erofs", imageBytes);
    await put(".build/legal/bocal-image-source.tar.zst", sourceBytes);
    await put(
      ".build/legal/bocal-image-source.json",
      `${JSON.stringify({
        image_id: manifest.id,
        image_digest: manifest.image_digest,
        rootfs_sha256: manifest.rootfs.sha256,
        source_archive: {
          file: "bocal-image-source.tar.zst",
          size_bytes: sourceBytes.length,
          sha256: sha256(sourceBytes),
        },
      })}\n`,
    );
    await put(
      "docs/sbom/bocal-guest.cdx.json",
      `${JSON.stringify({
        metadata: {
          component: {
            name: manifest.id,
            hashes: [{ alg: "SHA-256", content: manifest.image_digest }],
            properties: [{ name: "bocal:rootfs-sha256", value: manifest.rootfs.sha256 }],
          },
        },
      })}\n`,
    );
    await put("LICENSE", "MIT license\n");
    await put("docs/licenses/unkernel/THIRD-PARTY.md", "Image notices\n");
    await put("docs/licenses/unkernel/spdx-3.29.0/BSD-3-Clause.txt", "BSD-3 text\n");

    const result = await packageImageRelease({ repoRoot: root, releaseDirectory });
    assert.equal(result.published, false);
    assert.equal(result.image_id, manifest.id);
    assert.match(await readFile(resolve(releaseDirectory, "SHA256SUMS"), "utf8"), /bocal\.erofs/);
    const releaseReadme = await readFile(resolve(releaseDirectory, "RELEASE-README.md"), "utf8");
    assert.doesNotMatch(releaseReadme, /it is not a GitHub release/i);
    assert.match(releaseReadme, /image-only package/i);
    assert.equal(
      await readFile(resolve(releaseDirectory, "bocal.erofs"), "utf8"),
      imageBytes.toString(),
    );
    assert.equal(
      await readFile(resolve(releaseDirectory, "bocal-image-source.tar.zst"), "utf8"),
      sourceBytes.toString(),
    );
    assert.equal(
      await readFile(resolve(releaseDirectory, "SPDX-LICENSES/BSD-3-Clause.txt"), "utf8"),
      "BSD-3 text\n",
    );

    await writeFile(resolve(root, ".build/legal/bocal-image-source.tar.zst"), "tampered source");
    await assert.rejects(
      packageImageRelease({ repoRoot: root, releaseDirectory }),
      /source archive (?:size|sha-256)/i,
    );
    assert.equal(
      await readFile(resolve(releaseDirectory, "bocal.erofs"), "utf8"),
      imageBytes.toString(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
