import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { CoreError, type RuntimeTerminal, type TerminalEnd, type TerminalShell } from "@bocal/core";
import type { ToolName } from "@bocal/protocol";
import {
  type ErrorCode,
  PRODUCT_VERSION,
  ProtocolValidationError,
  TOOL_NAMES,
  UuidSchema,
  validateInput,
  validateOutput,
} from "@bocal/protocol";
import { z } from "zod";
import type { BocalServices } from "./services.js";
import { createServiceToolBackend } from "./tools.js";

export const LOCAL_CONTROL_SOCKET_NAME = "bocal.sock";
export const MAX_CONTROL_FRAME_BYTES = 6 * 1_048_576;
export const MAX_TERMINAL_QUEUE_BYTES = 1_048_576;
const MAX_PENDING_CONTROL_FRAMES = 1_024;
// macOS sockaddr_un.sun_path is 104 bytes (Linux is 108): use the stricter
// of the two limits so a data directory accepted here listens on both.
const MAX_SUN_PATH_BYTES = 104;
const CONNECT_TIMEOUT_MS = 2_000;
const READY_TIMEOUT_MS = 30_000;

export interface ToolCallBackend {
  callTool(name: ToolName, input: unknown): Promise<unknown>;
}

export interface TerminalLeaseHandle {
  terminal: RuntimeTerminal;
  release(): Promise<void>;
}

export const LOCAL_TERMINAL_SHELLS = ["bash", "sh", "ash"] as const;

export interface LocalControlBackend extends ToolCallBackend {
  openTerminal(sandboxId: string, shell: TerminalShell): Promise<TerminalLeaseHandle>;
  shutdown?(): Promise<void>;
}

const terminalEndSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exit"), code: z.number().int() }),
  z.strictObject({
    type: z.literal("signal"),
    signal: z.number().int(),
    coreDumped: z.boolean(),
  }),
  z.strictObject({ type: z.literal("closed") }),
  z.strictObject({ type: z.literal("lost") }),
]);
const base64Schema = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);
const requestSchema = z.discriminatedUnion("op", [
  z.strictObject({
    v: z.literal(1),
    id: UuidSchema,
    op: z.literal("tool"),
    tool: z.enum(TOOL_NAMES),
    input: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    v: z.literal(1),
    id: UuidSchema,
    op: z.literal("terminal.open"),
    sandbox_id: UuidSchema,
    shell: z.enum(LOCAL_TERMINAL_SHELLS).default("bash"),
  }),
]);
const terminalFrameSchema = z.discriminatedUnion("type", [
  z.strictObject({ v: z.literal(1), type: z.literal("terminal.input"), data_b64: base64Schema }),
  z.strictObject({
    v: z.literal(1),
    type: z.literal("terminal.resize"),
    cols: z.number().int().min(1).max(1_000),
    rows: z.number().int().min(1).max(1_000),
  }),
  z.strictObject({ v: z.literal(1), type: z.literal("terminal.close") }),
]);

function errorInfo(error: unknown) {
  if (error instanceof CoreError) return error.toInfo();
  if (error instanceof ProtocolValidationError) {
    return {
      code: error.code,
      message: error.message,
      retryable: false,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof z.ZodError || error instanceof Error) {
    return {
      code: error instanceof z.ZodError ? "INVALID_ARGUMENT" : "INTERNAL",
      message: error.message,
      retryable: false,
    };
  }
  return {
    code: "INTERNAL",
    message: "Bocal could not complete the local call.",
    retryable: false,
  };
}

function decodeBase64(value: string): Uint8Array {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value)
    throw new CoreError("INVALID_ARGUMENT", "Terminal data is not canonical base64.");
  return Uint8Array.from(bytes);
}

