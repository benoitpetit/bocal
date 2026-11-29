import { describe, expect, it } from "vitest";

const protocol = await import("../src/index.js");
const requestId = "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b";

describe("GSP/0.2 frame validation", () => {
  it("accepts a valid ping request encoded as a UTF-8 JSON frame", () => {
    expect(typeof protocol.parseGspMessageBytes).toBe("function");
    if (typeof protocol.parseGspMessageBytes !== "function") return;

    const bytes = new TextEncoder().encode(
      JSON.stringify({ v: 2, type: "request", id: requestId, op: "ping", payload: {} }),
    );

    expect(protocol.parseGspMessageBytes(bytes)).toMatchObject({
      v: 2,
      type: "request",
      id: requestId,
      op: "ping",
    });
  });

  it("rejects invalid UTF-8, invalid JSON, and malformed request fields", () => {
    expect(typeof protocol.parseGspMessageBytes).toBe("function");
    if (typeof protocol.parseGspMessageBytes !== "function") return;

    expect(() => protocol.parseGspMessageBytes(Uint8Array.of(0xff))).toThrow();
    expect(() => protocol.parseGspMessageBytes(new TextEncoder().encode("{"))).toThrow();
    expect(() =>
      protocol.parseGspMessageBytes(
        new TextEncoder().encode(
          JSON.stringify({
            v: 2,
            type: "request",
            id: requestId,
            op: "ping",
            payload: {},
            extra: true,
          }),
        ),
      ),
    ).toThrow();
  });

  it("rejects a frame with more than 65536 payload bytes", () => {
    expect(typeof protocol.parseGspMessageBytes).toBe("function");
    if (typeof protocol.parseGspMessageBytes !== "function") return;

    expect(() => protocol.parseGspMessageBytes(new Uint8Array(65_537))).toThrow();
  });

  it("rejects a chunk event whose sequence number is not a nonnegative integer", () => {
    expect(typeof protocol.parseGspMessageBytes).toBe("function");
    if (typeof protocol.parseGspMessageBytes !== "function") return;

    const event = {
      v: 2,
      type: "event",
      id: requestId,
      op: "exec.chunk",
      payload: {
        job_id: requestId,
        stream: "stdout",
        seq: -1,
        data_b64: "aGk=",
      },
    };
    expect(() =>
      protocol.parseGspMessageBytes(new TextEncoder().encode(JSON.stringify(event))),
    ).toThrow();
  });

  it("accepts a bounded multi-page directory snapshot with a generation digest", () => {
    expect(typeof protocol.parseGspMessageBytes).toBe("function");
    if (typeof protocol.parseGspMessageBytes !== "function") return;

    const request = {
      v: 2,
      type: "request",
      id: requestId,
      op: "fs.list",
      payload: { path: "/workspace", max_entries: 4096 },
    };
    expect(
      protocol.parseGspMessageBytes(new TextEncoder().encode(JSON.stringify(request))),
    ).toMatchObject({
      op: "fs.list",
      payload: { max_entries: 4096 },
    });

    const response = {
      v: 2,
      type: "response",
      id: requestId,
      ok: true,
      payload: { total: 101, generation: "a".repeat(64) },
    };
    expect(
      protocol.parseGspMessageBytes(new TextEncoder().encode(JSON.stringify(response))),
    ).toMatchObject({
      payload: { total: 101, generation: "a".repeat(64) },
    });
  });
});
