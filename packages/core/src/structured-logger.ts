import { ErrorCodeSchema, UuidSchema } from "@bocal/protocol";
import type { Clock } from "./clock.js";

export type LogEvent =
  | "sandbox.created"
  | "sandbox.destroyed"
  | "sandbox.restored"
  | "job.started"
  | "job.completed"
  | "job.failed"
  | "job.cancelled"
  | "job.timed_out"
  | "file.read"
  | "file.written"
  | "file.listed"
  | "policy.denied"
  | "audit.write_failed"
  | "host.isolation"
  | "worker.resource_limit";

export type LogValue = string | number | boolean | null;
export type LogRecord = { timestamp: string; event: LogEvent } & Record<string, LogValue>;

export interface StructuredLoggerOptions {
  clock: Clock;
  sink?: (entry: LogRecord) => void;
}

const allowedFields: Record<LogEvent, readonly string[]> = {
  "sandbox.created": ["sandbox_id", "runtime", "state"],
  "sandbox.destroyed": ["sandbox_id", "state"],
  "sandbox.restored": ["sandbox_id"],
  "job.started": ["sandbox_id", "job_id", "state"],
  "job.completed": ["sandbox_id", "job_id", "state", "duration_ms"],
  "job.failed": ["sandbox_id", "job_id", "state", "duration_ms", "error_code"],
  "job.cancelled": ["sandbox_id", "job_id", "state", "duration_ms"],
  "job.timed_out": ["sandbox_id", "job_id", "state", "duration_ms"],
  "file.read": ["bytes"],
  "file.written": ["bytes"],
  "file.listed": ["count"],
  "policy.denied": ["sandbox_id", "error_code"],
  "audit.write_failed": ["reason"],
  "host.isolation": ["mode", "status"],
  "worker.resource_limit": ["reason", "scope"],
};

const knownEvents = new Set(Object.keys(allowedFields));

export class StructuredLogger {
  private readonly sink: (entry: LogRecord) => void;

  constructor(private readonly options: StructuredLoggerOptions) {
    this.sink = options.sink ?? (() => undefined);
  }

  log(event: LogEvent, fields: Record<string, unknown> = {}): LogRecord {
    if (!knownEvents.has(event)) throw new Error("Unknown structured log event.");
    const entry: LogRecord = {
      timestamp: this.options.clock.wallNow().toISOString(),
      event,
    };
    for (const field of allowedFields[event]) {
      const value = fields[field];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        entry[field] = value;
      } else if (field === "sandbox_id" || field === "job_id") {
        if (typeof value === "string" && UuidSchema.safeParse(value).success) entry[field] = value;
      } else if (field === "error_code") {
        if (ErrorCodeSchema.safeParse(value).success) entry[field] = value as string;
      } else if (field === "runtime") {
        if (typeof value === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(value)) entry[field] = value;
      } else if (field === "mode" || field === "status" || field === "reason") {
        if (typeof value === "string" && /^[a-z-]{1,32}$/.test(value)) entry[field] = value;
      } else if (field === "scope") {
        if (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value))
          entry[field] = value;
      } else if (field === "state") {
        if (
          typeof value === "string" &&
          [
            "creating",
            "ready",
            "stopping",
            "destroyed",
            "failed",
            "queued",
            "running",
            "succeeded",
            "cancelled",
            "timed_out",
          ].includes(value)
        ) {
          entry[field] = value;
        }
      }
    }
    try {
      this.sink({ ...entry });
    } catch {
      // Logging failures must not change sandbox or job outcomes.
    }
    return entry;
  }
}
