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

  // Parser fuzz: any byte stream must either yield schema-valid messages or
  // fail with a GspFrameError — never an unexpected error type, never a crash.
  it("fuzz: arbitrary bytes only yield valid messages or a GspFrameError", () => {
    let state = 0x1234abcd;
    const rand = () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state;
    };
    const valid = encodeGspFrame(request);

    for (let iteration = 0; iteration < 300; iteration += 1) {
      const decoder = new GspFrameDecoder();
      // Build a random chunk: sometimes mutated valid frames, sometimes garbage.
      const useValid = rand() % 2 === 0;
      const base = useValid ? valid : new Uint8Array(rand() % 64);
      const chunk = new Uint8Array(base);
      if (useValid) {
        const mutations = 1 + (rand() % 3);
        for (let m = 0; m < mutations; m += 1) {
          chunk[rand() % chunk.length] = rand() % 256;
        }
      } else {
        for (let index = 0; index < chunk.length; index += 1) chunk[index] = rand() % 256;
      }
      const length = rand() % 5 === 0 ? rand() % (chunk.length + 1) : chunk.length;

      let thrown: unknown = null;
      let messages: unknown[] = [];
      try {
        messages = decoder.push(chunk.subarray(0, length));
      } catch (error) {
        thrown = error;
      }
      if (thrown !== null) {
        expect(thrown, "decoder must only throw GspFrameError").toHaveProperty(
          "name",
          "GspFrameError",
        );
        // A poisoned decoder keeps refusing subsequent input with GspFrameError.
        expect(() => decoder.push(new Uint8Array([1, 2, 3]))).toThrow(/poisoned|GSP/i);
      } else {
        // Any message produced must round-trip through the schema encoder.
        for (const message of messages) {
          expect(() => encodeGspFrame(message)).not.toThrow();
        }
      }
    }
  });
});
