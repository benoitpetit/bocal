import { z } from "zod";
import { CapabilitySchema } from "../capabilities.js";
import { BOCAL_IMAGE_ID, UNKERNEL_RUNTIME_VERSION } from "../constants.js";

export type { Capability } from "../capabilities.js";
export { CapabilitySchema };

export const GSP_V02_VERSION = "GSP/0.2" as const;
export const SUPPORTED_GSP_VERSIONS = [GSP_V02_VERSION] as const;
export type SupportedGspVersion = (typeof SUPPORTED_GSP_VERSIONS)[number];
export const GSP_VERSION = GSP_V02_VERSION;

export const ErrorCodeSchema = z.enum([
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "PERMISSION_DENIED",
  "UNSUPPORTED_CAPABILITY",
  "QUOTA_EXCEEDED",
  "NOT_READY",
  "BUSY",
  "CONFLICT",
  "FILE_NOT_FOUND",
  "FILE_EXISTS",
  "PATH_DENIED",
  "OUTPUT_TOO_LARGE",
  "TIMEOUT",
  "RUNTIME_UNAVAILABLE",
  "RUNTIME_LOST",
  "INTERNAL",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const SandboxStateSchema = z.enum(["creating", "ready", "stopping", "destroyed", "failed"]);
export type SandboxState = z.infer<typeof SandboxStateSchema>;

export const JobStateSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);
export type JobState = z.infer<typeof JobStateSchema>;

export const IsolationSchema = z.enum([
  "cpu-emulation",
  "syscall-emulation",
  "wasi",
  "container",
  "hardware-vm",
  "wasm",
]);

export const HostIsolationSchema = z.strictObject({
  mode: z.enum(["best-effort", "required", "disabled"]),
  status: z.enum(["disabled", "best-effort", "active", "unavailable"]),
  detail: utf8String(1024),
});
export type HostIsolation = z.infer<typeof HostIsolationSchema>;

export const UuidSchema = z.uuid();
export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const Rfc3339UtcSchema = z.iso.datetime();

export function utf8String(maxBytes: number) {
  return z.string().max(maxBytes).meta({ "x-bocal-max-utf8-bytes": maxBytes });
}

export function guestPathSchema(kind: "file" | "directory") {
  return utf8String(1024).meta({ "x-bocal-guest-path": kind });
}

export function canonicalBase64Schema(maxDecodedBytes: number) {
  const maxEncodedCharacters = Math.ceil(maxDecodedBytes / 3) * 4;
  return z.string().max(maxEncodedCharacters).meta({
    "x-bocal-base64-canonical": true,
    "x-bocal-max-decoded-bytes": maxDecodedBytes,
  });
}

const ScalarDetailSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const ErrorDetailsSchema = z.record(utf8String(64), ScalarDetailSchema).meta({
  "x-bocal-max-properties": 16,
  "x-bocal-max-detail-string-bytes": 1024,
});

export const ErrorInfoSchema = z.strictObject({
  code: ErrorCodeSchema,
  message: utf8String(1024),
  retryable: z.boolean(),
  details: ErrorDetailsSchema.optional(),
});
export type ErrorInfo = z.infer<typeof ErrorInfoSchema>;

export const LimitsSchema = z.strictObject({
  memory_mib: z.number().int().min(1).max(256),
  ttl_ms: z.number().int().min(1).max(3_600_000),
  max_exec_ms: z.number().int().min(1).max(60_000),
  max_output_bytes: z.number().int().min(1).max(262_144),
  max_file_bytes: z.number().int().min(1).max(4_194_304),
  workspace_bytes: z.number().int().min(1).max(67_108_864),
  max_processes: z.number().int().min(1).max(64),
});
export type Limits = z.infer<typeof LimitsSchema>;

export const SandboxSchema = z.strictObject({
  sandbox_id: UuidSchema,
  runtime: utf8String(64),
  image: utf8String(128),
  arch: utf8String(32),
  state: SandboxStateSchema,
  capabilities: z.array(CapabilitySchema).max(16),
  created_at: Rfc3339UtcSchema,
  expires_at: Rfc3339UtcSchema,
  limits: LimitsSchema,
  forked_from: UuidSchema.optional(),
});
export type Sandbox = z.infer<typeof SandboxSchema>;

export const TerminationSchema = z.enum([
  "normal",
  "signal",
  "cancelled",
  "timeout",
  "runtime_lost",
]);

export const ExecResultSchema = z.strictObject({
  job_id: UuidSchema,
  state: JobStateSchema,
  exit_code: z.number().int().min(0).max(255).nullable(),
  signal: z.number().int().min(0).max(255).nullable(),
  duration_ms: z.number().int().min(0),
  stdout_b64: canonicalBase64Schema(262_144),
  stderr_b64: canonicalBase64Schema(262_144),
  stdout_bytes: z.number().int().min(0),
  stderr_bytes: z.number().int().min(0),
  stdout_truncated: z.boolean(),
  stderr_truncated: z.boolean(),
  termination: TerminationSchema.nullable(),
});
export type ExecResult = z.infer<typeof ExecResultSchema>;

export const RuntimeDescriptorSchema = z.strictObject({
  id: utf8String(64),
  kind: utf8String(64),
  version: utf8String(64),
  architectures: z.array(utf8String(32)).min(1).max(16),
  images: z.array(utf8String(128)).max(64),
  capabilities: z.array(CapabilitySchema).max(16),
  limits: LimitsSchema,
  isolation: IsolationSchema,
});
export type RuntimeDescriptor = z.infer<typeof RuntimeDescriptorSchema>;

export const ImageAssetSchema = z.strictObject({
  file: utf8String(255),
  size_bytes: z.number().int().positive(),
  sha256: Sha256Schema,
  source: utf8String(2048),
  version: utf8String(128),
  license: utf8String(256),
});

export const UnkernelImageManifestSchema = z.strictObject({
  id: z.literal(BOCAL_IMAGE_ID),
  image_digest: Sha256Schema,
  arch: z.literal("aarch64"),
  runtime: z.literal("unkernel"),
  runtime_version: z.literal(UNKERNEL_RUNTIME_VERSION),
  guest_protocol: z.literal(GSP_V02_VERSION),
  rootfs: ImageAssetSchema,
  source_commits: z
    .array(z.string().regex(/^[a-f0-9]{40}$/))
    .min(1)
    .max(64),
  licenses: z
    .array(
      z.strictObject({
        component: utf8String(128),
        license: utf8String(256),
        source: utf8String(2048),
      }),
    )
    .min(1),
  recipe: utf8String(2048),
  dependencies: z
    .array(
      z.strictObject({
        name: utf8String(128),
        version: utf8String(128),
        sha256: Sha256Schema,
        license: utf8String(256),
      }),
    )
    .min(1),
});
/**
 * Third-party guest images: same disk-image shape as the official manifest,
 * but the identity pins (id, runtime_version) are policy decisions and the
 * authenticity comes from an Ed25519 signature by an operator trust key.
 * runtime_version stays pinned to the compiled unkernel version: that pin is
 * the guest-agent ABI check. limits_hints are advisory metadata only.
 */
export const ThirdPartyImageManifestSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  arch: z.literal("aarch64"),
  runtime: z.literal("unkernel"),
  runtime_version: z.literal(UNKERNEL_RUNTIME_VERSION),
  guest_protocol: z.literal(GSP_V02_VERSION),
  image_digest: Sha256Schema,
  rootfs: ImageAssetSchema,
  limits_hints: LimitsSchema.partial().optional(),
  signer: z.string().regex(/^[a-z0-9-]{1,64}$/),
  signature: canonicalBase64Schema(128),
});
export type ThirdPartyImageManifest = z.infer<typeof ThirdPartyImageManifestSchema>;

export const ImageTrustKeySchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9-]{1,64}$/),
  public_key: canonicalBase64Schema(1024),
});

export const ImageManifestSchema = UnkernelImageManifestSchema;
export type ImageManifest = z.infer<typeof UnkernelImageManifestSchema>;
export type UnkernelImageManifest = z.infer<typeof UnkernelImageManifestSchema>;

export const DirectoryEntrySchema = z.strictObject({
  name: utf8String(255),
  type: z.enum(["file", "dir", "other"]),
  size_bytes: z.number().int().min(0),
});
export type DirectoryEntry = z.infer<typeof DirectoryEntrySchema>;

export const CommonSchemas = {
  sandbox: SandboxSchema,
  limits: LimitsSchema,
  "exec-result": ExecResultSchema,
  error: ErrorInfoSchema,
  "image-manifest": ImageManifestSchema,
};
