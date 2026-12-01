import { describe, expect, it } from "vitest";
import { validateHttpOrigin, validateHttpToken } from "../src/http.js";
import { isPrivateAddress } from "../src/network-service.js";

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

  it("blocks the full set of private, link-local and multicast ranges", () => {
    for (const address of ["192.0.0.1", "224.0.0.1", "240.0.0.1", "fe80::1", "198.18.0.1"]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
  });

  it("rejects bearer tokens of a different length or value", () => {
    expect(validateHttpToken("Bearer secret-longer", "secret")).toBe(false);
    expect(validateHttpToken("Bearer ", "secret")).toBe(false);
  });
});
