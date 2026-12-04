import { Buffer } from "node:buffer";
import {
  CapabilitySchema,
  ChunkSchema,
  ErrorInfoSchema,
  FrameIdSchema,
  GSP_V02_VERSION,
  GspV02MessageSchema,
  GspV02RequestSchema,
  NetResponsePayloadSchema,
  SequenceSchema,
  Sha256Schema,
  utf8String,
} from "@bocal/protocol";
import { z } from "zod";

export const MAX_IPC_MESSAGE_BYTES = 98_304;
export const MAX_TERMINAL_CHUNK_BYTES = 4_096;
export const MAX_TERMINAL_CHUNK_B64 = Math.ceil(MAX_TERMINAL_CHUNK_BYTES / 3) * 4;
export const TERMINAL_SHELLS = ["bash", "sh", "ash"] as const;

const generationSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const terminalShellSchema = z.enum(TERMINAL_SHELLS);
const terminalIdSchema = z.uuid();
const terminalDataSchema = z
  .string()
  .max(MAX_TERMINAL_CHUNK_B64)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/)
  .refine((value) => Buffer.from(value, "base64").byteLength <= MAX_TERMINAL_CHUNK_BYTES, {
    message: `Terminal chunk exceeds ${MAX_TERMINAL_CHUNK_BYTES} bytes.`,
  });
const terminalEndSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exit"), code: z.number().int() }),
  z.strictObject({
    type: z.literal("signal"),
    signal: z.number().int(),
    coreDumped: z.boolean(),
  }),
  z.strictObject({ type: z.literal("closed") }),
  z.strictObject({ type: z.literal("lost") }),
]);
const terminalDimensionsSchema = {
  cols: z.number().int().min(1).max(1_000),
  rows: z.number().int().min(1).max(1_000),
};
const requestBase = {
  v: z.literal(1),
  type: z.literal("request"),
  request_id: z.uuid(),
  generation: generationSchema,
};
const responseBase = {
  v: z.literal(1),
  type: z.literal("response"),
  request_id: z.uuid(),
  generation: generationSchema,
};

export const IpcGuestInfoSchema = z.strictObject({
  guest_protocol: z.literal(GSP_V02_VERSION),
  arch: z.literal("aarch64"),
  image_id: utf8String(128),
  image_digest: Sha256Schema,
  capabilities: z.array(CapabilitySchema).max(16),
});

export const IpcRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({
    ...requestBase,
    op: z.literal("boot"),
    payload: z.strictObject({ memory_mib: z.number().int().min(1).max(256) }),
  }),
  z.strictObject({
    ...requestBase,
    op: z.literal("gsp.send"),
    payload: z.strictObject({ message: GspV02RequestSchema }),
  }),
  z.strictObject({ ...requestBase, op: z.literal("destroy"), payload: z.strictObject({}) }),
  z.strictObject({
    ...requestBase,
    op: z.literal("terminal.open"),
    payload: z.strictObject({ shell: terminalShellSchema }),
  }),
  z.strictObject({
    ...requestBase,
    op: z.literal("terminal.write"),
    payload: z.strictObject({ terminal_id: terminalIdSchema, data_b64: terminalDataSchema }),
  }),
  z.strictObject({
    ...requestBase,
    op: z.literal("terminal.read"),
    payload: z.strictObject({ terminal_id: terminalIdSchema }),
  }),
  z.strictObject({
    ...requestBase,
    op: z.literal("terminal.read.cancel"),
    payload: z.strictObject({
      terminal_id: terminalIdSchema,
      read_request_id: z.uuid(),
    }),
  }),
  z.strictObject({
    ...requestBase,
    op: z.literal("terminal.resize"),
    payload: z.strictObject({ terminal_id: terminalIdSchema, ...terminalDimensionsSchema }),
  }),
  z.strictObject({
    ...requestBase,
    op: z.literal("terminal.close"),
    payload: z.strictObject({ terminal_id: terminalIdSchema }),
  }),
  z.strictObject({
    ...requestBase,
    op: z.literal("net.respond"),
    payload: z.discriminatedUnion("ok", [
      z.strictObject({
        ok: z.literal(true),
        gsp_id: FrameIdSchema,
        response: NetResponsePayloadSchema,
      }),
      z.strictObject({ ok: z.literal(false), gsp_id: FrameIdSchema, error: ErrorInfoSchema }),
    ]),
  }),
]);

