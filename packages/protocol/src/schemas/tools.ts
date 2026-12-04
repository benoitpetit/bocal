import { z } from "zod";
import type { Capability } from "../capabilities.js";
import { SPEC_VERSION } from "../constants.js";
import {
  canonicalBase64Schema,
  DirectoryEntrySchema,
  ErrorInfoSchema,
  ExecResultSchema,
  guestPathSchema,
  HostIsolationSchema,
  JobStateSchema,
  RuntimeDescriptorSchema,
  SandboxSchema,
  Sha256Schema,
  UuidSchema,
  utf8String,
} from "./common.js";

const RuntimeIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const ImageIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);
const CursorSchema = utf8String(2048);
const RequestIdSchema = UuidSchema.optional();
const TerminalEndSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exit"), code: z.number().int() }),
  z.strictObject({ type: z.literal("signal"), signal: z.number().int(), coreDumped: z.boolean() }),
  z.strictObject({ type: z.literal("closed") }),
  z.strictObject({ type: z.literal("lost") }),
]);
const EmptyInputSchema = z.strictObject({});

function optionalWithDefault<T extends z.ZodType>(schema: T, value: unknown) {
  return schema.optional().meta({ default: value });
}

const EnvNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
export const EnvironmentSchema = z.record(EnvNameSchema, utf8String(4096)).meta({
  "x-bocal-max-properties": 32,
  "x-bocal-max-utf8-bytes": 16_384,
  "x-bocal-env-policy": true,
});

const SandboxIdInputSchema = z.strictObject({ sandbox_id: UuidSchema });
const JobIdentityInputSchema = z.strictObject({ sandbox_id: UuidSchema, job_id: UuidSchema });

