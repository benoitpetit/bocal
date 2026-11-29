import { randomBytes } from "node:crypto";
import type { Clock } from "@bocal/core";
import { CoreError, type SandboxManager } from "@bocal/core";
import type { Sandbox, ToolInput, ToolOutput } from "@bocal/protocol";
import { validateInput, validateOutput } from "@bocal/protocol";

interface CursorEntry {
  ownerId: string;
  snapshot: Sandbox[];
  offset: number;
  expiresAt: number;
}

export interface SandboxListServiceOptions {
  clock: Clock;
  cursorTtlMs?: number;
  maxCursors?: number;
  tokenFactory?: () => string;
}

export class SandboxListService {
  private readonly cursors = new Map<string, CursorEntry>();
  private readonly cursorTtlMs: number;
  private readonly maxCursors: number;
  private readonly tokenFactory: () => string;

  constructor(
    private readonly sandboxes: SandboxManager,
    private readonly options: SandboxListServiceOptions,
  ) {
    this.cursorTtlMs = options.cursorTtlMs ?? 60_000;
    this.maxCursors = options.maxCursors ?? 4096;
    this.tokenFactory = options.tokenFactory ?? (() => randomBytes(24).toString("base64url"));
    if (
      !Number.isInteger(this.cursorTtlMs) ||
      this.cursorTtlMs < 1 ||
      this.cursorTtlMs > 60_000 ||
      !Number.isInteger(this.maxCursors) ||
      this.maxCursors < 1 ||
      this.maxCursors > 65_536
    ) {
      throw new RangeError("Sandbox-list cursor retention is outside the Bocal 0.1 bounds.");
    }
  }

  async list(
    ownerId: string,
    input: ToolInput<"sandbox_list">,
  ): Promise<ToolOutput<"sandbox_list">> {
    const validated = validateInput("sandbox_list", input);
    const limit = validated.limit ?? 20;
    this.pruneExpired();

    let snapshot: Sandbox[];
    let offset: number;
    if (validated.cursor) {
      const entry = this.cursors.get(validated.cursor);
      if (!entry || entry.expiresAt <= this.options.clock.monotonicMs()) {
        this.cursors.delete(validated.cursor);
        throw new CoreError("CONFLICT", "Sandbox-list cursor expired; restart listing.");
      }
      if (entry.ownerId !== ownerId) {
        throw new CoreError("CONFLICT", "Sandbox-list cursor belongs to another principal.");
      }
      snapshot = entry.snapshot;
      offset = entry.offset;
    } else {
      snapshot = await this.sandboxes.list(ownerId);
      offset = 0;
    }

    const end = Math.min(offset + limit, snapshot.length);
    const nextCursor = end < snapshot.length ? this.createCursor(ownerId, snapshot, end) : null;
    return validateOutput("sandbox_list", {
      sandboxes: snapshot.slice(offset, end),
      next_cursor: nextCursor,
    });
  }

  private createCursor(ownerId: string, snapshot: Sandbox[], offset: number) {
    if (this.cursors.size >= this.maxCursors) this.evictEarliest();
    const token = this.tokenFactory();
    if (!token || token.length > 2048 || this.cursors.has(token)) {
      throw new CoreError("INTERNAL", "Sandbox-list cursor factory returned an invalid token.");
    }
    this.cursors.set(token, {
      ownerId,
      snapshot,
      offset,
      expiresAt: this.options.clock.monotonicMs() + this.cursorTtlMs,
    });
    return token;
  }

  private pruneExpired() {
    const now = this.options.clock.monotonicMs();
    for (const [token, entry] of this.cursors) {
      if (entry.expiresAt <= now) this.cursors.delete(token);
    }
  }

  private evictEarliest() {
    let oldestToken: string | undefined;
    let oldestExpiry = Number.POSITIVE_INFINITY;
    for (const [token, entry] of this.cursors) {
      if (entry.expiresAt < oldestExpiry) {
        oldestToken = token;
        oldestExpiry = entry.expiresAt;
      }
    }
    if (oldestToken) this.cursors.delete(oldestToken);
  }
}
