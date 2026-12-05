import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { type Agent, get as httpsGet } from "node:https";
import { basename, join, resolve } from "node:path";
import type { UnkernelImageManifest } from "@bocal/protocol";
import { loadVerifiedImage } from "@bocal/runtime-unkernel";
import { ensurePrivateDirectory } from "./config.js";
import {
  IMAGE_ID,
  PINNED_IMAGE_MANIFEST,
  PINNED_IMAGE_MANIFEST_BYTES,
  PINNED_IMAGE_MANIFEST_PATH,
  PINNED_IMAGE_MANIFEST_SHA256,
} from "./trusted-manifest.js";

const MAX_CONFIGURED_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_CONFIGURED_TOTAL_BYTES = 128 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
type ImageAsset = Pick<UnkernelImageManifest["rootfs"], "file" | "size_bytes" | "sha256">;

export interface ImageSummary {
  id: string;
  arch: string;
  runtime: string;
  status: "missing" | "invalid" | "verified";
}

export interface VerifiedImageRecord {
  verified: true;
  id: string;
  arch: string;
  runtime: string;
  imageDigest: string;
  manifestSha256: string;
  directory: string;
  assets: Array<{ file: string; sizeBytes: number; sha256: string }>;
}

interface ImageCommandOptions {
  imageId: string;
  dataDirectory: string;
  /** M5 third-party verification context; required for non-official ids. */
  thirdParty?: {
    trustKeys: ReadonlyArray<import("./third-party-images.js").ImageTrustKeyInput>;
    digestPins: ReadonlyMap<string, string>;
  };
}

export function validateAssetFilename(file: string) {
  if (
    file.length < 1 ||
    file.length > 128 ||
    file === "." ||
    file === ".." ||
    basename(file) !== file ||
    file.includes("/") ||
    file.includes("\\") ||
    file.includes("\0") ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(file)
  ) {
    throw new Error("Pinned image manifest contains an unsafe asset filename.");
  }
  return file;
}

function imageDirectoryFor(dataDirectory: string, imageId: string) {
  if (imageId !== IMAGE_ID) throw new Error("The requested image is not allowlisted.");
  return join(resolve(dataDirectory), "images", imageId);
}

function manifestAssets(manifest: UnkernelImageManifest): ImageAsset[] {
  const files = [manifest.rootfs];
  const names = new Set<string>();
  let totalBytes = 0;
  for (const asset of files) {
    validateAssetFilename(asset.file);
    if (
      names.has(asset.file) ||
      !Number.isSafeInteger(asset.size_bytes) ||
      asset.size_bytes < 1 ||
      asset.size_bytes > MAX_CONFIGURED_ASSET_BYTES ||
      !/^[a-f0-9]{64}$/.test(asset.sha256)
    ) {
      throw new Error("Pinned image manifest contains an invalid asset declaration.");
    }
    names.add(asset.file);
    totalBytes += asset.size_bytes;
  }
  if (totalBytes > MAX_CONFIGURED_TOTAL_BYTES) {
    throw new Error("Pinned image manifest exceeds the local image size limit.");
  }
  return files;
}

function isMissing(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export class InvalidCachedImageError extends Error {
  constructor(readonly directory: string) {
    super("An existing cache image is invalid; refusing to overwrite it.");
    this.name = "InvalidCachedImageError";
  }
}

/** Moves a verified-private but invalid cache aside so a fresh fetch can install. */
async function quarantineInvalidImage(directory: string): Promise<string> {
  const info = await lstat(directory);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    (currentUid !== undefined && info.uid !== currentUid)
  ) {
    throw new Error(
      "The invalid image cache is not a private directory; operator action is required.",
    );
  }
  const quarantined = `${directory}.invalid-${randomBytes(8).toString("hex")}`;
  await rename(directory, quarantined);
  return quarantined;
}

async function verifiedExistingImage(imageId: string, directory: string) {
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("The existing image cache path is not a real directory.");
    }
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new Error("An existing cache image is invalid; refusing to overwrite it.");
  }

  try {
    return await verifyImageDirectory(imageId, directory);
  } catch {
    throw new InvalidCachedImageError(directory);
  }
}

async function assertPrivateDirectory(directory: string) {
  const info = await lstat(directory);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    info.nlink < 1 ||
    (currentUid !== undefined && info.uid !== currentUid)
  ) {
    throw new Error("The cached image directory is not private and owner-controlled.");
  }
}

