import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { ErrorInfo, ExecResult, JobState, ToolInput, ToolOutput } from "@bocal/protocol";
import {
  canonicalBase64Schema,
  RESERVED_ENV_NAMES,
  UuidSchema,
  validateInput,
  validateOutput,
} from "@bocal/protocol";
import type { Clock } from "./clock.js";
import { CoreError } from "./errors.js";
import type { IdempotencyStore } from "./idempotency-store.js";
import type { RuntimeExecResult } from "./runtime.js";
import type { JobRuntimeLease, SandboxManager } from "./sandbox-manager.js";
import type { StructuredLogger } from "./structured-logger.js";

type TerminalJobState = "succeeded" | "failed" | "cancelled" | "timed_out";

const reservedEnvironmentNames = new Set<string>(RESERVED_ENV_NAMES);

interface JobRecord {
  ownerId: string;
  sandboxId: string;
  jobId: string;
  state: JobState;
  createdAt: number;
  startedAt: number;
  deadlineAt: number;
  lease: JobRuntimeLease;
  result: ExecResult | null;
  error: ErrorInfo | null;
  cancelRequested: boolean;
  timeoutRequested: boolean;
  /** First terminal cause requested; later requests never rewrite it. */
  cause?: "cancelled" | "timed_out" | "failed";
  failureRequested: boolean;
  failureError: ErrorInfo | null;
  cancelTimer?: () => void;
}

export interface JobManagerOptions {
  sandboxes: SandboxManager;
  clock: Clock;
  idFactory?: () => string;
  idempotencyStore?: IdempotencyStore;
  logger?: StructuredLogger;
  maxJobsPerSandbox?: number;
  maxRetainedResultBytesPerSandbox?: number;
  allowGuestRoot?: boolean;
  /** M5: guest root is refused for any image other than this one. */
  officialImageId?: string;
}

export class JobManager {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly sandboxJobs = new Map<string, string[]>();
  private readonly idFactory: () => string;
  private readonly maxJobsPerSandbox: number;
  private readonly maxRetainedResultBytesPerSandbox: number;

  constructor(private readonly options: JobManagerOptions) {
    this.idFactory = options.idFactory ?? randomUUID;
    this.maxJobsPerSandbox = options.maxJobsPerSandbox ?? 128;
    this.maxRetainedResultBytesPerSandbox = options.maxRetainedResultBytesPerSandbox ?? 4_194_304;
    if (
      !Number.isInteger(this.maxJobsPerSandbox) ||
      this.maxJobsPerSandbox < 1 ||
      this.maxJobsPerSandbox > 128 ||
      !Number.isSafeInteger(this.maxRetainedResultBytesPerSandbox) ||
      this.maxRetainedResultBytesPerSandbox < 1 ||
      this.maxRetainedResultBytesPerSandbox > 67_108_864
    ) {
      throw new Error("Job retention limits are outside the Bocal 0.1 bounds.");
    }
  }

  async start(
    ownerId: string,
    input: ToolInput<"sandbox_exec">,
  ): Promise<ToolOutput<"sandbox_exec">> {
    const validated = validateInput("sandbox_exec", input);
    if (validated.request_id) {
      if (!this.options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      return this.options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_exec", request_id: validated.request_id },
        validated,
        () => this.startValidated(ownerId, validated),
      );
    }
    return this.startValidated(ownerId, validated);
  }

