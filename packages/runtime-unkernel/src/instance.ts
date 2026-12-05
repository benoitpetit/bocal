import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type {
  BoundedDirectoryListing,
  GuestInfo,
  RuntimeCreateOptions,
  RuntimeExecResult,
  RuntimeHealth,
  RuntimeInstance,
  RuntimeTerminal,
  StopEvidence,
  TerminalEnd,
  TerminalRead,
  TerminalShell,
  ValidatedExec,
} from "@bocal/core";
import { CoreError } from "@bocal/core";
import {
  type Capability,
  type DirectoryEntry,
  DirectoryEntrySchema,
  type ErrorCode,
  GSP_V02_VERSION,
  type GspV02Message,
  parseGuestPath,
  RESERVED_ENV_NAMES,
  Sha256Schema,
  TerminationSchema,
  UNKERNEL_CAPABILITIES,
  UuidSchema,
} from "@bocal/protocol";
import { z } from "zod";
import { GspClient, GspClientError, type GspRequestOptions } from "./gsp/client.js";
import { matchesFileIntegrity, sha256Bytes } from "./integrity.js";
import { MAX_TERMINAL_CHUNK_BYTES, TERMINAL_SHELLS } from "./ipc.js";
import type {
  WorkerExit,
  WorkerStopResult,
  WorkerSupervisor,
  WorkerTerminalOpen,
} from "./supervisor.js";

type GspRequest = Extract<GspV02Message, { type: "request" }>;
type GspRequestOp = GspRequest["op"];
type GspRequestPayload<Op extends GspRequestOp> = Extract<GspRequest, { op: Op }>["payload"];
type GspResponse = Extract<GspV02Message, { type: "response" }>;
type GspEvent = Extract<GspV02Message, { type: "event" }>;

const CONTROL_TIMEOUT_MS = 5_000;
const MAX_GSP_FILE_BYTES = 4_194_304;
const MAX_EARLY_PORT_DATA_BYTES = 1_048_576;
const MAX_EARLY_PORT_DATA_CHUNKS = 64;
const MAX_EARLY_PORT_RELAYS = 16;
const MAX_GSP_CHUNK_BYTES = 16_384;
const MAX_DIRECTORY_ENTRIES = 4_096;
const MAX_RETAINED_STOPPED_JOBS = 128;

const ExecResultPayloadSchema = z.strictObject({
  job_id: UuidSchema,
  exit_code: z.number().int().min(0).max(255).nullable(),
  signal: z.number().int().min(0).max(255).nullable(),
  termination: TerminationSchema,
  stdout_bytes: z.number().int().min(0),
  stderr_bytes: z.number().int().min(0),
  stdout_truncated: z.boolean(),
  stderr_truncated: z.boolean(),
});
const FileReadPayloadSchema = z.strictObject({
  size_bytes: z.number().int().min(0).max(MAX_GSP_FILE_BYTES),
  sha256: Sha256Schema,
});
const TransferBeginPayloadSchema = z.strictObject({ transfer_id: UuidSchema });
const TransferChunkPayloadSchema = z.strictObject({
  transfer_id: UuidSchema,
  seq: z.number().int().min(0).max(4_294_967_295),
});
const FileWriteCommitPayloadSchema = z.strictObject({
  size_bytes: z.number().int().min(0).max(MAX_GSP_FILE_BYTES),
  sha256: Sha256Schema,
});
const DirectoryListPayloadSchema = z.strictObject({
  total: z.number().int().min(0).max(MAX_DIRECTORY_ENTRIES),
  generation: Sha256Schema,
});

interface ActiveExec {
  terminal: Promise<GspResponse>;
}

interface CapturedOutput {
  chunks: Buffer[];
  retainedBytes: number;
  observedBytes: number;
  truncated: boolean;
}

function abortError() {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function decodeCanonicalBase64(value: string): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new CoreError("RUNTIME_LOST", "Guest sent non-canonical base64 data.", {
      retryable: true,
    });
  }
  return decoded;
}

