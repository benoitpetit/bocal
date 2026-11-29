import { describe, expect, it } from "vitest";
import { encodeGspFrame, GspFrameDecoder, MAX_GSP_FRAME_PAYLOAD_BYTES } from "../src/gsp/frame.js";

const request = {
  v: 2,
  type: "request",
  id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
  op: "ping",
  payload: {},
} as const;

describe("GSP/0.2 vsock framing", () => {
  it("decodes fragmented and coalesced frames from a byte stream", () => {
    const first = encodeGspFrame(request);
    const second = encodeGspFrame({
      v: 2,
      type: "request",
      id: "bfe2e833-91fc-4fd0-a23a-e7eea51511aa",
      op: "runtime.shutdown",
      payload: {},
    });
    const decoder = new GspFrameDecoder();

    expect(decoder.push(first.subarray(0, 2))).toEqual([]);
    expect(decoder.push(first.subarray(2, 9))).toEqual([]);
    expect(decoder.push(first.subarray(9))).toEqual([request]);
    expect(decoder.push(new Uint8Array([...second, ...first]))).toEqual([
      {
        v: 2,
        type: "request",
        id: "bfe2e833-91fc-4fd0-a23a-e7eea51511aa",
        op: "runtime.shutdown",
        payload: {},
      },
      request,
    ]);
  });

  it("rejects zero, oversized, malformed JSON, and unknown GSP fields", () => {
    const decoder = new GspFrameDecoder();
    expect(() => decoder.push(Uint8Array.of(0, 0, 0, 0))).toThrow(/length/i);

    const oversized = new Uint8Array(4);
    new DataView(oversized.buffer).setUint32(0, MAX_GSP_FRAME_PAYLOAD_BYTES + 1, false);
    expect(() => new GspFrameDecoder().push(oversized)).toThrow(/length|large|limit/i);

    const malformed = new TextEncoder().encode("{");
    const badJson = new Uint8Array(malformed.byteLength + 4);
    new DataView(badJson.buffer).setUint32(0, malformed.byteLength, false);
    badJson.set(malformed, 4);
    expect(() => new GspFrameDecoder().push(badJson)).toThrow(/JSON|schema|GSP/i);

    const unknown = new TextEncoder().encode(JSON.stringify({ ...request, surprise: true }));
    const badSchema = new Uint8Array(unknown.byteLength + 4);
    new DataView(badSchema.buffer).setUint32(0, unknown.byteLength, false);
    badSchema.set(unknown, 4);
    expect(() => new GspFrameDecoder().push(badSchema)).toThrow(/schema|GSP/i);
  });
});
