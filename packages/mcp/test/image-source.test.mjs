import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { readPinnedImageSource } from "./image-source.mjs";

const imageBytes = Buffer.from("pinned MCP guest image");
const asset = {
  file: "bocal.erofs",
  size_bytes: imageBytes.byteLength,
  sha256: createHash("sha256").update(imageBytes).digest("hex"),
};
const scratchDirectories = [];

async function scratch() {
  const directory = await mkdtemp(join(tmpdir(), "bocal-mcp-image-source-"));
  scratchDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    scratchDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

test("real MCP tests use a verified installed cache without a build artifact", async () => {
  const directory = await scratch();
  const cache = join(directory, "cache");
  await mkdir(cache);
  await writeFile(join(cache, asset.file), imageBytes);

  assert.deepEqual(await readPinnedImageSource(asset, [join(directory, "build"), cache]), imageBytes);
});

test("real MCP tests reject a corrupt candidate instead of selecting another image", async () => {
  const directory = await scratch();
  const build = join(directory, "build");
  const cache = join(directory, "cache");
  const corruptBytes = Buffer.from(imageBytes);
  corruptBytes[0] ^= 1;
  await mkdir(build);
  await mkdir(cache);
  await writeFile(join(build, asset.file), corruptBytes);
  await writeFile(join(cache, asset.file), imageBytes);

  await assert.rejects(readPinnedImageSource(asset, [build, cache]), /digest/);
});

test("real MCP tests report an actionable error when no pinned image exists", async () => {
  const directory = await scratch();

  await assert.rejects(
    readPinnedImageSource(asset, [join(directory, "build")]),
    /No local source is available/,
  );
});
