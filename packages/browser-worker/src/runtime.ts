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

export type BrowserTerminalEnd =
  | { type: "exit"; code: number }
  | { type: "signal"; signal: number; coreDumped: boolean }
  | { type: "closed" }
  | { type: "lost" };

export interface BrowserKernelPty {
  readonly output: ReadableStream<Uint8Array>;
  readonly ended: Promise<BrowserTerminalEnd>;
  write(data: Uint8Array): Promise<void>;
  resize(cols: number, rows: number): void;
  close(): Promise<void>;
}

export interface BrowserTerminalSession {
  readonly output: ReadableStream<Uint8Array>;
  readonly ended: Promise<BrowserTerminalEnd>;
  write(data: Uint8Array): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  close(): Promise<void>;
}

interface BrowserPtySpawnOptions {
  cwd: string;
  user: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export interface BrowserKernelHandle {
  vsock?: {
    listen(port: number): BrowserVsockListener;
  };
  spawn(
    file: string,
    args: readonly string[],
    options: BrowserPtySpawnOptions,
  ): Promise<BrowserKernelPty>;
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
  openTerminal(options?: {
    shell?: "ash";
    cols?: number;
    rows?: number;
  }): Promise<BrowserTerminalSession>;
  destroy(): Promise<void>;
}

const MAX_TERMINAL_INPUT_BYTES = 4_096;
const MAX_TERMINAL_DIMENSION = 1_000;

export function createBrowserWorker(options: BrowserWorkerOptions): BrowserWorkerInstance {
  const imageId = options.imageId;
  const imageDigest = options.imageDigest;
  const idFactory = options.idFactory ?? id;
  const memoryMiB = options.memoryMiB ?? 128;
  const bootTimeoutMs = options.bootTimeoutMs ?? 90_000;
  let kernel: BrowserKernelHandle | undefined;
  let vsockListener: BrowserVsockListener | undefined;
  let rejectPendingAccept: ((reason: Error) => void) | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let pending = new Uint8Array(0);
  let ready: BrowserGuestInfo | undefined;
  let readyPromise: Promise<BrowserGuestInfo> | undefined;
  let activeTerminal: BrowserTerminalSession | undefined;
  let terminalOpening = false;
  let destroyPromise: Promise<void> | undefined;
  let kernelStopPromise: Promise<unknown> | undefined;
  let destroyed = false;

  function closeVsockListener(): void {
    const listener = vsockListener;
    vsockListener = undefined;
    try {
      listener?.close();
    } catch {
      // Listener cleanup must not prevent the kernel from stopping.
    }
  }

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

  function stopKernel(): Promise<unknown> {
    if (!kernel) return Promise.resolve();
    if (!kernelStopPromise) {
      kernelStopPromise = kernel.stop({ code: 0, reason: "browser worker shutdown" });
    }
    return kernelStopPromise;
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
      if (destroyed) throw new Error("Browser worker has been destroyed.");
      if (signal?.aborted) throw new Error("Browser worker request aborted.");
      if (ready) return ready;
      if (readyPromise) return readyPromise;
      readyPromise = (async () => {
        kernel = await options.kernelFactory({ distro: options.distroUrl, memoryMiB });
        if (destroyed) {
          await stopKernel();
          throw new Error("Browser worker has been destroyed.");
        }
        const listener = kernel.vsock?.listen(5000);
        if (!listener) throw new Error("Unkernel browser kernel has no vsock device.");
        vsockListener = listener;
        let rejectAccept!: (reason: Error) => void;
        const acceptCancelled = new Promise<never>((_, reject) => {
          rejectAccept = reject;
        });
        rejectPendingAccept = rejectAccept;
        let connection: BrowserVsockConnection | undefined;
        try {
          connection = await Promise.race([listener.accept(), acceptCancelled]);
        } finally {
          if (rejectPendingAccept === rejectAccept) rejectPendingAccept = undefined;
          closeVsockListener();
        }
        if (destroyed) {
          await stopKernel();
          throw new Error("Browser worker has been destroyed.");
        }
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
    openTerminal(terminalOptions = {}) {
      if (destroyed) return Promise.reject(new Error("Browser worker has been destroyed."));
      if (terminalOpening || activeTerminal) {
        return Promise.reject(new Error("A browser guest terminal is already open."));
      }
      if (terminalOptions.shell !== undefined && terminalOptions.shell !== "ash") {
        return Promise.reject(new Error("The browser guest terminal only supports the ash shell."));
      }
      const cols = terminalOptions.cols ?? 80;
      const rows = terminalOptions.rows ?? 24;
      if (
        !Number.isInteger(cols) ||
        !Number.isInteger(rows) ||
        cols < 1 ||
        rows < 1 ||
        cols > MAX_TERMINAL_DIMENSION ||
        rows > MAX_TERMINAL_DIMENSION
      ) {
        return Promise.reject(
          new RangeError("Browser guest terminal dimensions must be integers from 1 to 1000."),
        );
      }

      terminalOpening = true;
      return (async () => {
        try {
          await this.ready();
          if (destroyed) throw new Error("Browser worker has been destroyed.");
          if (!kernel) throw new Error("Browser guest kernel is not running.");
          const pty = await kernel.spawn("/bin/ash", ["-i"], {
            cwd: "/workspace",
            user: "bocal",
            env: { TERM: "xterm-256color" },
            cols,
            rows,
          });
          let closed = false;
          let closePromise: Promise<void> | undefined;
          let session: BrowserTerminalSession;
          session = {
            output: pty.output,
            ended: pty.ended,
            async write(data) {
              if (closed) throw new Error("The browser guest terminal is closed.");
              if (data.byteLength > MAX_TERMINAL_INPUT_BYTES) {
                throw new RangeError(
                  `Browser guest terminal input exceeds ${MAX_TERMINAL_INPUT_BYTES} bytes.`,
                );
              }
              await pty.write(data);
            },
            async resize(nextCols, nextRows) {
              if (closed) throw new Error("The browser guest terminal is closed.");
              if (
                !Number.isInteger(nextCols) ||
                !Number.isInteger(nextRows) ||
                nextCols < 1 ||
                nextRows < 1 ||
                nextCols > MAX_TERMINAL_DIMENSION ||
                nextRows > MAX_TERMINAL_DIMENSION
              ) {
                throw new RangeError(
                  "Browser guest terminal dimensions must be integers from 1 to 1000.",
                );
              }
              pty.resize(nextCols, nextRows);
            },
            close() {
              if (closePromise) return closePromise;
              closed = true;
              closePromise = pty.close().finally(() => {
                if (activeTerminal === session) activeTerminal = undefined;
              });
              return closePromise;
            },
          };
          activeTerminal = session;
          const clearEndedSession = () => {
            if (activeTerminal === session) activeTerminal = undefined;
          };
          void pty.ended.then(clearEndedSession, clearEndedSession);
          if (destroyed) {
            await session.close();
            throw new Error("Browser worker has been destroyed.");
          }
          return session;
        } finally {
          terminalOpening = false;
        }
      })();
    },
    destroy() {
      if (destroyPromise) return destroyPromise;
      destroyed = true;
      rejectPendingAccept?.(new Error("Browser worker has been destroyed."));
      rejectPendingAccept = undefined;
      closeVsockListener();
      destroyPromise = (async () => {
        try {
          void activeTerminal?.close().catch(() => undefined);
        } catch {
          // A PTY close failure must not prevent the kernel from stopping.
        }
        if (writer) {
          void send({
            v: 2,
            type: "request",
            id: idFactory(),
            op: "runtime.shutdown",
            payload: {},
          }).catch(() => undefined);
        }
        await stopKernel();
      })();
      return destroyPromise;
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
