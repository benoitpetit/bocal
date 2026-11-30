import { describe, expect, it } from "vitest";
import { decodeGspFrames, encodeGspFrame } from "../src/frames.js";
import { BROWSER_WORKER_PROFILE } from "../src/index.js";

describe("browser worker", () => {
  it("round-trips GSP frames in the browser", () => {
    const frame = encodeGspFrame({ v: 2, type: "ping", id: "1" });
    expect(frame.byteLength).toBeGreaterThan(4);
    expect(decodeGspFrames(frame)).toEqual([{ v: 2, type: "ping", id: "1" }]);
  });

  it("keeps a partial frame buffered", () => {
    const frame = encodeGspFrame({ v: 2, type: "ping", id: "2" });
    expect(decodeGspFrames(frame.subarray(0, 6))).toEqual([]);
  });

  it("rejects an oversized payload", () => {
    expect(() => encodeGspFrame({ data: "x".repeat(65_537) })).toThrow(/65536/);
  });

  it("declares a browser WASM Linux profile without claiming native host isolation", () => {
    expect(BROWSER_WORKER_PROFILE).toMatchObject({
      id: "browser-worker",
      isolation: "wasm",
      arch: "aarch64",
    });
  });
});
