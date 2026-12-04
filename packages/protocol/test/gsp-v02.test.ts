import { describe, expect, it } from "vitest";

const protocol = await import("../src/index.js");
const requestId = "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b";
const challenge = "6bf622f0-a9c1-4b38-81d4-077b2b93ef6b";
const imageDigest = "a".repeat(64);

const helloRequest = {
  v: 2,
  type: "request",
  id: requestId,
  op: "hello",
  payload: {
    host_challenge: challenge,
    guest_protocol: "GSP/0.2",
    image_id: "bocal-unkernel-aarch64-v1",
    image_digest: imageDigest,
  },
};

const helloResponse = {
  v: 2,
  type: "response",
  id: requestId,
  ok: true,
  payload: {
    guest_protocol: "GSP/0.2",
    host_challenge: challenge,
    runtime: "unkernel",
    guest_arch: "aarch64",
    image_id: "bocal-unkernel-aarch64-v1",
    image_digest: imageDigest,
    capabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list", "network.none"],
  },
};

describe("GSP/0.2 strict message schema", () => {
  it("accepts an fs.write.begin request that appends to an existing file", () => {
    const request = {
      v: 2,
      type: "request",
      id: requestId,
      op: "fs.write.begin",
      payload: {
        transfer_id: challenge,
        path: "/workspace/note",
        overwrite: true,
        append: true,
        size_bytes: 4_194_304,
        sha256: imageDigest,
      },
    };
    expect(protocol.GspV02MessageSchema.safeParse(request).success).toBe(true);
  });

  it("exports the explicit version constants and parses a challenge-bound hello", () => {
    expect(protocol.GSP_V02_VERSION).toBe("GSP/0.2");
    expect(protocol.GSP_VERSION).toBe("GSP/0.2");
    expect(protocol.PROTOCOL_CONSTANTS.guest_protocol).toBe("GSP/0.2");
    expect(protocol.SUPPORTED_GSP_VERSIONS).toEqual(["GSP/0.2"]);
    expect(typeof protocol.parseGspV02MessageBytes).toBe("function");
    if (typeof protocol.parseGspV02MessageBytes !== "function") return;

    expect(
      protocol.parseGspV02MessageBytes(new TextEncoder().encode(JSON.stringify(helloRequest))),
    ).toMatchObject({ v: 2, op: "hello", payload: { host_challenge: challenge } });
    expect(protocol.GspV02MessageSchema.safeParse(helloResponse).success).toBe(true);
  });

  it("accepts runtime.shutdown only with an empty request and explicit acknowledgement", () => {
    const request = { v: 2, type: "request", id: requestId, op: "runtime.shutdown", payload: {} };
    const response = {
      v: 2,
      type: "response",
      id: requestId,
      ok: true,
      payload: { shutdown_started: true },
    };

    expect(protocol.GspV02MessageSchema.safeParse(request).success).toBe(true);
    expect(protocol.GspV02MessageSchema.safeParse(response).success).toBe(true);
    expect(
      protocol.GspV02MessageSchema.safeParse({ ...request, payload: { force: true } }).success,
    ).toBe(false);
  });

  it("rejects unknown fields, missing identity, wrong protocol, bad digest and unknown operations", () => {
    const invalid = [
      { ...helloRequest, unexpected: true },
      { ...helloRequest, v: 1 },
      { ...helloRequest, payload: { ...helloRequest.payload, image_digest: undefined } },
      { ...helloRequest, payload: { ...helloRequest.payload, guest_protocol: "GSP/0.1" } },
      { ...helloResponse, payload: { ...helloResponse.payload, image_digest: "not-a-digest" } },
      { ...helloRequest, op: "runtime.exec" },
    ];

    for (const message of invalid) {
      expect(protocol.GspV02MessageSchema.safeParse(message).success).toBe(false);
    }
  });

  it("rejects oversized and malformed UTF-8 JSON payloads", () => {
    expect(typeof protocol.parseGspV02MessageBytes).toBe("function");
    if (typeof protocol.parseGspV02MessageBytes !== "function") return;

    expect(() => protocol.parseGspV02MessageBytes(new Uint8Array(65_537))).toThrow();
    expect(() => protocol.parseGspV02MessageBytes(Uint8Array.of(0xff))).toThrow();
    expect(() => protocol.parseGspV02MessageBytes(new TextEncoder().encode("{"))).toThrow();
    expect(() =>
      protocol.parseGspV02MessageBytes(
        new TextEncoder().encode(
          JSON.stringify({
            v: 2,
            type: "event",
            id: requestId,
            op: "exec.chunk",
            payload: { job_id: requestId, stream: "stdout", seq: 0, data_b64: "aGk " },
          }),
        ),
      ),
    ).toThrow();
  });
});

describe("port relay GSP responses", () => {
  it("accepts publish and close success payloads", () => {
    const id = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
    expect(
      protocol.GspV02ResponseSchema.parse({
        v: 2,
        type: "response",
        id,
        ok: true,
        payload: { relay_id: id },
      }),
    ).toMatchObject({ ok: true });
    expect(
      protocol.GspV02ResponseSchema.parse({
        v: 2,
        type: "response",
        id,
        ok: true,
        payload: { closed: true },
      }),
    ).toMatchObject({ ok: true });
  });
});
