import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { gunzipSync } from "node:zlib";
import {
  CoreError,
  type FileService,
  type IdempotencyStore,
  type SandboxManager,
} from "@bocal/core";
import type { FileMutationService } from "./file-mutations.js";
import { isPrivateAddress } from "./network-service.js";

const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 256;
const APPEND_CHUNK_BYTES = 20_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/;

const SAFE_VERSION = SAFE_NAME;

export interface PackagePin {
  name: string;
  version: string;
  sha256: string;
}

export interface ExtractedPackageFile {
  path: string;
  data: Buffer;
  mode: number;
}

function safeArchivePath(raw: string): string {
  const name = raw.replace(/\0.*$/, "");
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
    throw new CoreError("PATH_DENIED", "Package entry has an unsafe path.");
  }
  const normalized = name.replace(/\/$/, "").replace(/^\.\//, "");
  const parts = normalized.split("/");
  if (parts.some((part) => part === ".." || part === "." || part === "")) {
    throw new CoreError("PATH_DENIED", "Package entry escapes its extraction root.");
  }
  if (parts.includes(".bocal-control")) {
    throw new CoreError("PATH_DENIED", "Package entry targets Bocal control state.");
  }
  return parts.join("/");
}

function parseOctal(field: Buffer, label: string): number {
  const text = field.toString("ascii").replace(/\0.*$/, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new CoreError("INVALID_ARGUMENT", `Malformed ${label} in package archive.`);
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) {
    throw new CoreError("INVALID_ARGUMENT", `Oversized ${label} in package archive.`);
  }
  return value;
}

function verifyChecksum(header: Buffer): void {
  const stored = parseOctal(header.subarray(148, 156), "checksum");
  let withSpaces = 0;
  let withStored = 0;
  for (let index = 0; index < 512; index += 1) {
    const raw = header[index] ?? 0;
    const byte = index >= 148 && index < 156 ? 32 : raw;
    withSpaces += byte;
    withStored += index >= 148 && index < 156 ? raw : byte;
  }
  if (stored !== withSpaces && stored !== withStored) {
    throw new CoreError("INVALID_ARGUMENT", "Package archive header checksum is invalid.");
  }
}

/** Extracts a verified Alpine APK into safe, workspace-relative regular files. */
export function extractApk(archive: Buffer): ExtractedPackageFile[] {
  if (archive.byteLength > MAX_ARCHIVE_BYTES) {
    throw new CoreError("QUOTA_EXCEEDED", "Package archive exceeds the size limit.");
  }
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_EXTRACTED_BYTES });
  } catch {
    throw new CoreError("INVALID_ARGUMENT", "Package archive is not a bounded gzip stream.");
  }

  const files: ExtractedPackageFile[] = [];
  let total = 0;
  let offset = 0;
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    verifyChecksum(header);
    const prefix = header.subarray(345, 500).toString("ascii").replace(/\0.*$/, "");
    const name = header.subarray(0, 100).toString("ascii").replace(/\0.*$/, "");
    const path = safeArchivePath(prefix ? `${prefix}/${name}` : name);
    const size = parseOctal(header.subarray(124, 136), "size");
    const mode = parseOctal(header.subarray(100, 108), "mode");
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.byteLength) {
      throw new CoreError("INVALID_ARGUMENT", "Truncated package archive entry.");
    }

    if (type === "x" || type === "g") {
      // Extended headers carry metadata only; the following entry has the
      // real path, which is validated on its own.
      offset = dataEnd + ((512 - (size % 512)) % 512);
      continue;
    }
    if (type !== "0" && type !== "\0" && type !== "5") {
      throw new CoreError(
        "PATH_DENIED",
        "Package contains links, devices, or other special entries.",
      );
    }
    if (type === "5") {
      offset = dataEnd + ((512 - (size % 512)) % 512);
      continue;
    }
    if ((mode & 0o7000) !== 0) {
      throw new CoreError("PATH_DENIED", "Package contains a setuid or setgid file.");
    }
    if (size > MAX_FILE_BYTES || total + size > MAX_EXTRACTED_BYTES || files.length >= MAX_FILES) {
      throw new CoreError("QUOTA_EXCEEDED", "Package extraction exceeds its file or size budget.");
    }
    files.push({ path, data: Buffer.from(tar.subarray(dataStart, dataEnd)), mode });
    total += size;
    offset = dataEnd + ((512 - (size % 512)) % 512);
  }
  return files;
}

