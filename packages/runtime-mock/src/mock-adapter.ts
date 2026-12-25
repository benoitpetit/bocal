import { Buffer } from "node:buffer";
import type {
  BoundedDirectoryListing,
  GuestInfo,
  RuntimeAdapter,
  RuntimeCreateOptions,
  RuntimeExecResult,
  RuntimeHealth,
  RuntimeInstance,
  RuntimeTerminal,
  StopEvidence,
  TerminalEnd,
  TerminalShell,
  ValidatedExec,
} from "@bocal/core";
import { CoreError } from "@bocal/core";
import type { DirectoryEntry, RuntimeDescriptor } from "@bocal/protocol";
import { UNKERNEL_CAPABILITIES } from "@bocal/protocol";

export interface MockRuntimeOptions {
  descriptor?: RuntimeDescriptor;
  ready?: (options: RuntimeCreateOptions) => Promise<GuestInfo>;
  stopEvidence?: StopEvidence | (() => StopEvidence | Promise<StopEvidence>);
  exec?: (input: ValidatedExec) => RuntimeExecResult | Promise<RuntimeExecResult>;
  health?: () => RuntimeHealth | Promise<RuntimeHealth>;
  /**
   * Simulate the real guest agent's directory semantics: writes require an
   * existing parent directory (FILE_NOT_FOUND otherwise), `mkdir -p` jobs
   * create directories, `rm -rf` removes them, and listings include them.
   * Off by default: the legacy flat file map auto-creates parents.
   */
  strictParents?: boolean;
}

const defaultDescriptor: RuntimeDescriptor = {
  id: "mock",
  kind: "mock",
  version: "0.1.0-test",
  architectures: ["aarch64"],
  images: ["bocal-unkernel-aarch64-v1"],
  capabilities: [...UNKERNEL_CAPABILITIES],
  limits: {
    memory_mib: 256,
    ttl_ms: 3_600_000,
    max_exec_ms: 60_000,
    max_output_bytes: 262_144,
    max_file_bytes: 4_194_304,
    workspace_bytes: 67_108_864,
    max_processes: 64,
  },
  isolation: "cpu-emulation",
};

export class MockRuntimeAdapter implements RuntimeAdapter {
  readonly instances: MockRuntimeInstance[] = [];
  private readonly descriptor: RuntimeDescriptor;

  constructor(private readonly options: MockRuntimeOptions = {}) {
    this.descriptor = options.descriptor ?? defaultDescriptor;
  }

  describe() {
    return {
      ...this.descriptor,
      architectures: [...this.descriptor.architectures],
      images: [...this.descriptor.images],
      capabilities: [...this.descriptor.capabilities],
      limits: { ...this.descriptor.limits },
    };
  }

  async create(options: RuntimeCreateOptions, signal: AbortSignal) {
    if (signal.aborted) throw new CoreError("RUNTIME_LOST", "Mock runtime creation was aborted.");
    if (!this.descriptor.images.includes(options.image)) {
      throw new CoreError("UNSUPPORTED_CAPABILITY", "Mock runtime image is not allowlisted.");
    }
    const instance = new MockRuntimeInstance(this.descriptor, options, this.options);
    this.instances.push(instance);
    return instance;
  }

  get lastInstance() {
    return this.instances.at(-1);
  }
}

class MockTerminal implements RuntimeTerminal {
  private readonly queue: Uint8Array[] = [];
  private closed = false;
  private resolveEnded: (end: TerminalEnd) => void = () => undefined;
  readonly ended: Promise<TerminalEnd>;

  constructor(readonly id: string) {
    this.ended = new Promise<TerminalEnd>((resolvePromise) => {
      this.resolveEnded = resolvePromise;
    });
  }

  async read() {
    const data = this.queue.shift() ?? new Uint8Array(0);
    return { data, ended: null };
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed) throw new CoreError("RUNTIME_LOST", "Mock terminal is closed.");
    if (Buffer.from(data).toString("utf8").includes("exit")) {
      this.resolveEnded({ type: "exit", code: 0 });
      return;
    }
    this.queue.push(Uint8Array.from(data));
  }

  async resize(): Promise<void> {
    if (this.closed) throw new CoreError("RUNTIME_LOST", "Mock terminal is closed.");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.resolveEnded({ type: "closed" });
  }
}

