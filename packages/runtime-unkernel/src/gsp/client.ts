import { randomUUID } from "node:crypto";
import {
  type ErrorCode,
  type ErrorInfo,
  type GspV02Event,
  type GspV02Message,
  type GspV02Request,
  GspV02RequestSchema,
  type GspV02Response,
  parseGspV02MessageBytes,
  Sha256Schema,
  TerminationSchema,
  UuidSchema,
} from "@bocal/protocol";
import { z } from "zod";

const CONTROL_TIMEOUT_MS = 5_000;
const MAX_REQUEST_TIMEOUT_MS = 65_000;
export const MAX_GSP_EVENTS_PER_REQUEST = 4_096;
const MAX_PENDING_REQUESTS = 64;

const EmptyPayloadSchema = z.strictObject({});
const HelloPayloadSchema = z.strictObject({
  guest_protocol: z.literal("GSP/0.2"),
  host_challenge: UuidSchema,
  runtime: z.literal("unkernel"),
  guest_arch: z.literal("aarch64"),
  image_id: z.string().max(128),
  image_digest: Sha256Schema,
  capabilities: z.array(z.string().max(64)).max(16),
});
const ExecPayloadSchema = z.strictObject({
  job_id: UuidSchema,
  exit_code: z.number().int().min(0).max(255).nullable(),
  signal: z.number().int().min(0).max(255).nullable(),
  termination: TerminationSchema,
  stdout_bytes: z.number().int().min(0),
  stderr_bytes: z.number().int().min(0),
  stdout_truncated: z.boolean(),
  stderr_truncated: z.boolean(),
});
const FsReadPayloadSchema = z.strictObject({
  size_bytes: z.number().int().min(0).max(4_194_304),
  sha256: Sha256Schema,
});
const FsWriteCommitPayloadSchema = z.strictObject({
  size_bytes: z.number().int().min(0).max(4_194_304),
  sha256: Sha256Schema,
});
const FsListPayloadSchema = z.strictObject({
  total: z.number().int().min(0).max(4096),
  generation: Sha256Schema,
});
const ExecCancelPayloadSchema = z.strictObject({
  job_id: UuidSchema,
  cancel_requested: z.boolean(),
});
const FsWriteTransferPayloadSchema = z.strictObject({ transfer_id: UuidSchema });
const FsWriteChunkAckSchema = z.strictObject({
  transfer_id: UuidSchema,
  seq: z.number().int().min(0).max(4_294_967_295),
});
const ShutdownPayloadSchema = z.strictObject({ shutdown_started: z.literal(true) });

type GspRequestOp = GspV02Request["op"];
type GspRequestPayload<Op extends GspRequestOp> = Extract<GspV02Request, { op: Op }>["payload"];

export interface GspRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: GspV02Event) => void;
}

interface PendingRequest {
  request: GspV02Request;
  resolve: (response: GspV02Response) => void;
  reject: (error: GspClientError) => void;
  onEvent?: (event: GspV02Event) => void;
  timeout: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  expectedSequences: Map<string, number>;
  eventCount: number;
}

export class GspClientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GspClientError";
  }
}

export function defaultGspTimeoutMs(request: GspV02Request): number {
  if (request.op === "exec.start") return request.payload.timeout_ms + CONTROL_TIMEOUT_MS;
  return CONTROL_TIMEOUT_MS;
}

export class GspClient {
  private readonly pending = new Map<string, PendingRequest>();
  private failure: GspClientError | undefined;

  constructor(private readonly sendFrame: (request: GspV02Request) => void | Promise<void>) {}