function encode(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

function validateSocketPath(path: string): void {
  if (Buffer.byteLength(path, "utf8") + 1 > MAX_SUN_PATH_BYTES) {
    throw new CoreError("INVALID_ARGUMENT", "Local control socket path exceeds the Unix limit.");
  }
}

async function inspectSocketPath(path: string): Promise<"absent" | "stale"> {
  let info: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    info = await lstat(path);
  } catch {
    return "absent";
  }
  if (info.isSymbolicLink())
    throw new CoreError("INVALID_ARGUMENT", "Local control socket path is a symlink.");
  if (!info.isSocket())
    throw new CoreError("INVALID_ARGUMENT", "Local control socket path is not a socket.");
  if (info.uid !== process.getuid?.()) {
    throw new CoreError("PERMISSION_DENIED", "Local control socket is owned by another user.");
  }
  const probe = createConnection(path);
  const active = await new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => {
      probe.destroy();
      resolvePromise(false);
    }, CONNECT_TIMEOUT_MS);
    probe.once("connect", () => {
      clearTimeout(timer);
      probe.destroy();
      resolvePromise(true);
    });
    probe.once("error", () => {
      clearTimeout(timer);
      probe.destroy();
      resolvePromise(false);
    });
  });
  if (active) throw new CoreError("CONFLICT", "A local control daemon is already active.");
  return "stale";
}

class FrameReader {
  private buffer = Buffer.alloc(0);
  private readonly waiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private readonly pending: Array<{ line: string; byteLength: number }> = [];
  private pendingBytes = 0;
  private failed: Error | undefined;

  push(chunk: Buffer): void {
    if (this.failed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const index = this.buffer.indexOf(0x0a);
      if (index === -1) break;
      const line = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + 1);
      if (line.byteLength > MAX_CONTROL_FRAME_BYTES) {
        this.fail(new CoreError("QUOTA_EXCEEDED", "Local control frame exceeds its byte limit."));
        return;
      }
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter.resolve(line.toString("utf8"));
      } else {
        if (
          this.pendingBytes + line.byteLength > MAX_CONTROL_FRAME_BYTES ||
          this.pending.length >= MAX_PENDING_CONTROL_FRAMES
        ) {
          this.fail(
            new CoreError("QUOTA_EXCEEDED", "Local control queued frames exceed their byte limit."),
          );
          return;
        }
        this.pending.push({ line: line.toString("utf8"), byteLength: line.byteLength });
        this.pendingBytes += line.byteLength;
      }
    }
    if (this.buffer.byteLength > MAX_CONTROL_FRAME_BYTES) {
      this.fail(new CoreError("QUOTA_EXCEEDED", "Local control frame exceeds its byte limit."));
    }
  }

  next(): Promise<string> {
    const queued = this.pending.shift();
    if (queued !== undefined) {
      this.pendingBytes -= queued.byteLength;
      return Promise.resolve(queued.line);
    }
    if (this.failed) return Promise.reject(this.failed);
    return new Promise<string>((resolvePromise, rejectPromise) => {
      this.waiters.push({ resolve: resolvePromise, reject: rejectPromise });
    });
  }

  drain(): string[] {
    const queued = this.pending.splice(0);
    this.pendingBytes = 0;
    return queued.map(({ line }) => line);
  }

  fail(error: Error): void {
    if (this.failed) return;
    this.failed = error;
    this.buffer = Buffer.alloc(0);
    this.pending.length = 0;
    this.pendingBytes = 0;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }
}

interface TerminalConnection {
  socket: Socket;
  lease: TerminalLeaseHandle;
  sending: boolean;
}

export class LocalControlServer {
  private server: Server | undefined;
  private readonly socketPath: string;
  private readonly connections = new Set<Socket>();
  private readonly terminals = new Set<TerminalConnection>();
  private socketInode: number | undefined;

  constructor(private readonly options: { dataDirectory: string; backend: LocalControlBackend }) {
    this.socketPath = resolve(join(options.dataDirectory, LOCAL_CONTROL_SOCKET_NAME));
  }

  get address(): string {
    return this.socketPath;
  }

