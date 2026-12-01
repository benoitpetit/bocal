import type { DaemonStatus } from "@bocal/mcp";
import type { ToolOutput } from "@bocal/protocol";
import type { DoctorReport } from "./doctor.js";
import type { ImageSummary, VerifiedImageRecord } from "./images.js";

export type CliOutput =
  | { kind: "doctor"; data: DoctorReport }
  | { kind: "image-list"; data: ImageSummary[] }
  | { kind: "image-fetched" | "image-verified"; data: VerifiedImageRecord }
  | { kind: "daemon"; data: DaemonStatus }
  | { kind: "sandbox-create"; data: ToolOutput<"sandbox_create"> }
  | { kind: "sandbox-list"; data: ToolOutput<"sandbox_list"> }
  | { kind: "sandbox-status"; data: ToolOutput<"sandbox_status"> }
  | { kind: "sandbox-destroy"; data: ToolOutput<"sandbox_destroy"> }
  | { kind: "sandbox-exec"; data: ToolOutput<"sandbox_exec"> }
  | { kind: "sandbox-job-status"; data: ToolOutput<"sandbox_job_status"> }
  | { kind: "sandbox-job-cancel"; data: ToolOutput<"sandbox_job_cancel"> }
  | { kind: "sandbox-file-read"; data: ToolOutput<"sandbox_file_read"> }
  | { kind: "sandbox-file-write"; data: ToolOutput<"sandbox_file_write"> }
  | { kind: "sandbox-file-list"; data: ToolOutput<"sandbox_file_list"> };

export type CliDiagnostic =
  | { event: "cli.debug_logging_enabled"; warning: string }
  | { event: "cli.error"; command: string; code: string; detail: string };

function formatJson(value: unknown, compact: boolean) {
  return JSON.stringify(value, null, compact ? 0 : 2) ?? "null";
}

export function writeCliOutput(
  write: (line: string) => void,
  compact: boolean,
  output: CliOutput,
) {
  write(formatJson(output.data, compact));
}

export function writeCliDiagnostic(
  write: (line: string) => void,
  compact: boolean,
  diagnostic: CliDiagnostic,
) {
  write(formatJson(diagnostic, compact));
}