function resolvePackageUrl(sources: readonly string[], pin: PackagePin): string {
  const filename = `${pin.name}-${pin.version}.apk`;
  for (const source of sources) {
    try {
      const base = new URL(source);
      const url = new URL(encodeURIComponent(filename), base);
      if (base.protocol !== "https:" || base.username || base.password) continue;
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) continue;
      return url.toString();
    } catch {
      // Try the next allowlisted source.
    }
  }
  throw new CoreError("PERMISSION_DENIED", "No allowlisted package source can serve this pin.");
}

/** HTTPS-only loader with the same SSRF guards as the host network service. */
export async function downloadPackage(
  rawUrl: string,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
): Promise<Buffer> {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new CoreError("PATH_DENIED", "Only credential-free HTTPS package URLs are allowed.");
  }
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new CoreError("PATH_DENIED", "Package source resolves to a disallowed address.");
  }
  return await new Promise<Buffer>((resolve, reject) => {
    const request = httpsRequest(
      url,
      {
        method: "GET",
        timeout: timeoutMs,
        lookup: (_hostname, options, callback) => {
          const opts = options as { all?: boolean; family?: number };
          const first = addresses[0];
          if (!first) {
            (callback as (error: Error | null, address: string, family: number) => void)(
              new Error("No resolved address"),
              "",
              4,
            );
            return;
          }
          const chosen = addresses.find((entry) => entry.family === opts.family) ?? first;
          if (opts.all) {
            (
              callback as (
                error: Error | null,
                entries: Array<{ address: string; family: number }>,
              ) => void
            )(null, [chosen]);
          } else {
            (callback as (error: Error | null, address: string, family: number) => void)(
              null,
              chosen.address,
              chosen.family,
            );
          }
        },
        headers: { accept: "application/vnd.alpine.apk" },
      },
      (response) => {
        if (response.statusCode && (response.statusCode < 200 || response.statusCode >= 300)) {
          response.resume();
          reject(
            new CoreError(
              "RUNTIME_UNAVAILABLE",
              `Package download failed: ${response.statusCode}.`,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_ARCHIVE_BYTES) {
            response.destroy();
            reject(new CoreError("QUOTA_EXCEEDED", "Package archive exceeds the size limit."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve(Buffer.concat(chunks, total)));
      },
    );
    request.on("timeout", () => {
      request.destroy();
      reject(new CoreError("TIMEOUT", "Package download timed out."));
    });
    request.on("error", (error) =>
      reject(new CoreError("RUNTIME_UNAVAILABLE", `Package download failed: ${error.message}`)),
    );
    request.end();
  });
}

export interface PackageServiceOptions {
  enabled: boolean;
  sources: readonly string[];
  pins: readonly PackagePin[];
  files: FileService;
  mutations: FileMutationService;
  sandboxes: SandboxManager;
  idempotencyStore?: IdempotencyStore;
  download?: (url: string, timeoutMs: number) => Promise<Buffer>;
}

export interface PackageService {
  install(
    ownerId: string,
    sandboxId: string,
    name: string,
    version?: string,
    requestId?: string,
  ): Promise<{ sandbox_id: string; name: string; version: string; files: string[]; bin?: string }>;
}

export function createPackageService(options: PackageServiceOptions): PackageService {
  const download = options.download ?? downloadPackage;

  async function installUncached(
    ownerId: string,
    sandboxId: string,
    name: string,
    version?: string,
  ) {
    let staging: string | undefined;
    try {
      if (!options.enabled) {
        throw new CoreError(
          "UNSUPPORTED_CAPABILITY",
          "Package installation requires the package.install capability.",
        );
      }
      const status = await options.sandboxes.status(ownerId, sandboxId);
      options.sandboxes.assertReady(ownerId, sandboxId);
      if (!SAFE_NAME.test(name) || (version !== undefined && !SAFE_VERSION.test(version))) {
        throw new CoreError("INVALID_ARGUMENT", "Package name or version is invalid.");
      }
      const pin = options.pins.find(
        (candidate) =>
          candidate.name === name && (version === undefined || candidate.version === version),
      );
      if (!pin) {
        throw new CoreError("PERMISSION_DENIED", "Package is not in the operator pin set.");
      }
      const url = resolvePackageUrl(options.sources, pin);
      const archive = await download(url, DOWNLOAD_TIMEOUT_MS);
      const digest = createHash("sha256").update(archive).digest("hex");
      if (digest !== pin.sha256) {
        throw new CoreError("PERMISSION_DENIED", "Package digest does not match its pin.");
      }
      const entries = extractApk(archive);
      const maxFileBytes = Math.min(MAX_FILE_BYTES, status.sandbox.limits.max_file_bytes);
      let totalBytes = 0;
      for (const entry of entries) {
        if (entry.data.byteLength > maxFileBytes) {
          throw new CoreError("QUOTA_EXCEEDED", "Package file exceeds the sandbox file limit.");
        }
        totalBytes += entry.data.byteLength;
      }
      if (totalBytes > status.sandbox.limits.workspace_bytes) {
        throw new CoreError("QUOTA_EXCEEDED", "Package exceeds the workspace limit.");
      }

      staging = `/workspace/.pkgs/.stage-${randomUUID()}`;
      const finalRoot = `/workspace/.pkgs/${name}`;
      const directories = new Set<string>([staging]);
      for (const entry of entries) {
        const slash = entry.path.lastIndexOf("/");
        if (slash >= 0) directories.add(`${staging}/${entry.path.slice(0, slash)}`);
      }
      for (const directory of [...directories].sort()) {
        await options.mutations.mkdir(ownerId, { sandbox_id: sandboxId, path: directory });
      }
      for (const entry of entries) {
        const path = `${staging}/${entry.path}`;
        for (let offset = 0; offset < entry.data.byteLength; offset += APPEND_CHUNK_BYTES) {
          const chunk = entry.data.subarray(offset, offset + APPEND_CHUNK_BYTES);
          const data_b64 = chunk.toString("base64");
          if (offset === 0) {
            await options.files.write(ownerId, {
              sandbox_id: sandboxId,
              path,
              data_b64,
              overwrite: true,
            });
          } else {
            await options.mutations.append(ownerId, { sandbox_id: sandboxId, path, data_b64 });
          }
        }
        if ((entry.mode & 0o111) !== 0) {
          await options.mutations.chmod(ownerId, {
            sandbox_id: sandboxId,
            path,
            mode: entry.mode & 0o777,
          });
        }
      }
      await options.mutations.delete(ownerId, {
        sandbox_id: sandboxId,
        path: finalRoot,
        recursive: true,
      });
      await options.mutations.rename(ownerId, {
        sandbox_id: sandboxId,
        path: staging,
        new_path: finalRoot,
      });
      staging = undefined;

      const binEntry = entries.find(
        (entry) => entry.path.startsWith("usr/bin/") || entry.path.startsWith("bin/"),
      );
      return {
        sandbox_id: sandboxId,
        name,
        version: pin.version,
        files: entries.map((entry) => `${finalRoot}/${entry.path}`),
        ...(binEntry ? { bin: `${finalRoot}/${binEntry.path}` } : {}),
      };
    } catch (error) {
      if (staging !== undefined) {
        await options.mutations
          .delete(ownerId, { sandbox_id: sandboxId, path: staging, recursive: true })
          .catch(() => undefined);
      }
      if (error instanceof CoreError) throw error;
      throw new CoreError("INTERNAL", "Package installation failed.");
    }
  }

  return {
    async install(ownerId, sandboxId, name, version, requestId) {
      if (requestId === undefined) return await installUncached(ownerId, sandboxId, name, version);
      if (!options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      const input = { sandbox_id: sandboxId, name, version: version ?? null };
      return await options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_package_install", request_id: requestId },
        input,
        () => installUncached(ownerId, sandboxId, name, version),
      );
    },
  };
}
