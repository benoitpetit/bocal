import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnkernelImageManifestSchema } from "@bocal/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadImageForTestsOnly, loadVerifiedImage } from "../src/assets.js";

const directories: string[] = [];
const manifestPath = new URL("../../../images/unkernel-aarch64-v1/manifest.json", import.meta.url);

async function fixtureDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "bocal-unkernel-assets-"));
  directories.push(directory);
  const manifest = UnkernelImageManifestSchema.parse(
    JSON.parse(await readFile(manifestPath, "utf8")),
  );
  const rootfs = Buffer.from("test image bytes");
  manifest.rootfs.size_bytes = rootfs.byteLength;
  manifest.rootfs.sha256 = createHash("sha256").update(rootfs).digest("hex");
  await writeFile(join(directory, "bocal.erofs"), rootfs);
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  const manifestBytes = await readFile(join(directory, "manifest.json"));
  const manifestDigest = createHash("sha256").update(manifestBytes).digest("hex");
  return { directory, manifestDigest };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("verified Unkernel image assets", () => {
  it("loads the pinned manifest and verifies rootfs size and SHA-256", async () => {
    const { directory, manifestDigest } = await fixtureDirectory();
    const image = await loadImageForTestsOnly(
      directory,
      manifestDigest,
      join(directory, "manifest.json"),
    );

    expect(image.manifest).toMatchObject({
      id: "bocal-unkernel-aarch64-v1",
      arch: "aarch64",
      runtime: "unkernel",
      guest_protocol: "GSP/0.2",
    });
    expect(image.rootfsBytes).toEqual(Buffer.from("test image bytes"));
  });

  it("refuses a self-consistent forged manifest even when its digest matches", async () => {
    const { directory, manifestDigest } = await fixtureDirectory();
    await expect(
      loadVerifiedImage(directory, manifestDigest, join(directory, "manifest.json")),
    ).rejects.toThrow();
  });

  it("rejects a stale manifest digest and a symlinked image", async () => {
    const { directory, manifestDigest } = await fixtureDirectory();
    await expect(
      loadVerifiedImage(directory, "f".repeat(64), join(directory, "manifest.json")),
    ).rejects.toThrow();

    const rootfsPath = join(directory, "bocal.erofs");
    const targetPath = join(directory, "image-target.erofs");
    const rootfsBytes = await readFile(rootfsPath);
    await writeFile(targetPath, rootfsBytes);
    await rm(rootfsPath);
    await symlink(targetPath, rootfsPath);
    await expect(
      loadVerifiedImage(directory, manifestDigest, join(directory, "manifest.json")),
    ).rejects.toThrow();
  });
});