  private async startValidated(
    ownerId: string,
    input: ToolInput<"sandbox_exec">,
  ): Promise<ToolOutput<"sandbox_exec">> {
    const sandboxStatus = await this.options.sandboxes.status(ownerId, input.sandbox_id);
    if (input.run_as_root === true && this.options.allowGuestRoot !== true) {
      throw new CoreError(
        "UNSUPPORTED_CAPABILITY",
        "Guest root execution requires the shell.root capability.",
      );
    }
    if (
      input.run_as_root === true &&
      this.options.officialImageId !== undefined &&
      sandboxStatus.sandbox.image !== this.options.officialImageId
    ) {
      // M5: guest root weakens guest isolation; it is only audited for the
      // official pinned image whose init scripts this project controls.
      throw new CoreError(
        "UNSUPPORTED_CAPABILITY",
        "Guest root execution applies only to the official pinned image.",
      );
    }
    const timeoutMs = input.timeout_ms ?? 10_000;
    if (timeoutMs > sandboxStatus.sandbox.limits.max_exec_ms) {
      throw new CoreError("QUOTA_EXCEEDED", "Requested command timeout exceeds the sandbox limit.");
    }
    for (const name of Object.keys(input.env ?? {})) {
      if (reservedEnvironmentNames.has(name)) {
        throw new CoreError(
          "INVALID_ARGUMENT",
          "Environment variable is reserved by the operator.",
        );
      }
    }

    const jobId = this.idFactory();
    if (!UuidSchema.safeParse(jobId).success) {
      throw new CoreError("INTERNAL", "Job ID factory did not return a UUID.");
    }
    const sandboxId = input.sandbox_id;
    let record: JobRecord;
    const lease = this.options.sandboxes.acquireJob(ownerId, sandboxId, jobId, (jobState) => {
      this.noteTimeoutIfExpired(record);
      const state = this.terminalState(record, jobState === "failed" ? "failed" : jobState);
      this.finish(
        record,
        state,
        null,
        state === "failed"
          ? (record.failureError ?? {
              code: "RUNTIME_LOST",
              message: "The guest runtime stopped during execution.",
              retryable: true,
            })
          : null,
      );
    });
    const startedAt = this.options.clock.monotonicMs();
    record = {
      ownerId,
      sandboxId,
      jobId,
      state: "running",
      createdAt: startedAt,
      startedAt,
      deadlineAt: startedAt + timeoutMs,
      lease,
      result: null,
      error: null,
      cancelRequested: false,
      timeoutRequested: false,
      failureRequested: false,
      failureError: null,
    };
    this.jobs.set(jobId, record);
    const ids = this.sandboxJobs.get(sandboxId) ?? [];
    ids.push(jobId);
    this.sandboxJobs.set(sandboxId, ids);
    record.cancelTimer = this.options.clock.schedule(timeoutMs, () => {
      void this.requestTimeout(record);
    });
    this.options.logger?.log("job.started", {
      sandbox_id: sandboxId,
      job_id: jobId,
      state: "running",
    });
    void this.execute(record, input);
    return { job_id: jobId, state: "running" };
  }

  async status(
    ownerId: string,
    sandboxId: string,
    jobId: string,
  ): Promise<ToolOutput<"sandbox_job_status">> {
    const record = this.requireOwned(ownerId, sandboxId, jobId);
    return validateOutput("sandbox_job_status", {
      job_id: record.jobId,
      state: record.state,
      result: record.result ? { ...record.result } : null,
      error: record.error
        ? {
            ...record.error,
            ...(record.error.details === undefined ? {} : { details: { ...record.error.details } }),
          }
        : null,
    });
  }

  async cancel(
    ownerId: string,
    input: ToolInput<"sandbox_job_cancel">,
  ): Promise<ToolOutput<"sandbox_job_cancel">> {
    const validated = validateInput("sandbox_job_cancel", input);
    if (validated.request_id) {
      if (!this.options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      return this.options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_job_cancel", request_id: validated.request_id },
        validated,
        () => this.cancelValidated(ownerId, validated),
      );
    }
    return this.cancelValidated(ownerId, validated);
  }

  private async cancelValidated(
    ownerId: string,
    input: ToolInput<"sandbox_job_cancel">,
  ): Promise<ToolOutput<"sandbox_job_cancel">> {
    const record = this.requireOwned(ownerId, input.sandbox_id, input.job_id);
    if (this.isTerminal(record.state)) return this.cancelOutput(record);
    record.cancelRequested = true;
    this.noteCause(record, "cancelled");
    const evidence = await this.stopJob(record);
    this.noteTimeoutIfExpired(record);
    const state = this.terminalState(record, "cancelled");
    if (evidence === "process_group_stopped") {
      this.finish(record, state, null, state === "failed" ? record.failureError : null);
    }
    if (evidence === "runtime_stopped") {
      record.lease.confirmRuntimeStopped(this.stopState(record, "cancelled"));
    }
    return this.cancelOutput(record);
  }

  async sweepTimeouts(): Promise<void> {
    const now = this.options.clock.monotonicMs();
    const overdue = [...this.jobs.values()].filter(
      (record) =>
        record.state === "running" && (record.timeoutRequested || now >= record.deadlineAt),
    );
    await Promise.all(overdue.map((record) => this.requestTimeout(record)));
  }

