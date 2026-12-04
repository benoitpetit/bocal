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

function servicesFor(allowedImages: string[], defaultImage?: string) {
  return createBocalServices({
    adapter: new MockRuntimeAdapter({ descriptor }),
    ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    policy: {
      defaultRuntime: "mock",
      defaultImage: defaultImage ?? allowedImages[0] ?? "",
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

describe("digest pin policy matching", () => {
  it("accepts the bare name when the allowlist entry carries a digest pin", async () => {
    const services = servicesFor([`demo@${"a".repeat(64)}`], "demo");
    const backend = createServiceToolBackend(services);
    const created = (await backend.callTool("sandbox_create", { image: "demo" })) as {
      sandbox: { image: string };
    };
    expect(created.sandbox.image).toBe("demo");
    await services.shutdown();
  });
});

describe("limits hints transparency", () => {
  it("keeps capabilities limits unchanged regardless of hints", async () => {
    // hints live in the image provenance and never reach the policy layer:
    // the descriptor limits are clamped by operator config only.
    const services = servicesFor(["demo"]);
    const caps = services.capabilities();
    const limits = caps.runtimes[0]?.limits;
    expect(limits).toEqual({
      memory_mib: 256,
      ttl_ms: 3_600_000,
      max_exec_ms: 10_000,
      max_output_bytes: 65_536,
      max_file_bytes: 1_048_576,
      workspace_bytes: 33_554_432,
      max_processes: 32,
    });
    await services.shutdown();
  });
});
