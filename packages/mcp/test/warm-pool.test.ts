import {
  IdempotencyStore,
  PolicyEngine,
  SandboxManager,
  StructuredLogger,
  SystemClock,
} from "@bocal/core";
import { MockRuntimeAdapter, type MockRuntimeOptions } from "@bocal/runtime-mock";
import { describe, expect, it } from "vitest";
import { createWarmPool } from "../src/warm-pool.js";

const OWNER = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";

function sandboxes(clock: SystemClock, maxSandboxes = 8, mockOptions: MockRuntimeOptions = {}) {
  return new SandboxManager({
    adapter: new MockRuntimeAdapter(mockOptions),
    policy: new PolicyEngine({
      defaultRuntime: "mock",
      defaultImage: "bocal-unkernel-aarch64-v1",
      allowedRuntimes: ["mock"],
      allowedImages: ["bocal-unkernel-aarch64-v1"],
      allowedCapabilities: ["fs.read", "fs.write", "fs.list"],
      maxSandboxes,
      maxMemoryMiB: 256,
      maxTtlMs: 3_600_000,
    }),
    clock,
    idempotencyStore: new IdempotencyStore({ clock, maxEntries: 64 }),
    logger: new StructuredLogger({ clock, sink: () => undefined }),
  });
}

describe("warm pool", () => {
  it("hands out a ready sandbox with a re-armed ttl and refills", async () => {
    const clock = new SystemClock();
    const manager = sandboxes(clock);
    const pool = createWarmPool({ sandboxes: manager, ownerId: OWNER, clock, size: 1 });
    await pool.fill();
    const taken = await pool.take();
    if (!taken) throw new Error("a warm sandbox must be handed out");
    expect(taken.state).toBe("ready");
    const expectedExpiry = Date.now() + taken.limits.ttl_ms;
    expect(Math.abs(new Date(taken.expires_at).getTime() - expectedExpiry)).toBeLessThan(2_000);
    expect(await pool.take()).toBeUndefined();
    // background refill lands eventually
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if ((await pool.take()) !== undefined) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the pool did not refill after the handout");
  });

  it("swallows capacity exhaustion and hands out nothing", async () => {
    const clock = new SystemClock();
    const manager = sandboxes(clock, 2);
    await manager.create(OWNER, {});
    await manager.create(OWNER, {});
    const pool = createWarmPool({ sandboxes: manager, ownerId: OWNER, clock, size: 2 });
    await pool.fill();
    expect(await pool.take()).toBeUndefined();
  });
});

describe("warm pool hardening", () => {
  it("replaces a pooled sandbox destroyed before handout", async () => {
    const clock = new SystemClock();
    const manager = sandboxes(clock);
    const pool = createWarmPool({ sandboxes: manager, ownerId: OWNER, clock, size: 1 });
    await pool.fill();
    const listed = await manager.list(OWNER);
    for (const entry of listed) {
      if (entry.state !== "destroyed") await manager.destroy(OWNER, entry.sandbox_id);
    }
    expect(await pool.take()).toBeUndefined();
    await pool.fill();
    expect(pool.pendingCount()).toBe(1);
    expect(await pool.take()).not.toBeUndefined();
  });

  it("never hands the same sandbox to two concurrent takes", async () => {
    const clock = new SystemClock();
    const manager = sandboxes(clock);
    const pool = createWarmPool({ sandboxes: manager, ownerId: OWNER, clock, size: 2 });
    await pool.fill();
    const [a, b, c] = await Promise.all([pool.take(), pool.take(), pool.take()]);
    const handed = [a, b, c].filter((entry) => entry !== undefined);
    expect(new Set(handed.map((entry) => entry.sandbox_id)).size).toBe(handed.length);
    expect(handed.length).toBe(2);
  });

  it("destroys a claimed sandbox that never became ready instead of leaking it (A5)", async () => {
    const clock = new SystemClock();
    // A guest that never completes its boot handshake: the sandbox stays in
    // the "creating" state forever.
    const manager = sandboxes(clock, 8, { ready: () => new Promise(() => {}) });
    const pool = createWarmPool({ sandboxes: manager, ownerId: OWNER, clock, size: 1 });
    await pool.fill();
    expect(pool.pendingCount()).toBe(1);

    expect(await pool.take()).toBeUndefined();
    expect(pool.pendingCount()).toBe(0);

    // The abandoned sandbox was destroyed, releasing its slot and memory
    // reservation instead of lingering until the TTL sweep.
    const listed = await manager.list(OWNER);
    expect(listed.length).toBe(1);
    expect(["destroyed", "stopping"]).toContain((listed[0] as { state: string }).state);
  });
});