export class MockRuntimeInstance implements RuntimeInstance {
  private readonly files = new Map<string, Uint8Array>();
  /** Directory tree, only tracked when strictParents is enabled. */
  private readonly dirs: Set<string> | null;
  private directoryGeneration = 0;
  private destroyed = false;
  private stopAttempts = 0;

  constructor(
    private readonly descriptor: RuntimeDescriptor,
    private readonly options: RuntimeCreateOptions,
    private readonly hooks: MockRuntimeOptions,
  ) {
    this.dirs = hooks.strictParents === true ? new Set(["/workspace"]) : null;
  }

  async ready(signal: AbortSignal): Promise<GuestInfo> {
    this.ensureActive(signal);
    if (this.hooks.ready) return this.hooks.ready(this.options);
    return {
      guest_protocol: "GSP/0.2",
      arch: this.descriptor.architectures[0] ?? "aarch64",
      image_id: this.options.image,
      image_digest: "0".repeat(64),
      capabilities: [...this.descriptor.capabilities],
    };
  }

  async exec(input: ValidatedExec, signal: AbortSignal): Promise<RuntimeExecResult> {
    this.ensureActive(signal);
    if (this.hooks.exec) return this.hooks.exec(input);
    this.interpretRm(input.command);
    this.interpretMkdir(input.command);
    return {
      job_id: input.job_id,
      exit_code: 0,
      signal: null,
      duration_ms: 0,
      stdout_b64: "",
      stderr_b64: "",
      stdout_bytes: 0,
      stderr_bytes: 0,
      stdout_truncated: false,
      stderr_truncated: false,
      termination: "normal",
    };
  }

  /** shell-style token split shared by the rm and mkdir interpreters. */
  private commandPaths(command: string): string[] {
    return command
      .split(/\s+/)
      .slice(1)
      .filter((token) => token.length > 0 && !token.startsWith("-"))
      .map((token) => token.replace(/^'+|'+$/g, ""));
  }

  /**
   * Test-runtime semantics: the default exec interprets busybox-style rm so
   * command-based mutations (file-mutations.delete) affect the file map the
   * way the real guest agent would.
   */
  private interpretRm(command: string): void {
    if (!/^rm\s/.test(command)) return;
    const recursive = /-[A-Za-z]*r/.test(command);
    let changed = false;
    for (const path of this.commandPaths(command)) {
      for (const key of [...this.files.keys()]) {
        if (key === path || (recursive && key.startsWith(`${path}/`))) {
          this.files.delete(key);
          changed = true;
        }
      }
      if (this.dirs !== null) {
        for (const dir of [...this.dirs]) {
          if (dir !== "/workspace" && (dir === path || (recursive && dir.startsWith(`${path}/`)))) {
            this.dirs.delete(dir);
            changed = true;
          }
        }
      }
    }
    if (changed) this.directoryGeneration += 1;
  }

  /**
   * Strict-mode semantics: interpret `mkdir -p` so command-based mutations
   * (file-mutations.mkdir) create the directory tree the way the real guest
   * agent would, including missing ancestors.
   */
  private interpretMkdir(command: string): void {
    if (this.dirs === null || !/^mkdir\s/.test(command)) return;
    let changed = false;
    for (const path of this.commandPaths(command)) {
      let current = path;
      while (current.length > "/workspace".length && !this.dirs.has(current)) {
        this.dirs.add(current);
        changed = true;
        current = current.slice(0, current.lastIndexOf("/"));
      }
    }
    if (changed) this.directoryGeneration += 1;
  }

  async openTerminal(
    options: { shell: TerminalShell },
    signal: AbortSignal,
  ): Promise<RuntimeTerminal> {
    this.ensureActive(signal);
    if (!["bash", "sh", "ash"].includes(options.shell)) {
      throw new CoreError("INVALID_ARGUMENT", "Mock terminal shell is not allowlisted.");
    }
    return new MockTerminal(`terminal-${options.shell}`);
  }

