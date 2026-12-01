import { describe, expect, it } from "vitest";
import {
  buildSeccompFilter,
  decodeSeccompInstructions,
  ENOSYS,
  SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO,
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

  it("returns ENOSYS for clone3 so glibc falls back to clone for threads", () => {
    const instructions = decodeSeccompInstructions(buildSeccompFilter("x64"));
    const clone3Index = instructions.findIndex(
      (entry) => entry.code === 0x15 && entry.k === 435 && entry.jt === 0 && entry.jf === 1,
    );
    expect(clone3Index).toBeGreaterThanOrEqual(0);
    expect(instructions[clone3Index + 1]).toMatchObject({
      code: 0x06,
      k: SECCOMP_RET_ERRNO | ENOSYS,
    });
    expect(instructions[clone3Index + 1]?.k).not.toBe(SECCOMP_RET_KILL_PROCESS);
  });

  it("rejects unsupported host architectures", () => {
    expect(() => buildSeccompFilter("arm64")).toThrow(/x64/i);
  });
});