  private async execute(record: JobRecord, input: ToolInput<"sandbox_exec">) {
    try {
      const runtimeResult = await record.lease.runtime.exec(
        {
          job_id: record.jobId,
          command: input.command,
          cwd: input.cwd ?? "/workspace",
          env: input.env ?? {},
          timeout_ms: input.timeout_ms ?? 10_000,
          max_output_bytes: record.lease.sandbox.limits.max_output_bytes,
          runAsRoot: input.run_as_root === true,
        },
        record.lease.signal,
      );
      if (this.isTerminal(record.state)) return;
      if (runtimeResult.job_id !== record.jobId) {
        throw new CoreError("INTERNAL", "Runtime returned a result for another job.");
      }
      if (runtimeResult.termination === "runtime_lost") {
        await this.failRuntime(record);
        return;
      }
      if (runtimeResult.termination === "timeout" || runtimeResult.termination === "cancelled") {
        const evidence = await this.stopJob(record);
        this.noteTimeoutIfExpired(record);
        const fallback: TerminalJobState =
          runtimeResult.termination === "timeout" ? "timed_out" : "cancelled";
        const terminalState = this.terminalState(record, fallback);
        if (evidence === "process_group_stopped") {
          this.finish(
            record,
            terminalState,
            null,
            terminalState === "failed" ? record.failureError : null,
          );
        } else if (evidence === "runtime_stopped") {
          record.lease.confirmRuntimeStopped(this.stopState(record, fallback));
        }
        return;
      }
      this.noteTimeoutIfExpired(record);
      const terminalState = this.terminalState(record, "succeeded");
      const result =
        terminalState === "succeeded" ? this.normalizeResult(record, runtimeResult) : null;
      this.finish(
        record,
        terminalState,
        result,
        terminalState === "failed" ? record.failureError : null,
      );
    } catch (error) {
      if (!this.isTerminal(record.state) && !record.lease.signal.aborted) {
        await this.failRuntime(record, error);
      }
    }
  }

  private async requestTimeout(record: JobRecord) {
    if (record.state !== "running") return;
    record.timeoutRequested = true;
    record.cancelRequested = true;
    this.noteCause(record, "timed_out");
    const evidence = await this.stopJob(record);
    const state = this.terminalState(record, "timed_out");
    if (evidence === "process_group_stopped") {
      this.finish(record, state, null, state === "failed" ? record.failureError : null);
    }
    if (evidence === "runtime_stopped")
      record.lease.confirmRuntimeStopped(this.stopState(record, "timed_out"));
  }

  private async failRuntime(record: JobRecord, cause?: unknown) {
    if (this.isTerminal(record.state)) return;
    record.failureRequested = true;
    record.failureError = this.errorInfo(cause);
    this.noteCause(record, "failed");
    const evidence = await this.stopJob(record);
    if (evidence === "process_group_stopped") {
      this.finish(record, "failed", null, record.failureError);
    }
    if (evidence === "runtime_stopped") {
      record.lease.confirmRuntimeStopped("failed");
    }
  }

  private async stopJob(
    record: JobRecord,
  ): Promise<"process_group_stopped" | "runtime_stopped" | "unconfirmed"> {
    try {
      return await record.lease.runtime.cancel(record.jobId);
    } catch {
      return "unconfirmed";
    }
  }

  private noteTimeoutIfExpired(record: JobRecord) {
    if (record.timeoutRequested || this.options.clock.monotonicMs() >= record.deadlineAt) {
      record.timeoutRequested = true;
      record.cancelRequested = true;
      this.noteCause(record, "timed_out");
      return true;
    }
    return false;
  }

  /** Failure outranks everything; otherwise the first requested cause wins. */
  private noteCause(record: JobRecord, cause: NonNullable<JobRecord["cause"]>) {
    if (record.cause === undefined) record.cause = cause;
  }

  private terminalState(record: JobRecord, fallback: TerminalJobState): TerminalJobState {
    if (record.failureRequested) return "failed";
    return record.cause ?? fallback;
  }

  private stopState(
    record: JobRecord,
    fallback: "cancelled" | "timed_out" | "failed",
  ): "cancelled" | "timed_out" | "failed" {
    if (record.failureRequested) return "failed";
    return record.cause ?? fallback;
  }