function guestError(error: Extract<GspResponse, { ok: false }>["error"]): CoreError {
  const code: ErrorCode = error.code;
  const messageByCode: Partial<Record<ErrorCode, string>> = {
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
  return new CoreError(code, messageByCode[code] ?? "Guest operation failed.", {
    retryable: error.retryable,
  });
}

function captureChunk(capture: CapturedOutput, chunk: Buffer, limit: number): void {
  if (!Number.isSafeInteger(capture.observedBytes + chunk.byteLength)) {
    throw new CoreError("RUNTIME_LOST", "Guest output byte count exceeded the safe integer range.");
  }
  capture.observedBytes += chunk.byteLength;
  const keep = Math.min(chunk.byteLength, Math.max(0, limit - capture.retainedBytes));
  if (keep > 0) {
    capture.chunks.push(Buffer.from(chunk.subarray(0, keep)));
    capture.retainedBytes += keep;
  }
  if (keep < chunk.byteLength) capture.truncated = true;
}

function outputBytes(capture: CapturedOutput): Buffer {
  return Buffer.concat(capture.chunks, capture.retainedBytes);
}

function makeRuntimeCursor(generation: string, offset: number): string {
  return `${generation}:${offset}`;
}

function parseRuntimeCursor(cursor: string): { generation: string; offset: number } {
  if (Buffer.byteLength(cursor, "utf8") > 96) {
    throw new CoreError("CONFLICT", "Runtime directory cursor is invalid; restart listing.");
  }
  const match = /^([a-f0-9]{64}):([1-9][0-9]*)$/.exec(cursor);
  if (!match) {
    throw new CoreError("CONFLICT", "Runtime directory cursor is invalid; restart listing.");
  }
  const offset = Number(match[2]);
  if (!Number.isSafeInteger(offset)) {
    throw new CoreError("CONFLICT", "Runtime directory cursor is invalid; restart listing.");
  }
  return { generation: match[1] as string, offset };
}

function validateDirectoryEntries(entries: DirectoryEntry[]): DirectoryEntry[] {
  const names = new Set<string>();
  let previous: Buffer | undefined;
  for (const entry of entries) {
    if (
      !DirectoryEntrySchema.safeParse(entry).success ||
      !Number.isSafeInteger(entry.size_bytes) ||
      Buffer.byteLength(entry.name, "utf8") > 255 ||
      entry.name === "." ||
      entry.name === ".." ||
      /[\\/\0]/.test(entry.name) ||
      names.has(entry.name)
    ) {
      throw new CoreError("RUNTIME_LOST", "Guest returned an invalid directory snapshot.");
    }
    const current = Buffer.from(entry.name, "utf8");
    if (previous && Buffer.compare(previous, current) >= 0) {
      throw new CoreError("RUNTIME_LOST", "Guest directory snapshot is not UTF-8 byte sorted.");
    }
    names.add(entry.name);
    previous = current;
  }
  return entries.map((entry) => ({ ...entry }));
}

class UnkernelTerminal implements RuntimeTerminal {
  private reading = false;
  private closed = false;
  private resolveEnded: (end: TerminalEnd) => void = () => undefined;
  readonly ended: Promise<TerminalEnd>;

  constructor(
    private readonly supervisor: WorkerSupervisor,
    private readonly info: WorkerTerminalOpen,
  ) {
    this.ended = new Promise<TerminalEnd>((resolvePromise) => {
      this.resolveEnded = resolvePromise;
    });
  }

  get id(): string {
    return this.info.terminal_id;
  }

  async read(signal?: AbortSignal): Promise<TerminalRead> {
    if (this.closed) throw new CoreError("RUNTIME_LOST", "The terminal has been closed.");
    if (this.reading) throw new CoreError("BUSY", "A terminal read is already outstanding.");
    if (signal?.aborted) throw abortError();
    this.reading = true;
    try {
      const result = await this.supervisor.readTerminal(this.id, signal);
      const ended = result.ended === false ? null : result.ended;
      if (ended) this.resolveEnded(ended);
      return { data: result.data, ended };
    } finally {
      this.reading = false;
    }
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed) throw new CoreError("RUNTIME_LOST", "The terminal has been closed.");
    if (data.byteLength > MAX_TERMINAL_CHUNK_BYTES) {
      throw new CoreError("QUOTA_EXCEEDED", "Terminal input chunk exceeds 4096 bytes.");
    }
    await this.supervisor.writeTerminal(this.id, data);
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (this.closed) throw new CoreError("RUNTIME_LOST", "The terminal has been closed.");
    if (
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      cols > 1_000 ||
      rows < 1 ||
      rows > 1_000
    ) {
      throw new CoreError("INVALID_ARGUMENT", "Terminal dimensions are out of range.");
    }
    await this.supervisor.resizeTerminal(this.id, cols, rows);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.supervisor.closeTerminal(this.id);
    this.resolveEnded({ type: "closed" });
  }
}

