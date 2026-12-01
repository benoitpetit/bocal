import { describe, expect, it } from "vitest";
import { canTransitionSandboxState, PolicyEngine, SandboxManager } from "../src/index.js";
import {
  flushPromises,
  IMAGE_ID,
  ManualClock,
  makeRuntimeAdapter,
  RUNTIME_ID,
  readyGuest,
} from "./helpers.js";
import { makeReadySandbox } from "./service-fixtures.js";
import { makePolicy } from "./test-utils.js";

describe("sandbox lifecycle", () => {
  it("creates with effective policy limits and transitions to ready after handshake", async () => {
    const runtime = makeRuntimeAdapter();
    const clock = new ManualClock();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock,
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });

    const created = await manager.create("owner-a", {});
    expect(created.state).toBe("creating");
    expect(created.limits).toMatchObject({ memory_mib: 128, ttl_ms: 900_000 });
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();

    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("ready");
    expect(runtime.adapter.describe().id).toBe(RUNTIME_ID);
    expect(created.image).toBe(IMAGE_ID);
  });

  it("bounds concurrent jobs per sandbox while leaving file operations exclusive", async () => {
    const { manager, sandbox } = await makeReadySandbox();
    const first = manager.acquireJob(
      "owner-a",
      sandbox.sandbox_id,
      "1bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      () => undefined,
    );
    expect(() =>
      manager.acquireJob(
        "owner-a",
        sandbox.sandbox_id,
        "2bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        () => undefined,
      ),
    ).toThrow(/BUSY|already active/i);
    expect(() => manager.acquireFileOperation("owner-a", sandbox.sandbox_id)).toThrow(
      /BUSY|already active/i,
    );
    first.release();
    const second = manager.acquireJob(
      "owner-a",
      sandbox.sandbox_id,
      "3bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      () => undefined,
    );
    second.release();
    expect((await manager.status("owner-a", sandbox.sandbox_id)).active_job_id).toBeNull();
  });

  it("allows the operator-configured concurrent job bound", async () => {
    const runtime = makeRuntimeAdapter();
    const clock = new ManualClock();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(1, 2),
      clock,
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const sandbox = await manager.create("owner-a", {});
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();
    const first = manager.acquireJob(
      "owner-a",
      sandbox.sandbox_id,
      "1bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      () => undefined,
    );
    const second = manager.acquireJob(
      "owner-a",
      sandbox.sandbox_id,
      "2bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      () => undefined,
    );
    expect(() =>
      manager.acquireJob(
        "owner-a",
        sandbox.sandbox_id,
        "3bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        () => undefined,
      ),
    ).toThrow(/BUSY|already active/i);
    first.release();
    second.release();
  });

  it("notifies every active job when a runtime stops during destroy", async () => {
    const runtime = makeRuntimeAdapter();
    const clock = new ManualClock();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(1, 2),
      clock,
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const sandbox = await manager.create("owner-a", {});
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();

    const notified: string[] = [];
    let first!: ReturnType<typeof manager.acquireJob>;
    let second!: ReturnType<typeof manager.acquireJob>;
    first = manager.acquireJob(
      "owner-a",
      sandbox.sandbox_id,
      "1bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      () => {
        notified.push("first");
        first.release();
      },
    );
    second = manager.acquireJob(
      "owner-a",
      sandbox.sandbox_id,
      "2bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      () => {
        notified.push("second");
        second.release();
      },
    );

    await manager.destroy("owner-a", sandbox.sandbox_id);
    expect(notified).toEqual(["first", "second"]);
    expect((await manager.status("owner-a", sandbox.sandbox_id)).active_job_id).toBeNull();
  });

  it("includes MCP-layer capabilities in the sandbox contract", async () => {
    const runtime = makeRuntimeAdapter();
    const clock = new ManualClock();
    const policy = new PolicyEngine({
      defaultRuntime: RUNTIME_ID,
      defaultImage: IMAGE_ID,
      allowedRuntimes: [RUNTIME_ID],
      allowedImages: [IMAGE_ID],
      allowedCapabilities: [
        "shell.exec",
        "shell.cancel",
        "fs.read",
        "fs.write",
        "fs.list",
        "network.none",
        "terminal",
        "snapshot",
      ],
      maxSandboxes: 1,
      maxMemoryMiB: 256,
      maxTtlMs: 3_600_000,
      maxConcurrentJobs: 1,
      additionalCapabilities: ["terminal", "snapshot"],
    });
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy,
      clock,
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      additionalCapabilities: ["terminal", "snapshot"],
    });
    const sandbox = await manager.create("owner-a", {});
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();
    const status = await manager.status("owner-a", sandbox.sandbox_id);
    expect(status.sandbox.capabilities).toContain("terminal");
    expect(status.sandbox.capabilities).toContain("snapshot");
  });

  it("persists created and destroyed sandboxes through an optional state sink", async () => {
    const runtime = makeRuntimeAdapter();
    const clock = new ManualClock();
    const saved: Array<{ ownerId: string; state: string }> = [];
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock,
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      stateSink: {
        save: (sandbox, ownerId) => {
          saved.push({ ownerId, state: sandbox.state });
        },
        delete: () => undefined,
      },
    });

    const created = await manager.create("owner-a", {});
    expect(saved).toEqual([{ ownerId: "owner-a", state: "creating" }]);
    await manager.destroy("owner-a", created.sandbox_id);
    expect(saved.at(-1)).toEqual({ ownerId: "owner-a", state: "destroyed" });
  });

  it("restores a persisted sandbox as a failed tombstone owned by its original principal", async () => {
    const runtime = makeRuntimeAdapter();
    const clock = new ManualClock();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock,
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const created = await manager.create("owner-a", {});
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();
    const sandbox = {
      ...created,
      sandbox_id: "dbf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      state: "creating" as const,
      created_at: "2026-11-30T00:00:00.000Z",
      expires_at: "2026-11-30T00:15:00.000Z",
    };

    manager.restore("owner-a", sandbox, {
      code: "RUNTIME_LOST",
      message: "Runtime was lost after daemon restart.",
      retryable: false,
    });

    const status = await manager.status("owner-a", sandbox.sandbox_id);
    expect(status.sandbox.state).toBe("failed");
    expect(status.last_error?.code).toBe("RUNTIME_LOST");
    expect((await manager.list("owner-a")).map((entry) => entry.sandbox_id)).toEqual([
      created.sandbox_id,
      sandbox.sandbox_id,
    ]);
    expect(() => manager.acquireJob("owner-a", sandbox.sandbox_id, "x", () => undefined)).toThrow(
      /not ready/i,
    );
  });

  it("allows one terminal at a time and releases it idempotently", async () => {
    const { runtime, manager, sandbox } = await makeReadySandbox();
    const signal = new AbortController().signal;
    const lease = await manager.openTerminal(
      "owner-a",
      sandbox.sandbox_id,
      { shell: "bash" },
      signal,
    );
    await expect(
      manager.openTerminal("owner-a", sandbox.sandbox_id, { shell: "sh" }, signal),
    ).rejects.toMatchObject({ code: "BUSY" });

    await lease.release();
    await lease.release();
    expect(runtime.terminals[0].closed).toBe(true);
    expect(runtime.terminals[0].closeCalls).toBe(1);

    const second = await manager.openTerminal(
      "owner-a",
      sandbox.sandbox_id,
      { shell: "ash" },
      signal,
    );
    await manager.destroy("owner-a", sandbox.sandbox_id);
    expect(runtime.terminals[1].closed).toBe(true);
    await expect(second.release()).resolves.toBeUndefined();
  });

  it("closes an attached terminal when the sandbox TTL expires", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    await manager.openTerminal(
      "owner-a",
      sandbox.sandbox_id,
      { shell: "bash" },
      new AbortController().signal,
    );
    clock.advance(900_001);
    await manager.sweepExpired();
    await flushPromises();
    expect(runtime.terminals[0].closed).toBe(true);
  });

  it("accepts the pinned GSP/0.2 guest protocol", async () => {
    const runtime = makeRuntimeAdapter();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81d4-077b2b93ef6b",
    });
    const created = await manager.create("owner-a", {});
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();

    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("ready");
  });

  it("rejects the retired GSP/0.1 guest protocol", async () => {
    const runtime = makeRuntimeAdapter();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81d4-077b2b93ef6b",
    });
    const created = await manager.create("owner-a", {});
    runtime.readyGate.resolve({ ...readyGuest(), guest_protocol: "GSP/0.1" } as never);
    await flushPromises();

    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("destroyed");
  });

  it("rejects a guest protocol version that is not explicitly supported", async () => {
    const runtime = makeRuntimeAdapter();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81d4-077b2b93ef6b",
    });
    const created = await manager.create("owner-a", {});
    runtime.readyGate.resolve({
      ...readyGuest(),
      guest_protocol: "GSP/0.9",
    } as never);
    await flushPromises();

    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("destroyed");
  });

  it("reserves capacity before runtime creation begins", async () => {
    const createGate = makeRuntimeAdapter();
    let createStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const runtime = makeRuntimeAdapter({
      create: async () => {
        createStarted();
        return createGate.instance;
      },
    });
    const policy = makePolicy(1);
    let nextId = 0;
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy,
      clock: new ManualClock(),
      idFactory: () =>
        nextId++ === 0
          ? "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"
          : "d4722101-07a8-4de9-8b44-e456dceee293",
    });

    await manager.create("owner-a", {});
    await started;
    expect(policy.reservationCount).toBe(1);
    expect(policy.reservedMemoryMiB).toBe(128);
    await expect(manager.create("owner-a", {})).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });

  it("releases reservation after a create failure with confirmed cleanup", async () => {
    const runtime = makeRuntimeAdapter({
      create: async () => {
        throw new Error("runtime did not start");
      },
    });
    const policy = makePolicy();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy,
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });

    const created = await manager.create("owner-a", {});
    await flushPromises();
    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("failed");
    expect(policy.reservationCount).toBe(0);
  });

  it("expires a sandbox using the injected monotonic clock", async () => {
    const runtime = makeRuntimeAdapter();
    const clock = new ManualClock();
    const policy = makePolicy();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy,
      clock,
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const created = await manager.create("owner-a", { ttl_ms: 1_000 });
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();
    clock.advance(1_001);

    await manager.sweepExpired();
    expect(policy.reservationCount).toBe(0);
    await expect(manager.status("owner-a", created.sandbox_id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("implements only the normative sandbox state transitions", () => {
    expect(canTransitionSandboxState("creating", "ready")).toBe(true);
    expect(canTransitionSandboxState("creating", "failed")).toBe(true);
    expect(canTransitionSandboxState("creating", "stopping")).toBe(true);
    expect(canTransitionSandboxState("ready", "stopping")).toBe(true);
    expect(canTransitionSandboxState("ready", "failed")).toBe(true);
    expect(canTransitionSandboxState("failed", "stopping")).toBe(true);
    expect(canTransitionSandboxState("stopping", "destroyed")).toBe(true);
    expect(canTransitionSandboxState("stopping", "failed")).toBe(true);
    expect(canTransitionSandboxState("destroyed", "ready")).toBe(false);
    expect(canTransitionSandboxState("failed", "ready")).toBe(false);
  });
});
