const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_PAYLOAD_BYTES = 65_536;

export function encodeGspFrame(message: unknown): Uint8Array {
  const payload = encoder.encode(JSON.stringify(message));
  if (payload.byteLength < 1 || payload.byteLength > MAX_PAYLOAD_BYTES) {
    throw new Error("GSP payload must be between 1 and 65536 bytes.");
  }
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

export function decodeGspFrames(bytes: Uint8Array): unknown[] {
  const messages: unknown[] = [];
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) break;
    const length = view.getUint32(offset, false);
    if (length < 1 || length > MAX_PAYLOAD_BYTES) throw new Error("Invalid GSP frame length.");
    if (offset + 4 + length > bytes.byteLength) break;
    messages.push(JSON.parse(decoder.decode(bytes.subarray(offset + 4, offset + 4 + length))));
    offset += 4 + length;
  }
  return messages;
}
