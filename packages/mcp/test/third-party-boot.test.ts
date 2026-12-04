import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { describe, expect, it } from "vitest";
import { createBocalServices, createServiceToolBackend } from "../src/index.js";
import type { RuntimeDescriptor } from "@bocal/protocol";

const descriptor: RuntimeDescriptor = {
  id: "mock",
  kind: "mock",
  version: "0.1.0-test",
  architectures: ["aarch64"],
  images: ["bocal-unkernel-aarch64-v1", "demo"],
  capabilities: ["shell.exec", "fs.read", "fs.write", "fs.list"],
  limits: {
    memory_mib: 256,
    ttl_ms: 3_600_000,
    max_exec_ms: 60_000,
    max_output_bytes: 262_144,
    max_file_bytes: 4_194_304,
    workspace_bytes: 67_108_864,
    max_processes: 64,
  },
  isolation: "cpu-emulation",
};

function servicesFor(allowedImages: string[]) {
  return createBocalServices({
    adapter: new MockRuntimeAdapter({ descriptor }),
    ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    policy: {
      defaultRuntime: "mock",
      defaultImage: allowedImages[0] ?? "",
      allowedRuntimes: ["mock"],
      allowedImages,
      allowedCapabilities: ["shell.exec", "fs.read", "fs.write", "fs.list"],
      maxSandboxes: 2,
      maxMemoryMiB: 256,
      maxTtlMs: 3_600_000,
    },
    sweepIntervalMs: 60_000,
  });
}

describe("third-party image policy", () => {
  it("accepts a configured third-party image by name", async () => {
    const services = servicesFor(["bocal-unkernel-aarch64-v1", "demo"]);
    const backend = createServiceToolBackend(services);
    const created = (await backend.callTool("sandbox_create", { image: "demo" })) as {
      sandbox: { image: string };
    };
    expect(created.sandbox.image).toBe("demo");
    await services.shutdown();
  });

  it("refuses an image outside the allowlist", async () => {
    const services = servicesFor(["bocal-unkernel-aarch64-v1"]);
    const backend = createServiceToolBackend(services);
    await expect(backend.callTool("sandbox_create", { image: "demo" })).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });
    await services.shutdown();
  });
});
