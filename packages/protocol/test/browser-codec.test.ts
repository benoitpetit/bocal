import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const browser = await import("../src/browser.js");

const helloRequest = {
  v: 2,
  type: "request",
  id: "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
  op: "hello",
  payload: {
    host_challenge: "6bf622f0-a9c1-4b38-81d4-077b2b93ef6b",
    guest_protocol: "GSP/0.2",
    image_id: "bocal-unkernel-aarch64-v1",
    image_digest: "a".repeat(64),
  },
};

describe("browser-safe GSP codec", () => {
  it("round-trips a validated GSP/0.2 frame", () => {
    const frame = browser.encodeGspFrameBytes(helloRequest);
    expect(frame.byteLength).toBe(
      4 + new TextEncoder().encode(JSON.stringify(helloRequest)).byteLength,
    );
    expect(new DataView(frame.buffer).getUint32(0, false)).toBe(frame.byteLength - 4);
    const decoder = new browser.GspFrameDecoder();
    expect(decoder.push(frame)).toEqual([helloRequest]);
  });

  it("rejects a frame whose payload does not match the shared schema", () => {
    expect(() => browser.encodeGspFrameBytes({ ...helloRequest, v: 1 })).toThrow();
  });

  it("generates UUID request ids when crypto.randomUUID is available", () => {
    expect(browser.newGspRequestId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("does not import Node built-ins", () => {
    const source = readFileSync(new URL("../src/browser.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from ["']node:/);
  });
});
