import { z } from "zod";
import {
  CapabilitySchema,
  canonicalBase64Schema,
  DirectoryEntrySchema,
  ErrorInfoSchema,
  GSP_VERSION,
  guestPathSchema,
  Sha256Schema,
  TerminationSchema,
  UuidSchema,
  utf8String,
} from "./common.js";
import { EnvironmentSchema } from "./tools.js";

export const FrameIdSchema = UuidSchema;
export const SequenceSchema = z.number().int().min(0).max(4_294_967_295);
export const ChunkSchema = canonicalBase64Schema(16_384);
export const EmptyPayloadSchema = z.strictObject({});

export const HelloRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("hello"),
  payload: z.strictObject({
    host_challenge: FrameIdSchema,
    guest_protocol: z.literal(GSP_VERSION),
    image_id: utf8String(128),
    image_digest: Sha256Schema,
  }),
});
export const PingRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("ping"),
  payload: EmptyPayloadSchema,
});
export const ExecStartRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("exec.start"),
  payload: z.strictObject({
    job_id: UuidSchema,
    command: utf8String(16_384),
    cwd: guestPathSchema("directory"),
    env: EnvironmentSchema,
    timeout_ms: z.number().int().min(1).max(60_000),
    max_output_bytes: z.number().int().min(1).max(262_144),
    root: z.boolean().optional().meta({ default: false }),
  }),
});
export const ExecCancelRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("exec.cancel"),
  payload: z.strictObject({ job_id: UuidSchema }),
});
export const FsReadRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("fs.read"),
  payload: z.strictObject({
    path: guestPathSchema("file"),
    max_bytes: z.number().int().min(1).max(4_194_304),
  }),
});
export const FsWriteBeginRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("fs.write.begin"),
  payload: z.strictObject({
    transfer_id: UuidSchema,
    path: guestPathSchema("file"),
    overwrite: z.boolean(),
    append: z.boolean().optional(),
    size_bytes: z.number().int().min(0).max(4_194_304),
    sha256: Sha256Schema,
  }),
});
export const FsWriteChunkRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("fs.write.chunk"),
  payload: z.strictObject({
    transfer_id: UuidSchema,
    seq: SequenceSchema,
    data_b64: ChunkSchema,
  }),
});
export const PortCloseRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("port.close"),
  payload: z.strictObject({ relay_id: FrameIdSchema }),
});
export const PortPublishRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("port.publish"),
  payload: z.strictObject({ guest_port: z.number().int().min(1024).max(65_535) }),
});
export const PortWriteRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("port.write"),
  payload: z.strictObject({
    relay_id: FrameIdSchema,
    seq: SequenceSchema,
    data_b64: ChunkSchema,
  }),
});
export const FsWriteCommitRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("fs.write.commit"),
  payload: z.strictObject({ transfer_id: UuidSchema }),
});
export const FsWriteAbortRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("fs.write.abort"),
  payload: z.strictObject({ transfer_id: UuidSchema }),
});
export const FsListRequestSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("fs.list"),
  payload: z.strictObject({
    path: guestPathSchema("directory"),
    max_entries: z.number().int().min(1).max(4096),
  }),
});

export const GspRequestSchema = z.union([
  HelloRequestSchema,
  PingRequestSchema,
  ExecStartRequestSchema,
  ExecCancelRequestSchema,
  FsReadRequestSchema,
  FsWriteBeginRequestSchema,
  FsWriteChunkRequestSchema,
  FsWriteCommitRequestSchema,
  FsWriteAbortRequestSchema,
  FsListRequestSchema,
  PortPublishRequestSchema,
  PortWriteRequestSchema,
]);