  async cancel(_jobId: string): Promise<StopEvidence> {
    this.ensureNotDestroyed();
    return "process_group_stopped";
  }

  async readFile(path: string, signal: AbortSignal): Promise<Uint8Array> {
    this.ensureActive(signal);
    const data = this.files.get(path);
    if (!data) throw new CoreError("FILE_NOT_FOUND", "Guest file was not found.");
    return data.slice();
  }

  async appendFile(path: string, data: Uint8Array, signal: AbortSignal) {
    void signal;
    const existing = await this.readFile(path, signal);
    await this.writeFile(
      path,
      Buffer.concat([Buffer.from(existing), Buffer.from(data)]),
      true,
      signal,
    );
  }

  async writeFile(path: string, data: Uint8Array, overwrite: boolean, signal: AbortSignal) {
    this.ensureActive(signal);
    if (!overwrite && this.files.has(path))
      throw new CoreError("FILE_EXISTS", "Guest file already exists.");
    if (this.dirs !== null) {
      // Strict mode mirrors the real guest agent: the parent directory must
      // exist (its openParent fails with FILE_NOT_FOUND otherwise).
      const parent = path.slice(0, path.lastIndexOf("/"));
      if (!this.dirs.has(parent)) {
        throw new CoreError("FILE_NOT_FOUND", "Guest file was not found.");
      }
    }
    this.files.set(path, data.slice());
    this.directoryGeneration += 1;
  }

  async listFiles(
    path: string,
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<BoundedDirectoryListing> {
    this.ensureActive(signal);
    const prefix = path === "/workspace" ? "/workspace/" : `${path}/`;
    const names = new Map<string, DirectoryEntry>();
    if (this.dirs !== null) {
      for (const dir of this.dirs) {
        if (dir === "/workspace" || !dir.startsWith(prefix)) continue;
        const remaining = dir.slice(prefix.length);
        if (remaining.length === 0 || remaining.includes("/")) continue;
        names.set(remaining, { name: remaining, type: "dir", size_bytes: 0 });
      }
    }
    for (const [filePath, bytes] of this.files) {
      if (!filePath.startsWith(prefix)) continue;
      const remaining = filePath.slice(prefix.length);
      const slash = remaining.indexOf("/");
      const name = slash === -1 ? remaining : remaining.slice(0, slash);
      if (!name) continue;
      names.set(name, {
        name,
        type: slash === -1 ? "file" : "dir",
        size_bytes: slash === -1 ? bytes.byteLength : 0,
      });
    }
    const sorted = [...names.values()].sort((a, b) =>
      Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
    );
    const offset = cursor === null ? 0 : Number(cursor);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > sorted.length) {
      throw new CoreError("INVALID_ARGUMENT", "Mock directory cursor is invalid.");
    }
    const entries = sorted.slice(offset, offset + limit);
    const nextOffset = offset + entries.length;
    return {
      entries,
      generation: String(this.directoryGeneration),
      next_cursor: nextOffset < sorted.length ? String(nextOffset) : null,
    };
  }

  async health(): Promise<RuntimeHealth> {
    if (this.hooks.health) return this.hooks.health();
    return { status: this.destroyed ? "lost" : "healthy" };
  }

  async destroy(): Promise<StopEvidence> {
    this.stopAttempts += 1;
    const result =
      typeof this.hooks.stopEvidence === "function"
        ? await this.hooks.stopEvidence()
        : (this.hooks.stopEvidence ?? "runtime_stopped");
    if (result === "runtime_stopped") this.destroyed = true;
    return result;
  }

  private ensureActive(signal: AbortSignal) {
    this.ensureNotDestroyed();
    if (signal.aborted) throw new CoreError("RUNTIME_LOST", "Mock runtime operation was aborted.");
  }

  private ensureNotDestroyed() {
    if (this.destroyed) throw new CoreError("RUNTIME_LOST", "Mock runtime is stopped.");
  }

  get destroyAttempts() {
    return this.stopAttempts;
  }
}
