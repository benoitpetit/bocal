import { describe, expect, it } from "vitest";
import {
  buildSeccompFilter,
  decodeSeccompInstructions,
  SECCOMP_RET_ALLOW,
  SECCOMP_RET_KILL_PROCESS,
} from "../src/seccomp.js";

describe("worker seccomp filter", () => {
  it("kills dangerous syscalls and allows all others", () => {
    const bytes = buildSeccompFilter("x64");
    const instructions = decodeSeccompInstructions(bytes);

    const ptraceIndex = instructions.findIndex(
      (entry) => entry.code === 0x15 && entry.k === 101 && entry.jt === 0 && entry.jf === 1,
    );
    expect(ptraceIndex).toBeGreaterThanOrEqual(0);
    expect(instructions[ptraceIndex + 1]).toMatchObject({
      code: 0x06,
      k: SECCOMP_RET_KILL_PROCESS,
    });
    expect(instructions.at(-1)).toMatchObject({ code: 0x06, k: SECCOMP_RET_ALLOW });
  });

  it("allows clone3 because Node uses it for threads", () => {
    const instructions = decodeSeccompInstructions(buildSeccompFilter("x64"));
    const clone3Kill = instructions.some(
      (entry) => entry.code === 0x15 && entry.k === 435 && entry.jt === 0 && entry.jf === 1,
    );

    expect(clone3Kill).toBe(false);
  });

  it("rejects unsupported host architectures", () => {
    expect(() => buildSeccompFilter("arm64")).toThrow(/x64/i);
  });
});
