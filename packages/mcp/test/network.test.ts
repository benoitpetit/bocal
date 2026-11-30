import { describe, expect, it } from "vitest";
import { validateNetworkTarget } from "../src/network-service.js";

describe("allowlisted network proxy", () => {
  it("accepts an allowlisted HTTPS origin", () => {
    expect(
      validateNetworkTarget("https://example.com/data", ["https://example.com"]).hostname,
    ).toBe("example.com");
  });

  it("rejects non-HTTPS, credentialed and unlisted targets", () => {
    expect(() => validateNetworkTarget("http://example.com", ["https://example.com"])).toThrow();
    expect(() =>
      validateNetworkTarget("https://user:pass@example.com", ["https://example.com"]),
    ).toThrow();
    expect(() => validateNetworkTarget("https://evil.example", ["https://example.com"])).toThrow();
  });
});
