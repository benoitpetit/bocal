import { describe, expect, it } from "vitest";

const protocol = await import("../src/index.js");
const sandboxId = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";

describe("UTF-8 byte limits", () => {
  it("accepts a command at 16384 bytes and rejects one byte over", () => {
    expect(typeof protocol.validateInput).toBe("function");
    if (typeof protocol.validateInput !== "function") return;

    const atLimit = "é".repeat(8192);
    const overLimit = `${atLimit}é`;

    expect(
      protocol.validateInput("sandbox_exec", { sandbox_id: sandboxId, command: atLimit }),
    ).toMatchObject({
      command: atLimit,
    });
    expect(() =>
      protocol.validateInput("sandbox_exec", { sandbox_id: sandboxId, command: overLimit }),
    ).toThrow();
  });

  it("rejects an environment whose aggregate UTF-8 bytes exceed 16384", () => {
    expect(typeof protocol.validateInput).toBe("function");
    if (typeof protocol.validateInput !== "function") return;

    const env = { LANG: "é".repeat(8191) };
    expect(() =>
      protocol.validateInput("sandbox_exec", { sandbox_id: sandboxId, command: "true", env }),
    ).toThrow();
  });

  it("accepts an environment at exactly 16384 aggregate UTF-8 bytes", () => {
    expect(typeof protocol.validateInput).toBe("function");
    if (typeof protocol.validateInput !== "function") return;

    const env = {
      LAMX: "x".repeat(4092),
      TERM: "x".repeat(4092),
      COLR: "x".repeat(4092),
      TEST: "x".repeat(4092),
    };
    expect(
      protocol.validateInput("sandbox_exec", { sandbox_id: sandboxId, command: "true", env }),
    ).toMatchObject({ env });
  });
});
