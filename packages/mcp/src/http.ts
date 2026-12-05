import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { ToolCallBackend } from "./local-control.js";
import type { BocalServices } from "./services.js";
import { createBocalMcpServer, createServiceToolBackend } from "./tools.js";

const MAX_BODY_BYTES = 6 * 1_048_576;

export function validateHttpToken(header: string | undefined, token: string): boolean {
  if (!token || !header) return false;
  const [scheme, value, extra] = header.split(" ");
  if (scheme !== "Bearer" || value === undefined || extra !== undefined) return false;
  const expected = Buffer.from(token, "utf8");
  const actual = Buffer.from(value, "utf8");
  return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
}

function loopbackOrigins(port: number): Set<string> {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

export function validateHttpOrigin(
  origin: string | undefined,
  port: number,
  allowedOrigins: readonly string[],
): boolean {
  if (origin === undefined) return true;
  const loopback = loopbackOrigins(port);
  if (loopback.has(origin)) return true;
  return allowedOrigins.some((allowed) => loopback.has(allowed) && allowed === origin);
}

export function validateHost(header: string | undefined, port: number): boolean {
  if (!header) return false;
  const host = header.toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

async function readBody(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error("BODY_TOO_LARGE");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(`${JSON.stringify(body)}\n`, "utf8");
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": bytes.byteLength,
    "cache-control": "no-store",
  });
  response.end(bytes);
}

export interface ServeBocalHttpOptions {
  services?: BocalServices;
  backend?: ToolCallBackend;
  port?: number;
  token: string;
  allowedOrigins?: readonly string[];
  shutdown?: () => Promise<void>;
}

export async function serveBocalHttp(options: ServeBocalHttpOptions): Promise<void> {
  const toolBackend =
    options.backend ?? (options.services ? createServiceToolBackend(options.services) : undefined);
  if (!toolBackend) throw new TypeError("serveBocalHttp requires services or a tool backend.");
  if (!options.token) throw new TypeError("serveBocalHttp requires a bearer token.");

  const port = options.port ?? 3_000;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError("HTTP port must be between 1 and 65535.");
  }
  const allowedOrigins = options.allowedOrigins ?? [];
  const handler = createMcpHandler(() => createBocalMcpServer(toolBackend), {
    responseMode: "json",
    maxRequestBodySize: MAX_BODY_BYTES,
  });
  const shutdownServices = async () => {
    if (options.shutdown) await options.shutdown();
    else if (options.services) await options.services.shutdown();
  };

  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/healthz") {
        if (!validateHost(request.headers.host, port)) {
          writeJson(response, 403, { error: "host_denied" });
          return;
        }
        writeJson(response, 200, { status: "ok" });
        return;
      }
      if (!validateHost(request.headers.host, port)) {
        writeJson(response, 403, { error: "host_denied" });
        return;
      }
      if (!validateHttpToken(request.headers.authorization, options.token)) {
        writeJson(response, 401, { error: "unauthorized" });
        return;
      }
      if (!validateHttpOrigin(request.headers.origin, port, allowedOrigins)) {
        writeJson(response, 403, { error: "origin_denied" });
        return;
      }
      if (request.method !== "POST" || request.url !== "/mcp") {
        writeJson(response, 405, { error: "method_not_allowed" });
        return;
      }
      if (!request.headers["content-type"]?.includes("application/json")) {
        writeJson(response, 415, { error: "content_type_required" });
        return;
      }
      const body = await readBody(request);
      const webRequest = new Request(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization: `Bearer ${options.token}`,
        },
        body,
      });
      const result = await handler.fetch(webRequest);
      const bytes = Buffer.from(await result.arrayBuffer());
      response.writeHead(result.status, {
        "content-type": result.headers.get("content-type") ?? "application/json",
        "content-length": bytes.byteLength,
        "cache-control": "no-store",
      });
      response.end(bytes);
    } catch (error) {
      const status = error instanceof Error && error.message === "BODY_TOO_LARGE" ? 413 : 500;
      writeJson(response, status, { error: status === 413 ? "body_too_large" : "internal" });
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
  } catch (error) {
    await handler.close().catch(() => undefined);
    await shutdownServices().catch(() => undefined);
    throw error;
  }

  let stopPromise: Promise<void> | undefined;
  let finish: (() => void) | undefined;
  let stopError: unknown;
  const stopped = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const onSignal = () => void stop();
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      } catch (error) {
        stopError ??= error;
      }
      try {
        await handler.close();
      } catch (error) {
        stopError ??= error;
      }
      try {
        await shutdownServices();
      } catch (error) {
        stopError ??= error;
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        process.off("BOCAL_HTTP_STOP", onStop);
        finish?.();
      }
    })();
    return stopPromise;
  };
  function onStop() {
    void stop();
  }
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.once("BOCAL_HTTP_STOP", onStop);
  await stopped;
  if (stopError !== undefined) throw stopError;
}
