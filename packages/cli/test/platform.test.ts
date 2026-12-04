import { describe, expect, it } from "vitest";
import { isSupportedHost } from "../src/platform.js";

describe("supported hosts", () => {
  it("accepts linux x86_64-class and darwin, refuses windows and the rest", () => {
    expect(isSupportedHost("linux")).toBe(true);
    expect(isSupportedHost("darwin")).toBe(true);
    expect(isSupportedHost("win32")).toBe(false);
    expect(isSupportedHost("freebsd")).toBe(false);
    expect(isSupportedHost("aix")).toBe(false);
  });
});
