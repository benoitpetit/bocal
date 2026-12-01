import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BOCAL_IMAGE_ID, IMAGE_MANIFEST_SHA256 } from "../packages/protocol/dist/index.js";
import { computeUnkernelImageDigest, UNKERNEL_IMAGE_ID } from "./unkernel-image-identity.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI_MANIFEST_PATH = resolve(
  ROOT,
  "packages/cli/resources/bocal-unkernel-aarch64-v1/manifest.json",
);
const REPOSITORY_MANIFEST_PATH = resolve(ROOT, "images/unkernel-aarch64-v1/manifest.json");

export async function checkPinnedImageManifest() {
  const [cliBytes, repositoryBytes] = await Promise.all([
    readFile(CLI_MANIFEST_PATH),
    readFile(REPOSITORY_MANIFEST_PATH),
  ]);
  const manifestSha256 = createHash("sha256").update(cliBytes).digest("hex");
  let manifest;
  try {
    manifest = JSON.parse(cliBytes.toString("utf8"));
  } catch {
    throw new Error("The CLI image manifest is not valid JSON.");
  }

  const expectedImageDigest = await computeUnkernelImageDigest();
  if (
    IMAGE_MANIFEST_SHA256 !== manifestSha256 ||
    BOCAL_IMAGE_ID !== UNKERNEL_IMAGE_ID ||
    !cliBytes.equals(repositoryBytes) ||
    manifest?.id !== UNKERNEL_IMAGE_ID ||
    manifest?.image_digest !== expectedImageDigest ||
    manifest?.arch !== "aarch64" ||
    manifest?.runtime !== "unkernel" ||
    manifest?.guest_protocol !== "GSP/0.2" ||
    manifest?.rootfs?.file !== "bocal.erofs"
  ) {
    throw new Error("The CLI trust root does not match the pinned Unkernel image manifest.");
  }
  return {
    id: manifest.id,
    arch: manifest.arch,
    runtime: manifest.runtime,
    matchesRepositoryManifest: true,
    runtimeTrustRootMatches: true,
    sha256: manifestSha256,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const result = await checkPinnedImageManifest();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write("Pinned image manifest check failed.\n");
    process.exitCode = 1;
  }
}
