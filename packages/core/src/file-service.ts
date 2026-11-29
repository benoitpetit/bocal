import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import type { DirectoryEntry, ErrorCode, ToolInput, ToolOutput } from "@bocal/protocol";
import {
  DirectoryEntrySchema,
  parseGuestPath,
  validateInput,
  validateOutput,
} from "@bocal/protocol";
import type { Clock } from "./clock.js";
import { CoreError } from "./errors.js";
import type { IdempotencyStore } from "./idempotency-store.js";
import type { BoundedDirectoryListing } from "./runtime.js";
import type { SandboxManager } from "./sandbox-manager.js";
import type { StructuredLogger } from "./structured-logger.js";

interface CursorState {
  principal: string;
  sandboxId: string;
  path: string;
  generation: string;
  runtimeCursor: string;
  expiresAt: number;
}

export interface FileServiceOptions {
  sandboxes: SandboxManager;
  clock: Clock;
  idFactory?: () => string;
  idempotencyStore?: IdempotencyStore;
  logger?: StructuredLogger;
  cursorTtlMs?: number;
  maxCursors?: number;
}

export class FileService {
  private readonly cursors = new Map<string, CursorState>();
  private readonly idFactory: () => string;
  private readonly cursorTtlMs: number;
  private readonly maxCursors: number;

  constructor(private readonly options: FileServiceOptions) {
    this.idFactory = options.idFactory ?? (() => randomBytes(24).toString("base64url"));
    this.cursorTtlMs = options.cursorTtlMs ?? 60_000;
    this.maxCursors = options.maxCursors ?? 4096;
    if (
      !Number.isInteger(this.cursorTtlMs) ||
      this.cursorTtlMs < 1 ||
      this.cursorTtlMs > 60_000 ||
      !Number.isInteger(this.maxCursors) ||
      this.maxCursors < 1 ||
      this.maxCursors > 65_536
    ) {
      throw new Error("File cursor retention is outside the Bocal 0.1 bounds.");
    }
  }

  async read(
    ownerId: string,
    input: ToolInput<"sandbox_file_read">,
  ): Promise<ToolOutput<"sandbox_file_read">> {
    const validated = validateInput("sandbox_file_read", input);
    const path = parseGuestPath(validated.path, "file");
    const lease = this.options.sandboxes.acquireFileOperation(ownerId, validated.sandbox_id, false);
    try {
      let data: Uint8Array;
      try {
        data = await lease.runtime.readFile(path, lease.signal);
      } catch (error) {
        throw this.runtimeError(error);
      }
      if (!(data instanceof Uint8Array)) {
        throw new CoreError("RUNTIME_LOST", "Runtime returned invalid file bytes.");
      }
      if (data.byteLength > lease.sandbox.limits.max_file_bytes) {
        throw new CoreError(
          "OUTPUT_TOO_LARGE",
          "Guest file exceeds the configured transfer limit.",
        );
      }
      const output = {
        path,
        data_b64: Buffer.from(data).toString("base64"),
        size_bytes: data.byteLength,
        sha256: this.sha256(data),
      };
      this.options.logger?.log("file.read", { bytes: data.byteLength });
      return validateOutput("sandbox_file_read", output);
    } finally {
      lease.release();
    }
  }

  async write(
    ownerId: string,
    input: ToolInput<"sandbox_file_write">,
  ): Promise<ToolOutput<"sandbox_file_write">> {
    const validated = validateInput("sandbox_file_write", input);
    if (validated.request_id) {
      if (!this.options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      return this.options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_file_write", request_id: validated.request_id },
        validated,
        () => this.writeValidated(ownerId, validated),
      );
    }
    return this.writeValidated(ownerId, validated);
  }

  private async writeValidated(
    ownerId: string,
    input: ToolInput<"sandbox_file_write">,
  ): Promise<ToolOutput<"sandbox_file_write">> {
    const path = parseGuestPath(input.path, "file");
    const data = Buffer.from(input.data_b64, "base64");
    const lease = this.options.sandboxes.acquireFileOperation(ownerId, input.sandbox_id);
    try {
      if (data.byteLength > lease.sandbox.limits.max_file_bytes) {
        throw new CoreError("QUOTA_EXCEEDED", "Write exceeds the sandbox file limit.");
      }
      try {
        await lease.runtime.writeFile(path, data, input.overwrite ?? false, lease.signal);
      } catch (error) {
        throw this.runtimeError(error);
      }
      const output = {
        path,
        size_bytes: data.byteLength,
        sha256: this.sha256(data),
      };
      this.options.logger?.log("file.written", { bytes: data.byteLength });
      return validateOutput("sandbox_file_write", output);
    } finally {
      lease.release();
    }
  }

