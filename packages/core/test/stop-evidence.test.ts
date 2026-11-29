import { describe, expect, it } from "vitest";
import { SandboxManager } from "../src/index.js";
import { deferred, flushPromises, ManualClock, makeRuntimeAdapter, readyGuest } from "./helpers.js";
import { makePolicy } from "./test-utils.js";

describe("stop evidence and asynchronous lifecycle races", () => {
  it("retains failed runtime capacity until a retry confirms runtime stop", async () => {
    let stopCalls = 0;
    const runtime = makeRuntimeAdapter();
    runtime.instance.destroy = async () => {
      stopCalls += 1;
      return stopCalls === 1 ? "unconfirmed" : "runtime_stopped";
    };
    const policy = makePolicy();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy,
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const created = await manager.create("owner-a", {});
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();

    expect((await manager.destroy("owner-a", created.sandbox_id)).state).toBe("stopping");
    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("failed");
    expect(policy.reservationCount).toBe(1);
    expect((await manager.destroy("owner-a", created.sandbox_id)).state).toBe("destroyed");
    expect(policy.reservationCount).toBe(0);
  });

  it("does not let a late ready callback resurrect a destroyed sandbox", async () => {
    const runtime = makeRuntimeAdapter();
    const policy = makePolicy();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy,
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const created = await manager.create("owner-a", {});
    await flushPromises();
    await manager.destroy("owner-a", created.sandbox_id);
    runtime.readyGate.resolve(readyGuest());
    await flushPromises();

    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("destroyed");
    expect(policy.reservationCount).toBe(0);
  });

  it("stops an instance that arrives after destroy while creation was pending", async () => {
    const gate = deferred<ReturnType<typeof makeRuntimeAdapter>["instance"]>();
    let createStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const runtime = makeRuntimeAdapter({
      create: async () => {
        createStarted();
        return gate.promise;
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
    await started;

    expect((await manager.destroy("owner-a", created.sandbox_id)).state).toBe("stopping");
    gate.resolve(runtime.instance);
    await flushPromises();

    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.state).toBe("destroyed");
    expect(policy.reservationCount).toBe(0);
  });
});
