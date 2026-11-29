import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ImageManifestSchema, UnkernelImageManifestSchema } from "../src/index.js";

const manifestPath = fileURLToPath(
  new URL("../../../images/unkernel-aarch64-v1/manifest.json", import.meta.url),
);

describe("runtime image manifest schema", () => {
  it("accepts the strict pinned Unkernel AArch64 image as the only runtime image format", async () => {
    const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    expect(UnkernelImageManifestSchema.safeParse(manifest).success).toBe(true);
    expect(ImageManifestSchema.safeParse(manifest).success).toBe(true);
  });

  it("requires a lowercase SHA-256 image digest", async () => {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    expect(
      ImageManifestSchema.safeParse({ ...manifest, image_digest: "not-a-digest" }).success,
    ).toBe(false);
  });

  it("rejects legacy VM assets, missing rootfs metadata, and unknown fields", async () => {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    expect(ImageManifestSchema.safeParse({ ...manifest, kernel: {} }).success).toBe(false);
    expect(ImageManifestSchema.safeParse({ ...manifest, rootfs: undefined }).success).toBe(false);
    expect(ImageManifestSchema.safeParse({ ...manifest, unexpected: true }).success).toBe(false);
  });
});
