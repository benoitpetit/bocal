import { Buffer } from "node:buffer";
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ErrorCode, type GspV02Message, GspV02RequestSchema } from "@bocal/protocol";
import {
  buildConfiguredWorkerSandboxInvocation,
  type HostIsolationMode,
  type HostIsolationStatus,
  normalizeHostIsolationMode,
  readWorkerIdentity,
  resolveHostIsolation,
  resourceLimitExitReason,
} from "./host-isolation.js";
import {
  buildSystemdWorkerInvocation,
  probeSetprivSeccompSupport,
  probeSystemdResourceControls,
  probeWorkerSandbox,
  setprivPath,
  stopSystemdWorkerScope,
  systemctlPath,
  systemdManagerEnvironment,
  systemdRunPath,
  systemEnvPath,
  unsharePath,
  workerShellPath,
} from "./host-resources.js";
import {
  type IpcGuestInfo,
  type IpcMessage,
  type IpcRequest,
  type IpcResponse,
  MAX_TERMINAL_CHUNK_BYTES,
  parseIpcMessage,
  TERMINAL_END_SCHEMA,
  TERMINAL_SHELLS,
  type TerminalEnd,
  type TerminalShell,
} from "./ipc.js";
import { buildSeccompFilter } from "./seccomp.js";

type GspRequest = Extract<GspV02Message, { type: "request" }>;

const BOOT_TIMEOUT_MS = 90_000;
const CONTROL_TIMEOUT_MS = 5_000;
const TERMINAL_CONTROL_TIMEOUT_MS = 60_000;
const TERMINAL_READ_TIMEOUT_MS = 300_000;
const GRACEFUL_STOP_MS = 5_000;
const SIGTERM_WAIT_MS = 1_000;
const SIGKILL_WAIT_MS = 5_000;
const STDERR_TAIL_BYTES = 16_384;
const MAX_PENDING_GSP_REQUESTS = 64;
const WORKER_TEST_FIXTURES = new Set([
  "protocol-worker.mjs",
  "env-worker.mjs",
  "stale-generation-worker.mjs",
  "slow-worker.mjs",
  "stuck-worker.mjs",
  "systemd-descendant-worker.mjs",
  "terminal-worker.mjs",
  "trusted-manifest-worker.mjs",
  "identity-worker.mjs",
  "evasion-worker.mjs",
  "net-worker.mjs",
]);
const HOST_RESOURCE_MODES = new Set(["auto", "required", "disabled"]);

export type WorkerHostResourceControl = "none" | "systemd-cgroup";

export function isRootWorkerUser(effectiveUid: number | undefined): boolean {
  return effectiveUid === 0;
}

const cachedSystemdResourceControls = new Map<string, Promise<boolean>>();
const cachedHostIsolation = new Map<string, Promise<boolean>>();
let fallbackWarningWritten = false;

export function isolationProbeCacheKey(
  managerEnvironment: Record<string, string>,
  trustedManifestPath?: string,
  repositoryRoot?: string,
  tempDirectory?: string,
): string {
  return JSON.stringify([
    managerEnvironment,
    trustedManifestPath ?? null,
    repositoryRoot ?? null,
    tempDirectory ?? null,
  ]);
}

function systemdProbeCacheKey(
  systemdPath: string,
  systemctl: string,
  managerEnvironment: Record<string, string>,
): string {
  return JSON.stringify([systemdPath, systemctl, managerEnvironment]);
}

function getSystemdResourceControlAvailability(
  systemdPath: string,
  systemctl: string,
  managerEnvironment: Record<string, string>,
): Promise<boolean> {
  const key = systemdProbeCacheKey(systemdPath, systemctl, managerEnvironment);
  let cached = cachedSystemdResourceControls.get(key);
  if (!cached) {
    cached = probeSystemdResourceControls(systemdPath, systemctl, managerEnvironment);
    cachedSystemdResourceControls.set(key, cached);
  }
  return cached;
}

function getHostIsolationAvailability(
  managerEnvironment: Record<string, string>,
  trustedManifestPath: string | undefined,
  repositoryRoot: string,
  tempDirectory?: string,
): Promise<boolean> {
  const key = isolationProbeCacheKey(
    managerEnvironment,
    trustedManifestPath,
    repositoryRoot,
    tempDirectory,
  );
  let cached = cachedHostIsolation.get(key);
  if (!cached) {
    cached = probeWorkerSandbox(
      managerEnvironment,
      trustedManifestPath,
      repositoryRoot,
      tempDirectory,
    );
    cachedHostIsolation.set(key, cached);
  }
  return cached;
}

export type WorkerExit = { code: number | null; signal: NodeJS.Signals | null };
export type WorkerStopResult = "runtime_stopped" | "unconfirmed";

export interface WorkerTerminalOpen {
  terminal_id: string;
  shell: TerminalShell;
  cols: number;
  rows: number;
}

export interface WorkerTerminalRead {
  data: Uint8Array;
  ended: TerminalEnd | false;
}

