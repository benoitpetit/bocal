import { randomUUID } from "node:crypto";
import type {
  Capability,
  ErrorInfo,
  Sandbox,
  SandboxState,
  ToolInput,
  ToolOutput,
} from "@bocal/protocol";
import { RuntimeDescriptorSchema, SUPPORTED_GSP_VERSIONS, validateInput } from "@bocal/protocol";
import type { Clock } from "./clock.js";
import { CoreError } from "./errors.js";
import type { IdempotencyStore } from "./idempotency-store.js";
import type { EffectiveCreateOptions, PolicyEngine } from "./policy.js";
import type {
  GuestInfo,
  RuntimeAdapter,
  RuntimeInstance,
  RuntimeTerminal,
  StopEvidence,
  TerminalShell,
} from "./runtime.js";
import type { StructuredLogger } from "./structured-logger.js";

const allowedTransitions: Record<SandboxState, ReadonlySet<SandboxState>> = {
  creating: new Set(["ready", "failed", "stopping"]),
  ready: new Set(["stopping", "failed"]),
  stopping: new Set(["destroyed", "failed"]),
  failed: new Set(["stopping"]),
  destroyed: new Set(),
};

export function canTransitionSandboxState(from: SandboxState, to: SandboxState) {
  return allowedTransitions[from].has(to);
}

interface ManagedSandbox {
  ownerId: string;
  sandbox: Sandbox;
  effective: EffectiveCreateOptions;
  expiresAtMonotonic: number;
  generation: number;
  abortController: AbortController;
  instance?: RuntimeInstance;
  activeJobIds: Set<string>;
  activeFileOperations: number;
  activeTerminal?: RuntimeTerminal | undefined;
  runtimeStopCallbacks: Map<string, (jobState: "cancelled" | "timed_out" | "failed") => void>;
  lastError: ErrorInfo | null;
  stopPromise?: Promise<StopEvidence>;
}

export interface SandboxStateSink {
  save(sandbox: Sandbox, ownerId: string): void | Promise<void>;
  delete(sandboxId: string): void | Promise<void>;
}

export interface SandboxManagerOptions {
  adapter: RuntimeAdapter;
  policy: PolicyEngine;
  clock: Clock;
  stateSink?: SandboxStateSink;
  idFactory?: () => string;
  idempotencyStore?: IdempotencyStore;
  logger?: StructuredLogger;
  /** MCP-layer capabilities (terminal, snapshot, egress) included in the sandbox contract. */
  additionalCapabilities?: readonly Capability[];
}

export interface SandboxStatus {
  sandbox: Sandbox;
  active_job_id: string | null;
  last_error: ErrorInfo | null;
}

export interface RuntimeLease {
  sandbox: Sandbox;
  runtime: RuntimeInstance;
  generation: number;
  signal: AbortSignal;
  release(): void;
}

export interface JobRuntimeLease extends RuntimeLease {
  jobId: string;
  confirmRuntimeStopped(state: "cancelled" | "timed_out" | "failed"): boolean;
}

export interface TerminalLease {
  sandboxId: string;
  terminal: RuntimeTerminal;
  release(): Promise<void>;
}

export class SandboxManager {
  private readonly records = new Map<string, ManagedSandbox>();
  private readonly descriptor: ReturnType<RuntimeAdapter["describe"]>;
  private readonly idFactory: () => string;

  constructor(private readonly options: SandboxManagerOptions) {
    const descriptor = options.adapter.describe();
    const parsedDescriptor = RuntimeDescriptorSchema.safeParse(descriptor);
    if (!parsedDescriptor.success) {
      throw new CoreError(
        "RUNTIME_UNAVAILABLE",
        "Runtime descriptor does not match the Bocal contract.",
      );
    }
    const validDescriptor = parsedDescriptor.data;
    this.descriptor = {
      ...validDescriptor,
      architectures: [...validDescriptor.architectures],
      images: [...validDescriptor.images],
      capabilities: [...validDescriptor.capabilities],
      limits: { ...validDescriptor.limits },
    };
    this.idFactory = options.idFactory ?? randomUUID;
    this.additionalCapabilities = [...(options.additionalCapabilities ?? [])];
  }

  private readonly additionalCapabilities: Capability[];

  get policy() {
    return this.options.policy;
  }

