import { describe, expect, it } from "vitest";
import { decodeGspFrames, encodeGspFrame } from "../src/frames.js";
import { BROWSER_WORKER_PROFILE } from "../src/index.js";

const requestId = "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b";
const ping = { v: 2, type: "request", id: requestId, op: "ping", payload: {} };

describe("browser worker", () => {
  it("round-trips a validated GSP/0.2 frame", () => {
    const frame = encodeGspFrame(ping);
    expect(frame.byteLength).toBeGreaterThan(4);
    expect(decodeGspFrames(frame)).toEqual([ping]);
  });

  it("keeps a partial frame buffered", () => {
    const frame = encodeGspFrame(ping);
    expect(decodeGspFrames(frame.subarray(0, 6))).toEqual([]);
  });

  it("rejects messages outside the shared protocol schema", () => {
    expect(() => encodeGspFrame({ data: "x".repeat(65_537) })).toThrow();
  });

  it("declares a browser WASM Linux profile without claiming native host isolation", () => {
    expect(BROWSER_WORKER_PROFILE).toMatchObject({
      id: "browser-worker",
      isolation: "wasm",
      arch: "aarch64",
    });
    expect(BROWSER_WORKER_PROFILE.capabilities).not.toContain("fs.read");
  });
});