export const ToolSchemas = {
  sandbox_capabilities: {
    input: EmptyInputSchema,
    output: z.strictObject({
      spec_version: z.literal(SPEC_VERSION),
      runtimes: z.array(RuntimeDescriptorSchema).max(32),
      default_runtime: RuntimeIdSchema.nullable(),
      host_isolation: HostIsolationSchema.optional(),
    }),
  },
  sandbox_create: {
    input: z.strictObject({
      runtime: optionalWithDefault(RuntimeIdSchema, "unkernel"),
      image: optionalWithDefault(ImageIdSchema, "bocal-unkernel-aarch64-v1"),
      memory_mib: optionalWithDefault(z.number().int().min(1).max(256), 128),
      ttl_ms: optionalWithDefault(z.number().int().min(1).max(3_600_000), 900_000),
      request_id: RequestIdSchema,
    }),
    output: z.strictObject({ sandbox: SandboxSchema }),
  },
  sandbox_list: {
    input: z.strictObject({
      cursor: CursorSchema.optional(),
      limit: optionalWithDefault(z.number().int().min(1).max(50), 20),
    }),
    output: z.strictObject({
      sandboxes: z.array(SandboxSchema).max(50),
      next_cursor: CursorSchema.nullable(),
    }),
  },
  sandbox_status: {
    input: SandboxIdInputSchema,
    output: z.strictObject({
      sandbox: SandboxSchema,
      active_job_id: UuidSchema.nullable(),
      last_error: ErrorInfoSchema.nullable(),
    }),
  },
  sandbox_destroy: {
    input: z.strictObject({ sandbox_id: UuidSchema, request_id: RequestIdSchema }),
    output: z.strictObject({
      sandbox_id: UuidSchema,
      state: z.enum(["stopping", "destroyed"]),
    }),
  },
  sandbox_exec: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      command: utf8String(16_384),
      cwd: optionalWithDefault(guestPathSchema("directory"), "/workspace"),
      env: optionalWithDefault(EnvironmentSchema, {}),
      timeout_ms: optionalWithDefault(z.number().int().min(1).max(60_000), 10_000),
      run_as_root: z.boolean().optional().meta({ default: false }),
      request_id: RequestIdSchema,
    }),
    output: z.strictObject({
      job_id: UuidSchema,
      state: z.enum(["queued", "running"]),
    }),
  },
  sandbox_job_status: {
    input: JobIdentityInputSchema,
    output: z.strictObject({
      job_id: UuidSchema,
      state: JobStateSchema,
      result: ExecResultSchema.nullable(),
      error: ErrorInfoSchema.nullable(),
    }),
  },
  sandbox_job_cancel: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      job_id: UuidSchema,
      request_id: RequestIdSchema,
    }),
    output: z.strictObject({
      job_id: UuidSchema,
      state: JobStateSchema,
      cancel_requested: z.boolean(),
    }),
  },
  sandbox_file_read: {
    input: z.strictObject({ sandbox_id: UuidSchema, path: guestPathSchema("file") }),
    output: z.strictObject({
      path: guestPathSchema("file"),
      data_b64: canonicalBase64Schema(4_194_304),
      size_bytes: z.number().int().min(0).max(4_194_304),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  },
  sandbox_file_write: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      path: guestPathSchema("file"),
      data_b64: canonicalBase64Schema(4_194_304),
      overwrite: optionalWithDefault(z.boolean(), false),
      request_id: RequestIdSchema,
    }),
    output: z.strictObject({
      path: guestPathSchema("file"),
      size_bytes: z.number().int().min(0).max(4_194_304),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  },
  sandbox_file_list: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      path: optionalWithDefault(guestPathSchema("directory"), "/workspace"),
      cursor: CursorSchema.optional(),
      limit: optionalWithDefault(z.number().int().min(1).max(100), 20),
    }),
    output: z.strictObject({
      entries: z.array(DirectoryEntrySchema).max(100),
      next_cursor: CursorSchema.nullable(),
    }),
  },
  sandbox_terminal_open: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      shell: z.enum(["bash", "sh", "ash"]).optional().meta({ default: "bash" }),
    }),
    output: z.strictObject({
      terminal_id: UuidSchema,
      shell: z.enum(["bash", "sh", "ash"]),
      cols: z.number().int().min(1).max(1000),
      rows: z.number().int().min(1).max(1000),
    }),
  },
  sandbox_terminal_write: {
    input: z.strictObject({
      terminal_id: UuidSchema,
      data_b64: canonicalBase64Schema(4_096),
    }),
    output: z.strictObject({}),
  },
  sandbox_terminal_read: {
    input: z.strictObject({ terminal_id: UuidSchema }),
    output: z.strictObject({
      data_b64: canonicalBase64Schema(4_096),
      ended: TerminalEndSchema.nullable(),
    }),
  },
  sandbox_terminal_resize: {
    input: z.strictObject({
      terminal_id: UuidSchema,
      cols: z.number().int().min(1).max(1000),
      rows: z.number().int().min(1).max(1000),
    }),
    output: z.strictObject({}),
  },
  sandbox_terminal_close: {
    input: z.strictObject({ terminal_id: UuidSchema }),
    output: z.strictObject({}),
  },
  sandbox_file_mkdir: {
    input: z.strictObject({ sandbox_id: UuidSchema, path: guestPathSchema("directory") }),
    output: z.strictObject({ exit_code: z.number().int().min(0).max(255) }),
  },
  sandbox_file_delete: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      path: guestPathSchema("file"),
      recursive: z.boolean().optional().meta({ default: false }),
    }),
    output: z.strictObject({ exit_code: z.number().int().min(0).max(255) }),
  },
  sandbox_file_rename: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      path: guestPathSchema("file"),
      new_path: guestPathSchema("file"),
    }),
    output: z.strictObject({ exit_code: z.number().int().min(0).max(255) }),
  },
  sandbox_file_append: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      path: guestPathSchema("file"),
      data_b64: canonicalBase64Schema(4_194_304),
    }),
    output: z.strictObject({ exit_code: z.number().int().min(0).max(255) }),
  },
  sandbox_snapshot_create: {
    input: z.strictObject({ sandbox_id: UuidSchema }),
    output: z.strictObject({
      snapshot_id: UuidSchema,
      file_count: z.number().int().min(0).max(4096),
      total_bytes: z.number().int().min(0),
      sha256: Sha256Schema,
    }),
  },
  sandbox_snapshot_restore: {
    input: z.strictObject({ snapshot_id: UuidSchema, sandbox_id: UuidSchema }),
    output: z.strictObject({
      file_count: z.number().int().min(0).max(4096),
      total_bytes: z.number().int().min(0),
    }),
  },
  sandbox_network_request: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      url: z.string().max(2048),
      method: z.enum(["GET", "HEAD"]).optional().meta({ default: "GET" }),
      timeout_ms: z.number().int().min(1).max(30_000).optional().meta({ default: 10_000 }),
      tunnel: z.boolean().optional().meta({ default: false }),
    }),
    output: z.strictObject({
      status: z.number().int().min(100).max(599),
      content_type: z.string().max(256),
      body_b64: canonicalBase64Schema(1_048_576),
    }),
  },
  sandbox_package_install: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      name: z.string().min(1).max(128),
      version: z.string().min(1).max(128).optional(),
      request_id: UuidSchema.optional(),
    }),
    output: z.strictObject({
      sandbox_id: UuidSchema,
      name: z.string().max(128),
      version: z.string().max(128),
      files: z.array(guestPathSchema("file")).max(256),
      bin: guestPathSchema("file").optional(),
    }),
  },
  sandbox_repo_open: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      source: utf8String(64),
      request_id: UuidSchema.optional(),
    }),
    output: z.strictObject({
      sandbox_id: UuidSchema,
      source: utf8String(64),
      repo_digest: Sha256Schema,
      files: z.number().int().min(0),
      bytes: z.number().int().min(0),
      skipped: z
        .array(
          z.strictObject({
            path: guestPathSchema("file"),
            reason: z.enum(["ignored", "too-large"]),
          }),
        )
        .max(64),
      skipped_truncated: z.boolean(),
      elapsed_ms: z.number().int().min(0),
    }),
  },
  sandbox_repo_diff: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
    }),
    output: z.strictObject({
      sandbox_id: UuidSchema,
      repo_digest: Sha256Schema,
      workspace_digest: Sha256Schema,
      changes: z
        .array(
          z.strictObject({
            path: guestPathSchema("file"),
            kind: z.enum(["modified", "added", "deleted"]),
            old_size: z.number().int().min(0).optional(),
            new_size: z.number().int().min(0).optional(),
            binary: z.boolean().optional(),
            diff_b64: canonicalBase64Schema(262_144).optional(),
          }),
        )
        .max(512),
      truncated: z.boolean(),
      diff_bytes: z.number().int().min(0),
    }),
  },
  sandbox_fork: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      request_id: UuidSchema.optional(),
    }),
    output: z.strictObject({
      sandbox: SandboxSchema,
      snapshot_id: UuidSchema,
    }),
  },
  sandbox_repo_apply: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      request_id: UuidSchema.optional(),
    }),
    output: z.strictObject({
      sandbox_id: UuidSchema,
      written: z.number().int().min(0),
      deleted: z.number().int().min(0),
      bytes: z.number().int().min(0),
      relative_paths: z.array(z.string().max(1024)).max(512),
      truncated: z.boolean(),
    }),
  },
  sandbox_port_publish: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      guest_port: z.number().int().min(1024).max(65_535),
      request_id: UuidSchema.optional(),
    }),
    output: z.strictObject({
      sandbox_id: UuidSchema,
      relay_id: UuidSchema,
      guest_port: z.number().int().min(1024).max(65_535),
      host_port: z.number().int().min(1).max(65_535),
    }),
  },
  sandbox_port_list: {
    input: z.strictObject({ sandbox_id: UuidSchema }),
    output: z.strictObject({
      sandbox_id: UuidSchema,
      ports: z
        .array(
          z.strictObject({
            relay_id: UuidSchema,
            guest_port: z.number().int().min(1024).max(65_535),
            host_port: z.number().int().min(1).max(65_535),
            bytes: z.number().int().min(0),
          }),
        )
        .max(4),
    }),
  },
  sandbox_port_close: {
    input: z.strictObject({
      sandbox_id: UuidSchema,
      relay_id: UuidSchema,
      request_id: UuidSchema.optional(),
    }),
    output: z.strictObject({ sandbox_id: UuidSchema, relay_id: UuidSchema, closed: z.boolean() }),
  },
} as const;

/**
 * Capability each tool needs in addition to its own handler checks. A missing
 * entry means the tool is available to every principal with a ready sandbox.
 */
export const TOOL_CAPABILITIES: Partial<Record<ToolName, Capability>> = {
  sandbox_terminal_open: "terminal",
  sandbox_terminal_write: "terminal",
  sandbox_terminal_resize: "terminal",
  sandbox_terminal_close: "terminal",
  sandbox_snapshot_create: "snapshot",
  sandbox_snapshot_restore: "snapshot",
  sandbox_fork: "snapshot",
  sandbox_package_install: "package.install",
  sandbox_repo_apply: "repo.apply",
  sandbox_port_publish: "port.publish",
  sandbox_port_close: "port.publish",
  sandbox_port_list: "port.publish",
};

export type ToolName = keyof typeof ToolSchemas;
export type ToolInput<T extends ToolName> = z.infer<(typeof ToolSchemas)[T]["input"]>;
export type ToolOutput<T extends ToolName> = z.infer<(typeof ToolSchemas)[T]["output"]>;

/** Derived from the registry so a new tool can never be left out of validation. */
export const TOOL_NAMES: readonly ToolName[] = Object.keys(ToolSchemas) as ToolName[];
