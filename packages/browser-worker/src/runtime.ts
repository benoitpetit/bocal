import { newGspRequestId } from "@bocal/protocol/browser";
import { decodeGspFrames, encodeGspFrame } from "./frames.js";

export interface BrowserVsockConnection {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): void;
}

export interface BrowserVsockListener {
  accept(): Promise<BrowserVsockConnection | undefined>;
  close(): void;
}

export interface BrowserKernelHandle {
  vsock?: {
    listen(port: number): BrowserVsockListener;
  };
  stop(options?: { code?: number; reason?: string }): Promise<unknown>;
}

export type BrowserKernelFactory = (options: {
  distro: string;
  memoryMiB: number;
}) => Promise<BrowserKernelHandle>;

export interface BrowserWorkerOptions {
  kernelFactory: BrowserKernelFactory;
  distroUrl: string;
  memoryMiB?: number;
  imageId: string;
  imageDigest: string;
  idFactory?: () => string;
  bootTimeoutMs?: number;
}

export interface BrowserGuestInfo {
  guest_protocol: "GSP/0.2";
  arch: "aarch64";
  image_id: string;
  image_digest: string;
  capabilities: string[];
}

function id(): string {
  return newGspRequestId();
}

interface WireMessage {
  type?: string;
  id?: string;
  op?: string;
  ok?: boolean;
  payload?: Record<string, unknown>;
  error?: { code?: string };
}

export interface BrowserWorkerInstance {
  ready(signal?: AbortSignal): Promise<BrowserGuestInfo>;
  exec(
    command: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ exit_code: number | null; stdout_b64: string; stderr_b64: string }>;
  destroy(): Promise<void>;
}

export function createBrowserWorker(options: BrowserWorkerOptions): BrowserWorkerInstance {
  const imageId = options.imageId;
  const imageDigest = options.imageDigest;
  const idFactory = options.idFactory ?? id;
  const memoryMiB = options.memoryMiB ?? 128;
  const bootTimeoutMs = options.bootTimeoutMs ?? 90_000;
  let kernel: BrowserKernelHandle | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let pending = new Uint8Array(0);
  let ready: BrowserGuestInfo | undefined;
  let readyPromise: Promise<BrowserGuestInfo> | undefined;

  function append(bytes: Uint8Array): WireMessage[] {
    const merged = new Uint8Array(pending.byteLength + bytes.byteLength);
    merged.set(pending, 0);
    merged.set(bytes, pending.byteLength);
    pending = merged;
    const messages = decodeGspFrames(merged) as WireMessage[];
    pending = merged.slice(messages.length * 0 + consumedBytes(merged, messages));
    return messages;
  }

  function consumedBytes(bytes: Uint8Array, messages: unknown[]): number {
    if (messages.length === 0) return 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    for (let index = 0; index < messages.length; index += 1) {
      offset += 4 + view.getUint32(offset, false);
    }
    return offset;
  }

  async function send(message: unknown): Promise<void> {
    if (!writer) throw new Error("Browser guest is not connected.");
    await writer.ready;
    await writer.write(encodeGspFrame(message));
  }

  async function releaseReader(): Promise<void> {
    const active = reader;
    reader = undefined;
    writer = undefined;
    ready = undefined;
    readyPromise = undefined;
    await active?.cancel().catch(() => undefined);
  }

  async function readUntil(
    predicate: (message: WireMessage) => boolean,
    timeoutMs: number,
    onMessage?: (message: WireMessage) => void,
    signal?: AbortSignal,
  ): Promise<WireMessage> {
    if (!reader) throw new Error("Browser guest is not connected.");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await releaseReader();
        throw new Error("Browser worker request aborted.");
      }
      const remaining = deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Browser guest response timed out.")),
              remaining,
            );
          }),
        ]);
      } catch (error) {
        await releaseReader();
        throw error;
      } finally {
        clearTimeout(timer);
      }
      if (result.done) throw new Error("Browser guest closed its stream.");
      for (const message of append(result.value ?? new Uint8Array(0))) {
        onMessage?.(message);
        if (predicate(message)) return message;
      }
    }
    throw new Error("Browser guest response timed out.");
  }

  return {
    async ready(signal?: AbortSignal) {
      if (signal?.aborted) throw new Error("Browser worker request aborted.");
      if (ready) return ready;
      if (readyPromise) return readyPromise;
      readyPromise = (async () => {
        kernel = await options.kernelFactory({ distro: options.distroUrl, memoryMiB });
        const listener = kernel.vsock?.listen(5000);
        if (!listener) throw new Error("Unkernel browser kernel has no vsock device.");
        const connection = await listener.accept();
        listener.close();
        if (!connection) throw new Error("Browser guest did not connect over vsock.");
        writer = connection.writable.getWriter();
        reader = connection.readable.getReader();
        const challenge = idFactory();
        await send({
          v: 2,
          type: "request",
          id: challenge,
          op: "hello",
          payload: {
            host_challenge: challenge,
            guest_protocol: "GSP/0.2",
            image_id: imageId,
            image_digest: imageDigest,
          },
        });
        const response = await readUntil(
          (message) => message?.type === "response" && message?.id === challenge,
          bootTimeoutMs,
          undefined,
          signal,
        );
        if (!response.ok) throw new Error("Browser guest rejected the hello challenge.");
        const guest = response.payload ?? {};
        if (guest.host_challenge !== challenge || guest.image_id !== imageId) {
          throw new Error("Browser guest identity did not match the verified image.");
        }
        ready = {
          guest_protocol: "GSP/0.2",
          arch: "aarch64",
          image_id: imageId,
          image_digest: imageDigest,
          capabilities: Array.isArray(guest.capabilities) ? guest.capabilities.map(String) : [],
        };
        return ready;
      })();
      return readyPromise;
    },
    async exec(command, timeoutMs = 10_000, signal?: AbortSignal) {
      await this.ready(signal);
      const jobId = idFactory();
      const stdout: Uint8Array[] = [];
      const stderr: Uint8Array[] = [];
      await send({
        v: 2,
        type: "request",
        id: jobId,
        op: "exec.start",
        payload: {
          job_id: jobId,
          command,
          cwd: "/workspace",
          env: {},
          timeout_ms: timeoutMs,
          max_output_bytes: 65_536,
        },
      });
      const response = await readUntil(
        (message) => message?.type === "response" && message?.id === jobId,
        timeoutMs + 5_000,
        (message) => {
          if (message?.op === "exec.chunk") {
            const stream = message.payload?.stream;
            if (stream !== "stdout" && stream !== "stderr") return;
            const data = globalThis.atob?.(String(message.payload?.data_b64 ?? ""));
            if (data) {
              const bytes = new Uint8Array(data.length);
              for (let index = 0; index < data.length; index += 1)
                bytes[index] = data.charCodeAt(index);
              (stream === "stdout" ? stdout : stderr).push(bytes);
            }
          }
        },
        signal,
      );
      if (!response.ok)
        throw new Error(`Browser guest exec failed: ${response.error?.code ?? "INTERNAL"}`);
      return {
        exit_code: Number(response.payload?.exit_code ?? 0),
        stdout_b64: uint8ToBase64(concat(stdout)),
        stderr_b64: uint8ToBase64(concat(stderr)),
      };
    },
    async destroy() {
      if (writer) {
        await send({
          v: 2,
          type: "request",
          id: idFactory(),
          op: "runtime.shutdown",
          payload: {},
        }).catch(() => undefined);
      }
      await kernel?.stop({ code: 0, reason: "browser worker shutdown" });
    },
  };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa?.(binary) ?? "";
}
