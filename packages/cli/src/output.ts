import { Buffer } from "node:buffer";
import type { AuditRecord, AuditVerifyReport, DaemonStatus } from "@bocal/mcp";
import type { Sandbox, ToolOutput } from "@bocal/protocol";
import type { DoctorReport } from "./doctor.js";
import type { ImageSummary, VerifiedImageRecord } from "./images.js";
import { formatVersion } from "./version.js";

export type CliOutput =
  | { kind: "version"; data: import("./version.js").VersionInfo }
  | { kind: "update"; data: import("./update.js").UpdateResult }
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
  | { kind: "sandbox-file-list"; data: ToolOutput<"sandbox_file_list"> }
  | { kind: "sandbox-package-install"; data: ToolOutput<"sandbox_package_install"> }
  | { kind: "sandbox-network-request"; data: ToolOutput<"sandbox_network_request"> }
  | { kind: "sandbox-repo-open"; data: ToolOutput<"sandbox_repo_open"> }
  | { kind: "sandbox-repo-diff"; data: ToolOutput<"sandbox_repo_diff"> }
  | { kind: "sandbox-repo-apply"; data: ToolOutput<"sandbox_repo_apply"> }
  | { kind: "sandbox-fork"; data: ToolOutput<"sandbox_fork"> }
  | { kind: "sandbox-port-publish"; data: ToolOutput<"sandbox_port_publish"> }
  | { kind: "sandbox-port-list"; data: ToolOutput<"sandbox_port_list"> }
  | { kind: "sandbox-port-close"; data: ToolOutput<"sandbox_port_close"> }
  | { kind: "audit-list"; data: { records: AuditRecord[]; truncated: number } }
  | { kind: "audit-verify"; data: AuditVerifyReport }
  | { kind: "audit-export"; data: { path: string; records: number } };

export type CliDiagnostic =
  | { event: "cli.debug_logging_enabled"; warning: string }
  | { event: "cli.error"; command: string; code: string; detail: string }
  | { event: "cli.warning"; command: string; detail: string };

function table(headings: string[], rows: string[][]): string {
  const widths = headings.map((heading, index) =>
    Math.max(heading.length, ...rows.map((row) => (row[index] ?? "").length)),
  );
  const row = (cells: string[]) =>
    cells
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join("  ")
      .trimEnd();
  return [row(headings), ...rows.map(row)].join("\n");
}

function sandboxDetails(sandbox: Sandbox): string {
  return [
    `Sandbox ${sandbox.sandbox_id}`,
    `  State: ${sandbox.state}`,
    `  Runtime: ${sandbox.runtime} (${sandbox.arch})`,
    `  Image: ${sandbox.image}`,
    `  Created: ${sandbox.created_at}`,
    `  Expires: ${sandbox.expires_at}`,
    `  Memory: ${sandbox.limits.memory_mib} MiB`,
    `  Capabilities: ${sandbox.capabilities.join(", ") || "none"}`,
  ].join("\n");
}

function contentBlock(label: string, base64: string, truncated = false): string {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0 && !truncated) return "";
  let content: string;
  let binary = false;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    content = base64;
    binary = true;
  }
  return `${label}${binary ? " (base64)" : ""}${truncated ? " (truncated)" : ""}:\n${content || "(empty)"}`;
}