  request<Op extends GspRequestOp>(
    op: Op,
    payload: GspRequestPayload<Op>,
    options: GspRequestOptions = {},
  ): Promise<GspV02Response> {
    if (this.failure) return Promise.reject(this.closedError());
    if (options.signal?.aborted) return Promise.reject(abortError());
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new GspClientError("Too many GSP requests are pending."));
    }

    let request: GspV02Request;
    try {
      request = GspV02RequestSchema.parse({ v: 2, type: "request", id: randomUUID(), op, payload });
    } catch (error) {
      return Promise.reject(
        new GspClientError("GSP request does not match the shared schema.", { cause: error }),
      );
    }
    const timeoutMs = options.timeoutMs ?? defaultGspTimeoutMs(request);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_REQUEST_TIMEOUT_MS) {
      return Promise.reject(
        new GspClientError(
          `GSP request timeout must be between 1 and ${MAX_REQUEST_TIMEOUT_MS} ms.`,
        ),
      );
    }

    return new Promise<GspV02Response>((resolve, reject) => {
      const pending: PendingRequest = {
        request,
        resolve,
        reject,
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        timeout: setTimeout(
          () => this.poison(new GspClientError(`GSP ${op} request exceeded its deadline.`)),
          timeoutMs,
        ),
        ...(options.signal ? { signal: options.signal } : {}),
        expectedSequences: new Map(),
        eventCount: 0,
      };
      if (options.signal) {
        pending.onAbort = () => this.cancelPending(request.id, pending);
        options.signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.pending.set(request.id, pending);

      try {
        const sent = this.sendFrame(request);
        if (sent && typeof sent.then === "function") {
          void sent.catch((error: unknown) => {
            this.poison(
              new GspClientError("GSP request could not be sent over vsock.", { cause: error }),
            );
          });
        }
      } catch (error) {
        this.poison(
          new GspClientError("GSP request could not be sent over vsock.", { cause: error }),
        );
      }
    });
  }

  accept(value: unknown): void {
    if (this.failure) throw this.closedError();
    let message: GspV02Message;
    try {
      message = parseGspV02MessageBytes(new TextEncoder().encode(JSON.stringify(value)));
    } catch (error) {
      this.fail("Guest sent a GSP/0.2 message outside the shared protocol schema.", error);
    }
    if (message.type === "request") this.fail("Guest sent a host-only GSP request over vsock.");

    const pending = this.pending.get(message.id);
    if (!pending) this.fail(`Guest sent a GSP message with unknown or terminal ID ${message.id}.`);
    if (message.type === "event") this.acceptEvent(pending, message);
    else this.acceptResponse(pending, message);
  }

  close(reason = "GSP client closed before all requests completed."): void {
    this.poison(new GspClientError(reason));
  }

  private acceptEvent(pending: PendingRequest, event: GspV02Event): void {
    const expectedEvent =
      pending.request.op === "exec.start"
        ? "exec.chunk"
        : pending.request.op === "fs.read"
          ? "fs.read.chunk"
          : pending.request.op === "fs.list"
            ? "fs.list.chunk"
            : undefined;
    if (!expectedEvent || event.op !== expectedEvent) {
      this.fail(`GSP ${event.op} event does not belong to ${pending.request.op}.`);
    }
    if (pending.eventCount >= MAX_GSP_EVENTS_PER_REQUEST) {
      this.fail(`GSP request exceeded ${MAX_GSP_EVENTS_PER_REQUEST} events.`);
    }
    const sequenceKey =
      event.op === "exec.chunk" ? `${event.op}:${event.payload.stream}` : event.op;
    const expectedSequence = pending.expectedSequences.get(sequenceKey) ?? 0;
    if (event.payload.seq !== expectedSequence) {
      this.fail(
        `GSP ${event.op} sequence gap: expected ${expectedSequence}, received ${event.payload.seq}.`,
      );
    }
    if (
      event.op === "exec.chunk" &&
      (pending.request.op !== "exec.start" ||
        event.payload.job_id !== pending.request.payload.job_id)
    ) {
      this.fail("GSP exec chunk does not match the requested job ID.");
    }
    pending.expectedSequences.set(sequenceKey, expectedSequence + 1);
    pending.eventCount += 1;
    try {
      pending.onEvent?.(event);
    } catch (error) {
      this.fail("GSP event handler rejected a guest event.", error);
    }
  }

  private acceptResponse(pending: PendingRequest, response: GspV02Response): void {
    if (response.ok) this.validateSuccessPayload(pending.request, response.payload);
    this.finishPending(response.id, pending);
    pending.resolve(response);
  }

  private validateSuccessPayload(request: GspV02Request, payload: unknown): void {
    switch (request.op) {
      case "hello":
        this.parsePayload(request, payload, HelloPayloadSchema);
        break;
      case "ping":
        this.parsePayload(request, payload, EmptyPayloadSchema);
        break;
      case "runtime.shutdown":
        this.parsePayload(request, payload, ShutdownPayloadSchema);
        break;
      case "exec.start": {
        const result = this.parsePayload(request, payload, ExecPayloadSchema);
        if (result.job_id !== request.payload.job_id)
          this.fail("GSP exec response has the wrong job ID.");
        break;
      }
      case "exec.cancel": {
        const result = this.parsePayload(request, payload, ExecCancelPayloadSchema);
        if (result.job_id !== request.payload.job_id)
          this.fail("GSP cancellation response has the wrong job ID.");
        break;
      }
      case "fs.read": {
        const result = this.parsePayload(request, payload, FsReadPayloadSchema);
        if (result.size_bytes > request.payload.max_bytes)
          this.fail("GSP file read response exceeds the requested byte limit.");
        break;
      }
      case "fs.write.begin":
      case "fs.write.abort": {
        const result = this.parsePayload(request, payload, FsWriteTransferPayloadSchema);
        if (result.transfer_id !== request.payload.transfer_id)
          this.fail("GSP transfer response has the wrong transfer ID.");
        break;
      }
      case "fs.write.chunk": {
        const result = this.parsePayload(request, payload, FsWriteChunkAckSchema);
        if (
          result.transfer_id !== request.payload.transfer_id ||
          result.seq !== request.payload.seq
        ) {
          this.fail("GSP transfer chunk acknowledgement does not match the request.");
        }
        break;
      }
      case "fs.write.commit":
        this.parsePayload(request, payload, FsWriteCommitPayloadSchema);
        break;
      case "fs.list": {
        const result = this.parsePayload(request, payload, FsListPayloadSchema);
        if (result.total > request.payload.max_entries)
          this.fail("GSP directory listing exceeds the requested entry limit.");
        break;
      }
    }
  }

  private parsePayload<T>(request: GspV02Request, payload: unknown, schema: z.ZodType<T>): T {
    try {
      return schema.parse(payload);
    } catch (error) {
      this.fail(`GSP ${request.op} response does not contain a valid payload.`, error);
    }
  }

  private finishPending(id: string, pending: PendingRequest): void {
    clearTimeout(pending.timeout);
    if (pending.signal && pending.onAbort)
      pending.signal.removeEventListener("abort", pending.onAbort);
    this.pending.delete(id);
  }

  private cancelPending(id: string, pending: PendingRequest): void {
    this.finishPending(id, pending);
    pending.reject(abortError());
  }

  private fail(message: string, cause?: unknown): never {
    const error = new GspClientError(message, cause === undefined ? undefined : { cause });
    this.poison(error);
    throw error;
  }

  private poison(error: GspClientError): void {
    if (this.failure) return;
    this.failure = error;
    for (const [id, pending] of this.pending) {
      this.finishPending(id, pending);
      pending.reject(error);
    }
  }

  private closedError(): GspClientError {
    return new GspClientError("GSP client is poisoned and cannot accept more requests.", {
      cause: this.failure,
    });
  }
}

export function guestError(error: ErrorInfo): Error {
  const messages: Partial<Record<ErrorCode, string>> = {
    INVALID_ARGUMENT: "Guest rejected the operation.",
    NOT_FOUND: "Guest resource was not found.",
    PERMISSION_DENIED: "Guest operation is not permitted.",
    UNSUPPORTED_CAPABILITY: "Guest operation is not supported.",
    QUOTA_EXCEEDED: "Guest operation exceeded a configured limit.",
    NOT_READY: "Guest runtime is not ready.",
    BUSY: "Guest runtime is busy.",
    CONFLICT: "Guest resource changed during the operation.",
    FILE_NOT_FOUND: "Guest file was not found.",
    FILE_EXISTS: "Guest file already exists.",
    PATH_DENIED: "Guest path is not permitted.",
    OUTPUT_TOO_LARGE: "Guest output exceeded a configured limit.",
    TIMEOUT: "Guest operation timed out.",
    RUNTIME_UNAVAILABLE: "Guest runtime is unavailable.",
    RUNTIME_LOST: "Guest runtime was lost.",
    INTERNAL: "Guest operation failed.",
  };
  return new Error(messages[error.code] ?? "Guest operation failed.");
}

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}
