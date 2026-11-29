import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeUnkernelImageDigest, UNKERNEL_IMAGE_ID } from "./unkernel-image-identity.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI_MANIFEST_PATH = resolve(
  ROOT,
  "packages/cli/resources/bocal-unkernel-aarch64-v1/manifest.json",
);
const REPOSITORY_MANIFEST_PATH = resolve(ROOT, "images/unkernel-aarch64-v1/manifest.json");
const TRUSTED_SOURCE_PATH = resolve(ROOT, "packages/cli/src/trusted-manifest.ts");
const RUNTIME_TRUSTED_SOURCE_PATH = resolve(ROOT, "packages/runtime-unkernel/src/assets.ts");

export async function checkPinnedImageManifest() {
  const [cliBytes, repositoryBytes, trustedSource, runtimeTrustedSource] = await Promise.all([
    readFile(CLI_MANIFEST_PATH),
    readFile(REPOSITORY_MANIFEST_PATH),
    readFile(TRUSTED_SOURCE_PATH, "utf8"),
    readFile(RUNTIME_TRUSTED_SOURCE_PATH, "utf8"),
  ]);
  const manifestSha256 = createHash("sha256").update(cliBytes).digest("hex");
  const pinnedDigests = [
    ...trustedSource.matchAll(/PINNED_IMAGE_MANIFEST_SHA256\s*=\s*"([a-f0-9]{64})"/g),
  ];
  const imageIds = [...trustedSource.matchAll(/IMAGE_ID\s*=\s*"([^"]+)"/g)];
  const runtimePinnedDigests = [
    ...runtimeTrustedSource.matchAll(/TRUSTED_IMAGE_MANIFEST_SHA256\s*=\s*"([a-f0-9]{64})"/g),
  ];
  let manifest;
  try {
    manifest = JSON.parse(cliBytes.toString("utf8"));
  } catch {
    throw new Error("The CLI image manifest is not valid JSON.");
  }

  const expectedImageDigest = await computeUnkernelImageDigest();
  if (
    pinnedDigests.length !== 1 ||
    manifestSha256 !== pinnedDigests[0]?.[1] ||
    imageIds.length !== 1 ||
    imageIds[0]?.[1] !== UNKERNEL_IMAGE_ID ||
    runtimePinnedDigests.length !== 1 ||
    manifestSha256 !== runtimePinnedDigests[0]?.[1] ||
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
