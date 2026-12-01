import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";
import { Ajv2020, type AnySchema, type ValidateFunction } from "ajv/dist/2020.js";
import { z } from "zod";
import {
  RESERVED_ENV_NAMES,
  SPEC_VERSION,
} from "./constants.js";
import {
  CommonSchemas,
  type ErrorCode,
  ErrorCodeSchema,
  type ErrorInfo,
  GSP_V02_VERSION,
} from "./schemas/common.js";
import { GspV02MessageSchema as GspMessageSchema, type GspV02Message } from "./schemas/gsp-v02.js";
import {
  TOOL_NAMES,
  type ToolInput,
  type ToolName,
  type ToolOutput,
  ToolSchemas,
} from "./schemas/tools.js";

const reservedEnvironmentNames = new Set<string>(RESERVED_ENV_NAMES);
const environmentNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export class ProtocolValidationError extends Error {
  readonly code: ErrorCode;
  readonly details?: ErrorInfo["details"];

  constructor(code: ErrorCode, message: string, details?: ErrorInfo["details"]) {
    super(message);
    this.name = "ProtocolValidationError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validGuestPath(value: unknown, kind: unknown): value is string {
  if (typeof value !== "string") return false;
  if (Buffer.byteLength(value, "utf8") > 1024 || value.includes("\0") || value.includes("\\")) {
    return false;
  }
  if (!value.startsWith("/workspace")) return false;
  if (value === "/workspace") return kind === "directory";
  if (!value.startsWith("/workspace/")) return false;

  const segments = value.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  return true;
}

function canonicalBase64(value: unknown): value is string {
  return typeof value === "string" && Buffer.from(value, "base64").toString("base64") === value;
}

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  validateFormats: false,
});

ajv.addKeyword({
  keyword: "x-bocal-max-utf8-bytes",
  type: ["string", "object"],
  schemaType: "number",
  validate: (limit: number, value: unknown) => {
    if (typeof value === "string") return Buffer.byteLength(value, "utf8") <= limit;
    if (!isRecord(value)) return false;
    return (
      Object.entries(value).reduce((total, [key, entry]) => {
        if (typeof entry !== "string") return Number.POSITIVE_INFINITY;
        return total + Buffer.byteLength(key, "utf8") + Buffer.byteLength(entry, "utf8");
      }, 0) <= limit
    );
  },
});

ajv.addKeyword({
  keyword: "x-bocal-max-properties",
  type: "object",
  schemaType: "number",
  validate: (limit: number, value: unknown) =>
    isRecord(value) && Object.keys(value).length <= limit,
});

ajv.addKeyword({
  keyword: "x-bocal-max-detail-string-bytes",
  type: "object",
  schemaType: "number",
  validate: (limit: number, value: unknown) =>
    isRecord(value) &&
    Object.entries(value).every(
      ([key, entry]) =>
        Buffer.byteLength(key, "utf8") <= 64 &&
        (typeof entry !== "string" || Buffer.byteLength(entry, "utf8") <= limit),
    ),
});

ajv.addKeyword({
  keyword: "x-bocal-env-policy",
  type: "object",
  schemaType: "boolean",
  validate: (_enabled: boolean, value: unknown) =>
    isRecord(value) &&
    Object.entries(value).every(
      ([key, entry]) =>
        environmentNamePattern.test(key) &&
        !reservedEnvironmentNames.has(key) &&
        typeof entry === "string",
    ),
});

ajv.addKeyword({
  keyword: "x-bocal-guest-path",
  type: "string",
  schemaType: "string",
  validate: (kind: string, value: unknown) => validGuestPath(value, kind),
});

ajv.addKeyword({
  keyword: "x-bocal-base64-canonical",
  type: "string",
  schemaType: "boolean",
  validate: (_enabled: boolean, value: unknown) => canonicalBase64(value),
});

ajv.addKeyword({
  keyword: "x-bocal-max-decoded-bytes",
  type: "string",
  schemaType: "number",
  validate: (limit: number, value: unknown) =>
    canonicalBase64(value) && Buffer.from(value, "base64").byteLength <= limit,
});

ajv.addKeyword({
  keyword: "x-bocal-frame-max-payload-bytes",
  schemaType: "number",
  validate: () => true,
});
ajv.addKeyword({
  keyword: "x-bocal-frame-length-prefix",
  schemaType: "string",
  validate: () => true,
});

function toJsonSchema(schema: z.ZodType): AnySchema {
  return z.toJSONSchema(schema, { target: "draft-2020-12" }) as AnySchema;
}

function formatIssues(validator: ValidateFunction): string {
  return (validator.errors ?? [])
    .slice(0, 8)
    .map((issue) => `${issue.instancePath || "/"}:${issue.keyword}`)
    .join(", ")
    .slice(0, 900);
}

