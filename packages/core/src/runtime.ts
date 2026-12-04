import type {
  Capability,
  DirectoryEntry,
  ExecResult,
  RuntimeDescriptor,
  SupportedGspVersion,
} from "@bocal/protocol";

export type StopEvidence = "process_group_stopped" | "runtime_stopped" | "unconfirmed";

export interface GuestInfo {
  guest_protocol: SupportedGspVersion;
  arch: string;
  image_id: string;
  image_digest: string;
  capabilities: Capability[];
}

export interface RuntimeHealth {
  status: "healthy" | "degraded" | "lost";
  detail?: string;
}

export interface BoundedDirectoryListing {
  entries: DirectoryEntry[];
  generation: string;
  next_cursor: string | null;
}

export interface RuntimeCreateOptions {
  sandbox_id: string;
  runtime: string;
  image: string;
  memory_mib: number;
  ttl_ms: number;
  limits: RuntimeDescriptor["limits"];
  generation: number;
}

export interface ValidatedExec {
  job_id: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
  timeout_ms: number;
  max_output_bytes: number;
  runAsRoot?: boolean;
}

export type RuntimeExecResult = Omit<ExecResult, "state"> & {
  termination: ExecResult["termination"];
};

export interface SnapshotArtifact {
  manifest: Record<string, unknown>;
  data: Uint8Array;
}

export type TerminalShell = "bash" | "sh" | "ash";

export type TerminalEnd =
  | { type: "exit"; code: number }
  | { type: "signal"; signal: number; coreDumped: boolean }
  | { type: "closed" }
  | { type: "lost" };

export interface TerminalRead {
  data: Uint8Array;
  ended: TerminalEnd | null;
}

export interface RuntimeTerminal {
  readonly id: string;
  read(signal?: AbortSignal): Promise<TerminalRead>;
  write(data: Uint8Array): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  close(): Promise<void>;
  readonly ended: Promise<TerminalEnd>;
}

export interface RuntimeInstance {
  ready(signal: AbortSignal): Promise<GuestInfo>;
  exec(input: ValidatedExec, signal: AbortSignal): Promise<RuntimeExecResult>;
  cancel(jobId: string): Promise<StopEvidence>;
  readFile(path: string, signal: AbortSignal): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array, overwrite: boolean, signal: AbortSignal): Promise<void>;
  appendFile?(path: string, data: Uint8Array, signal: AbortSignal): Promise<void>;
  listFiles(
    path: string,
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<BoundedDirectoryListing>;
  openTerminal(options: { shell: TerminalShell }, signal: AbortSignal): Promise<RuntimeTerminal>;
  health(): Promise<RuntimeHealth>;
  destroy(): Promise<StopEvidence>;
  snapshot?(signal: AbortSignal): Promise<SnapshotArtifact>;
  restore?(artifact: SnapshotArtifact, signal: AbortSignal): Promise<void>;
  /** Host-mediated loopback port relay (M4). */
  publishPort?(
    guestPort: number,
    onData: (seq: number, data_b64: string) => void,
  ): Promise<{ relay_id: string }>;
  writePort?(relayId: string, data: Uint8Array): Promise<void>;
  closePort?(relayId: string): Promise<void>;
}

export interface RuntimeAdapter {
  describe(): RuntimeDescriptor;
  /** A rejected create must guarantee that no runtime resource remains alive. */
  create(options: RuntimeCreateOptions, signal: AbortSignal): Promise<RuntimeInstance>;
}