  /** Restores a persisted sandbox as an inert tombstone after daemon restart. */
  restore(ownerId: string, sandbox: Sandbox, error: ErrorInfo): void {
    if (!ownerId || this.records.has(sandbox.sandbox_id)) return;
    const restored: Sandbox = {
      ...sandbox,
      state: "failed",
      capabilities: [...sandbox.capabilities],
      limits: { ...sandbox.limits },
    };
    this.records.set(sandbox.sandbox_id, {
      ownerId,
      sandbox: restored,
      effective: {
        runtime: restored.runtime,
        image: restored.image,
        memory_mib: restored.limits.memory_mib,
        ttl_ms: restored.limits.ttl_ms,
        limits: { ...restored.limits },
        capabilities: [...restored.capabilities],
      },
      expiresAtMonotonic: this.options.clock.monotonicMs() + restored.limits.ttl_ms,
      generation: 1,
      abortController: new AbortController(),
      activeJobIds: new Set<string>(),
      activeFileOperations: 0,
      runtimeStopCallbacks: new Map(),
      lastError: this.copyErrorInfo(error),
    });
    this.options.logger?.log("sandbox.restored", { sandbox_id: restored.sandbox_id });
  }

  async create(
    ownerId: string,
    input: ToolInput<"sandbox_create">,
    internal?: { forkedFrom?: string },
  ): Promise<Sandbox> {
    if (!ownerId) throw new CoreError("PERMISSION_DENIED", "A principal is required.");
    const validated = validateInput("sandbox_create", input);
    if (validated.request_id) {
      if (!this.options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      return this.options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_create", request_id: validated.request_id },
        validated,
        () => this.createValidated(ownerId, validated, internal),
      );
    }
    return this.createValidated(ownerId, validated, internal);
  }

  /** Re-arms the expiry from now — the warm pool calls it at handout. */
  rearmTtl(ownerId: string, sandboxId: string): Sandbox {
    const record = this.requireOwned(ownerId, sandboxId);
    if (record.sandbox.state === "destroyed") {
      throw new CoreError("NOT_FOUND", "The sandbox is already destroyed.");
    }
    const now = this.options.clock.wallNow();
    const expiresAt = new Date(now.getTime() + record.effective.ttl_ms);
    record.expiresAtMonotonic = this.options.clock.monotonicMs() + record.effective.ttl_ms;
    record.sandbox.expires_at = expiresAt.toISOString();
    this.persist(record);
    return this.copySandbox(record.sandbox);
  }

  private createValidated(
    ownerId: string,
    validated: ToolInput<"sandbox_create">,
    internal?: { forkedFrom?: string },
  ): Sandbox {
    const effective = this.options.policy.resolveCreateOptions(validated, this.descriptor);
    const sandboxId = this.idFactory();
    const now = this.options.clock.wallNow();
    const expiresAt = new Date(now.getTime() + effective.ttl_ms);
    const record: ManagedSandbox = {
      ownerId,
      effective,
      expiresAtMonotonic: this.options.clock.monotonicMs() + effective.ttl_ms,
      generation: 1,
      abortController: new AbortController(),
      activeJobIds: new Set<string>(),
      activeFileOperations: 0,
      runtimeStopCallbacks: new Map(),
      lastError: null,
      sandbox: {
        sandbox_id: sandboxId,
        runtime: effective.runtime,
        image: effective.image,
        arch: this.descriptor.architectures[0] ?? "unknown",
        state: "creating",
        capabilities: [],
        created_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        limits: effective.limits,
        ...(internal?.forkedFrom !== undefined ? { forked_from: internal.forkedFrom } : {}),
      },
    };

    this.options.policy.reserve(ownerId, sandboxId, effective.memory_mib);
    this.records.set(sandboxId, record);
    this.persist(record);
    const generation = record.generation;
    void this.boot(record, generation).catch(() => {
      this.options.logger?.log("worker.resource_limit", {
        reason: "boot-failed",
        scope: "sandbox",
      });
    });
    this.options.logger?.log("sandbox.created", {
      sandbox_id: sandboxId,
      runtime: effective.runtime,
      state: "creating",
    });
    return this.copySandbox(record.sandbox);
  }

  async status(ownerId: string, sandboxId: string): Promise<SandboxStatus> {
    const record = this.requireOwned(ownerId, sandboxId);
    return {
      sandbox: this.copySandbox(record.sandbox),
      active_job_id: record.activeJobIds.values().next().value ?? null,
      last_error: this.copyErrorInfo(record.lastError),
    };
  }

  async list(ownerId: string): Promise<Sandbox[]> {
    return [...this.records.values()]
      .filter((record) => record.ownerId === ownerId)
      .sort((a, b) => a.sandbox.created_at.localeCompare(b.sandbox.created_at))
      .map((record) => this.copySandbox(record.sandbox));
  }

  assertOwned(ownerId: string, sandboxId: string) {
    this.requireOwned(ownerId, sandboxId);
  }