export interface WorkerSupervisorOptions {
  /** Selects one checked-in process-control fixture; arbitrary worker paths are rejected. */
  workerEntryForTests?: string;
  /** Test-only environment entries; keys are allowlisted to avoid secret leakage. */
  workerEnvironmentForTests?: Record<string, string>;
  /** Shortens the parent deadline for real-worker timeout tests; production defaults to 90 seconds. */
  bootTimeoutMsForTests?: number;
  gracefulStopMsForTests?: number;
  sigtermWaitMsForTests?: number;
  sigkillWaitMsForTests?: number;
  imageDirectory?: string;
  /** Private scratch directory forwarded to the worker as TMPDIR. */
  workerTempDirectory?: string;
  expectedManifestSha256?: string;
  trustedManifestPath?: string;
  /** M5: JSON array of operator trust keys for a signed third-party image. */
  imageTrustKeysJson?: string;
  /** Linux per-worker cgroup limits; auto uses them only when systemd confirms support. */
  hostResourceLimits?: "auto" | "required" | "disabled";
  /** Requires the hardened systemd worker scope when set to required. */
  hostIsolation?: HostIsolationMode;
  /** Host-side, allowlisted proxy used for guest-initiated network requests. */
  netRequest?: (input: {
    url: string;
    method: "GET" | "HEAD";
    timeout_ms: number;
  }) => Promise<
    | { ok: true; response: { status: number; content_type: string; body_b64: string } }
    | { ok: false; error: { code: ErrorCode; message: string; retryable: boolean } }
  >;
}

export class WorkerSupervisorError extends Error {
  readonly stopEvidence: WorkerStopResult | undefined;

  constructor(message: string, options: { cause?: unknown; stopEvidence?: WorkerStopResult } = {}) {
    super(message, { cause: options.cause });
    this.name = "WorkerSupervisorError";
    this.stopEvidence = options.stopEvidence;
  }
}

interface PendingRequest {
  op: IpcRequest["op"];
  resolve: (response: IpcResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal | undefined;
  onAbort?: (() => void) | undefined;
}

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function asError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(fallback);
}

function decodeTerminalData(value: string): Uint8Array {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || bytes.byteLength > MAX_TERMINAL_CHUNK_BYTES) {
    throw new WorkerSupervisorError("Worker terminal returned an invalid base64 chunk.");
  }
  return Uint8Array.from(bytes);
}

function workerRepositoryRoot(packageRoot: string): string {
  const bocalPackageRoot = resolve(packageRoot, "../../..");
  const bundledNodeModulesRoot = resolve(bocalPackageRoot, "..");
  const isBundledNpmRuntime =
    basename(packageRoot) === "runtime-unkernel" &&
    basename(dirname(packageRoot)) === "@bocal" &&
    basename(resolve(packageRoot, "../..")) === "node_modules" &&
    basename(bocalPackageRoot) === "bocal" &&
    basename(bundledNodeModulesRoot) === "node_modules";
  return isBundledNpmRuntime ? bundledNodeModulesRoot : resolve(packageRoot, "../..");
}

export class WorkerSupervisor {
  readonly generation: number;

  private readonly workerEntryForTests: string | undefined;
  private readonly workerEnvironmentForTests: Record<string, string> | undefined;
  private readonly bootTimeoutMs: number;
  private readonly gracefulStopMs: number;
  private readonly sigtermWaitMs: number;
  private readonly sigkillWaitMs: number;
  private readonly imageDirectory: string | undefined;
  private readonly workerTempDirectory: string | undefined;
  private readonly expectedManifestSha256: string | undefined;
  private readonly imageTrustKeysJson: string | undefined;
  private readonly trustedManifestPath: string | undefined;
  private readonly hostResourceLimits: "auto" | "required" | "disabled";
  private readonly hostIsolation: HostIsolationMode;
  private child?: ChildProcess;
  private spawnPromise: Promise<void> | undefined;
  private closePromise?: Promise<WorkerExit>;
  private resolveClose?: (exit: WorkerExit) => void;
  private closed = false;
  private started = false;
  private destroyRequested = false;
  private destroyPromise: Promise<WorkerStopResult> | undefined;
  private firstFailure?: string;
  private stderrBytes = Buffer.alloc(0);
  private readonly pending = new Map<string, PendingRequest>();
  /** Reads abandoned on timeout/abort; their late responses must be ignored. */
  private readonly abandonedRequestIds = new Set<string>();
  private readonly gspByIpcRequest = new Map<string, string>();
  private readonly ipcByGspId = new Map<string, string>();
  private readonly portDataListeners = new Set<
    (payload: { relay_id: string; seq: number; data_b64: string }) => void
  >();
  private readonly gspListeners = new Set<(message: GspV02Message) => void>();
  private workerResourceControl: WorkerHostResourceControl = "none";
  private workerHostIsolation: HostIsolationStatus = "disabled";
  private workerResourceScope: string | undefined;
  private seccompFilterPath: string | undefined;
  private workerScopeCleanupConfirmed = true;
  private workerManagerEnvironment: Record<string, string> | undefined;
  private closeHandling = false;
  private readonly options: WorkerSupervisorOptions;

