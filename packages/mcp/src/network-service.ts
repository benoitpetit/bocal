import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { CoreError } from "@bocal/core";

const MAX_RESPONSE_BYTES = 1_048_576;

export function isPrivateAddress(address: string): boolean {
  if (address.startsWith("::ffff:")) return isPrivateAddress(address.slice(7));
  if (
    address === "::1" ||
    address === "::" ||
    address.startsWith("fc") ||
    address.startsWith("fd") ||
    /^fe[89ab]/i.test(address)
  ) {
    return true;
  }
  if (isIP(address) !== 4) return false;
  const [a = 0, b = 0] = address.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && b >= 18 && b <= 19) ||
    (a === 192 && b === 0 && address.split(".")[2] === "0") ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a >= 224 && a <= 255)
  );
}

export function validateNetworkTarget(rawUrl: string, allowlist: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new CoreError("INVALID_ARGUMENT", "Network URL is invalid.");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new CoreError("PATH_DENIED", "Only credential-free HTTPS URLs are allowed.");
  }
  if (!allowlist.includes(url.origin)) {
    throw new CoreError("PERMISSION_DENIED", "Network origin is not allowlisted.");
  }
  return url;
}

export interface NetworkService {
  request(
    url: string,
    method: "GET" | "HEAD",
    timeoutMs: number,
  ): Promise<{ status: number; content_type: string; body_b64: string }>;
}

export function createNetworkService(
  allowlist: readonly string[],
  maxRequests = Number.POSITIVE_INFINITY,
): NetworkService {
  let remaining = maxRequests;
  return {
    async request(rawUrl, method, timeoutMs) {
      if (remaining < 1) {
        throw new CoreError("QUOTA_EXCEEDED", "Network request budget is exhausted.");
      }
      remaining -= 1;
      const url = validateNetworkTarget(rawUrl, allowlist);
      const addresses = await lookup(url.hostname, { all: true, verbatim: true });
      if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
        throw new CoreError("PATH_DENIED", "Network target resolves to a disallowed address.");
      }
      return await new Promise((resolve, reject) => {
        const request = httpsRequest(
          url,
          {
            method,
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
            headers: { accept: "*/*" },
          },
          (response) => {
            if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
              response.resume();
              reject(new CoreError("PATH_DENIED", "Redirects are not allowed."));
              return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            response.on("data", (chunk: Buffer) => {
              total += chunk.byteLength;
              if (total > MAX_RESPONSE_BYTES) {
                response.destroy();
                reject(new CoreError("OUTPUT_TOO_LARGE", "Network response exceeds the limit."));
                return;
              }
              chunks.push(chunk);
            });
            response.on("end", () =>
              resolve({
                status: response.statusCode ?? 502,
                content_type: String(
                  response.headers["content-type"] ?? "application/octet-stream",
                ).slice(0, 256),
                body_b64: Buffer.concat(chunks, total).toString("base64"),
              }),
            );
          },
        );
        request.on("timeout", () => {
          request.destroy();
          reject(new CoreError("TIMEOUT", "Network request timed out."));
        });
        request.on("error", (error) =>
          reject(new CoreError("RUNTIME_UNAVAILABLE", `Network request failed: ${error.message}`)),
        );
        request.end();
      });
    },
  };
}
