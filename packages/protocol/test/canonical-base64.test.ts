import { describe, expect, it } from "vitest";

const protocol = await import("../src/index.js");
const sandboxId = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";

describe("canonical base64 fields", () => {
  it("accepts canonical padded base64 and rejects noncanonical spellings", () => {
    expect(typeof protocol.validateInput).toBe("function");
    if (typeof protocol.validateInput !== "function") return;

    expect(
      protocol.validateInput("sandbox_file_write", {
        sandbox_id: sandboxId,
        path: "/workspace/blob.bin",
        data_b64: "AA==",
      }),
    ).toMatchObject({ data_b64: "AA==" });
    expect(() =>
      protocol.validateInput("sandbox_file_write", {
        sandbox_id: sandboxId,
        path: "/workspace/blob.bin",
        data_b64: "AB==",
      }),
    ).toThrow();
  });

  it("parses canonical guest workspace paths and rejects traversal forms", () => {
    expect(typeof protocol.parseGuestPath).toBe("function");
    if (typeof protocol.parseGuestPath !== "function") return;

    expect(protocol.parseGuestPath("/workspace/logs/output.txt")).toBe(
      "/workspace/logs/output.txt",
    );
    for (const path of [
      "/workspace/../etc/passwd",
      "/workspace//file",
      "/workspace/a\\b",
      "/workspace/a\0b",
    ]) {
      expect(() => protocol.parseGuestPath(path)).toThrow();
    }
  });
});