export class UnkernelRuntimeInstance implements RuntimeInstance {
  private readonly client: GspClient;
  private readonly activeExecs = new Map<string, ActiveExec>();
  private readonly stoppedJobs = new Map<string, true>();
  private readonly limits: RuntimeCreateOptions["limits"];
  private readonly memoryMib: number;
  private readonly image: string;
  private readonly unsubscribeGsp: () => void;
  private phase: "new" | "starting" | "ready" | "destroying" | "stopped" | "lost" = "new";
  private readyPromise: Promise<GuestInfo> | undefined;
  private destroyPromise: Promise<StopEvidence> | undefined;
  private guestInfo: GuestInfo | undefined;
  private readonly portRelays = new Map<string, (seq: number, data_b64: string) => void>();
  private readonly portEarly = new Map<string, Array<[number, string]>>();
  private portEarlyBytes = 0;
  private portEarlyChunks = 0;
  private pendingPortPublishes = 0;
  private portEarlyOverflow = false;
  private readonly unsubscribePortData: () => void;

  constructor(
    private readonly supervisor: WorkerSupervisor,
    options: RuntimeCreateOptions,
  ) {
    this.memoryMib = options.memory_mib;
    this.image = options.image;
    this.limits = { ...options.limits };
    this.client = new GspClient(async (request) => {
      const response = await this.supervisor.sendGspRequest(request);
      if (!response.ok) {
        throw new GspClientError("Worker rejected the GSP send request.");
      }
    });
    this.unsubscribeGsp = this.supervisor.onGspMessage((message) => this.client.accept(message));
    this.unsubscribePortData = this.supervisor.onPortData((payload) => {
      const listener = this.portRelays.get(payload.relay_id);
      if (listener !== undefined) listener(payload.seq, payload.data_b64);
      else if (this.phase === "ready" && this.pendingPortPublishes > 0) {
        const dataBytes = Buffer.byteLength(payload.data_b64, "utf8");
        if (
          this.portEarlyOverflow ||
          this.portEarlyBytes + dataBytes > MAX_EARLY_PORT_DATA_BYTES ||
          this.portEarlyChunks >= MAX_EARLY_PORT_DATA_CHUNKS ||
          (!this.portEarly.has(payload.relay_id) && this.portEarly.size >= MAX_EARLY_PORT_RELAYS)
        ) {
          this.portEarlyOverflow = true;
          return;
        }
        const buffered = this.portEarly.get(payload.relay_id) ?? [];
        buffered.push([payload.seq, payload.data_b64]);
        this.portEarly.set(payload.relay_id, buffered);
        this.portEarlyBytes += dataBytes;
        this.portEarlyChunks += 1;
      }
    });
  }

  /** Host-process diagnostics for local gate tests; not part of the core runtime contract. */
  get workerPid(): number | undefined {
    return this.supervisor.pid;
  }

  /** Host-isolation diagnostics for local gate tests and doctor reporting. */
  get hostIsolationMode() {
    return this.supervisor.hostIsolationMode;
  }

  /** Effective host-isolation status after the worker scope probe. */
  get hostIsolationStatus() {
    return this.supervisor.hostIsolationStatus;
  }

  get hostIsolationScope() {
    return this.supervisor.hostIsolationScope;
  }

  get workerStderr(): string {
    return this.supervisor.stderrTail;
  }

  /** Resolves only after Node reports the worker process close event. */
  waitForWorkerExit(): Promise<WorkerExit> {
    return this.supervisor.exit;
  }

  ready(signal: AbortSignal): Promise<GuestInfo> {
    if (this.guestInfo)
      return Promise.resolve({ ...this.guestInfo, capabilities: [...this.guestInfo.capabilities] });
    if (this.readyPromise) return this.readyPromise;
    if (this.phase === "destroying" || this.phase === "stopped" || this.phase === "lost") {
      return Promise.reject(
        new CoreError("RUNTIME_LOST", "Unkernel worker cannot be started again."),
      );
    }
    this.phase = "starting";
    this.readyPromise = this.startWorker(signal);
    return this.readyPromise;
  }

