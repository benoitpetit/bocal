import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CoreError } from "@bocal/core";
import {
  BOCAL_IMAGE_ID,
  IMAGE_MANIFEST_SHA256,
  UNKERNEL_RUNTIME_VERSION as PINNED_RUNTIME_VERSION,
  UnkernelImageManifestSchema,
} from "@bocal/protocol";

export const UNKERNEL_IMAGE_ID = BOCAL_IMAGE_ID;
export const UNKERNEL_RUNTIME_VERSION = PINNED_RUNTIME_VERSION;
export const UNKERNEL_SOURCE_COMMIT = "df6d726178d9f37b141a8f3af5f355cc36590f67";
export const TRUSTED_IMAGE_MANIFEST_SHA256 = IMAGE_MANIFEST_SHA256;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_ROOTFS_BYTES = 64 * 1024 * 1024;
const require = createRequire(import.meta.url);

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(moduleDirectory, "../../..");
export const DEFAULT_IMAGE_DIRECTORY = resolve(repositoryRoot, ".build/unkernel-image/distro");
export const TRUSTED_IMAGE_MANIFEST_PATH = resolve(
  repositoryRoot,
  "images/unkernel-aarch64-v1/manifest.json",
);

export interface VerifiedImage {
  manifest: ReturnType<typeof UnkernelImageManifestSchema.parse>;
  rootfsBytes: Buffer;
}

function unavailable(): CoreError {
  return new CoreError("RUNTIME_UNAVAILABLE", "The local Unkernel image could not be verified.");
}

async function readRegularFile(path: string, maxBytes: number, expectedBytes?: number) {
  if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_NONBLOCK !== "number") {
    throw new CoreError(
      "UNSUPPORTED_CAPABILITY",
      "This host cannot safely open runtime image assets without following links.",
    );
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      metadata.size < 1 ||
      metadata.size > maxBytes ||
      (expectedBytes !== undefined && metadata.size !== expectedBytes)
    ) {
      throw unavailable();
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength !== metadata.size) throw unavailable();
    return bytes;
  } catch (error) {
    if (error instanceof CoreError) throw error;
    throw unavailable();
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function safeFileName(name: string) {
  return (
    name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\")
  );
}

/** Production entry point: the trust root is always the compiled-in digest. */
export async function loadVerifiedImage(
  imageDirectory = DEFAULT_IMAGE_DIRECTORY,
  expectedManifestSha256: string = IMAGE_MANIFEST_SHA256,
  trustedManifestPath = TRUSTED_IMAGE_MANIFEST_PATH,
): Promise<VerifiedImage> {
  if (expectedManifestSha256 !== IMAGE_MANIFEST_SHA256) throw unavailable();
  return loadImageForTestsOnly(imageDirectory, expectedManifestSha256, trustedManifestPath);
}

/** Test-only escape hatch with an explicitly supplied self-consistent trust root. */
export async function loadImageForTestsOnly(
  imageDirectory = DEFAULT_IMAGE_DIRECTORY,
  expectedManifestSha256 = TRUSTED_IMAGE_MANIFEST_SHA256,
  trustedManifestPath = TRUSTED_IMAGE_MANIFEST_PATH,
): Promise<VerifiedImage> {
  const directory = resolve(imageDirectory);
  const manifestBytes = await readRegularFile(resolve(trustedManifestPath), MAX_MANIFEST_BYTES);
  if (
    expectedManifestSha256 !== undefined &&
    (!/^[a-f0-9]{64}$/.test(expectedManifestSha256) ||
      createHash("sha256").update(manifestBytes).digest("hex") !== expectedManifestSha256)
  ) {
    throw unavailable();
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw unavailable();
  }
  const parsed = UnkernelImageManifestSchema.safeParse(rawManifest);
  if (!parsed.success) throw unavailable();
  const manifest = parsed.data;

  let installedVersion: unknown;
  try {
    installedVersion = (require("unkernel/package.json") as { version?: unknown }).version;
  } catch {
    throw unavailable();
  }
  if (
    manifest.id !== UNKERNEL_IMAGE_ID ||
    manifest.runtime !== "unkernel" ||
    manifest.runtime_version !== UNKERNEL_RUNTIME_VERSION ||
    manifest.arch !== "aarch64" ||
    manifest.guest_protocol !== "GSP/0.2" ||
    manifest.source_commits.length !== 1 ||
    manifest.source_commits[0] !== UNKERNEL_SOURCE_COMMIT ||
    manifest.rootfs.file !== "bocal.erofs" ||
    !safeFileName(manifest.rootfs.file) ||
    installedVersion !== UNKERNEL_RUNTIME_VERSION
  ) {
    throw unavailable();
  }

  const rootfsBytes = await readRegularFile(
    join(directory, manifest.rootfs.file),
    MAX_ROOTFS_BYTES,
    manifest.rootfs.size_bytes,
  );
  const digest = createHash("sha256").update(rootfsBytes).digest("hex");
  if (digest !== manifest.rootfs.sha256) throw unavailable();
  return { manifest, rootfsBytes };
}
