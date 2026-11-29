import { type GspV02Message, GspV02MessageSchema } from "@bocal/protocol";

export const MAX_GSP_FRAME_PAYLOAD_BYTES = 65_536;
const MAX_INPUT_CHUNK_BYTES = 1_048_576;

export class GspFrameError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GspFrameError";
  }
}

export function encodeGspFrame(message: unknown): Uint8Array {
  let parsed: GspV02Message;
  try {
    parsed = GspV02MessageSchema.parse(message);
  } catch (error) {
    throw new GspFrameError("GSP/0.2 message does not match the shared protocol schema.", {
      cause: error,
    });
  }

  const payload = new TextEncoder().encode(JSON.stringify(parsed));
  if (payload.byteLength === 0 || payload.byteLength > MAX_GSP_FRAME_PAYLOAD_BYTES) {
    throw new GspFrameError(
      `GSP payload must be between 1 and ${MAX_GSP_FRAME_PAYLOAD_BYTES} bytes.`,
    );
  }

  const frame = new Uint8Array(payload.byteLength + 4);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

/** Incremental uint32-big-endian decoder for fragmented or coalesced vsock bytes. */
export class GspFrameDecoder {
  private readonly header = new Uint8Array(4);
  private headerOffset = 0;
  private payload: Uint8Array | undefined;
  private payloadOffset = 0;
  private failure: GspFrameError | undefined;

  push(chunk: Uint8Array): GspV02Message[] {
    if (this.failure) throw this.poisonedError();
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > MAX_INPUT_CHUNK_BYTES) {
      return this.fail("GSP input chunk exceeds the bounded vsock read size.");
    }

    const messages: GspV02Message[] = [];
    for (const byte of chunk) {
      if (!this.payload) {
        this.header[this.headerOffset] = byte;
        this.headerOffset += 1;
        if (this.headerOffset < this.header.byteLength) continue;

        const length = new DataView(this.header.buffer).getUint32(0, false);
        this.headerOffset = 0;
        if (length === 0 || length > MAX_GSP_FRAME_PAYLOAD_BYTES) {
          return this.fail(`GSP frame length ${length} is outside the allowed range.`);
        }
        this.payload = new Uint8Array(length);
        this.payloadOffset = 0;
        continue;
      }

      this.payload[this.payloadOffset] = byte;
      this.payloadOffset += 1;
      if (this.payloadOffset !== this.payload.byteLength) continue;

      const body = this.payload;
      this.payload = undefined;
      this.payloadOffset = 0;
      try {
        const json = new TextDecoder("utf-8", { fatal: true }).decode(body);
        messages.push(GspV02MessageSchema.parse(JSON.parse(json)));
      } catch (error) {
        return this.fail("GSP frame contains invalid UTF-8, JSON, or schema data.", error);
      }
    }
    return messages;
  }

  private fail(message: string, cause?: unknown): never {
    this.failure = new GspFrameError(message, cause === undefined ? undefined : { cause });
    throw this.failure;
  }

  private poisonedError(): GspFrameError {
    return new GspFrameError("GSP decoder is poisoned after an earlier framing failure.", {
      cause: this.failure,
    });
  }
}