  async exec(input: ValidatedExec, signal: AbortSignal): Promise<RuntimeExecResult> {
    // Admission runs before the readiness check: malformed input is refused
    // with the protocol code even when the guest is not booted yet.
    const reserved = RESERVED_ENV_NAMES as readonly string[];
    for (const name of Object.keys(input.env ?? {})) {
      if (reserved.includes(name)) {
        throw new CoreError(
          "INVALID_ARGUMENT",
          "Environment variable is reserved by the operator.",
        );
      }
    }
    if (Buffer.byteLength(input.command, "utf8") > 16_384) {
      throw new CoreError("QUOTA_EXCEEDED", "Guest command exceeds the GSP command limit.");
    }
    this.assertReady();
    if (!UuidSchema.safeParse(input.job_id).success) {
      throw new CoreError("INVALID_ARGUMENT", "Guest job ID must be a UUID.");
    }
    if (
      input.timeout_ms < 1 ||
      input.timeout_ms > this.limits.max_exec_ms ||
      input.max_output_bytes < 1 ||
      input.max_output_bytes > this.limits.max_output_bytes
    ) {
      throw new CoreError(
        "QUOTA_EXCEEDED",
        "Guest execution exceeds the effective sandbox limits.",
      );
    }

    const stdout: CapturedOutput = {
      chunks: [],
      retainedBytes: 0,
      observedBytes: 0,
      truncated: false,
    };
    const stderr: CapturedOutput = {
      chunks: [],
      retainedBytes: 0,
      observedBytes: 0,
      truncated: false,
    };
    const startedAt = performance.now();
    const terminal = this.requestGsp(
      "exec.start",
      {
        job_id: input.job_id,
        command: input.command,
        cwd: input.cwd,
        env: input.env,
        timeout_ms: input.timeout_ms,
        max_output_bytes: input.max_output_bytes,
        root: input.runAsRoot,
      },
      {
        timeoutMs: input.timeout_ms + CONTROL_TIMEOUT_MS,
        onEvent: (event) =>
          this.captureExecEvent(event, input.job_id, stdout, stderr, input.max_output_bytes),
      },
      signal,
    );
    this.activeExecs.set(input.job_id, { terminal });

    try {
      const response = await terminal;
      if (!response.ok) {
        const error = guestError(response.error);
        if (error.code === "RUNTIME_LOST") await this.failAndStop(error.message);
        // An admission error (INVALID_ARGUMENT, BUSY, ...) never starts a
        // process group, so it must not be remembered as confirmed stop.
        throw error;
      }
      const result = ExecResultPayloadSchema.parse(response.payload);
      if (
        result.job_id !== input.job_id ||
        !Number.isSafeInteger(result.stdout_bytes) ||
        !Number.isSafeInteger(result.stderr_bytes) ||
        result.stdout_bytes < stdout.observedBytes ||
        result.stderr_bytes < stderr.observedBytes
      ) {
        await this.failAndStop("Guest execution response did not match the observed output.");
        throw new CoreError("RUNTIME_LOST", "Guest execution response was inconsistent.", {
          retryable: true,
        });
      }

      if (result.termination === "cancelled" || result.termination === "timeout") {
        this.rememberStoppedJob(input.job_id);
      }
      const runtimeResult: RuntimeExecResult = {
        job_id: result.job_id,
        exit_code: result.exit_code,
        signal: result.signal,
        duration_ms: Math.max(0, Math.floor(performance.now() - startedAt)),
        stdout_b64: outputBytes(stdout).toString("base64"),
        stderr_b64: outputBytes(stderr).toString("base64"),
        stdout_bytes: result.stdout_bytes,
        stderr_bytes: result.stderr_bytes,
        stdout_truncated:
          result.stdout_truncated || stdout.truncated || result.stdout_bytes > stdout.retainedBytes,
        stderr_truncated:
          result.stderr_truncated || stderr.truncated || result.stderr_bytes > stderr.retainedBytes,
        termination: result.termination,
      };
      if (result.termination === "runtime_lost")
        await this.failAndStop("Guest reported runtime loss.");
      return runtimeResult;
    } finally {
      this.activeExecs.delete(input.job_id);
    }
  }

  async cancel(jobId: string): Promise<StopEvidence> {
    if (!UuidSchema.safeParse(jobId).success) return "unconfirmed";
    if (this.stoppedJobs.has(jobId)) return "process_group_stopped";
    if (this.phase === "stopped" || this.phase === "lost" || this.phase === "destroying") {
      return this.destroy();
    }
    const active = this.activeExecs.get(jobId);
    if (!active || this.phase !== "ready") return "unconfirmed";

    try {
      const cancelResponse = await this.requestGsp("exec.cancel", { job_id: jobId });
      if (!cancelResponse.ok) return this.destroy();
      const terminal = await this.waitForTerminal(active.terminal, CONTROL_TIMEOUT_MS);
      if (!terminal.ok) return this.destroy();
      const result = ExecResultPayloadSchema.parse(terminal.payload);
      if (
        result.job_id === jobId &&
        (result.termination === "cancelled" || result.termination === "timeout")
      ) {
        this.rememberStoppedJob(jobId);
        return "process_group_stopped";
      }
    } catch {
      return this.destroy();
    }
    return this.destroy();
  }

