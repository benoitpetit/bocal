import { encodeGspFrameBytes, GspFrameDecoder } from "@bocal/protocol/browser";

export const encodeGspFrame = encodeGspFrameBytes;

/** One-shot decoder over a complete byte buffer; incremental use belongs to
 * the shared GspFrameDecoder. */
export function decodeGspFrames(bytes: Uint8Array) {
  return new GspFrameDecoder().push(bytes);
}
