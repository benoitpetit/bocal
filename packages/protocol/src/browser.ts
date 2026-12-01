import { GspV02MessageSchema, type GspV02Message } from "./schemas/gsp-v02.js";

export const MAX_GSP_FRAME_PAYLOAD_BYTES = 65_536;
const MAX_INPUT_CHUNK_BYTES = 1_048_576;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export class BrowserGspFrameError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BrowserGspFrameError";
  }
}

/** Encodes a validated GSP/0.2 message with the shared uint32-big-endian framing. */
export function encodeGspFrameBytes(message: unknown): Uint8Array {
  let parsed: GspV02Message;
  try {
    parsed = GspV02MessageSchema.parse(message);
  } catch (error) {
    throw new BrowserGspFrameError("GSP/0.2 message does not match the shared protocol schema.", {
      cause: error,
    });
  }

  const payload = encoder.encode(JSON.stringify(parsed));
  if (payload.byteLength < 1 || payload.byteLength > MAX_GSP_FRAME_PAYLOAD_BYTES) {
    throw new BrowserGspFrameError(
      `GSP payload must be between 1 and ${MAX_GSP_FRAME_PAYLOAD_BYTES} bytes.`,
    );
  }

  const frame = new Uint8Array(payload.byteLength + 4);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

/** Incremental decoder for fragmented or coalesced browser worker frames. */
export class GspFrameDecoder {
  private readonly header = new Uint8Array(4);
  private headerOffset = 0;
  private payload: Uint8Array | undefined;
  private payloadOffset = 0;
  private failure: BrowserGspFrameError | undefined;

  push(chunk: Uint8Array): GspV02Message[] {
    if (this.failure) throw this.poisonedError();
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > MAX_INPUT_CHUNK_BYTES) {
      return this.fail("GSP input chunk exceeds the bounded read size.");
    }

    const messages: GspV02Message[] = [];
    for (const byte of chunk) {
      if (!this.payload) {
        this.header[this.headerOffset] = byte;
        this.headerOffset += 1;
        if (this.headerOffset < this.header.byteLength) continue;
        const length = new DataView(this.header.buffer).getUint32(0, false);
        this.headerOffset = 0;
        if (length < 1 || length > MAX_GSP_FRAME_PAYLOAD_BYTES) {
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
        messages.push(GspV02MessageSchema.parse(JSON.parse(decoder.decode(body))));
      } catch (error) {
        return this.fail("GSP frame contains invalid UTF-8, JSON, or schema data.", error);
      }
    }
    return messages;
  }

  private fail(message: string, cause?: unknown): never {
    this.failure = new BrowserGspFrameError(message, cause === undefined ? undefined : { cause });
    throw this.failure;
  }

  private poisonedError(): BrowserGspFrameError {
    return new BrowserGspFrameError("GSP decoder is poisoned after an earlier framing failure.", {
      cause: this.failure,
    });
  }
}

/** Browser workers require a cryptographic source of request ids. */
export function newGspRequestId(): string {
  const webCrypto = globalThis.crypto;
  if (!webCrypto || typeof webCrypto.randomUUID !== "function") {
    throw new BrowserGspFrameError(
      "crypto.randomUUID() is required for browser GSP request identifiers.",
    );
  }
  return webCrypto.randomUUID();
}
