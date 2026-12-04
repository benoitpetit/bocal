import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Clock } from "@bocal/core";
import type { ToolName } from "@bocal/protocol";

export const AUDIT_FILE_NAME = "audit.jsonl";
export const AUDIT_ROTATED_NAME = "audit.jsonl.1";
export const AUDIT_CHAIN_ORIGIN = "0".repeat(64);

export interface AuditPayload {
  tool: ToolName;
  ok: boolean;
  error_code?: string;
  duration_ms: number;
  isolation?: string;
  sandbox_id?: string;
  job_id?: string;
  terminal_id?: string;
  snapshot_id?: string;
  bytes?: number;
  command?: string;
  paths?: string[];
}

export interface AuditRecord extends AuditPayload {
  seq: number;
  ts: string;
  prev: string;
  sha256: string;
}

export interface AuditVerifyReport {
  records: number;
  files: string[];
  ok: boolean;
  first_gap?: { seq: number; reason: string };
}

export interface AuditServiceOptions {
  auditPath: string;
  clock: Clock;
  maxBytes?: number;
  recordCommands?: boolean;
  /** Read-only consumers (CLI list/verify/export) must not create the file. */
  create?: boolean;
  onFailure?: (reason: string) => void;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function recordDigest(record: AuditRecord): string {
  const { sha256: _sha256, ...rest } = record;
  return createHash("sha256").update(canonical(rest)).digest("hex");
}

function omitSensitive(payload: AuditPayload): AuditPayload {
  const { command: _command, paths: _paths, ...rest } = payload;
  return rest;
}

function parseRecord(line: string): AuditRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object") return undefined;
    return parsed as AuditRecord;
  } catch {
    return undefined;
  }
}

/**
 * Single-writer, hash-chained audit log. Only the daemon appends; the CLI
 * reads. The chain detects editing (digest mismatch) but is not a signature:
 * a local attacker with write access to the data directory can rewrite it.
 */

export class AuditService {
  private handle: FileHandle | null = null;
  private readonly maxBytes: number;
  private readonly recordCommands: boolean;
  private readonly onFailure?: (reason: string) => void;
  private readonly create: boolean;
  private readonly auditPath: string;
  private readonly clock: Clock;
  private failures = 0;
  private readyPromise: Promise<void> = Promise.resolve();
  private tail: Promise<void> = Promise.resolve();
  private lastSeq = 0;
  private lastDigest = AUDIT_CHAIN_ORIGIN;
  private currentSize = 0;

  private constructor(options: AuditServiceOptions) {
    this.auditPath = resolve(options.auditPath);
    this.clock = options.clock;
    this.maxBytes = options.maxBytes ?? 8_388_608;
    this.recordCommands = options.recordCommands ?? false;
    this.create = options.create ?? true;
    if (options.onFailure !== undefined) this.onFailure = options.onFailure;
  }

  get writeFailures(): number {
    return this.failures;
  }

  /** Non-blocking construction for the synchronous daemon composition. */
  static create(options: AuditServiceOptions): AuditService {
    const service = new AuditService(options);
    service.startOpen();
    return service;
  }

  static async open(options: AuditServiceOptions): Promise<AuditService> {
    const service = new AuditService(options);
    const path = service.auditPath;
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isSymbolicLink()) {
      throw new Error("Bocal audit file must not be a symbolic link.");
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    service.startOpen();
    await service.readyPromise;
    return service;
  }

  private startOpen(): void {
    this.readyPromise = this.adoptTail()
      .then(() => this.ensureHandle())
      .catch(() => {
        this.failures += 1;
        this.onFailure?.("open");
      });
  }