  async readFile(path: string, signal: AbortSignal): Promise<Uint8Array> {
    parseGuestPath(path, "file");
    this.assertReady();
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    const response = await this.requestGsp(
      "fs.read",
      { path, max_bytes: this.limits.max_file_bytes },
      {
        onEvent: (event) => {
          if (event.op !== "fs.read.chunk") {
            throw new CoreError("RUNTIME_LOST", "Guest sent an unexpected file read event.");
          }
          const bytes = decodeCanonicalBase64(event.payload.data_b64);
          if (receivedBytes + bytes.byteLength > this.limits.max_file_bytes) {
            throw new CoreError(
              "RUNTIME_LOST",
              "Guest file read exceeded the configured byte limit.",
            );
          }
          receivedBytes += bytes.byteLength;
          chunks.push(bytes);
        },
      },
      signal,
    );
    const success = await this.requireSuccess(response);
    const result = FileReadPayloadSchema.parse(success.payload);
    const data = Buffer.concat(chunks, receivedBytes);
    if (!matchesFileIntegrity(data, result.size_bytes, result.sha256)) {
      await this.failAndStop("Guest file read size or digest did not match the received bytes.");
      throw new CoreError("RUNTIME_LOST", "Guest file read failed local integrity checks.", {
        retryable: true,
      });
    }
    return Uint8Array.from(data);
  }

  async writeFile(
    path: string,
    data: Uint8Array,
    overwrite: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    return this.writeTransfer(path, Buffer.from(data), data, overwrite, false, signal);
  }

  /** Appends bytes with a final-file digest and an atomic guest-side commit. */
  async appendFile(path: string, data: Uint8Array, signal: AbortSignal): Promise<void> {
    parseGuestPath(path, "file");
    this.assertReady();
    const existing = await this.readFile(path, signal);
    const fullBytes = Buffer.concat([Buffer.from(existing), Buffer.from(data)]);
    if (fullBytes.byteLength > this.limits.max_file_bytes) {
      throw new CoreError(
        "QUOTA_EXCEEDED",
        "Guest file after append exceeds the effective transfer limit.",
      );
    }
    return this.writeTransfer(path, fullBytes, data, true, true, signal);
  }

  private async writeTransfer(
    path: string,
    bytes: Buffer,
    chunkBytes: Uint8Array,
    overwrite: boolean,
    append: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    parseGuestPath(path, "file");
    this.assertReady();
    if (bytes.byteLength > this.limits.max_file_bytes || bytes.byteLength > MAX_GSP_FILE_BYTES) {
      throw new CoreError("QUOTA_EXCEEDED", "Guest file exceeds the effective transfer limit.");
    }
    const digest = sha256Bytes(bytes);
    const transferId = randomUUID();
    let transferStarted = false;
    let committed = false;

    try {
      const begin = await this.requestGsp(
        "fs.write.begin",
        {
          transfer_id: transferId,
          path,
          overwrite,
          ...(append ? { append: true } : {}),
          size_bytes: bytes.byteLength,
          sha256: digest,
        },
        {},
        signal,
      );
      const beginSuccess = await this.requireSuccess(begin);
      const beginPayload = TransferBeginPayloadSchema.parse(beginSuccess.payload);
      if (beginPayload.transfer_id !== transferId) {
        await this.failAndStop("Guest write transfer began with a mismatched ID.");
        throw new CoreError("RUNTIME_LOST", "Guest write transfer response was inconsistent.");
      }
      transferStarted = true;

      let sequence = 0;
      for (let offset = 0; offset < chunkBytes.byteLength; offset += MAX_GSP_CHUNK_BYTES) {
        const chunk = chunkBytes.subarray(
          offset,
          Math.min(chunkBytes.byteLength, offset + MAX_GSP_CHUNK_BYTES),
        );
        const response = await this.requestGsp(
          "fs.write.chunk",
          {
            transfer_id: transferId,
            seq: sequence,
            data_b64: Buffer.from(chunk).toString("base64"),
          },
          {},
          signal,
        );
        const success = await this.requireSuccess(response);
        const acknowledgement = TransferChunkPayloadSchema.parse(success.payload);
        if (acknowledgement.transfer_id !== transferId || acknowledgement.seq !== sequence) {
          await this.failAndStop("Guest acknowledged a different file transfer chunk.");
          throw new CoreError(
            "RUNTIME_LOST",
            "Guest write transfer acknowledgement was inconsistent.",
          );
        }
        sequence += 1;
      }

      const commit = await this.requestGsp(
        "fs.write.commit",
        { transfer_id: transferId },
        {},
        signal,
      );
      const commitSuccess = await this.requireSuccess(commit);
      const committedFile = FileWriteCommitPayloadSchema.parse(commitSuccess.payload);
      if (!matchesFileIntegrity(bytes, committedFile.size_bytes, committedFile.sha256)) {
        await this.failAndStop("Guest write commit did not match the source size and digest.");
        throw new CoreError("RUNTIME_LOST", "Guest file write failed local integrity checks.", {
          retryable: true,
        });
      }
      committed = true;
    } catch (error) {
      if (transferStarted && !committed && !signal.aborted && this.phase === "ready") {
        await this.abortTransfer(transferId);
      }
      throw error;
    }
  }

