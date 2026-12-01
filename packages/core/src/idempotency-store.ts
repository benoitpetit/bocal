import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { UuidSchema } from "@bocal/protocol";
import type { Clock } from "./clock.js";
import { CoreError, isRetryableError } from "./errors.js";

export interface IdempotencyKey {
  principal: string;
  tool: string;
  request_id: string;
}

export interface IdempotencyStoreOptions {
  clock: Clock;
  maxEntries: number;
  ttlMs?: number;
  maxEntryBytes?: number;
  maxCacheBytes?: number;
}

interface Entry<T = unknown> {
  inputHash: string;
  createdAt: number;
  expiresAt: number;
  settled: boolean;
  resultBytes: number;
  promise: Promise<T>;
}

function canonicalJson(value: unknown, ancestors = new WeakSet<object>()): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new CoreError("INVALID_ARGUMENT", "Idempotency input must be finite JSON.");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new CoreError("INVALID_ARGUMENT", "Idempotency input must be JSON serializable.");
  }
  if (ancestors.has(value))
    throw new CoreError("INVALID_ARGUMENT", "Idempotency input cannot be cyclic.");
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return `[${value.map((item) => canonicalJson(item, ancestors)).join(",")}]`;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new CoreError(
        "INVALID_ARGUMENT",
        "Idempotency input must contain only plain JSON objects.",
      );
    }
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class IdempotencyStore {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly maxEntryBytes: number;
  private readonly maxCacheBytes: number;
  private retainedBytes = 0;

  constructor(private readonly options: IdempotencyStoreOptions) {
    this.ttlMs = options.ttlMs ?? 3_600_000;
    this.maxEntryBytes = options.maxEntryBytes ?? 16_384;
    this.maxCacheBytes = options.maxCacheBytes ?? 16_777_216;
    if (
      !Number.isInteger(options.maxEntries) ||
      options.maxEntries < 1 ||
      options.maxEntries > 65_536 ||
      !Number.isInteger(this.ttlMs) ||
      this.ttlMs < 1 ||
      this.ttlMs > 3_600_000 ||
      !Number.isInteger(this.maxEntryBytes) ||
      this.maxEntryBytes < 1 ||
      this.maxEntryBytes > 1_048_576 ||
      !Number.isInteger(this.maxCacheBytes) ||
      this.maxCacheBytes < this.maxEntryBytes ||
      this.maxCacheBytes > 67_108_864
    ) {
      throw new Error("Idempotency retention must be positive and no longer than 60 minutes.");
    }
  }

  run<T>(key: IdempotencyKey, input: unknown, operation: () => T | Promise<T>): Promise<T> {
    if (
      !key.principal ||
      Buffer.byteLength(key.principal, "utf8") > 256 ||
      key.principal.includes("\0") ||
      !key.tool ||
      Buffer.byteLength(key.tool, "utf8") > 64 ||
      key.tool.includes("\0")
    ) {
      return Promise.reject(new CoreError("INVALID_ARGUMENT", "Idempotency namespace is invalid."));
    }
    if (!UuidSchema.safeParse(key.request_id).success) {
      return Promise.reject(new CoreError("INVALID_ARGUMENT", "request_id must be a UUID."));
    }

    const keyString = JSON.stringify([key.principal, key.tool, key.request_id]);
    let inputHash: string;
    try {
      inputHash = createHash("sha256").update(canonicalJson(input)).digest("hex");
    } catch (error) {
      return Promise.reject(error);
    }

    const now = this.options.clock.monotonicMs();
    this.prune(now);
    const existing = this.entries.get(keyString);
    if (existing) {
      if (existing.inputHash !== inputHash) {
        return Promise.reject(
          new CoreError("CONFLICT", "request_id was already used with different input."),
        );
      }
      return (existing.promise as Promise<T>).then(clone);
    }

    if (this.entries.size >= this.options.maxEntries && !this.evictOldestSettled()) {
      return Promise.reject(
        new CoreError("QUOTA_EXCEEDED", "Idempotency store is full of in-flight operations."),
      );
    }

    const entry: Entry<T> = {
      inputHash,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      settled: false,
      resultBytes: 0,
      promise: Promise.resolve(undefined as T),
    };
    const work: Promise<T> = Promise.resolve().then(async () => await operation());
    entry.promise = work.then((result): T => {
      const cachedResult = clone(result);
      const resultBytes = Buffer.byteLength(canonicalJson(cachedResult), "utf8");
      if (resultBytes > this.maxEntryBytes) {
        throw new CoreError("QUOTA_EXCEEDED", "Idempotency result exceeds its retention limit.");
      }
      if (!this.makeCacheRoom(keyString, resultBytes)) {
        throw new CoreError(
          "QUOTA_EXCEEDED",
          "Idempotency result cache is full of in-flight operations.",
        );
      }
      entry.resultBytes = resultBytes;
      this.retainedBytes += resultBytes;
      return cachedResult;
    });
    this.entries.set(keyString, entry);
    void entry.promise.then(
      () => {
        entry.settled = true;
      },
      (error: unknown) => {
        entry.settled = true;
        // A transient refusal left no side effect: never cache it under the
        // request_id, otherwise the documented retry contract is broken.
        if (isRetryableError(error)) this.deleteEntry(keyString, entry);
      },
    );
    return entry.promise.then(clone);
  }

  get size() {
    return this.entries.size;
  }

  get cachedBytes() {
    return this.retainedBytes;
  }

  private prune(now: number) {
    for (const [key, entry] of this.entries) {
      if (entry.settled && entry.expiresAt <= now) this.deleteEntry(key, entry);
    }
  }

  private evictOldestSettled(excludeKey?: string) {
    let oldestKey: string | undefined;
    let oldestCreatedAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      if (key !== excludeKey && entry.settled && entry.createdAt < oldestCreatedAt) {
        oldestKey = key;
        oldestCreatedAt = entry.createdAt;
      }
    }
    if (oldestKey === undefined) return false;
    const entry = this.entries.get(oldestKey);
    if (entry) this.deleteEntry(oldestKey, entry);
    return true;
  }

  private makeCacheRoom(currentKey: string, resultBytes: number) {
    while (this.retainedBytes + resultBytes > this.maxCacheBytes) {
      if (!this.evictOldestSettled(currentKey)) return false;
    }
    return true;
  }

  private deleteEntry(key: string, entry: Entry) {
    this.entries.delete(key);
    this.retainedBytes = Math.max(0, this.retainedBytes - entry.resultBytes);
  }
}