async function assertPrivateFiles(directory: string, assets: readonly ImageAsset[]) {
  for (const asset of assets) {
    const info = await lstat(join(directory, asset.file));
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size !== asset.size_bytes ||
      (info.mode & 0o077) !== 0 ||
      (currentUid !== undefined && info.uid !== currentUid)
    ) {
      throw new Error("A cached image asset is not one private regular file.");
    }
  }
}

async function verifyImageDirectory(
  imageId: string,
  directory: string,
): Promise<VerifiedImageRecord> {
  if (imageId !== IMAGE_ID) throw new Error("The requested image is not allowlisted.");
  const assets = manifestAssets(PINNED_IMAGE_MANIFEST);
  await assertPrivateDirectory(directory);
  await assertPrivateFiles(directory, [
    ...assets,
    {
      file: "manifest.json",
      size_bytes: PINNED_IMAGE_MANIFEST_BYTES.byteLength,
      sha256: PINNED_IMAGE_MANIFEST_SHA256,
    },
  ]);
  const verified = await loadVerifiedImage(
    directory,
    PINNED_IMAGE_MANIFEST_SHA256,
    PINNED_IMAGE_MANIFEST_PATH,
  );
  return {
    verified: true,
    id: verified.manifest.id,
    arch: verified.manifest.arch ?? "aarch64",
    runtime: verified.manifest.runtime ?? "unkernel",
    imageDigest: verified.manifest.image_digest,
    manifestSha256: PINNED_IMAGE_MANIFEST_SHA256,
    directory,
    assets: assets.map((asset) => ({
      file: asset.file,
      sizeBytes: asset.size_bytes,
      sha256: asset.sha256,
    })),
  };
}

export async function verifyImage(options: ImageCommandOptions): Promise<VerifiedImageRecord> {
  if (options.imageId !== IMAGE_ID) {
    // Third-party images verify through the signed-image path (M5); the
    // caller supplies the trust keys and the digest pin when configured.
    return verifyThirdPartyImageExternal(options);
  }
  return verifyImageDirectory(
    options.imageId,
    imageDirectoryFor(options.dataDirectory, options.imageId),
  );
}

export async function listImages(options: {
  dataDirectory: string;
  thirdParty?: ImageCommandOptions["thirdParty"];
}): Promise<ImageSummary[]> {
  const official = await listOfficialImage(options);
  const extras = await listThirdPartySummaries(options.dataDirectory, options.thirdParty);
  return [...official, ...extras];
}

async function listOfficialImage(options: { dataDirectory: string }): Promise<ImageSummary[]> {
  const directory = imageDirectoryFor(options.dataDirectory, IMAGE_ID);
  try {
    await verifyImageDirectory(IMAGE_ID, directory);
    return [
      {
        id: IMAGE_ID,
        arch: PINNED_IMAGE_MANIFEST.arch,
        runtime: PINNED_IMAGE_MANIFEST.runtime,
        status: "verified",
      },
    ];
  } catch (error) {
    if (isMissing(error)) {
      return [
        {
          id: IMAGE_ID,
          arch: PINNED_IMAGE_MANIFEST.arch,
          runtime: PINNED_IMAGE_MANIFEST.runtime,
          status: "missing",
        },
      ];
    }
    try {
      await lstat(directory);
      return [
        {
          id: IMAGE_ID,
          arch: PINNED_IMAGE_MANIFEST.arch,
          runtime: PINNED_IMAGE_MANIFEST.runtime,
          status: "invalid",
        },
      ];
    } catch (statError) {
      if (isMissing(statError)) {
        return [
          {
            id: IMAGE_ID,
            arch: PINNED_IMAGE_MANIFEST.arch,
            runtime: PINNED_IMAGE_MANIFEST.runtime,
            status: "missing",
          },
        ];
      }
      return [
        {
          id: IMAGE_ID,
          arch: PINNED_IMAGE_MANIFEST.arch,
          runtime: PINNED_IMAGE_MANIFEST.runtime,
          status: "invalid",
        },
      ];
    }
  }
}

