import type { Capability, Limits, RuntimeDescriptor, ToolInput } from "@bocal/protocol";
import { CoreError } from "./errors.js";
import type { StopEvidence } from "./runtime.js";

export interface PolicyConfig {
  defaultRuntime: string;
  defaultImage: string;
  allowedRuntimes: readonly string[];
  allowedImages: readonly string[];
  allowedCapabilities: readonly Capability[];
  /** MCP-layer capabilities added to the runtime descriptor at admission time. */
  additionalCapabilities?: readonly Capability[];
  maxSandboxes: number;
  maxMemoryMiB: number;
  maxTtlMs: number;
  maxConcurrentJobs?: number;
  maxExecMs?: number;
  maxOutputBytes?: number;
  maxFileBytes?: number;
}

export interface EffectiveCreateOptions {
  runtime: string;
  image: string;
  memory_mib: number;
  ttl_ms: number;
  limits: Limits;
  capabilities: Capability[];
}

interface Reservation {
  ownerId: string;
  memoryMiB: number;
}

export const DEFAULT_SANDBOX_LIMITS: Readonly<Limits> = Object.freeze({
  memory_mib: 128,
  ttl_ms: 900_000,
  max_exec_ms: 10_000,
  max_output_bytes: 65_536,
  max_file_bytes: 1_048_576,
  workspace_bytes: 33_554_432,
  max_processes: 32,
});

export class PolicyEngine {
  private readonly reservations = new Map<string, Reservation>();
  private readonly allowedRuntimes: Set<string>;
  private readonly allowedImages: Set<string>;
  private readonly allowedCapabilities: Set<Capability>;

  constructor(private readonly config: PolicyConfig) {
    if (
      config.maxSandboxes < 1 ||
      config.maxSandboxes > 8 ||
      config.maxMemoryMiB < 1 ||
      config.maxMemoryMiB > 256 ||
      config.maxTtlMs < 1 ||
      config.maxTtlMs > 3_600_000 ||
      (config.maxConcurrentJobs !== undefined &&
        (!Number.isInteger(config.maxConcurrentJobs) ||
          config.maxConcurrentJobs < 1 ||
          config.maxConcurrentJobs > 2)) ||
      (config.maxExecMs !== undefined &&
        (!Number.isInteger(config.maxExecMs) ||
          config.maxExecMs < 1 ||
          config.maxExecMs > 60_000)) ||
      (config.maxOutputBytes !== undefined &&
        (!Number.isInteger(config.maxOutputBytes) ||
          config.maxOutputBytes < 1 ||
          config.maxOutputBytes > 262_144)) ||
      (config.maxFileBytes !== undefined &&
        (!Number.isInteger(config.maxFileBytes) ||
          config.maxFileBytes < 1 ||
          config.maxFileBytes > 4_194_304))
    ) {
      throw new Error("Policy capacity limits are outside the Bocal 0.1 bounds.");
    }
    this.allowedRuntimes = new Set(config.allowedRuntimes);
    // Digest pins (name@sha256) are enforced at verify time; policy matches on
    // the image name part only.
    this.allowedImages = new Set(
      config.allowedImages.map((entry) =>
        entry.includes("@") ? entry.slice(0, entry.indexOf("@")) : entry,
      ),
    );
    this.allowedCapabilities = new Set(config.allowedCapabilities);
    if (
      !this.allowedRuntimes.has(config.defaultRuntime) ||
      !this.allowedImages.has(config.defaultImage) ||
      this.allowedRuntimes.size === 0 ||
      this.allowedImages.size === 0
    ) {
      throw new Error("Policy defaults must name allowlisted runtimes and images.");
    }
  }

