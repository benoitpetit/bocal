import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function readPinnedImageSource(asset, imageDirectories) {
  for (const directory of imageDirectories) {
    const sourcePath = join(directory, asset.file);
    let bytes;
    try {
      bytes = await readFile(sourcePath);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
        continue;
      }
      throw error;
    }

    if (bytes.byteLength !== asset.size_bytes) {
      throw new Error(`Local image candidate ${sourcePath} size differs from the pinned manifest.`);
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== asset.sha256) {
      throw new Error(`Local image candidate ${sourcePath} digest differs from the pinned manifest.`);
    }
    return bytes;
  }

  throw new Error(
    `No local source is available for pinned image asset ${asset.file}; setup Bocal or build the image first.`,
  );
}
