import { z } from "zod";
import {
  CapabilitySchema,
  ErrorInfoSchema,
  GSP_V02_VERSION,
  Sha256Schema,
  utf8String,
} from "./common.js";
import {
  CancelResponsePayloadSchema,
  ChunkSchema,
  DirectorySummaryResponsePayloadSchema,
  EmptyPayloadSchema,
  ExecCancelRequestSchema,
  ExecChunkEventSchema,
  ExecResponsePayloadSchema,
  ExecStartRequestSchema,
  FrameIdSchema,
  FsListChunkEventSchema,
  FsListRequestSchema,
  FsReadChunkEventSchema,
  FsReadRequestSchema,
  FsReadResponsePayloadSchema,
  FsWriteAbortRequestSchema,
  FsWriteBeginRequestSchema,
  FsWriteChunkRequestSchema,
  FsWriteCommitRequestSchema,
  NetRequestEventSchema,
  NetResponsePayloadSchema,
  PingRequestSchema,
  PortCloseRequestSchema,
  PortDataEventSchema,
  PortPublishRequestSchema,
  PortWriteRequestSchema,
  SequenceSchema,
  TransferResponsePayloadSchema,
  TransferSequenceResponsePayloadSchema,
} from "./gsp.js";

function useV02Envelope<T extends z.ZodObject>(
  schema: T,
): z.ZodObject<Omit<T["shape"], "v"> & { v: z.ZodLiteral<2> }> {
  const { v: _version, ...fields } = schema.shape;
  return z.strictObject({ v: z.literal(2), ...fields }) as unknown as z.ZodObject<
    Omit<T["shape"], "v"> & { v: z.ZodLiteral<2> }
  >;
}

export const GspV02HelloRequestSchema = z.strictObject({
  v: z.literal(2),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("hello"),
  payload: z.strictObject({
    host_challenge: FrameIdSchema,
    guest_protocol: z.literal(GSP_V02_VERSION),
    image_id: utf8String(128),
    image_digest: Sha256Schema,
  }),
});

export const GspV02ShutdownRequestSchema = z.strictObject({
  v: z.literal(2),
  type: z.literal("request"),
  id: FrameIdSchema,
  op: z.literal("runtime.shutdown"),
  payload: EmptyPayloadSchema,
});

export const GspV02RequestSchema = z.union([
  GspV02HelloRequestSchema,
  useV02Envelope(PingRequestSchema),
  useV02Envelope(ExecStartRequestSchema),
  useV02Envelope(ExecCancelRequestSchema),
  useV02Envelope(FsReadRequestSchema),
  useV02Envelope(FsWriteBeginRequestSchema),
  useV02Envelope(FsWriteChunkRequestSchema),
  useV02Envelope(FsWriteCommitRequestSchema),
  useV02Envelope(FsWriteAbortRequestSchema),
  useV02Envelope(FsListRequestSchema),
  useV02Envelope(PortCloseRequestSchema),
  useV02Envelope(PortPublishRequestSchema),
  useV02Envelope(PortWriteRequestSchema),
  GspV02ShutdownRequestSchema,
]);

export const GspV02EventSchema = z.union([
  useV02Envelope(ExecChunkEventSchema),
  useV02Envelope(FsReadChunkEventSchema),
  useV02Envelope(FsListChunkEventSchema),
  useV02Envelope(PortDataEventSchema),
  useV02Envelope(NetRequestEventSchema),
]);

export const GspV02HelloResponsePayloadSchema = z.strictObject({
  guest_protocol: z.literal(GSP_V02_VERSION),
  host_challenge: FrameIdSchema,
  runtime: z.literal("unkernel"),
  guest_arch: z.literal("aarch64"),
  image_id: utf8String(128),
  image_digest: Sha256Schema,
  capabilities: z.array(CapabilitySchema).max(16),
});

export const GspV02SuccessResponseSchema = z.strictObject({
  v: z.literal(2),
  type: z.literal("response"),
  id: FrameIdSchema,
  ok: z.literal(true),
  payload: z.union([
    GspV02HelloResponsePayloadSchema,
    EmptyPayloadSchema,
    CancelResponsePayloadSchema,
    ExecResponsePayloadSchema,
    FsReadResponsePayloadSchema,
    TransferResponsePayloadSchema,
    TransferSequenceResponsePayloadSchema,
    NetResponsePayloadSchema,
    DirectorySummaryResponsePayloadSchema,
    z.strictObject({ shutdown_started: z.literal(true) }),
    z.strictObject({ relay_id: FrameIdSchema }),
    z.strictObject({ closed: z.literal(true) }),
  ]),
});

export const GspV02ErrorResponseSchema = z.strictObject({
  v: z.literal(2),
  type: z.literal("response"),
  id: FrameIdSchema,
  ok: z.literal(false),
  error: ErrorInfoSchema,
});

export const GspV02ResponseSchema = z.union([
  GspV02SuccessResponseSchema,
  GspV02ErrorResponseSchema,
]);

export const GspV02MessageSchema = z
  .union([GspV02RequestSchema, GspV02EventSchema, GspV02ResponseSchema])
  .meta({
    "x-bocal-frame-max-payload-bytes": 65_536,
    "x-bocal-frame-length-prefix": "uint32-big-endian",
  });

export { FrameIdSchema, NetResponsePayloadSchema } from "./gsp.js";
export const GspV02Schemas = { gsp: GspV02MessageSchema };
export type GspV02Request = z.infer<typeof GspV02RequestSchema>;
export type GspV02Event = z.infer<typeof GspV02EventSchema>;
export type GspV02Response = z.infer<typeof GspV02ResponseSchema>;
export type GspV02Message = z.infer<typeof GspV02MessageSchema>;

export { ChunkSchema, SequenceSchema } from "./gsp.js";