function validateSource(source: string, allowedOrigins: readonly string[]) {
  let sourceUrl: URL;
  try {
    sourceUrl = new URL(source);
  } catch {
    throw new Error("The operator image source URL is invalid.");
  }
  if (
    sourceUrl.protocol !== "https:" ||
    sourceUrl.username !== "" ||
    sourceUrl.password !== "" ||
    sourceUrl.search !== "" ||
    sourceUrl.hash !== "" ||
    !sourceUrl.pathname.endsWith("/")
  ) {
    throw new Error(
      "Image sources must be HTTPS directory URLs without credentials, queries, or fragments.",
    );
  }
  if (!allowedOrigins.includes(sourceUrl.origin)) {
    throw new Error("The image source origin is not in the operator allowlist.");
  }
  return sourceUrl;
}

function isOfficialImageSource(source: URL) {
  return (
    source.origin === "https://github.com" &&
    source.pathname === `/benoitpetit/bocal/releases/download/${IMAGE_ID}/`
  );
}

function isTrustedGithubAssetRedirect(source: URL, location: string) {
  if (!isOfficialImageSource(source)) return false;
  try {
    const target = new URL(location, source);
    return (
      target.protocol === "https:" &&
      target.origin === "https://release-assets.githubusercontent.com" &&
      target.username === "" &&
      target.password === ""
    );
  } catch {
    return false;
  }
}

function request(url: URL, agent?: Agent): Promise<IncomingMessage> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpsGet(
      url,
      {
        agent,
        rejectUnauthorized: true,
        headers: { accept: "application/octet-stream", "accept-encoding": "identity" },
      },
      (response) => resolvePromise(response),
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("Image download timed out.")));
    req.once("error", rejectPromise);
  });
}

async function writeAll(handle: Awaited<ReturnType<typeof open>>, chunk: Buffer) {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset, null);
    if (bytesWritten < 1) throw new Error("The image cache file write did not make progress.");
    offset += bytesWritten;
  }
}