  async listFiles(
    path: string,
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<BoundedDirectoryListing> {
    parseGuestPath(path, "directory");
    this.assertReady();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new CoreError("INVALID_ARGUMENT", "Directory page limit must be between 1 and 100.");
    }
    const previous = cursor === null ? undefined : parseRuntimeCursor(cursor);
    const entries: DirectoryEntry[] = [];
    const response = await this.requestGsp(
      "fs.list",
      { path, max_entries: MAX_DIRECTORY_ENTRIES },
      {
        onEvent: (event) => {
          if (event.op !== "fs.list.chunk") {
            throw new CoreError(
              "RUNTIME_LOST",
              "Guest sent an unexpected directory listing event.",
            );
          }
          if (entries.length + event.payload.entries.length > MAX_DIRECTORY_ENTRIES) {
            throw new CoreError(
              "RUNTIME_LOST",
              "Guest directory snapshot exceeded its entry limit.",
            );
          }
          entries.push(...event.payload.entries);
        },
      },
      signal,
    );
    const success = await this.requireSuccess(response);
    const result = DirectoryListPayloadSchema.parse(success.payload);
    if (entries.length !== result.total) {
      await this.failAndStop("Guest directory snapshot total did not match its chunks.");
      throw new CoreError("RUNTIME_LOST", "Guest directory snapshot was incomplete.", {
        retryable: true,
      });
    }
    if (previous && previous.generation !== result.generation) {
      throw new CoreError(
        "CONFLICT",
        "Guest directory changed during pagination; restart listing.",
      );
    }
    if (previous && previous.offset >= result.total) {
      throw new CoreError("CONFLICT", "Guest directory cursor is outside the current snapshot.");
    }

    const safeEntries = validateDirectoryEntries(entries);
    const offset = previous?.offset ?? 0;
    const page = safeEntries.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      entries: page,
      generation: result.generation,
      next_cursor:
        nextOffset < result.total ? makeRuntimeCursor(result.generation, nextOffset) : null,
    };
  }

  async openTerminal(
    options: { shell: TerminalShell },
    signal: AbortSignal,
  ): Promise<RuntimeTerminal> {
    this.assertReady();
    if (signal.aborted) throw abortError();
    if (!TERMINAL_SHELLS.includes(options.shell)) {
      throw new CoreError("INVALID_ARGUMENT", "Terminal shell profile is not allowed.");
    }
    const opened = await this.supervisor.openTerminal(options.shell);
    return new UnkernelTerminal(this.supervisor, opened);
  }

  async health(): Promise<RuntimeHealth> {
    if (this.phase !== "ready" || this.supervisor.failure) {
      return { status: this.phase === "new" || this.phase === "starting" ? "degraded" : "lost" };
    }
    try {
      const response = await this.requestGsp("ping", {}, { timeoutMs: CONTROL_TIMEOUT_MS });
      if (response.ok) return { status: "healthy" };
      const error = guestError(response.error);
      if (error.code === "RUNTIME_LOST") await this.failAndStop(error.message);
      return { status: this.phase === "ready" ? "degraded" : "lost", detail: error.code };
    } catch {
      return {
        status: this.phase === "ready" && !this.supervisor.failure ? "degraded" : "lost",
        detail: "Guest ping did not complete successfully.",
      };
    }
  }

  async publishPort(
    guestPort: number,
    onData: (seq: number, data_b64: string) => void,
  ): Promise<{ relay_id: string }> {
    this.assertReady();
    this.pendingPortPublishes += 1;
    try {
      const response = await this.requireSuccess(
        await this.requestGsp("port.publish", { guest_port: guestPort }),
      );
      const relayId = (response.payload as { relay_id?: string } | undefined)?.relay_id;
      if (typeof relayId !== "string") {
        throw new CoreError("RUNTIME_LOST", "Guest port relay response missed the relay id.");
      }
      if (this.phase !== "ready") {
        await this.closePort(relayId);
        throw new CoreError("RUNTIME_LOST", "Guest runtime stopped while publishing a port.");
      }
      if (this.portEarlyOverflow) {
        await this.closePort(relayId);
        throw new CoreError("QUOTA_EXCEEDED", "Early guest port data exceeded its buffer limit.");
      }
      this.portRelays.set(relayId, onData);
      const early = this.portEarly.get(relayId) ?? [];
      this.portEarly.delete(relayId);
      for (const [seq, dataB64] of early) {
        this.portEarlyBytes -= Buffer.byteLength(dataB64, "utf8");
        this.portEarlyChunks -= 1;
        onData(seq, dataB64);
      }
      return { relay_id: relayId };
    } finally {
      this.pendingPortPublishes -= 1;
      if (this.pendingPortPublishes === 0) {
        this.portEarly.clear();
        this.portEarlyBytes = 0;
        this.portEarlyChunks = 0;
        this.portEarlyOverflow = false;
      }
    }
  }

  async writePort(relayId: string, data: Uint8Array): Promise<void> {
    this.assertReady();
    if (!this.portRelays.has(relayId)) {
      throw new CoreError("NOT_FOUND", "The port relay is not open in this sandbox.");
    }
    await this.requestGsp("port.write", {
      relay_id: relayId,
      seq: 0,
      data_b64: Buffer.from(data).toString("base64"),
    });
  }

  async closePort(relayId: string): Promise<void> {
    this.portRelays.delete(relayId);
    const early = this.portEarly.get(relayId);
    if (early) {
      for (const [, dataB64] of early) {
        this.portEarlyBytes -= Buffer.byteLength(dataB64, "utf8");
      }
      this.portEarlyChunks -= early.length;
    }
    this.portEarly.delete(relayId);
    if (this.phase !== "ready") return; // the guest is already gone
    try {
      await this.requestGsp("port.close", { relay_id: relayId });
    } catch {
      // Best effort: the relay dies with the guest if the close cannot be sent.
    }
  }

  destroy(): Promise<StopEvidence> {
    if (this.phase === "stopped") return Promise.resolve("runtime_stopped");
    if (this.destroyPromise) return this.destroyPromise;
    const wasReady = this.phase === "ready" && this.guestInfo !== undefined;
    this.phase = "destroying";
    this.destroyPromise = (async () => {
      if (wasReady) {
        try {
          this.supervisor.expectWorkerExit();
          const response = await this.client.request(
            "runtime.shutdown",
            {},
            { timeoutMs: CONTROL_TIMEOUT_MS },
          );
          if (!response.ok) this.phase = "lost";
        } catch {
          this.phase = "lost";
        }
      }
      this.client.close("Runtime instance is stopping.");
      this.unsubscribeGsp();
      this.unsubscribePortData();
      this.portRelays.clear();
      this.portEarly.clear();
      this.portEarlyBytes = 0;
      this.portEarlyChunks = 0;
      this.portEarlyOverflow = false;
      const result = await this.supervisor.destroy().catch((): WorkerStopResult => "unconfirmed");
      this.phase = result === "runtime_stopped" ? "stopped" : "lost";
      if (result === "unconfirmed") this.destroyPromise = undefined;
      return result;
    })();
    return this.destroyPromise;
  }

  private async startWorker(signal: AbortSignal): Promise<GuestInfo> {
    try {
      const guest = await this.supervisor.start(this.memoryMib, signal);
      if (
        guest.guest_protocol !== GSP_V02_VERSION ||
        guest.image_id !== this.image ||
        guest.arch !== "aarch64" ||
        guest.capabilities.some((capability) => !this.supportedCapabilities().includes(capability))
      ) {
        await this.failAndStop("Worker guest information did not match the Unkernel profile.");
        throw new CoreError(
          "RUNTIME_LOST",
          "Worker guest information did not match the Unkernel profile.",
        );
      }
      this.guestInfo = {
        guest_protocol: guest.guest_protocol,
        image_id: guest.image_id,
        image_digest: guest.image_digest,
        arch: guest.arch,
        capabilities: [...guest.capabilities],
      };
      this.phase = "ready";
      void this.supervisor.exit.then(() => {
        if (this.phase === "ready") {
          this.phase = "lost";
          this.client.close("Worker exited unexpectedly.");
        }
      });
      return { ...this.guestInfo, capabilities: [...this.guestInfo.capabilities] };
    } catch (error) {
      if (this.phase !== "stopped") this.phase = "lost";
      this.client.close("Worker did not complete guest readiness.");
      throw error;
    }
  }

  private supportedCapabilities(): Capability[] {
    return [...UNKERNEL_CAPABILITIES];
  }

  private assertReady(): void {
    if (this.phase !== "ready" || !this.guestInfo) {
      throw new CoreError("RUNTIME_LOST", "Guest runtime is not ready.", { retryable: true });
    }
  }

  private async requestGsp<Op extends GspRequestOp>(
    op: Op,
    payload: GspRequestPayload<Op>,
    options: GspRequestOptions = {},
    signal?: AbortSignal,
  ): Promise<GspResponse> {
    this.assertReady();
    if (signal?.aborted) {
      await this.destroy();
      throw new CoreError("RUNTIME_LOST", "Guest operation was interrupted by sandbox shutdown.", {
        retryable: true,
      });
    }
    const request = this.client.request<Op>(op, payload as never, options);
    try {
      return await this.withAbort(request, signal);
    } catch (error) {
      if (signal?.aborted) {
        const evidence = await this.destroy();
        throw new CoreError(
          "RUNTIME_LOST",
          "Guest operation was interrupted by sandbox shutdown.",
          {
            retryable: true,
            details: { stop_evidence: evidence },
          },
        );
      }
      if (error instanceof GspClientError) {
        const evidence = await this.failAndStop(error.message);
        throw new CoreError("RUNTIME_LOST", "Guest GSP communication failed.", {
          retryable: true,
          details: { stop_evidence: evidence },
        });
      }
      throw error;
    }
  }

  private async requireSuccess(response: GspResponse): Promise<Extract<GspResponse, { ok: true }>> {
    if (response.ok) return response;
    const error = guestError(response.error);
    if (error.code === "RUNTIME_LOST") await this.failAndStop(error.message);
    throw error;
  }

  private async failAndStop(reason: string): Promise<StopEvidence> {
    this.phase = "lost";
    this.client.close(reason);
    return this.destroy();
  }

  private captureExecEvent(
    event: GspEvent,
    jobId: string,
    stdout: CapturedOutput,
    stderr: CapturedOutput,
    limit: number,
  ): void {
    if (event.op !== "exec.chunk" || event.payload.job_id !== jobId) {
      throw new CoreError("RUNTIME_LOST", "Guest execution chunk did not match its job.");
    }
    const chunk = decodeCanonicalBase64(event.payload.data_b64);
    captureChunk(event.payload.stream === "stdout" ? stdout : stderr, chunk, limit);
  }

  private async abortTransfer(transferId: string): Promise<void> {
    try {
      const response = await this.requestGsp("fs.write.abort", { transfer_id: transferId });
      if (!response.ok) await this.failAndStop("Guest rejected file transfer cleanup.");
    } catch {
      await this.failAndStop("Guest file transfer cleanup could not be confirmed.");
    }
  }

  private rememberStoppedJob(jobId: string): void {
    this.stoppedJobs.delete(jobId);
    this.stoppedJobs.set(jobId, true);
    while (this.stoppedJobs.size > MAX_RETAINED_STOPPED_JOBS) {
      const oldest = this.stoppedJobs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.stoppedJobs.delete(oldest);
    }
  }

  private async waitForTerminal(
    promise: Promise<GspResponse>,
    timeoutMs: number,
  ): Promise<GspResponse> {
    return new Promise<GspResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      const timer = setTimeout(
        () => finish(new Error("Guest cancellation did not reach a terminal result.")),
        timeoutMs,
      );
      const finish = (error?: Error, response?: GspResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) rejectPromise(error);
        else if (response) resolvePromise(response);
        else rejectPromise(new Error("Guest execution result was empty."));
      };
      promise.then(
        (response) => finish(undefined, response),
        (error: unknown) =>
          finish(error instanceof Error ? error : new Error("Guest execution failed.")),
      );
    });
  }

  private async withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) throw abortError();
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (error) rejectPromise(error);
        else resolvePromise(value as T);
      };
      const onAbort = () => finish(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => finish(undefined, value),
        (error: unknown) =>
          finish(error instanceof Error ? error : new Error("Guest request failed.")),
      );
      if (signal.aborted) onAbort();
    });
  }
}