  /** Replay the existing chain and drop a crash-torn trailing line. */
  private async adoptTail(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.auditPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR") return;
      throw error;
    }
    let kept = raw;
    if (!raw.endsWith("\n")) {
      // A tail without its newline is a crash-torn partial line: keep only
      // the complete lines before it and truncate the partial bytes away.
      kept = raw.slice(0, raw.lastIndexOf("\n") + 1);
      const handle = await open(this.auditPath, constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        await handle.truncate(kept.length);
      } finally {
        await handle.close();
      }
    }
    const lines = kept.length === 0 ? [] : kept.slice(0, -1).split("\n");
    for (const line of lines) {
      const record = parseRecord(line);
      if (record === undefined) break;
      this.lastSeq = record.seq;
      this.lastDigest = record.sha256;
    }
    this.currentSize = Buffer.byteLength(kept, "utf8");
  }

  private async ensureHandle(): Promise<void> {
    if (this.handle !== null) return;
    try {
      this.handle = await open(
        this.auditPath,
        constants.O_WRONLY |
          constants.O_APPEND |
          constants.O_NOFOLLOW |
          (this.create ? constants.O_CREAT : 0),
        0o600,
      );
      const info = await this.handle.stat();
      this.currentSize = info.size;
    } catch {
      this.handle = null;
      this.failures += 1;
      this.onFailure?.("open");
    }
  }

  async record(payload: AuditPayload): Promise<void> {
    await this.readyPromise;
    // Callers arrive concurrently (parallel tool calls); the chain state is
    // read-modify-write, so records are serialized through one tail promise.
    const outcome = this.tail.then(() => this.append(payload));
    this.tail = outcome.then(
      () => undefined,
      () => undefined,
    );
    await outcome;
  }

  private async append(payload: AuditPayload): Promise<void> {
    const kept: AuditPayload = this.recordCommands ? payload : omitSensitive(payload);
    const candidate: AuditRecord = {
      ...kept,
      seq: this.lastSeq + 1,
      ts: this.clock.wallNow().toISOString(),
      prev: this.lastDigest,
      sha256: "",
    };
    candidate.sha256 = recordDigest(candidate);
    const line = JSON.stringify(candidate) + "\n";
    const lineBytes = Buffer.byteLength(line, "utf8");
    await this.ensureHandle();
    if (
      this.handle !== null &&
      this.currentSize > 0 &&
      this.currentSize + lineBytes > this.maxBytes
    ) {
      await this.rotate();
      // The triggering record belongs in the fresh file, not to the next call.
      await this.ensureHandle();
    }
    if (this.handle === null) {
      this.failures += 1;
      this.onFailure?.("write");
      return;
    }
    const preWriteSize = this.currentSize;
    try {
      await this.handle.writeFile(line);
      this.currentSize += lineBytes;
      this.lastSeq = candidate.seq;
      this.lastDigest = candidate.sha256;
    } catch {
      // A partial write leaves torn bytes mid-file; restore the pre-write size
      // so the next record repairs rather than poisons the chain.
      const handle = this.handle;
      this.handle = null;
      try {
        const truncateHandle = await open(
          this.auditPath,
          constants.O_WRONLY | constants.O_NOFOLLOW,
        );
        try {
          await truncateHandle.truncate(preWriteSize);
        } finally {
          await truncateHandle.close();
        }
      } catch {
        this.onFailure?.("write");
      }
      await handle?.close().catch(() => undefined);
      this.failures += 1;
      this.onFailure?.("write");
    }
  }

  private async rotate(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    try {
      await handle?.close();
      await rename(this.auditPath, join(dirname(this.auditPath), AUDIT_ROTATED_NAME));
      this.currentSize = 0;
    } catch {
      this.onFailure?.("rotate");
    }
  }

  private files(): string[] {
    const rotated = join(dirname(this.auditPath), AUDIT_ROTATED_NAME);
    return [rotated, this.auditPath];
  }

  async readAll(): Promise<AuditRecord[]> {
    await this.readyPromise;
    const records: AuditRecord[] = [];
    for (const path of this.files()) {
      let raw: string;
      try {
        raw = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const line of raw.split("\n")) {
        if (line.length === 0) continue;
        const record = parseRecord(line);
        if (record !== undefined) records.push(record);
      }
    }
    return records;
  }

  async verify(): Promise<AuditVerifyReport> {
    await this.readyPromise;
    const existing: string[] = [];
    for (const path of this.files()) {
      try {
        await readFile(path);
        existing.push(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    let expectedSeq = 0;
    let previous = AUDIT_CHAIN_ORIGIN;
    for (const path of existing) {
      const raw = await readFile(path, "utf8");
      for (const line of raw.split("\n")) {
        if (line.length === 0) continue;
        const record = parseRecord(line);
        if (record === undefined) {
          return {
            records: expectedSeq,
            files: existing,
            ok: false,
            first_gap: { seq: expectedSeq + 1, reason: "unparseable-line" },
          };
        }
        if (record.seq !== expectedSeq + 1) {
          return {
            records: expectedSeq,
            files: existing,
            ok: false,
            first_gap: { seq: record.seq, reason: "sequence-gap" },
          };
        }
        if (record.prev !== previous) {
          return {
            records: expectedSeq,
            files: existing,
            ok: false,
            first_gap: { seq: record.seq, reason: "broken-link" },
          };
        }
        if (recordDigest(record) !== record.sha256) {
          return {
            records: expectedSeq,
            files: existing,
            ok: false,
            first_gap: { seq: record.seq, reason: "digest-mismatch" },
          };
        }
        expectedSeq = record.seq;
        previous = record.sha256;
      }
    }
    return { records: expectedSeq, files: existing, ok: true };
  }

  async close(): Promise<void> {
    await this.readyPromise;
    const handle = this.handle;
    this.handle = null;
    if (handle !== null) await handle.close();
  }
}