  async start(): Promise<void> {
    validateSocketPath(this.socketPath);
    await mkdir(resolve(this.options.dataDirectory), { recursive: true, mode: 0o700 });
    await chmod(resolve(this.options.dataDirectory), 0o700);
    const state = await inspectSocketPath(this.socketPath);
    if (state === "stale") await unlink(this.socketPath);
    const server = createServer((socket) => void this.accept(socket));
    server.on("error", () => this.server?.close());
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(this.socketPath, () => {
        server.off("error", fail);
        done();
      });
    });
    await chmod(this.socketPath, 0o600);
    this.socketInode = (await lstat(this.socketPath)).ino;
    this.server = server;
  }

  async close(): Promise<void> {
    const terminals = [...this.terminals];
    this.terminals.clear();
    await Promise.all(
      terminals.map(async (connection) => {
        await connection.lease.release().catch(() => undefined);
        connection.socket.destroy();
      }),
    );
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((done) => server.close(() => done()));
    const current = await lstat(this.socketPath).catch(() => undefined);
    if (current && current.ino === this.socketInode) {
      await unlink(this.socketPath).catch(() => undefined);
    }
    this.socketInode = undefined;
    await this.options.backend.shutdown?.();
  }

  private async accept(socket: Socket): Promise<void> {
    this.connections.add(socket);
    const reader = new FrameReader();
    socket.on("data", (chunk: Buffer) => reader.push(chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      this.connections.delete(socket);
      const connection = [...this.terminals].find((item) => item.socket === socket);
      if (connection) {
        this.terminals.delete(connection);
        void connection.lease.release().catch(() => undefined);
      }
      reader.fail(new Error("Local control client disconnected."));
    });
    try {
      const first = requestSchema.parse(JSON.parse(await reader.next()));
      if (first.op === "tool") await this.handleTool(socket, first);
      else await this.handleTerminalOpen(socket, reader, first);
    } catch (error) {
      socket.write(encode({ v: 1, ok: false, error: errorInfo(error) }));
      socket.end();
    }
  }

  private async handleTool(
    socket: Socket,
    request: z.infer<typeof requestSchema> & { op: "tool" },
  ): Promise<void> {
    try {
      const input = validateInput(request.tool, request.input);
      const output = await this.options.backend.callTool(request.tool, input);
      const validated = validateOutput(request.tool, output);
      socket.write(encode({ v: 1, id: request.id, ok: true, output: validated }));
    } catch (error) {
      socket.write(encode({ v: 1, id: request.id, ok: false, error: errorInfo(error) }));
    }
    socket.end();
  }

  private async handleTerminalOpen(
    socket: Socket,
    reader: FrameReader,
    request: z.infer<typeof requestSchema> & { op: "terminal.open" },
  ): Promise<void> {
    const lease = await this.options.backend.openTerminal(request.sandbox_id, request.shell);
    const connection: TerminalConnection = { socket, lease, sending: false };
    this.terminals.add(connection);
    socket.write(encode({ v: 1, id: request.id, ok: true, terminal_id: lease.terminal.id }));
    void this.pumpTerminal(connection);
    while (!socket.destroyed) {
      let frame: z.infer<typeof terminalFrameSchema>;
      try {
        frame = terminalFrameSchema.parse(JSON.parse(await reader.next()));
      } catch {
        break;
      }
      try {
        if (frame.type === "terminal.input")
          await lease.terminal.write(decodeBase64(frame.data_b64));
        else if (frame.type === "terminal.resize")
          await lease.terminal.resize(frame.cols, frame.rows);
        else {
          await lease.release();
          this.terminals.delete(connection);
          break;
        }
      } catch (error) {
        socket.write(encode({ v: 1, type: "terminal.error", error: errorInfo(error) }));
      }
    }
  }

  private async pumpTerminal(connection: TerminalConnection): Promise<void> {
    const { socket, lease } = connection;
    while (!socket.destroyed && this.terminals.has(connection)) {
      try {
        const result = await lease.terminal.read();
        if (socket.destroyed || !this.terminals.has(connection)) break;
        const ended: TerminalEnd | false = result.ended === null ? false : result.ended;
        const writable = socket.write(
          encode({
            v: 1,
            type: "terminal.output",
            data_b64: Buffer.from(result.data).toString("base64"),
            ended,
          }),
        );
        if (!writable) await once(socket, "drain");
        if (ended !== false) {
          socket.write(encode({ v: 1, type: "terminal.ended", ended }));
          this.terminals.delete(connection);
          await lease.release().catch(() => undefined);
          socket.end();
          break;
        }
      } catch {
        this.terminals.delete(connection);
        await lease.release().catch(() => undefined);
        socket.destroy();
        break;
      }
    }
    connection.sending = false;
  }
}

