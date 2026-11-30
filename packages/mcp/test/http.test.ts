import { describe, expect, it } from "vitest";
import { validateHttpOrigin, validateHttpToken } from "../src/http.js";

describe("local HTTP transport guards", () => {
  it("requires a bearer token that matches the configured token", () => {
    expect(validateHttpToken("Bearer secret", "secret")).toBe(true);
    expect(validateHttpToken("Bearer wrong", "secret")).toBe(false);
    expect(validateHttpToken(undefined, "secret")).toBe(false);
  });

  it("accepts only loopback hosts and configured origins", () => {
    expect(validateHttpOrigin("http://127.0.0.1:3000", 3000, [])).toBe(true);
    expect(validateHttpOrigin("https://evil.example", 3000, ["https://evil.example"])).toBe(false);
    expect(validateHttpOrigin("http://localhost:3000", 3000, [])).toBe(true);
    expect(validateHttpOrigin(undefined, 3000, [])).toBe(true);
  });

  it("rejects a non-loopback Host header", () => {
    expect(validateHttpOrigin("http://example.com", 3000, ["http://example.com"])).toBe(false);
  });
});
