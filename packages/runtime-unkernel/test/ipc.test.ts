import { describe, expect, it } from "vitest";
import {
  IpcMessageSchema,
  MAX_IPC_MESSAGE_BYTES,
  MAX_TERMINAL_CHUNK_BYTES,
  parseIpcMessage,
} from "../src/ipc.js";
import { splitTerminalChunk } from "../src/terminal-chunks.js";

const terminalId = "b8a7f1c2-3d4e-4f5a-8b6c-7d8e9f0a1b2c";

const requestId = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
const bootRequest = {
  v: 1,
  type: "request",
  request_id: requestId,
  generation: 17,
  op: "boot",
  payload: { memory_mib: 96 },
} as const;

describe("Unkernel worker IPC boundary", () => {
  it("accepts only strict, bounded messages for the current generation", () => {
    expect(parseIpcMessage(bootRequest, 17)).toMatchObject({ op: "boot", generation: 17 });
    expect(() => parseIpcMessage({ ...bootRequest, surprise: true }, 17)).toThrow();
    expect(() => parseIpcMessage({ ...bootRequest, generation: 16 }, 17)).toThrow(
      /generation|stale/i,
    );
    expect(() => parseIpcMessage(null, 17)).toThrow();
  });

  it("rejects unknown operations and oversized IPC payloads", () => {
    expect(IpcMessageSchema.safeParse({ ...bootRequest, op: "shell" }).success).toBe(false);
    expect(() =>
      parseIpcMessage(
        { ...bootRequest, payload: { memory_mib: 96, padding: "x".repeat(MAX_IPC_MESSAGE_BYTES) } },
        17,
      ),
    ).toThrow(/exceeds|bytes/i);
  });

  it("carries a strict GSP/0.2 request and event inside IPC", () => {
    const request = {
      v: 2,
      type: "request",
      id: requestId,
      op: "ping",
      payload: {},
    } as const;
    expect(
      IpcMessageSchema.safeParse({
        v: 1,
        type: "request",
        request_id: requestId,
        generation: 17,
        op: "gsp.send",
        payload: { message: request },
      }).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse({
        v: 1,
        type: "event",
        request_id: requestId,
        generation: 17,
        event: "gsp.message",
        payload: {
          message: { v: 2, type: "response", id: requestId, ok: true, payload: {} },
        },
      }).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse({
        v: 1,
        type: "request",
        request_id: requestId,
        generation: 17,
        op: "gsp.send",
        payload: { message: { ...request, payload: { extra: true } } },
      }).success,
    ).toBe(false);
  });

  it("accepts strict guest net.request events and host net.respond requests", () => {
    const gspId = "0ec63b83-9b29-4f2b-8dd7-7b4e0ed4b4aa";
    expect(
      IpcMessageSchema.safeParse({
        v: 1,
        type: "event",
        request_id: requestId,
        generation: 17,
        event: "net.request",
        payload: {
          gsp_id: gspId,
          url: "https://example.com",
          method: "GET",
          timeout_ms: 10_000,
        },
      }).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse({
        v: 1,
        type: "request",
        request_id: requestId,
        generation: 17,
        op: "net.respond",
        payload: {
          ok: true,
          gsp_id: gspId,
          response: { status: 200, content_type: "text/plain", body_b64: "aGk=" },
        },
      }).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse({
        v: 1,
        type: "event",
        request_id: requestId,
        generation: 17,
        event: "net.request",
        payload: {
          gsp_id: gspId,
          url: "http://example.com",
          method: "GET",
          timeout_ms: 10_000,
        },
      }).success,
    ).toBe(false);
  });

  it("accepts only allowlisted terminal operations with bounded chunks", () => {
    const terminalRequest = (op: string, payload: Record<string, unknown>) => ({
      v: 1,
      type: "request",
      request_id: requestId,
      generation: 17,
      op,
      payload,
    });
    for (const shell of ["bash", "sh", "ash"]) {
      expect(IpcMessageSchema.safeParse(terminalRequest("terminal.open", { shell })).success).toBe(
        true,
      );
    }
    expect(
      IpcMessageSchema.safeParse(terminalRequest("terminal.open", { shell: "/bin/bash" })).success,
    ).toBe(false);
    expect(
      IpcMessageSchema.safeParse(terminalRequest("terminal.open", { shell: "bash", user: "root" }))
        .success,
    ).toBe(false);
    expect(
      IpcMessageSchema.safeParse(
        terminalRequest("terminal.write", { terminal_id: terminalId, data_b64: "aGVsbG8=" }),
      ).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse(
        terminalRequest("terminal.write", {
          terminal_id: terminalId,
          data_b64: Buffer.alloc(MAX_TERMINAL_CHUNK_BYTES + 1).toString("base64"),
        }),
      ).success,
    ).toBe(false);
    expect(
      IpcMessageSchema.safeParse(
        terminalRequest("terminal.resize", { terminal_id: terminalId, cols: 80, rows: 24 }),
      ).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse(
        terminalRequest("terminal.resize", { terminal_id: terminalId, cols: 0, rows: 24 }),
      ).success,
    ).toBe(false);
    for (const op of ["terminal.read", "terminal.close"]) {
      expect(
        IpcMessageSchema.safeParse(terminalRequest(op, { terminal_id: terminalId })).success,
      ).toBe(true);
    }
    expect(() => parseIpcMessage(terminalRequest("terminal.open", { shell: "bash" }), 16)).toThrow(
      /generation|stale/i,
    );
  });

  it("carries strict terminal responses including the ended result", () => {
    const base = { v: 1, type: "response", request_id: requestId, generation: 17 };
    expect(
      IpcMessageSchema.safeParse({
        ...base,
        op: "terminal.read",
        ok: true,
        payload: { data_b64: "aGVsbG8=", ended: { type: "exit", code: 0 } },
      }).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse({
        ...base,
        op: "terminal.read",
        ok: true,
        payload: { data_b64: "aGVsbG8=", ended: false },
      }).success,
    ).toBe(true);
    expect(
      IpcMessageSchema.safeParse({
        ...base,
        op: "terminal.read",
        ok: true,
        payload: { data_b64: "aGVsbG8=", ended: { type: "signal" } },
      }).success,
    ).toBe(false);
  });
});

describe("terminal output chunks", () => {
  it("splits an 8 KiB PTY read into chunks the IPC contract accepts", () => {
    const chunks = splitTerminalChunk(new Uint8Array(8192).fill(0x61));
    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => chunk.byteLength <= MAX_TERMINAL_CHUNK_BYTES)).toBe(true);
    expect(chunks.reduce((total, chunk) => total + chunk.byteLength, 0)).toBe(8192);
    for (const chunk of chunks) {
      expect(
        IpcMessageSchema.safeParse({
          v: 1,
          type: "response",
          request_id: requestId,
          generation: 1,
          op: "terminal.read",
          ok: true,
          payload: { data_b64: Buffer.from(chunk).toString("base64"), ended: false },
        }).success,
      ).toBe(true);
    }
  });
});