export class LocalTerminal implements RuntimeTerminal {
  private readonly reader = new FrameReader();
  private readonly waiters: Array<
    (value: { data: Uint8Array; ended: TerminalEnd | null }) => void
  > = [];
  private readonly queued: Array<{ data: Uint8Array; ended: TerminalEnd | null }> = [];
  private queuedBytes = 0;
  private resolveEnded: (end: TerminalEnd) => void = () => undefined;
  readonly ended: Promise<TerminalEnd>;
  private closed = false;

  constructor(
    readonly id: string,
    private readonly socket: Socket,
  ) {
    this.ended = new Promise<TerminalEnd>((resolvePromise) => {
      this.resolveEnded = resolvePromise;
    });
    socket.on("data", (chunk: Buffer) => this.accept(chunk));
    socket.on("close", () => this.fail(new Error("Local control terminal disconnected.")));
  }

  private accept(chunk: Buffer): void {
    this.reader.push(chunk);
    for (const line of this.reader.drain()) {
      const frame = JSON.parse(line) as Record<string, unknown>;
      if (frame.type === "terminal.output") {
        const data = Uint8Array.from(Buffer.from(String(frame.data_b64), "base64"));
        const ended = frame.ended === false ? null : (frame.ended as TerminalEnd);
        const item = { data, ended };
        this.queued.push(item);
        this.queuedBytes += data.byteLength;
        if (this.queuedBytes >= MAX_TERMINAL_QUEUE_BYTES) this.socket.pause();
        this.deliver();
      } else if (frame.type === "terminal.ended") {
        this.resolveEnded(terminalEndSchema.parse(frame.ended));
      } else if (frame.type === "terminal.error") {
        this.fail(new Error("Local control terminal failed."));
      }
    }
  }

  private deliver(): void {
    while (this.queued.length > 0 && this.waiters.length > 0) {
      const item = this.queued.shift() as { data: Uint8Array; ended: TerminalEnd | null };
      this.queuedBytes -= item.data.byteLength;
      if (this.queuedBytes < MAX_TERMINAL_QUEUE_BYTES / 2) this.socket.resume();
      (this.waiters.shift() as (value: typeof item) => void)(item);
    }
  }

  /** Public disconnection hook used by the CLI relay and by socket failures. */
  disconnect(): void {
    this.fail(new Error("Local control terminal disconnected."));
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    const lost = { data: new Uint8Array(0), ended: { type: "lost" } as const };
    for (const waiter of this.waiters.splice(0)) waiter(lost);
    this.queued.length = 0;
    this.queuedBytes = 0;
    this.resolveEnded({ type: "lost" });
    void error;
  }

  read(): Promise<{ data: Uint8Array; ended: TerminalEnd | null }> {
    if (this.closed) return Promise.reject(new CoreError("RUNTIME_LOST", "Terminal is closed."));
    const queued = this.queued.shift();
    if (queued) {
      this.queuedBytes -= queued.data.byteLength;
      if (this.queuedBytes < MAX_TERMINAL_QUEUE_BYTES / 2) this.socket.resume();
      return Promise.resolve(queued);
    }
    return new Promise((resolvePromise) => this.waiters.push(resolvePromise));
  }

  private send(value: unknown): Promise<void> {
    if (this.closed || this.socket.destroyed) return Promise.resolve();
    const bytes = encode(value);
    if (bytes.byteLength > MAX_CONTROL_FRAME_BYTES) {
      return Promise.reject(
        new CoreError("QUOTA_EXCEEDED", "Terminal control frame is too large."),
      );
    }
    this.socket.write(bytes);
    return Promise.resolve();
  }