  async list(
    ownerId: string,
    input: ToolInput<"sandbox_file_list">,
  ): Promise<ToolOutput<"sandbox_file_list">> {
    const validated = validateInput("sandbox_file_list", input);
    this.options.sandboxes.assertOwned(ownerId, validated.sandbox_id);
    const path = parseGuestPath(validated.path ?? "/workspace", "directory");
    const limit = validated.limit ?? 20;
    this.pruneCursors();

    let cursorState: CursorState | undefined;
    if (validated.cursor) {
      cursorState = this.cursors.get(validated.cursor);
      if (!cursorState || cursorState.expiresAt <= this.options.clock.monotonicMs()) {
        this.cursors.delete(validated.cursor);
        throw new CoreError("CONFLICT", "Directory cursor expired; restart listing.");
      }
      if (
        cursorState.principal !== ownerId ||
        cursorState.sandboxId !== validated.sandbox_id ||
        cursorState.path !== path
      ) {
        throw new CoreError("CONFLICT", "Directory cursor belongs to another listing.");
      }
    }

    const lease = this.options.sandboxes.acquireFileOperation(ownerId, validated.sandbox_id, false);
    try {
      let listing: BoundedDirectoryListing;
      try {
        listing = await lease.runtime.listFiles(
          path,
          cursorState?.runtimeCursor ?? null,
          limit,
          lease.signal,
        );
      } catch (error) {
        throw this.runtimeError(error);
      }
      if (
        !listing ||
        !Array.isArray(listing.entries) ||
        typeof listing.generation !== "string" ||
        !(listing.next_cursor === null || typeof listing.next_cursor === "string")
      ) {
        throw new CoreError("RUNTIME_LOST", "Runtime returned an invalid directory page.");
      }
      if (cursorState && cursorState.generation !== listing.generation) {
        if (validated.cursor) this.cursors.delete(validated.cursor);
        throw new CoreError("CONFLICT", "Directory changed during pagination; restart listing.");
      }
      if (
        !Number.isInteger(listing.entries.length) ||
        listing.entries.length > limit ||
        Buffer.byteLength(listing.generation, "utf8") > 128
      ) {
        throw new CoreError("RUNTIME_LOST", "Runtime returned an invalid directory page.");
      }

      const entries = this.validateAndSortEntries(listing.entries);
      const nextCursor =
        listing.next_cursor === null
          ? null
          : this.storeCursor(
              ownerId,
              validated.sandbox_id,
              path,
              listing.generation,
              listing.next_cursor,
            );
      this.options.logger?.log("file.listed", { count: entries.length });
      return validateOutput("sandbox_file_list", { entries, next_cursor: nextCursor });
    } finally {
      lease.release();
    }
  }

  private validateAndSortEntries(entries: DirectoryEntry[]) {
    const names = new Set<string>();
    for (const entry of entries) {
      if (
        !DirectoryEntrySchema.safeParse(entry).success ||
        Buffer.byteLength(entry.name, "utf8") > 255 ||
        entry.name === "." ||
        entry.name === ".." ||
        entry.name.includes("/") ||
        entry.name.includes("\\") ||
        entry.name.includes("\0")
      ) {
        throw new CoreError("RUNTIME_LOST", "Runtime returned an unsafe directory entry.");
      }
      if (names.has(entry.name)) {
        throw new CoreError("RUNTIME_LOST", "Runtime returned a duplicate directory entry.");
      }
      names.add(entry.name);
    }
    const sorted = [...entries].sort((a, b) =>
      Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")),
    );
    if (entries.some((entry, index) => entry.name !== sorted[index]?.name)) {
      throw new CoreError("RUNTIME_LOST", "Runtime directory pages are not in stable UTF-8 order.");
    }
    return sorted;
  }

  private storeCursor(
    principal: string,
    sandboxId: string,
    path: string,
    generation: string,
    runtimeCursor: string,
  ) {
    if (!runtimeCursor || Buffer.byteLength(runtimeCursor, "utf8") > 2048) {
      throw new CoreError("RUNTIME_LOST", "Runtime directory cursor is oversized.");
    }
    if (this.cursors.size >= this.maxCursors) this.evictEarliestCursor();
    const token = this.idFactory();
    if (!token || Buffer.byteLength(token, "utf8") > 2048 || this.cursors.has(token)) {
      throw new CoreError("INTERNAL", "Directory cursor factory returned a duplicate token.");
    }
    this.cursors.set(token, {
      principal,
      sandboxId,
      path,
      generation,
      runtimeCursor,
      expiresAt: this.options.clock.monotonicMs() + this.cursorTtlMs,
    });
    return token;
  }

  private pruneCursors() {
    const now = this.options.clock.monotonicMs();
    for (const [token, cursor] of this.cursors) {
      if (cursor.expiresAt <= now) this.cursors.delete(token);
    }
  }

  private evictEarliestCursor() {
    let earliestToken: string | undefined;
    let earliestExpiry = Number.POSITIVE_INFINITY;
    for (const [token, cursor] of this.cursors) {
      if (cursor.expiresAt < earliestExpiry) {
        earliestToken = token;
        earliestExpiry = cursor.expiresAt;
      }
    }
    if (earliestToken !== undefined) this.cursors.delete(earliestToken);
  }

  private sha256(data: Uint8Array) {
    return createHash("sha256").update(data).digest("hex");
  }

  private runtimeError(error: unknown) {
    if (!(error instanceof CoreError)) {
      return new CoreError("RUNTIME_LOST", "Guest file operation failed.", { retryable: true });
    }
    const messages: Partial<Record<ErrorCode, string>> = {
      FILE_NOT_FOUND: "Guest file was not found.",
      FILE_EXISTS: "Guest file already exists.",
      PERMISSION_DENIED: "Guest file operation is not permitted.",
      PATH_DENIED: "Guest path is not permitted.",
      QUOTA_EXCEEDED: "Guest file operation exceeded a configured limit.",
      OUTPUT_TOO_LARGE: "Guest file exceeds the configured transfer limit.",
      CONFLICT: "Guest directory changed during the operation.",
      INVALID_ARGUMENT: "Runtime rejected the guest file request.",
    } as const;
    const code: ErrorCode = error.code in messages ? error.code : "RUNTIME_LOST";
    return new CoreError(code, messages[code] ?? "Guest file operation failed.", {
      retryable: error.retryable,
    });
  }
}