  constructor(generation: number, options: WorkerSupervisorOptions = {}) {
    this.options = options;
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new RangeError("Worker generation must be a positive safe integer.");
    }
    if (options.workerEntryForTests && !WORKER_TEST_FIXTURES.has(options.workerEntryForTests)) {
      throw new TypeError("Worker test entry must be a fixed checked-in fixture name.");
    }
    if (options.workerEnvironmentForTests !== undefined) {
      for (const [name, value] of Object.entries(options.workerEnvironmentForTests)) {
        if (
          !["BOCAL_TEST_HOME", "BOCAL_EVASION_MARKER"].includes(name) ||
          !value ||
          value.includes("\0")
        ) {
          throw new TypeError("Test worker environment entries are not allowlisted.");
        }
      }
    }
    if (
      options.bootTimeoutMsForTests !== undefined &&
      (!Number.isSafeInteger(options.bootTimeoutMsForTests) ||
        options.bootTimeoutMsForTests < 1 ||
        options.bootTimeoutMsForTests > BOOT_TIMEOUT_MS)
    ) {
      throw new RangeError("Test boot timeout must be between 1 and 90000 milliseconds.");
    }
    for (const [value, label] of [
      [options.gracefulStopMsForTests, "graceful stop"],
      [options.sigtermWaitMsForTests, "SIGTERM wait"],
      [options.sigkillWaitMsForTests, "SIGKILL wait"],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 30_000)) {
        throw new RangeError(`Test ${label} timeout must be between 1 and 30000 milliseconds.`);
      }
    }
    if (options.imageDirectory !== undefined && !isAbsolute(options.imageDirectory)) {
      throw new TypeError("Worker image directory must be an absolute path.");
    }
    if (options.workerTempDirectory !== undefined && !isAbsolute(options.workerTempDirectory)) {
      throw new TypeError("Worker temp directory must be an absolute path.");
    }
    this.workerTempDirectory = options.workerTempDirectory;
    if (
      options.expectedManifestSha256 !== undefined &&
      !/^[a-f0-9]{64}$/.test(options.expectedManifestSha256)
    ) {
      throw new TypeError("Expected image manifest digest must be a lowercase SHA-256 value.");
    }
    if (
      options.hostResourceLimits !== undefined &&
      !HOST_RESOURCE_MODES.has(options.hostResourceLimits)
    ) {
      throw new TypeError("Worker host resource mode must be auto, required, or disabled.");
    }
    this.hostIsolation = normalizeHostIsolationMode(options.hostIsolation);
    this.generation = generation;
    this.workerEntryForTests = options.workerEntryForTests;
    this.workerEnvironmentForTests = options.workerEnvironmentForTests;
    this.bootTimeoutMs = options.bootTimeoutMsForTests ?? BOOT_TIMEOUT_MS;
    this.gracefulStopMs = options.gracefulStopMsForTests ?? GRACEFUL_STOP_MS;
    this.sigtermWaitMs = options.sigtermWaitMsForTests ?? SIGTERM_WAIT_MS;
    this.sigkillWaitMs = options.sigkillWaitMsForTests ?? SIGKILL_WAIT_MS;
    this.imageDirectory = options.imageDirectory;
    this.expectedManifestSha256 = options.expectedManifestSha256;
    this.trustedManifestPath = options.trustedManifestPath;
    this.imageTrustKeysJson = options.imageTrustKeysJson;
    this.hostResourceLimits = options.hostResourceLimits ?? "auto";
  }

  get hostIsolationMode(): HostIsolationMode {
    return this.hostIsolation;
  }

  get hostIsolationStatus(): HostIsolationStatus {
    return this.workerHostIsolation;
  }

  get hostIsolationScope(): string | undefined {
    return this.workerResourceScope;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /**
   * A6: the last STDERR_TAIL_BYTES of the worker's stderr, for diagnostics.
   * Sensitivity: guest-controlled output (command stdout/stderr, boot console)
   * can reach the worker's stderr, so this tail may contain guest data or
   * operational metadata. It is exposed only through host-side diagnostics
   * (doctor, real-guest test failure reports) and must never be returned in an
   * MCP tool response or written to the audit log.
   */
  get stderrTail(): string {
    let text = this.stderrBytes.toString("utf8");
    while (Buffer.byteLength(text, "utf8") > STDERR_TAIL_BYTES) text = text.slice(1);
    return text;
  }

  get failure(): string | undefined {
    return this.firstFailure;
  }

  get hostResourceControl(): WorkerHostResourceControl {
    return this.workerResourceControl;
  }

  get hostResourceScope(): string | undefined {
    return this.workerResourceScope;
  }

  get exit(): Promise<WorkerExit> {
    return this.closePromise ?? Promise.resolve({ code: null, signal: null });
  }

  async start(memoryMib: number, signal?: AbortSignal): Promise<IpcGuestInfo> {
    if (isRootWorkerUser(process.geteuid?.())) {
      throw new WorkerSupervisorError("Bocal refuses to launch sandbox workers as root.");
    }
    if (this.started) throw new WorkerSupervisorError("Worker supervisor has already started.");
    if (signal?.aborted) throw abortError();
    this.started = true;

    try {
      const spawnPromise = Promise.resolve().then(() => this.spawnWorker(signal));
      this.spawnPromise = spawnPromise;
      try {
        await spawnPromise;
      } finally {
        if (this.spawnPromise === spawnPromise) this.spawnPromise = undefined;
      }
      const response = await this.requestInternal(
        "boot",
        { memory_mib: memoryMib },
        { timeoutMs: this.bootTimeoutMs, signal },
      );
      if (!response.ok) {
        throw new WorkerSupervisorError(
          `Worker boot failed: ${response.error.code}: ${response.error.message}`,
        );
      }
      if (response.op !== "boot") {
        throw new WorkerSupervisorError("Worker returned a mismatched boot response.");
      }
      return response.payload.guest_info;
    } catch (error) {
      const failure = asError(error, "Worker boot failed.");
      const stopEvidence = await this.destroy();
      if (stopEvidence === "unconfirmed") {
        throw new WorkerSupervisorError("Worker startup failed and process exit is unconfirmed.", {
          cause: failure,
          stopEvidence,
        });
      }
      throw failure;
    }
  }

  request(
    op: "gsp.send",
    payload: Extract<IpcRequest, { op: "gsp.send" }>["payload"],
    signal?: AbortSignal,
  ): Promise<IpcResponse> {
    if (op !== "gsp.send") throw new TypeError("Unsupported worker request operation.");
    return this.sendGspRequest(payload.message, signal);
  }

  async sendGspRequest(message: GspRequest, signal?: AbortSignal): Promise<IpcResponse> {
    GspV02RequestSchema.parse(message);
    if (this.ipcByGspId.has(message.id)) {
      throw new WorkerSupervisorError("Duplicate active GSP request ID.");
    }
    if (this.ipcByGspId.size >= MAX_PENDING_GSP_REQUESTS) {
      throw new WorkerSupervisorError("Too many GSP requests are pending.");
    }
    if (signal?.aborted) throw abortError();

    const requestId = randomUUID();
    this.ipcByGspId.set(message.id, requestId);
    this.gspByIpcRequest.set(requestId, message.id);
    try {
      const response = await this.requestInternal(
        "gsp.send",
        { message },
        { timeoutMs: CONTROL_TIMEOUT_MS, signal, requestId },
      );
      if (!response.ok) this.finishGspCorrelation(requestId);
      return response;
    } catch (error) {
      this.finishGspCorrelation(requestId);
      this.poison(error);
      throw error;
    }
  }

  async openTerminal(shell: TerminalShell, signal?: AbortSignal): Promise<WorkerTerminalOpen> {
    if (!TERMINAL_SHELLS.includes(shell)) {
      throw new TypeError("Worker terminal shell must be an allowlisted profile.");
    }
    const response = await this.requestInternal(
      "terminal.open",
      { shell },
      { timeoutMs: TERMINAL_CONTROL_TIMEOUT_MS, signal },
    );
    if (!response.ok) {
      throw new WorkerSupervisorError(
        `Worker terminal open failed: ${response.error.code}: ${response.error.message}`,
      );
    }
    if (response.op !== "terminal.open") {
      throw new WorkerSupervisorError("Worker terminal open response operation did not match.");
    }
    return { ...response.payload };
  }

  async writeTerminal(terminalId: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (data.byteLength > MAX_TERMINAL_CHUNK_BYTES) {
      throw new RangeError(`Terminal write exceeds ${MAX_TERMINAL_CHUNK_BYTES} bytes.`);
    }
    const response = await this.requestInternal(
      "terminal.write",
      { terminal_id: terminalId, data_b64: Buffer.from(data).toString("base64") },
      { timeoutMs: TERMINAL_CONTROL_TIMEOUT_MS, signal },
    );
    if (!response.ok || response.op !== "terminal.write") {
      throw new WorkerSupervisorError("Worker rejected the terminal write.");
    }
  }

  async readTerminal(terminalId: string, signal?: AbortSignal): Promise<WorkerTerminalRead> {
    const readRequestId = randomUUID();
    try {
      const response = await this.requestInternal(
        "terminal.read",
        { terminal_id: terminalId },
        { timeoutMs: TERMINAL_READ_TIMEOUT_MS, signal, requestId: readRequestId },
      );
      if (!response.ok || response.op !== "terminal.read") {
        throw new WorkerSupervisorError("Worker rejected the terminal read.");
      }
      const ended = response.payload.ended;
      if (ended !== false && !TERMINAL_END_SCHEMA.safeParse(ended).success) {
        throw new WorkerSupervisorError("Worker terminal returned an invalid end result.");
      }
      return { data: decodeTerminalData(response.payload.data_b64), ended };
    } catch (error) {
      // The worker may still be awaiting data for this read. Release it so the
      // session is not permanently BUSY after a supervisor timeout or abort.
      this.cancelTerminalRead(terminalId, readRequestId);
      throw error;
    }
  }

  private abandonTerminalRead(readRequestId: string): void {
    if (this.abandonedRequestIds.size >= 256) {
      const oldest = this.abandonedRequestIds.values().next().value;
      if (oldest) this.abandonedRequestIds.delete(oldest);
    }
    this.abandonedRequestIds.add(readRequestId);
  }

  private cancelTerminalRead(terminalId: string, readRequestId: string): void {
    this.abandonTerminalRead(readRequestId);
    const child = this.child;
    if (!child?.connected || this.closed) return;
    const request = parseIpcMessage({
      v: 1,
      type: "request",
      request_id: randomUUID(),
      generation: this.generation,
      op: "terminal.read.cancel",
      payload: { terminal_id: terminalId, read_request_id: readRequestId },
    });
    child.send(request, () => undefined);
  }

  async resizeTerminal(
    terminalId: string,
    cols: number,
    rows: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await this.requestInternal(
      "terminal.resize",
      { terminal_id: terminalId, cols, rows },
      { timeoutMs: TERMINAL_CONTROL_TIMEOUT_MS, signal },
    );
    if (!response.ok || response.op !== "terminal.resize") {
      throw new WorkerSupervisorError("Worker rejected the terminal resize.");
    }
  }

  async closeTerminal(terminalId: string, signal?: AbortSignal): Promise<void> {
    const response = await this.requestInternal(
      "terminal.close",
      { terminal_id: terminalId },
      { timeoutMs: TERMINAL_CONTROL_TIMEOUT_MS, signal },
    );
    if (!response.ok || response.op !== "terminal.close") {
      throw new WorkerSupervisorError("Worker rejected the terminal close.");
    }
  }

  onGspMessage(listener: (message: GspV02Message) => void): () => void {
    this.gspListeners.add(listener);
    return () => this.gspListeners.delete(listener);
  }

  onPortData(
    listener: (payload: { relay_id: string; seq: number; data_b64: string }) => void,
  ): () => void {
    this.portDataListeners.add(listener);
    return () => this.portDataListeners.delete(listener);
  }

  /** A guest poweroff after runtime.shutdown is an expected child exit. */
  expectWorkerExit(): void {
    this.destroyRequested = true;
  }

  destroy(): Promise<WorkerStopResult> {
    if (this.closed) {
      if (this.workerScopeCleanupConfirmed) return Promise.resolve("runtime_stopped");
      if (this.destroyPromise) return this.destroyPromise;
      return this.startDestroyAttempt(() => this.retryWorkerScopeCleanup());
    }
    if (!this.child) {
      if (!this.spawnPromise) return Promise.resolve("runtime_stopped");
      if (this.destroyPromise) return this.destroyPromise;
      this.destroyRequested = true;
      const pendingSpawn = this.spawnPromise;
      return this.startDestroyAttempt(async () => {
        await pendingSpawn.catch(() => undefined);
        return this.child ? this.destroyWorker() : "runtime_stopped";
      });
    }
    if (this.destroyPromise) return this.destroyPromise;
    this.destroyRequested = true;
    return this.startDestroyAttempt(() => this.destroyWorker());
  }

  private startDestroyAttempt(
    operation: () => WorkerStopResult | Promise<WorkerStopResult>,
  ): Promise<WorkerStopResult> {
    const attempt = Promise.resolve().then(operation);
    this.destroyPromise = attempt;
    void attempt.then(
      (result) => {
        if (result === "unconfirmed" && this.destroyPromise === attempt) {
          this.destroyPromise = undefined;
        }
      },
      () => {
        if (this.destroyPromise === attempt) this.destroyPromise = undefined;
      },
    );
    return attempt;
  }

  private async spawnWorker(signal?: AbortSignal): Promise<void> {
    const moduleDirectory = dirname(fileURLToPath(import.meta.url));
    const packageRoot = resolve(moduleDirectory, "..");
    const entry = this.workerEntryForTests
      ? resolve(packageRoot, "test", "fixtures", this.workerEntryForTests)
      : resolve(moduleDirectory, "worker.js");

    const workerEnvironment: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      LANG: "C",
      TZ: "UTC",
      // The worker gets a minimal environment: forward only a validated
      // operator scratch directory so it does not fall back to a constrained /tmp.
      ...(this.workerTempDirectory && isAbsolute(this.workerTempDirectory)
        ? { TMPDIR: this.workerTempDirectory }
        : process.env.TMPDIR && isAbsolute(process.env.TMPDIR)
          ? { TMPDIR: process.env.TMPDIR }
          : {}),
      ...(this.imageDirectory ? { BOCAL_IMAGE_DIRECTORY: resolve(this.imageDirectory) } : {}),
      ...(this.expectedManifestSha256
        ? { BOCAL_EXPECTED_IMAGE_MANIFEST_SHA256: this.expectedManifestSha256 }
        : {}),
      ...(this.trustedManifestPath
        ? { BOCAL_TRUSTED_MANIFEST_PATH: resolve(this.trustedManifestPath) }
        : {}),
      ...(this.imageTrustKeysJson ? { BOCAL_IMAGE_TRUST_KEYS: this.imageTrustKeysJson } : {}),
      ...(this.workerEnvironmentForTests ?? {}),
    };
    let executable = process.execPath;
    let execArgv: string[] = [];
    let env: NodeJS.ProcessEnv = workerEnvironment;

    if (this.hostResourceLimits !== "disabled") {
      if (process.platform !== "linux") {
        const resolution = resolveHostIsolation({
          platform: process.platform,
          resourceMode: this.hostResourceLimits,
          mode: this.hostIsolation,
          systemdAvailable: false,
          isolationAvailable: false,
        });
        if (resolution.error) throw new WorkerSupervisorError(resolution.error);
        this.workerHostIsolation = resolution.status;
        if (this.hostResourceLimits === "required") {
          throw new WorkerSupervisorError(
            "Required Linux systemd cgroup resource controls are unavailable on this platform.",
          );
        }
        if (!fallbackWarningWritten) {
          process.stderr.write(
            "bocal: systemd cgroup limits are only available on Linux; this worker has no per-worker host resource quotas.\n",
          );
          fallbackWarningWritten = true;
        }
      } else {
        const systemdPath = systemdRunPath();
        const envPath = systemEnvPath();
        const systemctl = systemctlPath();
        const managerEnvironment = systemdManagerEnvironment(process.env);
        const resourceControlsAvailable =
          systemdPath !== undefined &&
          envPath !== undefined &&
          systemctl !== undefined &&
          (await getSystemdResourceControlAvailability(systemdPath, systemctl, managerEnvironment));
        const isolationAvailable = resourceControlsAvailable
          ? await getHostIsolationAvailability(
              managerEnvironment,
              this.trustedManifestPath,
              workerRepositoryRoot(packageRoot),
              this.workerTempDirectory,
            )
          : false;
        const resolution = resolveHostIsolation({
          platform: process.platform,
          resourceMode: this.hostResourceLimits,
          mode: this.hostIsolation,
          systemdAvailable: resourceControlsAvailable,
          isolationAvailable,
        });
        if (resolution.error) throw new WorkerSupervisorError(resolution.error);
        this.workerHostIsolation = resolution.status;

        if (resourceControlsAvailable && systemdPath && envPath && systemctl) {
          let workerNodePath = process.execPath;
          let workerArgs: string[] = [];
          if (resolution.enabled) {
            const unshare = unsharePath();
            const bash = workerShellPath();
            const setpriv = setprivPath();
            const identity = readWorkerIdentity(userInfo().username);
            if (
              !unshare ||
              !bash ||
              !setpriv ||
              !identity ||
              process.arch !== "x64" ||
              !(await probeSetprivSeccompSupport(setpriv, managerEnvironment))
            ) {
              throw new WorkerSupervisorError(
                "Required host isolation is unavailable on this host.",
              );
            }
            const filterPath = join(tmpdir(), `bocal-seccomp-${randomUUID()}.bpf`);
            writeFileSync(filterPath, buildSeccompFilter(process.arch), { mode: 0o600 });
            this.seccompFilterPath = filterPath;
            const repositoryRoot = workerRepositoryRoot(packageRoot);
            const sandbox = buildConfiguredWorkerSandboxInvocation({
              unsharePath: unshare,
              bashPath: bash,
              setprivPath: setpriv,
              seccompFilterPath: filterPath,
              workerIdentity: identity,
              nodePath: process.execPath,
              workerEntryPath: entry,
              packageRoot,
              repositoryRoot,
              imageDirectory: resolve(
                this.imageDirectory ?? resolve(repositoryRoot, ".build/unkernel-image/distro"),
              ),
              ...(this.trustedManifestPath
                ? { trustedManifestPath: this.trustedManifestPath }
                : {}),
              homeDirectory: homedir(),
            });
            workerNodePath = sandbox.execPath;
            workerArgs = sandbox.execArgv;
            workerEnvironment.TMPDIR = "/tmp/bocal-worker";
            workerEnvironment.BOCAL_IMAGE_DIRECTORY = "/tmp/bocal-image";
            workerEnvironment.BOCAL_TRUSTED_MANIFEST_PATH = "/tmp/bocal-trusted/manifest.json";
          }
          const unitName = `bocal-unkernel-worker-${randomUUID()}.scope`;
          const invocation = buildSystemdWorkerInvocation({
            unitName,
            systemdRunPath: systemdPath,
            nodePath: workerNodePath,
            envPath,
            managerEnvironment,
            workerEnvironment,
            workerArgs,
          });
          executable = invocation.execPath;
          execArgv = invocation.execArgv;
          env = invocation.env;
          this.workerResourceControl = "systemd-cgroup";
          this.workerResourceScope = unitName;
          this.workerScopeCleanupConfirmed = false;
          this.workerManagerEnvironment = managerEnvironment;
        } else if (this.hostResourceLimits === "required") {
          throw new WorkerSupervisorError(
            "Required Linux systemd cgroup resource controls are unavailable.",
          );
        } else if (!fallbackWarningWritten) {
          process.stderr.write(
            "bocal: systemd cgroup limits unavailable; this worker has no per-worker host resource quotas.\n",
          );
          fallbackWarningWritten = true;
        }
      }
    } else {
      const resolution = resolveHostIsolation({
        platform: process.platform,
        resourceMode: "disabled",
        mode: this.hostIsolation,
        systemdAvailable: false,
        isolationAvailable: false,
      });
      if (resolution.error) throw new WorkerSupervisorError(resolution.error);
      this.workerHostIsolation = resolution.status;
    }

    if (signal?.aborted) throw abortError();
    if (this.destroyRequested) {
      throw new WorkerSupervisorError("Worker startup was cancelled before process launch.");
    }

    const child = fork(entry, [], {
      cwd: packageRoot,
      env,
      execPath: executable,
      execArgv,
      serialization: "json",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    this.child = child;
    this.closePromise = new Promise<WorkerExit>((resolvePromise) => {
      this.resolveClose = resolvePromise;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => this.captureStderr(chunk));
    child.on("message", (value: unknown) => this.acceptChildMessage(value));
    child.on("error", (error) => this.poison(error));
    child.on("disconnect", () => {
      if (!this.destroyRequested && !this.closed) {
        this.poison(new WorkerSupervisorError("Worker IPC channel disconnected unexpectedly."));
      }
    });
    child.on("close", (code, signal) => {
      void this.handleClose({ code, signal });
    });
  }

  private captureStderr(chunk: Buffer | string): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.stderrBytes = Buffer.concat([this.stderrBytes, bytes]).subarray(-STDERR_TAIL_BYTES);
  }

  private requestInternal(
    op: IpcRequest["op"],
    payload: Extract<IpcRequest, { op: typeof op }>["payload"],
    options: {
      timeoutMs: number;
      signal?: AbortSignal | undefined;
      requestId?: string | undefined;
      allowFailure?: boolean | undefined;
    },
  ): Promise<IpcResponse> {
    const child = this.child;
    if (!child || this.closed || !child.connected) {
      return Promise.reject(new WorkerSupervisorError("Worker process is not connected."));
    }
    if (this.firstFailure && !options.allowFailure) {
      return Promise.reject(new WorkerSupervisorError(this.firstFailure));
    }
    if (options.signal?.aborted) return Promise.reject(abortError());

    const request = parseIpcMessage({
      v: 1,
      type: "request",
      request_id: options.requestId ?? randomUUID(),
      generation: this.generation,
      op,
      payload,
    }) as Extract<IpcRequest, { op: typeof op }>;
    if (this.pending.has(request.request_id)) {
      return Promise.reject(new WorkerSupervisorError("Duplicate IPC request ID."));
    }

    return new Promise<IpcResponse>((resolvePromise, rejectPromise) => {
      const finish = (error?: Error, response?: IpcResponse): boolean => {
        const pending = this.pending.get(request.request_id);
        if (!pending) return false;
        clearTimeout(pending.timer);
        if (pending.signal && pending.onAbort) {
          pending.signal.removeEventListener("abort", pending.onAbort);
        }
        this.pending.delete(request.request_id);
        if (error) rejectPromise(error);
        else if (response) resolvePromise(response);
        else rejectPromise(new WorkerSupervisorError("Worker response was empty."));
        return true;
      };

      const timer = setTimeout(
        () => finish(new WorkerSupervisorError(`Worker ${op} request timed out.`)),
        options.timeoutMs,
      );
      const onAbort = options.signal ? () => finish(abortError()) : undefined;
      this.pending.set(request.request_id, {
        op,
        resolve: (response) => finish(undefined, response),
        reject: (error) => finish(error),
        timer,
        signal: options.signal,
        onAbort,
      });
      if (onAbort) options.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        child.send(request, (error) => {
          if (error) {
            const failure = new WorkerSupervisorError("Could not send IPC request to worker.", {
              cause: error,
            });
            if (finish(failure)) this.poison(failure);
          }
        });
      } catch (error) {
        const failure = new WorkerSupervisorError("Could not send IPC request to worker.", {
          cause: error,
        });
        if (finish(failure)) this.poison(failure);
      }
    });
  }

  private acceptChildMessage(value: unknown): void {
    let message: IpcMessage;
    try {
      message = parseIpcMessage(value);
      if (message.type === "request") {
        throw new WorkerSupervisorError("Worker sent a parent-only IPC request.");
      }
      if (message.generation !== this.generation) {
        throw new WorkerSupervisorError("Worker sent a stale generation response.");
      }
      if (message.type === "response") {
        this.acceptResponse(message);
        return;
      }
      this.acceptEvent(message);
    } catch (error) {
      this.poison(error);
    }
  }

  private acceptResponse(response: Extract<IpcMessage, { type: "response" }>): void {
    if (this.abandonedRequestIds.delete(response.request_id)) return;
    const pending = this.pending.get(response.request_id);
    if (!pending) {
      throw new WorkerSupervisorError("Worker sent an unknown or duplicate IPC response ID.");
    }
    if (pending.op !== response.op) {
      throw new WorkerSupervisorError("Worker response operation does not match its request.");
    }
    pending.resolve(response);
  }

  private acceptEvent(event: Extract<IpcMessage, { type: "event" }>): void {
    if (event.event === "net.request") {
      void this.handleNetRequest(event);
      return;
    }
    if (event.event === "port.data") {
      for (const listener of this.portDataListeners) {
        listener(event.payload as { relay_id: string; seq: number; data_b64: string });
      }
      return;
    }
    const expectedGspId = this.gspByIpcRequest.get(event.request_id);
    if (!expectedGspId || event.payload.message.id !== expectedGspId) {
      throw new WorkerSupervisorError(
        "Worker sent an unknown or mismatched GSP event correlation.",
      );
    }
    if (event.payload.message.type === "request") {
      throw new WorkerSupervisorError("Guest sent an unsupported GSP request to the host.");
    }

    for (const listener of this.gspListeners) {
      try {
        listener(event.payload.message);
      } catch (error) {
        throw new WorkerSupervisorError("A GSP event listener failed.", { cause: error });
      }
    }
    if (event.payload.message.type === "response") this.finishGspCorrelation(event.request_id);
  }

  private async handleNetRequest(
    event: Extract<Extract<IpcMessage, { type: "event" }>, { event: "net.request" }>,
  ): Promise<void> {
    const result = this.options.netRequest
      ? await this.options.netRequest(event.payload).catch((error: unknown) => ({
          ok: false as const,
          error: {
            code: "RUNTIME_UNAVAILABLE" as const,
            message: error instanceof Error ? error.message : "Guest network request failed.",
            retryable: false,
          },
        }))
      : {
          ok: false as const,
          error: {
            code: "UNSUPPORTED_CAPABILITY" as const,
            message: "Guest network requests are not enabled.",
            retryable: false,
          },
        };
    const payload = result.ok
      ? { ok: true as const, gsp_id: event.payload.gsp_id, response: result.response }
      : { ok: false as const, gsp_id: event.payload.gsp_id, error: result.error };
    if (payload.ok) {
      await this.requestInternal(
        "net.respond",
        { ok: true, gsp_id: event.payload.gsp_id, response: payload.response },
        { timeoutMs: 35_000 },
      ).catch(() => undefined);
      return;
    }
    await this.requestInternal(
      "net.respond",
      { ok: false, gsp_id: event.payload.gsp_id, error: payload.error },
      { timeoutMs: 35_000 },
    ).catch(() => undefined);
  }

  private finishGspCorrelation(ipcRequestId: string): void {
    const gspId = this.gspByIpcRequest.get(ipcRequestId);
    if (!gspId) return;
    this.gspByIpcRequest.delete(ipcRequestId);
    if (this.ipcByGspId.get(gspId) === ipcRequestId) this.ipcByGspId.delete(gspId);
  }

  private poison(value: unknown): void {
    const error = asError(value, "Worker protocol failed.");
    if (!this.firstFailure) this.firstFailure = error.message;
    for (const [requestId, pending] of this.pending) {
      pending.reject(new WorkerSupervisorError(this.firstFailure, { cause: error }));
      this.pending.delete(requestId);
    }
    if (this.child && !this.closed && !this.destroyRequested) void this.destroy();
  }

  private async destroyWorker(): Promise<WorkerStopResult> {
    if (this.closed) return this.retryWorkerScopeCleanup();
    const child = this.child;
    const closed = this.closePromise;
    if (!child || !closed) return "runtime_stopped";

    const gracefulDeadline = performance.now() + this.gracefulStopMs;
    if (child.connected) {
      const remaining = Math.max(1, Math.ceil(gracefulDeadline - performance.now()));
      void this.requestInternal(
        "destroy",
        {},
        {
          timeoutMs: remaining,
          allowFailure: true,
        },
      ).catch(() => undefined);
    }
    if (await this.waitForClose(Math.max(0, gracefulDeadline - performance.now()))) {
      return this.retryWorkerScopeCleanup();
    }

    if (child.connected || !this.closed) child.kill("SIGTERM");
    if (await this.waitForClose(this.sigtermWaitMs)) return this.retryWorkerScopeCleanup();

    if (!this.closed) child.kill("SIGKILL");
    if (await this.waitForClose(this.sigkillWaitMs)) return this.retryWorkerScopeCleanup();

    return "unconfirmed";
  }

  private async retryWorkerScopeCleanup(): Promise<WorkerStopResult> {
    if (this.workerScopeCleanupConfirmed) return "runtime_stopped";
    const scope = this.workerResourceScope;
    const systemctl = systemctlPath();
    const managerEnvironment = this.workerManagerEnvironment;
    if (!scope || !systemctl || !managerEnvironment) return "unconfirmed";
    try {
      this.workerScopeCleanupConfirmed = await stopSystemdWorkerScope(
        systemctl,
        scope,
        managerEnvironment,
      );
    } catch {
      this.workerScopeCleanupConfirmed = false;
    }
    return this.workerScopeCleanupConfirmed ? "runtime_stopped" : "unconfirmed";
  }

  private async waitForClose(timeoutMs: number): Promise<boolean> {
    if (this.closed) return true;
    const closed = this.closePromise;
    if (!closed) return true;
    if (timeoutMs <= 0) return this.closed;
    return new Promise<boolean>((resolvePromise) => {
      let settled = false;
      const timer = setTimeout(() => finish(this.closed), timeoutMs);
      const finish = (didClose: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(didClose);
      };
      void closed.then(() => finish(true));
    });
  }

  private async handleClose(exit: WorkerExit): Promise<void> {
    if (this.closed || this.closeHandling) return;
    this.closeHandling = true;
    if (!this.destroyRequested && !this.firstFailure) {
      this.firstFailure = `Worker exited unexpectedly (code=${exit.code}, signal=${exit.signal}).`;
      const reason = resourceLimitExitReason(exit, this.workerResourceControl);
      if (reason) {
        process.stderr.write(
          `${JSON.stringify({
            timestamp: new Date().toISOString(),
            event: "worker.resource_limit",
            reason,
            scope: this.workerResourceScope ?? null,
          })}\n`,
        );
      }
    }
    const closeError = new WorkerSupervisorError(
      this.firstFailure ?? "Worker process closed before responding.",
    );
    for (const [requestId, pending] of this.pending) {
      pending.reject(closeError);
      this.pending.delete(requestId);
    }
    this.gspByIpcRequest.clear();
    this.ipcByGspId.clear();
    await this.retryWorkerScopeCleanup();
    if (this.seccompFilterPath) {
      rmSync(this.seccompFilterPath, { force: true });
      this.seccompFilterPath = undefined;
    }
    this.closed = true;
    this.resolveClose?.(exit);
  }
}