  async write(data: Uint8Array): Promise<void> {
    await this.send({
      v: 1,
      type: "terminal.input",
      data_b64: Buffer.from(data).toString("base64"),
    });
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.send({ v: 1, type: "terminal.resize", cols, rows });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.send({ v: 1, type: "terminal.close" });
    this.socket.destroy();
  }
}

export class LocalControlClient {
  private readonly socketPath: string;
  private readonly sockets = new Set<Socket>();

  constructor(options: { dataDirectory: string }) {
    this.socketPath = resolve(join(options.dataDirectory, LOCAL_CONTROL_SOCKET_NAME));
  }

  private connect(): Promise<Socket> {
    const socket = createConnection(this.socketPath);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy());
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    return new Promise<Socket>((resolvePromise, rejectPromise) => {
      socket.once("connect", () => {
        socket.setTimeout(0);
        resolvePromise(socket);
      });
      socket.once("error", rejectPromise);
    });
  }

  private async request(socket: Socket, value: unknown): Promise<Record<string, unknown>> {
    const reader = new FrameReader();
    socket.on("data", (chunk: Buffer) => reader.push(chunk));
    socket.write(encode(value));
    let timer: NodeJS.Timeout | undefined;
    let line: string;
    try {
      line = await Promise.race([
        reader.next(),
        new Promise<string>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Local control request timed out.")),
            READY_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const response = JSON.parse(line) as Record<string, unknown>;
    if (response.ok !== true) {
      const error = response.error as
        | { code?: string; message?: string; retryable?: boolean }
        | undefined;
      throw new CoreError(
        (error?.code ?? "INTERNAL") as ErrorCode,
        error?.message ?? "Local call failed.",
        {
          retryable: error?.retryable === true,
        },
      );
    }
    return response;
  }

  async callTool(name: ToolName, input: unknown): Promise<unknown> {
    const id = randomUUID();
    const socket = await this.connect();
    try {
      const response = await this.request(socket, { v: 1, id, op: "tool", tool: name, input });
      return response.output;
    } finally {
      socket.end();
    }
  }

  async openTerminal(
    sandboxId: string,
    options: { shell: TerminalShell } = { shell: "bash" },
  ): Promise<RuntimeTerminal> {
    const id = randomUUID();
    const socket = await this.connect();
    const response = await this.request(socket, {
      v: 1,
      id,
      op: "terminal.open",
      sandbox_id: sandboxId,
      shell: options.shell,
    });
    return new LocalTerminal(String(response.terminal_id), socket);
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }
}

export function createRemoteToolBackend(client: LocalControlClient): ToolCallBackend {
  return { callTool: (name, input) => client.callTool(name, input) };
}

export function createServiceBackend(services: BocalServices): LocalControlBackend {
  const tools = createServiceToolBackend(services);
  return {
    callTool: tools.callTool,
    openTerminal: async (sandboxId, shell) => {
      const lease = await services.sandboxes.openTerminal(
        services.ownerId,
        sandboxId,
        { shell },
        new AbortController().signal,
      );
      return { terminal: lease.terminal, release: () => lease.release() };
    },
    shutdown: () => services.shutdown(),
  };
}

export async function runDaemon(options: {
  dataDirectory: string;
  backend: LocalControlBackend;
}): Promise<void> {
  const server = new LocalControlServer({
    dataDirectory: options.dataDirectory,
    backend: options.backend,
  });
  let started = false;
  let shutdownRequested = false;
  let shutdownStarted = false;
  const stop = () => {
    if (!started) {
      shutdownRequested = true;
      return;
    }
    if (shutdownStarted) return;
    shutdownStarted = true;
    void server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await server.start();
    started = true;
  } catch (error) {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    throw error;
  }
  if (shutdownRequested) stop();
  await new Promise<void>(() => undefined);
}

export interface DaemonOptions {
  dataDirectory: string;
  entryPath: string;
  pidPath?: string;
  configFingerprint?: string;
}

export interface DaemonStatus {
  active: boolean;
  pid?: number;
  version?: string;
  configFingerprint?: string;
}

function daemonPaths(options: DaemonOptions) {
  return {
    socket: resolve(join(options.dataDirectory, LOCAL_CONTROL_SOCKET_NAME)),
    pid: resolve(options.pidPath ?? join(options.dataDirectory, "bocal.pid")),
    version: resolve(join(options.dataDirectory, "bocal.daemon-version")),
  };
}

export async function daemonStatus(options: DaemonOptions): Promise<DaemonStatus> {
  const { socket, pid } = daemonPaths(options);
  try {
    const state = await inspectSocketPath(socket);
    if (state === "stale") await unlink(socket);
    return { active: false };
  } catch (error) {
    if (error instanceof CoreError && error.code === "CONFLICT") {
      let pidValue: number | undefined;
      try {
        const value = Number(await readFile(pid, "utf8"));
        if (Number.isInteger(value) && value > 0) pidValue = value;
      } catch {
        // The PID file is optional evidence for a verified active socket.
      }
      let version: string | undefined;
      let configFingerprint: string | undefined;
      try {
        const value = await readFile(daemonPaths(options).version, "utf8");
        const trimmed = value.trim();
        if (trimmed.startsWith("{")) {
          const marker = JSON.parse(trimmed) as {
            version?: unknown;
            config_fingerprint?: unknown;
          };
          if (typeof marker.version === "string" && marker.version) version = marker.version;
          if (typeof marker.config_fingerprint === "string" && marker.config_fingerprint) {
            configFingerprint = marker.config_fingerprint;
          }
        } else if (trimmed) {
          // Legacy marker: version only, therefore stale by definition.
          version = trimmed;
        }
      } catch {
        // A missing or malformed marker makes the daemon stale.
      }
      return {
        active: true,
        ...(pidValue === undefined ? {} : { pid: pidValue }),
        ...(version === undefined ? {} : { version }),
        ...(configFingerprint === undefined ? {} : { configFingerprint }),
      };
    }
    throw error;
  }
}

export async function startDaemon(options: DaemonOptions): Promise<DaemonStatus> {
  const status = await daemonStatus(options);
  // A daemon from a previous build or a different operator configuration keeps
  // its socket but not the current security flags. Stop it first so
  // `daemon start` upgrades instead of reporting a false ready.
  const fingerprint = options.configFingerprint ?? "";
  if (
    status.active &&
    (status.version !== PRODUCT_VERSION || (status.configFingerprint ?? "") !== fingerprint)
  ) {
    await stopDaemon(options);
  }
  const current = await daemonStatus(options);
  if (current.active) throw new CoreError("CONFLICT", "A Bocal daemon is already active.");
  const { pid, version } = daemonPaths(options);
  const child = spawn(process.execPath, [options.entryPath], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, BOCAL_DAEMON_DATA_DIRECTORY: resolve(options.dataDirectory) },
  });
  child.unref();
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const current = await daemonStatus(options);
    if (current.active) {
      await writeFile(pid, `${child.pid ?? ""}\n`, { mode: 0o600 });
      await writeFile(
        version,
        `${JSON.stringify({ version: PRODUCT_VERSION, config_fingerprint: fingerprint })}\n`,
        { mode: 0o600 },
      );
      const ready = await daemonStatus(options);
      return ready.active ? ready : current;
    }
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new CoreError("TIMEOUT", "The Bocal daemon did not become ready.");
}

export async function stopDaemon(options: DaemonOptions): Promise<DaemonStatus> {
  const status = await daemonStatus(options);
  if (!status.active) return { active: false };
  const { pid } = daemonPaths(options);
  try {
    const value = Number(await readFile(pid, "utf8"));
    if (Number.isInteger(value) && value > 0) process.kill(value, "SIGTERM");
  } catch {
    // A daemon without a PID file is stopped only by its own shutdown path.
  }
  const { socket } = daemonPaths(options);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await lstat(socket).catch(() => undefined))) break;
    await new Promise((done) => setTimeout(done, 25));
  }
  if (await lstat(socket).catch(() => undefined)) {
    throw new CoreError("TIMEOUT", "The Bocal daemon socket was not released.");
  }
  await rm(pid, { force: true }).catch(() => undefined);
  await rm(daemonPaths(options).version, { force: true }).catch(() => undefined);
  return { active: false };
}