const successResponseSchema = z.discriminatedUnion("op", [
  z.strictObject({
    ...responseBase,
    op: z.literal("boot"),
    ok: z.literal(true),
    payload: z.strictObject({
      guest_daemon_ready: z.literal(true),
      guest_info: IpcGuestInfoSchema,
    }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("gsp.send"),
    ok: z.literal(true),
    payload: z.strictObject({ accepted: z.literal(true) }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("destroy"),
    ok: z.literal(true),
    payload: z.strictObject({}),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.open"),
    ok: z.literal(true),
    payload: z.strictObject({
      terminal_id: terminalIdSchema,
      shell: terminalShellSchema,
      ...terminalDimensionsSchema,
    }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.write"),
    ok: z.literal(true),
    payload: z.strictObject({ accepted: z.literal(true) }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.read"),
    ok: z.literal(true),
    payload: z.strictObject({
      data_b64: terminalDataSchema,
      ended: z.union([z.literal(false), terminalEndSchema]),
    }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.read.cancel"),
    ok: z.literal(true),
    payload: z.strictObject({ cancelled: z.literal(true) }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.resize"),
    ok: z.literal(true),
    payload: z.strictObject({ resized: z.literal(true) }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.close"),
    ok: z.literal(true),
    payload: z.strictObject({ closed: z.literal(true) }),
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("net.respond"),
    ok: z.literal(true),
    payload: z.strictObject({ accepted: z.literal(true) }),
  }),
]);

const errorResponseSchema = z.discriminatedUnion("op", [
  z.strictObject({
    ...responseBase,
    op: z.literal("boot"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("gsp.send"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("destroy"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.open"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.write"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.read"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.read.cancel"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.resize"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("terminal.close"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
  z.strictObject({
    ...responseBase,
    op: z.literal("net.respond"),
    ok: z.literal(false),
    error: ErrorInfoSchema,
  }),
]);

export const IpcResponseSchema = z.union([successResponseSchema, errorResponseSchema]);
export const IpcEventSchema = z.discriminatedUnion("event", [
  z.strictObject({
    v: z.literal(1),
    type: z.literal("event"),
    request_id: z.uuid(),
    generation: generationSchema,
    event: z.literal("gsp.message"),
    payload: z.strictObject({ message: GspV02MessageSchema }),
  }),
  z.strictObject({
    v: z.literal(1),
    type: z.literal("event"),
    request_id: z.uuid(),
    generation: generationSchema,
    event: z.literal("port.data"),
    payload: z.strictObject({
      relay_id: FrameIdSchema,
      seq: SequenceSchema,
      data_b64: ChunkSchema,
    }),
  }),
  z.strictObject({
    v: z.literal(1),
    type: z.literal("event"),
    request_id: z.uuid(),
    generation: generationSchema,
    event: z.literal("net.request"),
    payload: z.strictObject({
      gsp_id: FrameIdSchema,
      url: z.string().max(2_048).startsWith("https://"),
      method: z.enum(["GET", "HEAD"]),
      timeout_ms: z.number().int().min(1).max(30_000),
    }),
  }),
]);
export const IpcMessageSchema = z.union([IpcRequestSchema, IpcResponseSchema, IpcEventSchema]);

export type IpcRequest = z.infer<typeof IpcRequestSchema>;
export type IpcResponse = z.infer<typeof IpcResponseSchema>;
export type IpcMessage = z.infer<typeof IpcMessageSchema>;
export type IpcGuestInfo = z.infer<typeof IpcGuestInfoSchema>;
export type TerminalShell = (typeof TERMINAL_SHELLS)[number];
export type TerminalEnd = z.infer<typeof terminalEndSchema>;
export const TERMINAL_END_SCHEMA = terminalEndSchema;

export class IpcValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IpcValidationError";
  }
}

export function parseIpcMessage(value: unknown, expectedGeneration?: number): IpcMessage {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new IpcValidationError("IPC message cannot be serialized as JSON.");
  }
  if (serialized === undefined) throw new IpcValidationError("IPC message must be a JSON value.");
  if (Buffer.byteLength(serialized, "utf8") > MAX_IPC_MESSAGE_BYTES) {
    throw new IpcValidationError(`IPC message exceeds ${MAX_IPC_MESSAGE_BYTES} bytes.`);
  }

  let parsed: IpcMessage;
  try {
    parsed = IpcMessageSchema.parse(value);
  } catch (error) {
    throw new IpcValidationError(`IPC message failed strict schema validation: ${String(error)}`);
  }
  if (expectedGeneration !== undefined && parsed.generation !== expectedGeneration) {
    throw new IpcValidationError("IPC message has a stale worker generation.");
  }
  return parsed;
}
