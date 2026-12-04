import {
  CoreError,
  IdempotencyStore,
  JobManager,
  PolicyEngine,
  SandboxManager,
  StructuredLogger,
} from "@bocal/core";
import { describe, expect, it } from "vitest";
import { flushPromises, ManualClock, makeRuntimeAdapter, readyGuest } from "./helpers.js";

const OWNER = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";

function manager(clock: ManualClock, maxSandboxes = 8) {
  const idFactory = (() => {
    let counter = 0;
    return () => `cccccccc-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
  })();
  return new SandboxManager({
    adapter: makeRuntimeAdapter().adapter,
    policy: new PolicyEngine({
      defaultRuntime: "mock",
      defaultImage: "bocal-unkernel-aarch64-v1",
      allowedRuntimes: ["mock"],
      allowedImages: ["bocal-unkernel-aarch64-v1"],
      allowedCapabilities: ["shell.exec", "fs.read", "fs.write", "fs.list"],
      maxSandboxes,
      maxMemoryMiB: 256,
      maxTtlMs: 3_600_000,
    }),
    clock,
    idempotencyStore: new IdempotencyStore({ clock, maxEntries: 64 }),
    logger: new StructuredLogger({ clock, sink: () => undefined }),
    idFactory,
  });
}

describe("sandbox fork plumbing", () => {
  it("records forked_from when the internal create label is passed", async () => {
    const clock = new ManualClock();
    const sandboxes = manager(clock);
    const parent = await sandboxes.create(OWNER, { memory_mib: 64 });
    const child = await sandboxes.create(
      OWNER,
      { memory_mib: 64 },
      { forkedFrom: parent.sandbox_id },
    );
    expect(child.forked_from).toBe(parent.sandbox_id);
    const plain = await sandboxes.create(OWNER, { memory_mib: 64 });
    expect(plain.forked_from).toBeUndefined();
  });

  it("re-arms the ttl from the re-arm moment", async () => {
    const clock = new ManualClock();
    const sandboxes = manager(clock);
    const sandbox = await sandboxes.create(OWNER, { memory_mib: 64, ttl_ms: 300_000 });
    clock.advance(60_000); // within the boot timeout and the ttl
    const rearmed = sandboxes.rearmTtl(OWNER, sandbox.sandbox_id);
    expect(new Date(rearmed.expires_at).getTime()).toBe(clock.wallNow().getTime() + 300_000);
    expect(() => sandboxes.rearmTtl(OWNER, "dddddddd-0000-4000-8000-000000000000")).toThrow(
      CoreError,
    );
  });

  it("refuses the ninth concurrent sandbox on an 8 ceiling", async () => {
    const clock = new ManualClock();
    const sandboxes = manager(clock, 8);
    for (let index = 0; index < 8; index += 1) {
      await sandboxes.create(OWNER, { memory_mib: 25 });
    }
    await expect(sandboxes.create(OWNER, {})).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });
});

describe("guest root image gating", () => {
  it("refuses run_as_root on a third-party image even with the flag and capability", async () => {
    const clock = new ManualClock();
    const idFactory = (() => {
      let counter = 0;
      return () => `cccccccc-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
    })();
    const base = makeRuntimeAdapter();
    const adapter = {
      ...base.adapter,
      describe: () => ({
        ...base.adapter.describe(),
        images: ["bocal-unkernel-aarch64-v1", "demo"],
      }),
    };
    const sandboxes = new SandboxManager({
      adapter,
      policy: new PolicyEngine({
        defaultRuntime: "mock",
        defaultImage: "demo",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1", "demo"],
        allowedCapabilities: [
          "shell.exec",
          "shell.cancel",
          "fs.read",
          "fs.write",
          "fs.list",
          "shell.root",
        ],
        maxSandboxes: 2,
        maxMemoryMiB: 256,
        maxTtlMs: 3_600_000,
      }),
      clock,
      idempotencyStore: new IdempotencyStore({ clock, maxEntries: 64 }),
      logger: new StructuredLogger({ clock, sink: () => undefined }),
      idFactory,
    });
    const jobs = new JobManager({
      sandboxes,
      clock,
      idempotencyStore: new IdempotencyStore({ clock, maxEntries: 64 }),
      logger: new StructuredLogger({ clock, sink: () => undefined }),
      maxJobsPerSandbox: 64,
      allowGuestRoot: true,
      officialImageId: "bocal-unkernel-aarch64-v1",
    });
    const created = await sandboxes.create(OWNER, { image: "demo", memory_mib: 64 });
    base.readyGate.resolve({ ...readyGuest(), image_id: "demo" });
    for (let index = 0; index < 50; index += 1) {
      await flushPromises();
      const status = await sandboxes.status(OWNER, created.sandbox_id);
      if (status.sandbox.state === "ready") break;
    }
    await expect(
      jobs.start(OWNER, {
        sandbox_id: created.sandbox_id,
        command: "id",
        run_as_root: true,
        timeout_ms: 1_000,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  });
});