  resolveCreateOptions(
    input: ToolInput<"sandbox_create">,
    descriptor: RuntimeDescriptor,
  ): EffectiveCreateOptions {
    const runtime = input.runtime ?? this.config.defaultRuntime;
    const image = input.image ?? this.config.defaultImage;
    if (!this.allowedRuntimes.has(runtime) || runtime !== descriptor.id) {
      throw new CoreError("UNSUPPORTED_CAPABILITY", "The requested runtime is not allowlisted.");
    }
    if (!this.allowedImages.has(image) || !descriptor.images.includes(image)) {
      throw new CoreError(
        "UNSUPPORTED_CAPABILITY",
        "The requested image is not allowlisted for this runtime.",
      );
    }

    const memoryMiB = input.memory_mib ?? DEFAULT_SANDBOX_LIMITS.memory_mib;
    const ttlMs = input.ttl_ms ?? DEFAULT_SANDBOX_LIMITS.ttl_ms;
    if (memoryMiB > this.config.maxMemoryMiB || memoryMiB > descriptor.limits.memory_mib) {
      throw new CoreError(
        "QUOTA_EXCEEDED",
        "Requested guest memory exceeds the configured or runtime limit.",
      );
    }
    if (ttlMs > this.config.maxTtlMs || ttlMs > descriptor.limits.ttl_ms) {
      throw new CoreError(
        "QUOTA_EXCEEDED",
        "Requested sandbox lifetime exceeds the configured or runtime limit.",
      );
    }

    const limits: Limits = {
      ...DEFAULT_SANDBOX_LIMITS,
      memory_mib: memoryMiB,
      ttl_ms: ttlMs,
      ...(this.config.maxExecMs === undefined ? {} : { max_exec_ms: this.config.maxExecMs }),
      ...(this.config.maxOutputBytes === undefined
        ? {}
        : { max_output_bytes: this.config.maxOutputBytes }),
      ...(this.config.maxFileBytes === undefined
        ? {}
        : { max_file_bytes: this.config.maxFileBytes }),
    };
    for (const key of Object.keys(limits) as (keyof Limits)[]) {
      if (limits[key] > descriptor.limits[key]) {
        throw new CoreError(
          "UNSUPPORTED_CAPABILITY",
          `Runtime ${descriptor.id} does not provide the configured ${key} limit.`,
        );
      }
    }
    return {
      runtime,
      image,
      memory_mib: memoryMiB,
      ttl_ms: ttlMs,
      limits,
      capabilities: [
        ...new Set([...descriptor.capabilities, ...(this.config.additionalCapabilities ?? [])]),
      ].filter((capability) => this.allowedCapabilities.has(capability)),
    };
  }

  reserve(ownerId: string, sandboxId: string, memoryMiB: number) {
    if (this.reservations.has(sandboxId)) {
      throw new CoreError("CONFLICT", "A reservation already exists for this sandbox.");
    }
    if (this.reservationCount >= this.config.maxSandboxes) {
      throw new CoreError("QUOTA_EXCEEDED", "Sandbox slot capacity is exhausted.", {
        retryable: true,
      });
    }
    if (this.reservedMemoryMiB + memoryMiB > this.config.maxMemoryMiB) {
      throw new CoreError("QUOTA_EXCEEDED", "Host guest-memory budget is exhausted.", {
        retryable: true,
      });
    }
    this.reservations.set(sandboxId, { ownerId, memoryMiB });
  }

  release(sandboxId: string, evidence: StopEvidence): boolean {
    if (evidence !== "runtime_stopped") return false;
    return this.reservations.delete(sandboxId);
  }

  hasReservation(sandboxId: string) {
    return this.reservations.has(sandboxId);
  }

  get reservationCount() {
    return this.reservations.size;
  }

  get reservedMemoryMiB() {
    let total = 0;
    for (const reservation of this.reservations.values()) total += reservation.memoryMiB;
    return total;
  }

  get maxConcurrentJobs() {
    return this.config.maxConcurrentJobs ?? 1;
  }

  isOwner(sandboxId: string, ownerId: string) {
    return this.reservations.get(sandboxId)?.ownerId === ownerId;
  }
}