  private normalizeResult(record: JobRecord, runtimeResult: RuntimeExecResult): ExecResult {
    const maxOutputBytes = record.lease.sandbox.limits.max_output_bytes;
    const stdout = this.decodeRuntimeOutput(runtimeResult.stdout_b64);
    const stderr = this.decodeRuntimeOutput(runtimeResult.stderr_b64);
    const keptStdout = stdout.subarray(0, maxOutputBytes);
    const keptStderr = stderr.subarray(0, maxOutputBytes);
    const stdoutBytes = this.observedBytes(runtimeResult.stdout_bytes, stdout.byteLength);
    const stderrBytes = this.observedBytes(runtimeResult.stderr_bytes, stderr.byteLength);
    const result: ExecResult = {
      job_id: record.jobId,
      state: "succeeded",
      exit_code: runtimeResult.exit_code,
      signal: runtimeResult.signal,
      duration_ms: Math.max(0, Math.floor(this.options.clock.monotonicMs() - record.startedAt)),
      stdout_b64: keptStdout.toString("base64"),
      stderr_b64: keptStderr.toString("base64"),
      stdout_bytes: stdoutBytes,
      stderr_bytes: stderrBytes,
      stdout_truncated: runtimeResult.stdout_truncated || stdoutBytes > keptStdout.byteLength,
      stderr_truncated: runtimeResult.stderr_truncated || stderrBytes > keptStderr.byteLength,
      termination: runtimeResult.termination,
    };
    const validated = validateOutput("sandbox_job_status", {
      job_id: record.jobId,
      state: "succeeded",
      result,
      error: null,
    });
    if (!validated.result)
      throw new CoreError("INTERNAL", "Runtime result could not be validated.");
    return validated.result;
  }

  private decodeRuntimeOutput(value: string) {
    const parsed = canonicalBase64Schema(262_144).safeParse(value);
    if (!parsed.success)
      throw new CoreError("INTERNAL", "Runtime returned invalid or oversized base64 output.");
    return Buffer.from(value, "base64");
  }

  private observedBytes(reported: number, actual: number) {
    if (!Number.isSafeInteger(reported) || reported < actual || reported < 0) {
      throw new CoreError("INTERNAL", "Runtime returned an invalid observed byte count.");
    }
    return reported;
  }

  private finish(
    record: JobRecord,
    state: TerminalJobState,
    result: ExecResult | null,
    error: ErrorInfo | null,
  ) {
    if (this.isTerminal(record.state)) return false;
    record.state = state;
    record.result = result ? { ...result, state } : null;
    record.error = error;
    record.cancelTimer?.();
    delete record.cancelTimer;
    record.lease.release();
    const event =
      state === "succeeded"
        ? "job.completed"
        : state === "failed"
          ? "job.failed"
          : state === "timed_out"
            ? "job.timed_out"
            : "job.cancelled";
    const logFields: Record<string, unknown> = {
      sandbox_id: record.sandboxId,
      job_id: record.jobId,
      state,
      duration_ms: Math.max(0, Math.floor(this.options.clock.monotonicMs() - record.startedAt)),
    };
    if (state === "failed" && error) logFields.error_code = error.code;
    this.options.logger?.log(event, logFields);
    this.prune(record.sandboxId);
    return true;
  }

  private errorInfo(error?: unknown): ErrorInfo {
    if (error instanceof CoreError) {
      return {
        code: error.code,
        message: "Guest execution failed.",
        retryable: error.retryable,
      };
    }
    return { code: "RUNTIME_LOST", message: "Guest execution failed.", retryable: true };
  }

  private isTerminal(state: JobState): state is TerminalJobState {
    return (
      state === "succeeded" || state === "failed" || state === "cancelled" || state === "timed_out"
    );
  }

  private cancelOutput(record: JobRecord): ToolOutput<"sandbox_job_cancel"> {
    return validateOutput("sandbox_job_cancel", {
      job_id: record.jobId,
      state: record.state,
      cancel_requested: record.cancelRequested,
    });
  }

  private requireOwned(ownerId: string, sandboxId: string, jobId: string) {
    const record = this.jobs.get(jobId);
    if (!record || record.ownerId !== ownerId || record.sandboxId !== sandboxId) {
      throw new CoreError("NOT_FOUND", "Job was not found.");
    }
    return record;
  }

  private prune(sandboxId: string) {
    const ids = this.sandboxJobs.get(sandboxId);
    if (!ids) return;
    const retainedBytes = () =>
      ids.reduce((total, id) => {
        const result = this.jobs.get(id)?.result;
        return (
          total +
          (result ? Buffer.byteLength(result.stdout_b64) + Buffer.byteLength(result.stderr_b64) : 0)
        );
      }, 0);
    while (
      ids.length > this.maxJobsPerSandbox ||
      retainedBytes() > this.maxRetainedResultBytesPerSandbox
    ) {
      const oldestTerminal = ids.findIndex((id) => {
        const record = this.jobs.get(id);
        return record !== undefined && this.isTerminal(record.state);
      });
      if (oldestTerminal === -1) break;
      const [evicted] = ids.splice(oldestTerminal, 1);
      if (evicted) this.jobs.delete(evicted);
    }
    if (ids.length === 0) this.sandboxJobs.delete(sandboxId);
  }
}