export const ExecChunkEventSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("event"),
  id: FrameIdSchema,
  op: z.literal("exec.chunk"),
  payload: z.strictObject({
    job_id: UuidSchema,
    stream: z.enum(["stdout", "stderr"]),
    seq: SequenceSchema,
    data_b64: ChunkSchema,
  }),
});
export const FsReadChunkEventSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("event"),
  id: FrameIdSchema,
  op: z.literal("fs.read.chunk"),
  payload: z.strictObject({ seq: SequenceSchema, data_b64: ChunkSchema }),
});
export const PortDataEventSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("event"),
  id: FrameIdSchema,
  op: z.literal("port.data"),
  payload: z.strictObject({
    relay_id: FrameIdSchema,
    seq: SequenceSchema,
    data_b64: ChunkSchema,
  }),
});
export const FsListChunkEventSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("event"),
  id: FrameIdSchema,
  op: z.literal("fs.list.chunk"),
  payload: z.strictObject({
    seq: SequenceSchema,
    entries: z.array(DirectoryEntrySchema).min(1).max(100),
  }),
});

export const NetRequestEventSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("event"),
  id: FrameIdSchema,
  op: z.literal("net.request"),
  payload: z.strictObject({
    url: z.string().max(2_048),
    method: z.enum(["GET", "HEAD"]).meta({ default: "GET" }),
    timeout_ms: z.number().int().min(1).max(30_000).meta({ default: 10_000 }),
  }),
});

export const NetResponsePayloadSchema = z.strictObject({
  status: z.number().int().min(100).max(599),
  content_type: z.string().max(256),
  body_b64: canonicalBase64Schema(32_768),
});

export const GspEventSchema = z.union([
  ExecChunkEventSchema,
  FsReadChunkEventSchema,
  FsListChunkEventSchema,
  PortDataEventSchema,
  NetRequestEventSchema,
]);

export const HelloResponsePayloadSchema = z.strictObject({
  guest_protocol: z.literal(GSP_VERSION),
  host_challenge: FrameIdSchema,
  image_id: utf8String(128),
  image_digest: Sha256Schema,
  arch: utf8String(32),
  capabilities: z.array(CapabilitySchema).max(16),
});
export const ExecResponsePayloadSchema = z.strictObject({
  job_id: UuidSchema,
  exit_code: z.number().int().min(0).max(255).nullable(),
  signal: z.number().int().min(0).max(255).nullable(),
  termination: TerminationSchema,
  stdout_bytes: z.number().int().min(0),
  stderr_bytes: z.number().int().min(0),
  stdout_truncated: z.boolean(),
  stderr_truncated: z.boolean(),
});
export const CancelResponsePayloadSchema = z.strictObject({
  job_id: UuidSchema,
  cancel_requested: z.boolean(),
});
export const FsReadResponsePayloadSchema = z.strictObject({
  size_bytes: z.number().int().min(0).max(4_194_304),
  sha256: Sha256Schema,
});
export const TransferResponsePayloadSchema = z.strictObject({ transfer_id: UuidSchema });
export const TransferSequenceResponsePayloadSchema = z.strictObject({
  transfer_id: UuidSchema,
  seq: SequenceSchema,
});
export const DirectorySummaryResponsePayloadSchema = z.strictObject({
  total: z.number().int().min(0).max(4096),
  generation: Sha256Schema,
});

const ResponsePayloadSchema = z.union([
  HelloResponsePayloadSchema,
  EmptyPayloadSchema,
  CancelResponsePayloadSchema,
  ExecResponsePayloadSchema,
  FsReadResponsePayloadSchema,
  TransferResponsePayloadSchema,
  TransferSequenceResponsePayloadSchema,
  DirectorySummaryResponsePayloadSchema,
]);

const GspSuccessResponseSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("response"),
  id: FrameIdSchema,
  ok: z.literal(true),
  payload: ResponsePayloadSchema,
});
const GspErrorResponseSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("response"),
  id: FrameIdSchema,
  ok: z.literal(false),
  error: ErrorInfoSchema,
});

export const GspResponseSchema = z.union([GspSuccessResponseSchema, GspErrorResponseSchema]);

export const GspMessageSchema = z
  .union([GspRequestSchema, GspEventSchema, GspResponseSchema])
  .meta({
    "x-bocal-frame-max-payload-bytes": 65_536,
    "x-bocal-frame-length-prefix": "uint32-big-endian",
  });

export const GspSchemas = {
  gsp: GspMessageSchema,
};