function humanOutput(output: CliOutput): string {
  switch (output.kind) {
    case "version":
      return formatVersion(output.data);
    case "update":
      return output.data.updated
        ? `Updated to ${output.data.latest}; image and doctor refreshed.`
        : output.data.update_available
          ? `Update available: ${output.data.current} -> ${output.data.latest} (use --yes to install).`
          : `Bocal ${output.data.current} is up to date.`;
    case "doctor":
      return [
        `Bocal: ${output.data.ready ? "ready" : "not ready"}`,
        ...output.data.checks.map(
          (check) =>
            `${check.status.toUpperCase().padEnd(11)} ${check.name.replaceAll("_", " ").padEnd(26)} ${check.detail}`,
        ),
      ].join("\n");
    case "image-list":
      return output.data.length
        ? table(
            ["ID", "ARCH", "RUNTIME", "STATUS"],
            output.data.map((image) => [image.id, image.arch, image.runtime, image.status]),
          )
        : "No cached images.";
    case "image-fetched":
    case "image-verified":
      return [
        `Image ${output.kind === "image-fetched" ? "fetched and verified" : "verified"}: ${output.data.id}`,
        `  Architecture: ${output.data.arch}`,
        `  Runtime: ${output.data.runtime}`,
        `  Directory: ${output.data.directory}`,
        `  Image digest: ${output.data.imageDigest}`,
        `  Manifest SHA-256: ${output.data.manifestSha256}`,
        ...output.data.assets.map(
          (asset) => `  Asset: ${asset.file} (${asset.sizeBytes} bytes, SHA-256 ${asset.sha256})`,
        ),
      ].join("\n");
    case "daemon":
      return `Daemon: ${output.data.active ? "running" : "stopped"}${output.data.pid ? ` (PID ${output.data.pid})` : ""}${output.data.version ? ` (version ${output.data.version})` : ""}${output.data.configFingerprint ? ` (config ${output.data.configFingerprint.slice(0, 12)})` : ""}`;
    case "sandbox-create":
      return `Created\n${sandboxDetails(output.data.sandbox)}`;
    case "sandbox-list":
      return [
        output.data.sandboxes.length
          ? table(
              ["ID", "STATE", "RUNTIME", "IMAGE", "EXPIRES"],
              output.data.sandboxes.map((sandbox) => [
                sandbox.sandbox_id,
                sandbox.state,
                sandbox.runtime,
                sandbox.image,
                sandbox.expires_at,
              ]),
            )
          : "No sandboxes.",
        ...(output.data.next_cursor ? [`Next page cursor: ${output.data.next_cursor}`] : []),
      ].join("\n");
    case "sandbox-status":
      return [
        sandboxDetails(output.data.sandbox),
        ...(output.data.active_job_id ? [`  Active job: ${output.data.active_job_id}`] : []),
        ...(output.data.last_error
          ? [`  Last error: ${output.data.last_error.code}: ${output.data.last_error.message}`]
          : []),
      ].join("\n");
    case "sandbox-destroy":
      return `Sandbox ${output.data.sandbox_id}: ${output.data.state}`;
    case "sandbox-exec":
      return `Job ${output.data.job_id}: ${output.data.state}`;
    case "sandbox-job-status": {
      const { result } = output.data;
      return [
        `Job ${output.data.job_id}: ${output.data.state}`,
        ...(result
          ? [
              `  Exit code: ${result.exit_code ?? "none"}`,
              `  Duration: ${result.duration_ms} ms`,
              ...(result.termination ? [`  Termination: ${result.termination}`] : []),
              contentBlock("Stdout", result.stdout_b64, result.stdout_truncated),
              contentBlock("Stderr", result.stderr_b64, result.stderr_truncated),
            ]
          : []),
        ...(output.data.error
          ? [`  Error: ${output.data.error.code}: ${output.data.error.message}`]
          : []),
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "sandbox-job-cancel":
      return `Job ${output.data.job_id}: ${output.data.state}${output.data.cancel_requested ? " (cancellation requested)" : ""}`;
    case "sandbox-file-read":
      return [
        `${output.data.path} (${output.data.size_bytes} bytes, SHA-256 ${output.data.sha256})`,
        contentBlock("Content", output.data.data_b64),
      ]
        .filter(Boolean)
        .join("\n");
    case "sandbox-file-write":
      return `Wrote ${output.data.path} (${output.data.size_bytes} bytes, SHA-256 ${output.data.sha256})`;
    case "sandbox-file-list":
      return [
        output.data.entries.length
          ? table(
              ["NAME", "TYPE", "SIZE"],
              output.data.entries.map((entry) => [entry.name, entry.type, `${entry.size_bytes} B`]),
            )
          : "Directory is empty.",
        ...(output.data.next_cursor ? [`Next page cursor: ${output.data.next_cursor}`] : []),
      ].join("\n");
    case "sandbox-network-request":
      return [
        `HTTP ${output.data.status} (${output.data.content_type})`,
        `Body: ${output.data.body_b64.length} base64 characters`,
      ].join("\n");
    case "sandbox-package-install":
      return [
        `Installed ${output.data.name} ${output.data.version} into /workspace/.pkgs/${output.data.name}`,
        ...(output.data.bin ? [`Executable: ${output.data.bin}`] : []),
        `Files: ${output.data.files.length}`,
      ].join("\n");
    case "sandbox-port-publish":
      return `Published guest port ${output.data.guest_port} at 127.0.0.1:${output.data.host_port} (relay ${output.data.relay_id}).`;
    case "sandbox-port-list":
      return output.data.ports.length === 0
        ? "(no published ports)"
        : output.data.ports
            .map((p) => `${p.guest_port} -> ${p.host_port} (${p.bytes} bytes)`)
            .join("\n");
    case "sandbox-port-close":
      return `Closed port relay ${output.data.relay_id}.`;
    case "sandbox-fork":
      return [
        `Forked into ${output.data.sandbox.sandbox_id} (state ${output.data.sandbox.state}).`,
        `Snapshot: ${output.data.snapshot_id}`,
      ].join("\n");
    case "sandbox-repo-open":
      return [
        `Repository ${output.data.source} opened into the sandbox.`,
        `Files: ${output.data.files} (${output.data.bytes} bytes)`,
        `Digest: ${output.data.repo_digest}`,
        ...(output.data.skipped.length > 0
          ? [
              `Skipped: ${output.data.skipped.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}`,
            ]
          : []),
      ].join("\n");
    case "sandbox-repo-diff": {
      const lines = output.data.changes.map((change) => `${change.kind.padEnd(8)} ${change.path}`);
      return [
        `Workspace vs ${output.data.repo_digest.slice(0, 12)}`,
        ...(lines.length === 0 ? ["(no changes)"] : lines),
        ...(output.data.truncated ? ["(truncated)"] : []),
      ].join("\n");
    }
    case "sandbox-repo-apply":
      return [
        `Applied ${output.data.written} change(s) and ${output.data.deleted} deletion(s) to the host repository.`,
        `Paths: ${output.data.relative_paths.join(", ") || "(none)"}`,
      ].join("\n");
    case "audit-list": {
      const rows = output.data.records.map((record) => [
        String(record.seq),
        record.ts,
        record.tool,
        record.ok ? "ok" : `error ${record.error_code ?? ""}`.trim(),
        String(record.duration_ms),
      ]);
      const tablePart =
        rows.length === 0
          ? "(no audit records)"
          : table(["seq", "time", "tool", "outcome", "duration_ms"], rows);
      return [
        ...(output.data.truncated > 0 ? [`${output.data.truncated} older records truncated`] : []),
        tablePart,
      ].join("\n");
    }
    case "audit-verify":
      return [
        `Audit chain: ${output.data.ok ? "ok" : "COMPROMISED"}`,
        `Records: ${output.data.records}`,
        `Files: ${output.data.files.join(", ") || "(none)"}`,
        ...(output.data.first_gap
          ? [`First gap: seq ${output.data.first_gap.seq} (${output.data.first_gap.reason})`]
          : []),
      ].join("\n");
    case "audit-export":
      return `Exported ${output.data.records} records to ${output.data.path}`;
  }
}

export function writeCliOutput(write: (line: string) => void, json: boolean, output: CliOutput) {
  write(json ? JSON.stringify(output.data) : humanOutput(output));
}

export function writeCliDiagnostic(
  write: (line: string) => void,
  json: boolean,
  diagnostic: CliDiagnostic,
) {
  if (json) write(JSON.stringify(diagnostic));
  else if (diagnostic.event === "cli.error")
    write(`bocal: ${diagnostic.detail} [${diagnostic.code}]`);
  else if (diagnostic.event === "cli.warning") write(`bocal: warning: ${diagnostic.detail}`);
  else write(`bocal: ${diagnostic.warning}`);
}