function errorCodeForIssues(validator: ValidateFunction): ErrorCode {
  const keywords = new Set((validator.errors ?? []).map((issue) => issue.keyword));
  if (keywords.has("x-bocal-guest-path")) return "PATH_DENIED";
  if (
    keywords.has("x-bocal-max-utf8-bytes") ||
    keywords.has("x-bocal-max-properties") ||
    keywords.has("x-bocal-max-decoded-bytes")
  ) {
    return "QUOTA_EXCEEDED";
  }
  return "INVALID_ARGUMENT";
}

export const SCHEMA_DOCUMENTS: Record<string, AnySchema> = {};
for (const [name, schema] of Object.entries(CommonSchemas)) {
  SCHEMA_DOCUMENTS[`${name}.json`] = toJsonSchema(schema);
}
SCHEMA_DOCUMENTS["gsp.json"] = toJsonSchema(GspMessageSchema);
for (const tool of TOOL_NAMES) {
  SCHEMA_DOCUMENTS[`tools/${tool}.input.json`] = toJsonSchema(ToolSchemas[tool].input);
  SCHEMA_DOCUMENTS[`tools/${tool}.output.json`] = toJsonSchema(ToolSchemas[tool].output);
}

const inputValidators = {} as Record<ToolName, ValidateFunction>;
const outputValidators = {} as Record<ToolName, ValidateFunction>;
for (const tool of TOOL_NAMES) {
  inputValidators[tool] = ajv.compile(SCHEMA_DOCUMENTS[`tools/${tool}.input.json`] as AnySchema);
  outputValidators[tool] = ajv.compile(SCHEMA_DOCUMENTS[`tools/${tool}.output.json`] as AnySchema);
}
const gspValidator = ajv.compile(SCHEMA_DOCUMENTS["gsp.json"] as AnySchema);
const gspV02Validator = gspValidator;

export function validateInput<T extends ToolName>(tool: T, value: unknown): ToolInput<T> {
  const validator = inputValidators[tool];
  if (!validator(value)) {
    throw new ProtocolValidationError(errorCodeForIssues(validator), `Invalid ${tool} input.`, {
      validation: formatIssues(validator),
    });
  }
  return value as ToolInput<T>;
}

export function validateOutput<T extends ToolName>(tool: T, value: unknown): ToolOutput<T> {
  const validator = outputValidators[tool];
  if (!validator(value)) {
    throw new ProtocolValidationError("INTERNAL", `Invalid ${tool} output.`, {
      validation: formatIssues(validator),
    });
  }
  return value as ToolOutput<T>;
}

export function parseGuestPath(value: unknown, kind: "file" | "directory" = "file"): string {
  if (!validGuestPath(value, kind)) {
    throw new ProtocolValidationError("PATH_DENIED", "Invalid guest workspace path.");
  }
  return value;
}

export type GspMessage = z.infer<typeof GspMessageSchema>;

export function parseGspMessageBytes(bytes: Uint8Array): GspMessage {
  if (bytes.byteLength === 0 || bytes.byteLength > 65_536) {
    throw new ProtocolValidationError("INVALID_ARGUMENT", "GSP frame payload size is invalid.");
  }

  let value: unknown;
  try {
    value = JSON.parse(utf8Decoder.decode(bytes)) as unknown;
  } catch {
    throw new ProtocolValidationError("INVALID_ARGUMENT", "GSP frame is not valid UTF-8 JSON.");
  }

  if (!gspValidator(value)) {
    throw new ProtocolValidationError("RUNTIME_LOST", "Guest sent an invalid GSP message.", {
      validation: formatIssues(gspValidator),
    });
  }
  return value as GspMessage;
}

export function parseGspV02MessageBytes(bytes: Uint8Array): GspV02Message {
  if (bytes.byteLength === 0 || bytes.byteLength > 65_536) {
    throw new ProtocolValidationError("INVALID_ARGUMENT", "GSP frame payload size is invalid.");
  }

  let value: unknown;
  try {
    value = JSON.parse(utf8Decoder.decode(bytes)) as unknown;
  } catch {
    throw new ProtocolValidationError("INVALID_ARGUMENT", "GSP frame is not valid UTF-8 JSON.");
  }

  if (!gspV02Validator(value)) {
    throw new ProtocolValidationError("RUNTIME_LOST", "Guest sent an invalid GSP/0.2 message.", {
      validation: formatIssues(gspV02Validator),
    });
  }
  return value as GspV02Message;
}

export function parseErrorInfo(value: unknown): ErrorInfo {
  const parsed = ErrorCodeSchema.safeParse(isRecord(value) ? value.code : undefined);
  if (!parsed.success) {
    throw new ProtocolValidationError("INVALID_ARGUMENT", "Error code is not recognized.");
  }
  const validator = ajv.compile(toJsonSchema(CommonSchemas.error));
  if (!validator(value)) {
    throw new ProtocolValidationError("INVALID_ARGUMENT", "Error information is invalid.", {
      validation: formatIssues(validator),
    });
  }
  return value as ErrorInfo;
}

export const PROTOCOL_CONSTANTS = {
  spec_version: SPEC_VERSION,
  guest_protocol: GSP_V02_VERSION,
  gsp_max_payload_bytes: 65_536,
  gsp_max_chunk_bytes: 16_384,
} as const;