async function downloadAsset(sourceBase: URL, directory: string, asset: ImageAsset, agent?: Agent) {
  const file = validateAssetFilename(asset.file);
  const url = new URL(encodeURIComponent(file), sourceBase);
  if (url.origin !== sourceBase.origin || url.protocol !== "https:") {
    throw new Error("Pinned image asset URL escaped its configured HTTPS origin.");
  }

  let response = await request(url, agent);
  if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
    const location = response.headers.location;
    if (!location || !isTrustedGithubAssetRedirect(sourceBase, location)) {
      response.destroy();
      throw new Error("Image source redirects are not followed.");
    }
    response.resume();
    response = await request(new URL(location, url), agent);
    if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
      response.destroy();
      throw new Error("The GitHub image asset returned a second redirect.");
    }
  }
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error("Image source returned an unsuccessful HTTP status.");
  }
  const encoding = response.headers["content-encoding"];
  if (encoding && encoding.toLowerCase() !== "identity") {
    response.destroy();
    throw new Error("Compressed image responses are not accepted.");
  }
  const contentLength = response.headers["content-length"];
  if (contentLength !== undefined && Number(contentLength) !== asset.size_bytes) {
    response.destroy();
    throw new Error("Image source size does not match the pinned manifest.");
  }
  if (typeof constants.O_NOFOLLOW !== "number") {
    response.destroy();
    throw new Error("This host cannot create cache files without following links.");
  }

  const path = join(directory, file);
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  const digest = createHash("sha256");
  let received = 0;
  try {
    for await (const value of response) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      received += chunk.byteLength;
      if (received > asset.size_bytes || received > MAX_CONFIGURED_ASSET_BYTES) {
        response.destroy();
        throw new Error("Image download exceeded its pinned size limit.");
      }
      digest.update(chunk);
      await writeAll(handle, chunk);
    }
    if (received !== asset.size_bytes || digest.digest("hex") !== asset.sha256) {
      throw new Error("Downloaded image asset failed its pinned size or SHA-256 check.");
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string) {
  if (typeof constants.O_DIRECTORY !== "number" || typeof constants.O_NOFOLLOW !== "number") {
    throw new Error("This host cannot safely synchronize private Bocal directories.");
  }
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function fetchImage(options: {
  imageId: string;
  dataDirectory: string;
  imageSources: Readonly<Record<string, string>>;
  allowedOrigins: readonly string[];
  requestAgent?: Agent;
}): Promise<VerifiedImageRecord> {
  if (
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_DIRECTORY !== "number" ||
    typeof constants.O_NONBLOCK !== "number"
  ) {
    throw new Error(
      "This host cannot safely create private image cache files without following links.",
    );
  }
  if (options.imageId !== IMAGE_ID) throw new Error("The requested image is not allowlisted.");
  const source = options.imageSources[options.imageId];
  if (!source) throw new Error("No explicit operator image source is configured for this image.");
  const sourceBase = validateSource(source, options.allowedOrigins);
  const imageFiles = manifestAssets(PINNED_IMAGE_MANIFEST);
  const dataDirectory = await ensurePrivateDirectory(resolve(options.dataDirectory));
  const imagesDirectory = await ensurePrivateDirectory(join(dataDirectory, "images"));
  const destination = imageDirectoryFor(dataDirectory, options.imageId);

  const quarantinedDirectories: string[] = [];
  const existingOrQuarantined = async () => {
    try {
      return await verifiedExistingImage(options.imageId, destination);
    } catch (error) {
      if (!(error instanceof InvalidCachedImageError)) throw error;
      quarantinedDirectories.push(await quarantineInvalidImage(error.directory));
      return undefined;
    }
  };
  const existing = await existingOrQuarantined();
  if (existing) return existing;

  const lockPath = join(imagesDirectory, `.${options.imageId}.fetch.lock`);
  let lockHandle: Awaited<ReturnType<typeof open>>;
  try {
    lockHandle = await open(
      lockPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch {
    throw new Error(
      "Another image fetch is active, or an earlier fetch left a lock that needs operator review.",
    );
  }

  try {
    const installedWhileLocking = await existingOrQuarantined();
    if (installedWhileLocking) return installedWhileLocking;
    const temporaryDirectory = join(imagesDirectory, `.bocal-${randomBytes(12).toString("hex")}`);
    await mkdir(temporaryDirectory, { mode: 0o700 });
    try {
      await ensurePrivateDirectory(temporaryDirectory);
      for (const asset of imageFiles) {
        await downloadAsset(sourceBase, temporaryDirectory, asset, options.requestAgent);
      }
      const manifestHandle = await open(
        join(temporaryDirectory, "manifest.json"),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await manifestHandle.writeFile(PINNED_IMAGE_MANIFEST_BYTES);
        await manifestHandle.sync();
      } finally {
        await manifestHandle.close();
      }
      await syncDirectory(temporaryDirectory);
      await verifyImageDirectory(options.imageId, temporaryDirectory);

      try {
        await lstat(destination);
        throw new Error("The image cache changed while the download was in progress.");
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      await rename(temporaryDirectory, destination);
      for (const backup of quarantinedDirectories) {
        await rm(backup, { recursive: true, force: true });
      }
      await syncDirectory(imagesDirectory);
      return await verifyImageDirectory(options.imageId, destination);
    } catch (error) {
      await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    await lockHandle.close();
    await rm(lockPath, { force: true });
  }
}

export const imageCachePath = imageDirectoryFor;
export { isTrustedGithubAssetRedirect };

import { readdirSync } from "node:fs";
import { verifyThirdPartyImage } from "./third-party-images.js";

async function verifyThirdPartyImageExternal(
  options: ImageCommandOptions,
): Promise<VerifiedImageRecord> {
  if (options.thirdParty === undefined) {
    throw new Error("The requested image is not allowlisted.");
  }
  const digestPin = options.thirdParty.digestPins.get(options.imageId);
  return verifyThirdPartyImage({
    imageId: options.imageId,
    dataDirectory: options.dataDirectory,
    trustKeys: options.thirdParty.trustKeys,
    ...(digestPin !== undefined ? { digestPin } : {}),
  });
}

async function listThirdPartySummaries(
  dataDirectory: string,
  thirdParty: ImageCommandOptions["thirdParty"],
): Promise<ImageSummary[]> {
  const imagesRoot = join(resolve(dataDirectory), "images");
  let entries: string[];
  try {
    entries = readdirSync(imagesRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          entry.name !== IMAGE_ID &&
          !entry.name.startsWith(`${IMAGE_ID}.invalid-`),
      )
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const summaries: ImageSummary[] = [];
  for (const name of entries) {
    try {
      const digestPin = thirdParty?.digestPins.get(name);
      await verifyThirdPartyImage({
        imageId: name,
        dataDirectory,
        trustKeys: thirdParty?.trustKeys ?? [],
        ...(digestPin !== undefined ? { digestPin } : {}),
      });
      summaries.push({ id: name, arch: "aarch64", runtime: "unkernel", status: "verified" });
    } catch {
      summaries.push({ id: name, arch: "aarch64", runtime: "unkernel", status: "invalid" });
    }
  }
  return summaries;
}
