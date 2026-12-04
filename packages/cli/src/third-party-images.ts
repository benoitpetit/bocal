import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CoreError } from "@bocal/core";
import {
  canonicalJson,
  type ThirdPartyImageManifest,
  ThirdPartyImageManifestSchema,
  verifySignedImageManifest,
} from "@bocal/protocol";
import { type VerifiedImageRecord, validateAssetFilename } from "./images.js";

export interface ThirdPartyProvenance {
  image_id: string;
  manifest_sha256: string;
  signer: string;
  source: string;
  fetched_at: string;
  limits_hints?: ThirdPartyImageManifest["limits_hints"];
}

export interface ImageTrustKeyInput {
  name: string;
  publicKeyDer: Uint8Array;
}

export function parseImageIdEntry(entry: string): { name: string; digestPin?: string } {
  const at = entry.indexOf("@");
  if (at < 0) return { name: entry };
  return { name: entry.slice(0, at), digestPin: entry.slice(at + 1) };
}

const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

function imageDirectory(dataDirectory: string, imageId: string): string {
  return join(resolve(dataDirectory), "images", imageId);
}

async function readRegularFile(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw new CoreError(
        "RUNTIME_UNAVAILABLE",
        "The image manifest must be one bounded private regular file.",
      );
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function fetchThirdPartyImage(options: {
  imageId: string;
  from: string;
  dataDirectory: string;
  trustKeys: ReadonlyArray<ImageTrustKeyInput>;
}): Promise<VerifiedImageRecord> {
  const sourceDirectory = resolve(options.from);
  const manifestBytes = await readRegularFile(
    join(sourceDirectory, "manifest.json"),
    MAX_MANIFEST_BYTES,
  );
  const verdict = verifySignedImageManifest(manifestBytes, options.trustKeys);
  if (!verdict.ok) {
    throw new CoreError(
      "PERMISSION_DENIED",
      `The image manifest is not signed by an operator trust key (${verdict.reason}).`,
    );
  }
  const manifest = ThirdPartyImageManifestSchema.parse(JSON.parse(manifestBytes.toString("utf8")));
  if (manifest.id !== options.imageId) {
    throw new CoreError(
      "INVALID_ARGUMENT",
      "The fetched manifest id does not match the requested image.",
    );
  }
  // A signed manifest still must not name an asset outside the image
  // directory: the signer is trusted for content, not for host paths.
  try {
    validateAssetFilename(manifest.rootfs.file);
  } catch (error) {
    throw new CoreError(
      "PATH_DENIED",
      error instanceof Error ? error.message : "The image asset filename is unsafe.",
    );
  }
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");

  const target = imageDirectory(options.dataDirectory, options.imageId);
  const staging = join(target, "..", `.bocal-${options.imageId}-${Date.now().toString(16)}`);
  await mkdir(target, { recursive: true, mode: 0o700 });
  await mkdir(staging, { mode: 0o700 });
  try {
    const rootfsSource = join(sourceDirectory, manifest.rootfs.file);
    const info = await lstat(rootfsSource);
    if (!info.isFile() || info.size > MAX_ASSET_BYTES || info.size > MAX_TOTAL_BYTES) {
      throw new CoreError(
        "QUOTA_EXCEEDED",
        "The image rootfs exceeds the configured asset budget.",
      );
    }
    const handle = await open(rootfsSource, constants.O_RDONLY | constants.O_NOFOLLOW);
    const digest = createHash("sha256");
    try {
      const bytes = await handle.readFile();
      digest.update(bytes);
      if (
        bytes.length !== manifest.rootfs.size_bytes ||
        digest.digest("hex") !== manifest.rootfs.sha256
      ) {
        throw new CoreError(
          "QUOTA_EXCEEDED",
          "The image rootfs failed its declared size or SHA-256 check.",
        );
      }
      const stagingFile = join(staging, manifest.rootfs.file);
      const out = await open(
        stagingFile,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        await out.writeFile(bytes);
      } finally {
        await out.close();
      }
    } finally {
      await handle.close();
    }
    const stagedManifest = join(staging, "manifest.json");
    const manifestOut = await open(
      stagedManifest,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      await manifestOut.writeFile(manifestBytes);
    } finally {
      await manifestOut.close();
    }
    const provenance: ThirdPartyProvenance = {
      image_id: options.imageId,
      manifest_sha256: manifestSha256,
      signer: verdict.signer,
      source: sourceDirectory,
      fetched_at: new Date().toISOString(),
      ...(manifest.limits_hints ? { limits_hints: manifest.limits_hints } : {}),
    };
    const provenanceOut = await open(
      join(staging, "provenance.json"),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      await provenanceOut.writeFile(Buffer.from(JSON.stringify(provenance, null, 1), "utf8"));
    } finally {
      await provenanceOut.close();
    }
    // Replace any previous installation atomically per file.
    await rename(stagedManifest, join(target, "manifest.json"));
    await rename(stagingFile0(staging, manifest.rootfs.file), join(target, manifest.rootfs.file));
    await rename(join(staging, "provenance.json"), join(target, "provenance.json"));
  } finally {
    await rmTemp(staging);
  }

  return {
    verified: true,
    id: options.imageId,
    arch: manifest.arch,
    runtime: manifest.runtime,
    imageDigest: manifest.rootfs.sha256,
    manifestSha256,
    directory: target,
    assets: [
      {
        file: manifest.rootfs.file,
        sizeBytes: manifest.rootfs.size_bytes,
        sha256: manifest.rootfs.sha256,
      },
    ],
  };
}

function stagingFile0(staging: string, file: string): string {
  return join(staging, file);
}

async function rmTemp(staging: string): Promise<void> {
  await (await import("node:fs/promises"))
    .rm(staging, { recursive: true, force: true })
    .catch(() => undefined);
}

export async function verifyThirdPartyImage(options: {
  imageId: string;
  dataDirectory: string;
  trustKeys: ReadonlyArray<ImageTrustKeyInput>;
  digestPin?: string;
}): Promise<VerifiedImageRecord> {
  const target = imageDirectory(options.dataDirectory, options.imageId);
  const manifestBytes = await readRegularFile(join(target, "manifest.json"), MAX_MANIFEST_BYTES);
  const verdict = verifySignedImageManifest(manifestBytes, options.trustKeys);
  if (!verdict.ok) {
    throw new CoreError(
      "RUNTIME_UNAVAILABLE",
      `The cached image manifest is not signed by an operator trust key (${verdict.reason}).`,
    );
  }
  const manifest = ThirdPartyImageManifestSchema.parse(JSON.parse(manifestBytes.toString("utf8")));
  validateAssetFilename(manifest.rootfs.file);
  if (manifest.id !== options.imageId) {
    throw new CoreError(
      "RUNTIME_UNAVAILABLE",
      "The cached image manifest id does not match the requested image.",
    );
  }
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  const provenanceBytes = await readRegularFile(
    join(target, "provenance.json"),
    MAX_MANIFEST_BYTES,
  );
  const provenance = JSON.parse(provenanceBytes.toString("utf8")) as ThirdPartyProvenance;
  if (
    provenance.manifest_sha256 !== manifestSha256 ||
    provenance.signer !== verdict.signer ||
    provenance.image_id !== options.imageId
  ) {
    throw new CoreError(
      "RUNTIME_UNAVAILABLE",
      "The cached image provenance does not match its manifest.",
    );
  }
  if (options.digestPin !== undefined && options.digestPin !== manifestSha256) {
    throw new CoreError(
      "RUNTIME_UNAVAILABLE",
      "The cached image digest does not match its allowed_images pin.",
    );
  }
  const rootfsPath = join(target, manifest.rootfs.file);
  const rootfs = await readRegularFile(rootfsPath, MAX_ASSET_BYTES);
  const digest = createHash("sha256").update(rootfs).digest("hex");
  if (rootfs.length !== manifest.rootfs.size_bytes || digest !== manifest.rootfs.sha256) {
    throw new CoreError(
      "RUNTIME_UNAVAILABLE",
      "The cached image rootfs failed its declared integrity check.",
    );
  }
  return {
    verified: true,
    id: options.imageId,
    arch: manifest.arch,
    runtime: manifest.runtime,
    imageDigest: manifest.rootfs.sha256,
    manifestSha256,
    directory: target,
    assets: [
      {
        file: manifest.rootfs.file,
        sizeBytes: manifest.rootfs.size_bytes,
        sha256: manifest.rootfs.sha256,
      },
    ],
  };
}

export { canonicalJson };

export interface ConfiguredTrustKey {
  name: string;
  public_key: string;
}

export function decodeTrustKeys(keys: ReadonlyArray<ConfiguredTrustKey>): ImageTrustKeyInput[] {
  return keys.map((entry) => ({
    name: entry.name,
    publicKeyDer: Buffer.from(entry.public_key, "base64"),
  }));
}

export const OFFICIAL_IMAGE_ID = "bocal-unkernel-aarch64-v1";
