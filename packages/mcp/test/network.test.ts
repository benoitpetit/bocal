import { describe, expect, it } from "vitest";
import { createNetworkService, validateNetworkTarget } from "../src/network-service.js";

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

  it("enforces a bounded request budget on the tunnel service", async () => {
    const service = createNetworkService(["https://example.com"], 1);
    await expect(service.request("https://evil.example", "GET", 100)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    await expect(service.request("https://example.com", "GET", 100)).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
  });
});