  /** Public guard for non-file host operations scoped to a sandbox. */
  assertReady(ownerId: string, sandboxId: string) {
    this.requireReady(ownerId, sandboxId);
  }

  acquireJob(
    ownerId: string,
    sandboxId: string,
    jobId: string,
    onRuntimeStopped: (jobState: "cancelled" | "timed_out" | "failed") => void,
  ): JobRuntimeLease {
    const record = this.requireReady(ownerId, sandboxId);
    if (
      record.activeJobIds.size >= this.options.policy.maxConcurrentJobs ||
      record.activeFileOperations > 0 ||
      record.activeTerminal
    ) {
      throw new CoreError("BUSY", "A job or terminal is already active in this sandbox.", {
        retryable: true,
      });
    }
    const runtime = record.instance;
    if (!runtime) throw new CoreError("NOT_READY", "Sandbox runtime is not ready.");
    record.activeJobIds.add(jobId);
    record.runtimeStopCallbacks.set(jobId, onRuntimeStopped);
    const generation = record.generation;
    let released = false;
    return {
      sandbox: this.copySandbox(record.sandbox),
      runtime,
      generation,
      signal: record.abortController.signal,
      jobId,
      release: () => {
        if (released) return;
        released = true;
        record.activeJobIds.delete(jobId);
        record.runtimeStopCallbacks.delete(jobId);
      },
      confirmRuntimeStopped: (jobState) =>
        this.confirmRuntimeStopped(record, generation, runtime, jobState),
    };
  }

  /** Non-exclusive runtime accessor for host-mediated relays (M4). */
  runtimeFor(ownerId: string, sandboxId: string): RuntimeInstance {
    const record = this.requireReady(ownerId, sandboxId);
    if (record.instance === undefined) {
      throw new CoreError("NOT_READY", "The sandbox runtime is not ready.");
    }
    return record.instance;
  }

  acquireFileOperation(ownerId: string, sandboxId: string, mutating = true): RuntimeLease {
    const record = this.requireReady(ownerId, sandboxId);
    if (
      record.activeJobIds.size > 0 ||
      record.activeFileOperations > 0 ||
      (mutating && record.activeTerminal)
    ) {
      throw new CoreError("BUSY", "A job or terminal is already active in this sandbox.", {
        retryable: true,
      });
    }
    const runtime = record.instance;
    if (!runtime) throw new CoreError("NOT_READY", "Sandbox runtime is not ready.");
    record.activeFileOperations += 1;
    let released = false;
    return {
      sandbox: this.copySandbox(record.sandbox),
      runtime,
      generation: record.generation,
      signal: record.abortController.signal,
      release: () => {
        if (released) return;
        released = true;
        record.activeFileOperations = Math.max(0, record.activeFileOperations - 1);
      },
    };
  }

  async openTerminal(
    ownerId: string,
    sandboxId: string,
    options: { shell: TerminalShell },
    signal: AbortSignal,
  ): Promise<TerminalLease> {
    const record = this.requireReady(ownerId, sandboxId);
    if (record.activeJobIds.size > 0 || record.activeFileOperations > 0 || record.activeTerminal) {
      throw new CoreError("BUSY", "A job or terminal is already active in this sandbox.", {
        retryable: true,
      });
    }
    const runtime = record.instance;
    if (!runtime) throw new CoreError("NOT_READY", "Sandbox runtime is not ready.");
    const generation = record.generation;
    const terminal = await runtime.openTerminal(options, signal);
    if (
      record.instance !== runtime ||
      record.generation !== generation ||
      record.sandbox.state !== "ready" ||
      record.activeTerminal
    ) {
      await terminal.close().catch(() => undefined);
      if (
        record.activeTerminal ||
        record.instance !== runtime ||
        record.generation !== generation
      ) {
        throw new CoreError("BUSY", "Sandbox state changed while the terminal was opening.", {
          retryable: true,
        });
      }
      throw new CoreError("NOT_READY", "Sandbox is no longer ready for a terminal.", {
        retryable: true,
      });
    }
    record.activeTerminal = terminal;
    let released = false;
    return {
      sandboxId,
      terminal,
      release: async () => {
        if (released) return;
        released = true;
        if (record.activeTerminal === terminal) {
          record.activeTerminal = undefined;
          await terminal.close().catch(() => undefined);
        }
      },
    };
  }

  async destroy(
    ownerId: string,
    sandboxId: string,
    requestId?: string,
  ): Promise<ToolOutput<"sandbox_destroy">> {
    if (requestId) {
      if (!this.options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      return this.options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_destroy", request_id: requestId },
        { sandbox_id: sandboxId },
        () => this.destroyValidated(ownerId, sandboxId),
      );
    }
    return this.destroyValidated(ownerId, sandboxId);
  }

