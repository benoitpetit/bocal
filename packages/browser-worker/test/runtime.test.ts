import { describe, expect, it } from "vitest";
import { createBrowserWorker } from "../src/runtime.js";

function silentKernel() {
  return {
    vsock: {
      listen() {
        return {
          async accept() {
            return {
              readable: new ReadableStream<Uint8Array>(),
              writable: new WritableStream<Uint8Array>(),
              close() {},
            };
          },
          close() {},
        };
      },
    },
    async stop() {},
  };
}

describe("browser worker timeouts", () => {
  it("bounds a silent hello stream by bootTimeoutMs", async () => {
    const worker = createBrowserWorker({
      kernelFactory: async () => silentKernel(),
      distroUrl: "https://example.invalid/distro",
      imageId: "bocal-unkernel-aarch64-v1",
      imageDigest: "a".repeat(64),
      bootTimeoutMs: 60,
    });
    const started = Date.now();
    await expect(worker.ready()).rejects.toThrow(/timed out/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