  private async destroyValidated(
    ownerId: string,
    sandboxId: string,
  ): Promise<ToolOutput<"sandbox_destroy">> {
    const record = this.requireOwned(ownerId, sandboxId);
    if (record.sandbox.state === "destroyed") return { sandbox_id: sandboxId, state: "destroyed" };

    if (record.sandbox.state !== "stopping") {
      this.transition(record, "stopping");
      record.generation += 1;
      if (record.activeTerminal) await this.closeActiveTerminal(record);
      record.abortController.abort();
    }

    if (!record.instance) {
      if (!this.options.policy.hasReservation(sandboxId)) {
        this.transition(record, "destroyed");
        return { sandbox_id: sandboxId, state: "destroyed" };
      }
      return { sandbox_id: sandboxId, state: "stopping" };
    }

    const evidence = await this.stopRuntime(record);
    if (evidence === "runtime_stopped") {
      this.options.logger?.log("sandbox.destroyed", { sandbox_id: sandboxId, state: "destroyed" });
    }
    return {
      sandbox_id: sandboxId,
      state: this.copySandbox(record.sandbox).state === "destroyed" ? "destroyed" : "stopping",
    };
  }

  async sweepExpired(): Promise<void> {
    const now = this.options.clock.monotonicMs();
    const expired = [...this.records.values()].filter(
      (record) => record.sandbox.state !== "destroyed" && record.expiresAtMonotonic <= now,
    );
    const outcomes = await Promise.allSettled(
      expired.map((record) => this.destroy(record.ownerId, record.sandbox.sandbox_id)),
    );
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        this.options.logger?.log("worker.resource_limit", {
          reason: "sweep-failed",
          scope: "sandbox",
        });
      }
    }
    for (const [sandboxId, record] of this.records) {
      if (record.sandbox.state === "destroyed" && record.expiresAtMonotonic <= now) {
        this.records.delete(sandboxId);
        void Promise.resolve(this.options.stateSink?.delete(sandboxId)).catch(() => {
          this.options.logger?.log("worker.resource_limit", {
            reason: "state-sink-delete-failed",
            scope: "sandbox",
          });
        });
      }
    }
  }

  private async boot(record: ManagedSandbox, generation: number) {
    try {
      const instance = await this.options.adapter.create(
        {
          sandbox_id: record.sandbox.sandbox_id,
          ...record.effective,
          generation,
        },
        record.abortController.signal,
      );
      record.instance = instance;
      if (record.generation !== generation || record.sandbox.state !== "creating") {
        await this.stopRuntime(record);
        return;
      }

      const guest = await instance.ready(record.abortController.signal);
      if (record.generation !== generation || record.sandbox.state !== "creating") return;
      this.validateGuest(guest, record.effective);
      record.sandbox.arch = guest.arch;
      record.sandbox.capabilities = this.intersectCapabilities(
        record.effective.capabilities,
        guest.capabilities,
      );
      this.transition(record, "ready");
    } catch (error) {
      if (record.generation !== generation || record.sandbox.state !== "creating") {
        if (!record.instance) {
          this.options.policy.release(record.sandbox.sandbox_id, "runtime_stopped");
          this.transition(record, "destroyed");
        }
        return;
      }
      record.lastError = this.toErrorInfo(error, "RUNTIME_LOST");
      this.transition(record, "failed");
      if (!record.instance) {
        this.options.policy.release(record.sandbox.sandbox_id, "runtime_stopped");
        return;
      }
      this.transition(record, "stopping");
      await this.stopRuntime(record);
    }
  }

  private validateGuest(guest: GuestInfo, effective: EffectiveCreateOptions) {
    if (
      !SUPPORTED_GSP_VERSIONS.includes(guest.guest_protocol) ||
      !this.descriptor.architectures.includes(guest.arch) ||
      guest.image_id !== effective.image ||
      !/^[a-f0-9]{64}$/.test(guest.image_digest)
    ) {
      throw new CoreError(
        "RUNTIME_LOST",
        "Runtime handshake did not match the selected guest profile.",
      );
    }
  }

  private intersectCapabilities(runtimeAndPolicy: Capability[], guest: Capability[]) {
    const available = new Set<Capability>([...guest, ...this.additionalCapabilities]);
    return runtimeAndPolicy.filter((capability) => available.has(capability));
  }

  private async closeActiveTerminal(record: ManagedSandbox): Promise<void> {
    const terminal = record.activeTerminal;
    record.activeTerminal = undefined;
    if (terminal) await terminal.close().catch(() => undefined);
  }

  private async stopRuntime(record: ManagedSandbox): Promise<StopEvidence> {
    if (!record.instance) return "unconfirmed";
    if (record.stopPromise) return record.stopPromise;
    const instance = record.instance;
    if (record.activeTerminal) await this.closeActiveTerminal(record);
    record.stopPromise = instance.destroy().catch(() => "unconfirmed" as const);
    const evidence = await record.stopPromise;
    delete record.stopPromise;
    if (evidence === "runtime_stopped") {
      this.options.policy.release(record.sandbox.sandbox_id, evidence);
      if (record.sandbox.state !== "destroyed") this.transition(record, "destroyed");
      this.notifyRuntimeStopped(record, "cancelled");
    } else {
      if (record.sandbox.state === "destroyed") return evidence;
      if (record.sandbox.state === "stopping") this.transition(record, "failed");
      record.lastError = {
        code: "RUNTIME_LOST",
        message: "Runtime stop could not be confirmed; its capacity remains reserved.",
        retryable: true,
      };
    }
    return evidence;
  }

  /** Every active job must observe the stop; one callback per job, never just the last. */
  private notifyRuntimeStopped(
    record: ManagedSandbox,
    jobState: "cancelled" | "timed_out" | "failed",
  ) {
    const callbacks = [...record.runtimeStopCallbacks.values()];
    record.runtimeStopCallbacks.clear();
    for (const callback of callbacks) callback(jobState);
  }

  private transition(record: ManagedSandbox, next: SandboxState) {
    if (record.sandbox.state === next) return;
    if (!canTransitionSandboxState(record.sandbox.state, next)) {
      throw new CoreError(
        "INTERNAL",
        `Illegal sandbox state transition ${record.sandbox.state} -> ${next}.`,
      );
    }
    record.sandbox.state = next;
    if (next === "destroyed") this.persist(record);
  }

  private requireOwned(ownerId: string, sandboxId: string) {
    const record = this.records.get(sandboxId);
    if (!record || record.ownerId !== ownerId)
      throw new CoreError("NOT_FOUND", "Sandbox was not found.");
    return record;
  }

  private requireReady(ownerId: string, sandboxId: string) {
    const record = this.requireOwned(ownerId, sandboxId);
    if (record.sandbox.state !== "ready" || !record.instance) {
      throw new CoreError("NOT_READY", "Sandbox is not ready for guest operations.", {
        retryable: record.sandbox.state === "creating" || record.sandbox.state === "stopping",
      });
    }
    return record;
  }

  private confirmRuntimeStopped(
    record: ManagedSandbox,
    generation: number,
    runtime: RuntimeInstance,
    jobState: "cancelled" | "timed_out" | "failed",
  ) {
    if (
      record.instance !== runtime ||
      record.generation < generation ||
      record.sandbox.state === "destroyed" ||
      !["ready", "stopping", "failed"].includes(record.sandbox.state)
    ) {
      return false;
    }
    if (record.sandbox.state === "ready" || record.sandbox.state === "failed") {
      this.transition(record, "stopping");
    }
    if (record.generation === generation) record.generation += 1;
    record.abortController.abort();
    this.options.policy.release(record.sandbox.sandbox_id, "runtime_stopped");
    this.transition(record, "destroyed");
    this.notifyRuntimeStopped(record, jobState);
    this.options.logger?.log("sandbox.destroyed", {
      sandbox_id: record.sandbox.sandbox_id,
      state: "destroyed",
    });
    return true;
  }

  private toErrorInfo(error: unknown, fallback: ErrorInfo["code"]): ErrorInfo {
    if (error instanceof CoreError) {
      return {
        code: error.code,
        message: "Sandbox runtime failed.",
        retryable: error.retryable,
      };
    }
    return { code: fallback, message: "Sandbox runtime failed.", retryable: true };
  }

  private persist(record: ManagedSandbox): void {
    void Promise.resolve(
      this.options.stateSink?.save(this.copySandbox(record.sandbox), record.ownerId),
    ).catch(() => {
      this.options.logger?.log("worker.resource_limit", {
        reason: "state-sink-save-failed",
        scope: "sandbox",
      });
    });
  }

  private copySandbox(sandbox: Sandbox): Sandbox {
    return { ...sandbox, capabilities: [...sandbox.capabilities], limits: { ...sandbox.limits } };
  }

  private copyErrorInfo(error: ErrorInfo | null): ErrorInfo | null {
    if (!error) return null;
    return {
      ...error,
      ...(error.details === undefined ? {} : { details: { ...error.details } }),
    };
  }
}
