import { describe, expect, it } from "vitest";
import { FileService, IdempotencyStore, JobManager, SandboxManager } from "../src/index.js";
import { CoreError } from "../src/errors.js";
import {
  deferred,
  flushPromises,
  ManualClock,
  makeRuntimeAdapter,
  RUNTIME_ID,
  readyGuest,
  SANDBOX_ID,
} from "./helpers.js";
import { makeReadySandbox } from "./service-fixtures.js";
import { makePolicy } from "./test-utils.js";

const key = {
  principal: "owner-a",
  tool: "sandbox_create",
  request_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
};

describe("bounded idempotency reservations", () => {
  it("allows a retry with the same request_id after a retryable error", async () => {
    const store = new IdempotencyStore({ clock: new ManualClock(), maxEntries: 10 });
    let attempts = 0;
    await expect(
      store.run(key, { x: 1 }, async () => {
        attempts += 1;
        throw new CoreError("BUSY", "A job is already active.", { retryable: true });
      }),
    ).rejects.toMatchObject({ code: "BUSY", retryable: true });
    expect(
      await store.run(key, { x: 1 }, async () => {
        attempts += 1;
        return "ok";
      }),
    ).toBe("ok");
    expect(attempts).toBe(2);
  });

  it("keeps caching a terminal non-retryable error", async () => {
    const store = new IdempotencyStore({ clock: new ManualClock(), maxEntries: 10 });
    let attempts = 0;
    const operation = async () => {
      attempts += 1;
      throw new CoreError("PATH_DENIED", "Path denied.");
    };
    await expect(store.run(key, { x: 1 }, operation)).rejects.toMatchObject({
      code: "PATH_DENIED",
    });
    await expect(store.run(key, { x: 1 }, operation)).rejects.toMatchObject({
      code: "PATH_DENIED",
    });
    expect(attempts).toBe(1);
  });

  it("shares concurrent work for the same canonical input regardless of key order", async () => {
    const store = new IdempotencyStore({ clock: new ManualClock(), maxEntries: 10 });
    const gate = deferred<{ sandbox_id: string }>();
    let calls = 0;
    const first = store.run(key, { image: "test", memory_mib: 128 }, () => {
      calls += 1;
      return gate.promise;
    });
    const second = store.run(key, { memory_mib: 128, image: "test" }, () => {
      calls += 1;
      return { sandbox_id: "wrong" };
    });
    expect(calls).toBe(0);
    await Promise.resolve();
    expect(calls).toBe(1);
    gate.resolve({ sandbox_id: "stable" });
    expect(await first).toEqual({ sandbox_id: "stable" });
    expect(await second).toEqual({ sandbox_id: "stable" });
  });

  it("rejects the same key with a different canonical input", async () => {
    const store = new IdempotencyStore({ clock: new ManualClock(), maxEntries: 10 });
    const gate = deferred<string>();
    const first = store.run(key, { image: "one" }, () => gate.promise);
    await expect(store.run(key, { image: "two" }, async () => "wrong")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    gate.resolve("ok");
    await first;
  });

  it("expires settled entries and uses principal and tool in the namespace", async () => {
    const clock = new ManualClock();
    const store = new IdempotencyStore({ clock, maxEntries: 10, ttlMs: 1000 });
    let calls = 0;
    await store.run(key, { x: 1 }, async () => ++calls);
    await store.run({ ...key, principal: "owner-b" }, { x: 1 }, async () => ++calls);
    expect(calls).toBe(2);
    clock.advance(1001);
    await store.run(key, { x: 1 }, async () => ++calls);
    expect(calls).toBe(3);
  });

  it("evicts settled entries at capacity but never evicts in-flight work", async () => {
    const store = new IdempotencyStore({ clock: new ManualClock(), maxEntries: 1 });
    await store.run(key, { x: 1 }, async () => "done");
    const other = { ...key, request_id: "d4722101-07a8-4de9-8b44-e456dceee293" };
    await store.run(other, { x: 2 }, async () => "next");
    const gate = deferred<string>();
    const pending = store.run(key, { x: 3 }, () => gate.promise);
    await Promise.resolve();
    await expect(store.run(other, { x: 4 }, async () => "must-not-run")).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    gate.resolve("pending");
    await pending;
  });

  it("bounds retained result bytes and evicts the oldest settled result to make room", async () => {
    const store = new IdempotencyStore({
      clock: new ManualClock(),
      maxEntries: 4,
      maxEntryBytes: 8,
      maxCacheBytes: 8,
    });
    const firstKey = key;
    const secondKey = { ...key, request_id: "d4722101-07a8-4de9-8b44-e456dceee293" };
    await store.run(firstKey, { value: 1 }, async () => "1234");
    expect(store.cachedBytes).toBe(6);
    await store.run(secondKey, { value: 2 }, async () => "5678");
    expect(store.cachedBytes).toBe(6);
    expect(store.size).toBe(1);
    let rerun = 0;
    await store.run(firstKey, { value: 1 }, async () => {
      rerun += 1;
      return "abcd";
    });
    expect(rerun).toBe(1);
    expect(store.cachedBytes).toBe(6);
  });

  it("rejects oversized cached results and bounds idempotency namespace keys", async () => {
    const store = new IdempotencyStore({
      clock: new ManualClock(),
      maxEntries: 4,
      maxEntryBytes: 8,
      maxCacheBytes: 8,
    });
    await expect(
      store.run(key, { value: 1 }, async () => "too-large-result"),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(store.cachedBytes).toBe(0);
    await expect(
      store.run({ ...key, principal: "p".repeat(257) }, { value: 2 }, async () => "unused"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("reserves job start before the side effect and reuses its result", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    let execCalls = 0;
    runtime.instance.exec = async (input) => {
      execCalls += 1;
      return {
        job_id: input.job_id,
        exit_code: 0,
        signal: null,
        duration_ms: 0,
        stdout_b64: "",
        stderr_b64: "",
        stdout_bytes: 0,
        stderr_bytes: 0,
        stdout_truncated: false,
        stderr_truncated: false,
        termination: "normal",
      };
    };
    const store = new IdempotencyStore({ clock, maxEntries: 10 });
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idempotencyStore: store,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const input = {
      sandbox_id: sandbox.sandbox_id,
      command: "true",
      request_id: "d4722101-07a8-4de9-8b44-e456dceee293",
    };
    const [first, second] = await Promise.all([
      jobs.start("owner-a", input),
      jobs.start("owner-a", input),
    ]);

    expect(first).toEqual(second);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(execCalls).toBe(1);
  });

  it("reserves file writes before the side effect and returns a cloned cached result", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const writeFile = runtime.instance.writeFile.bind(runtime.instance);
    let writeCalls = 0;
    runtime.instance.writeFile = async (...args) => {
      writeCalls += 1;
      await writeFile(...args);
    };
    const store = new IdempotencyStore({ clock, maxEntries: 10 });
    const files = new FileService({ sandboxes: manager, clock, idempotencyStore: store });
    const input = {
      sandbox_id: sandbox.sandbox_id,
      path: "/workspace/once",
      data_b64: "b25jZQ==",
      request_id: "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    };
    const [first, second] = await Promise.all([
      files.write("owner-a", input),
      files.write("owner-a", input),
    ]);

    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(writeCalls).toBe(1);
  });

  it("reserves sandbox creation and destruction before their side effects", async () => {
    const clock = new ManualClock();
    const createStore = new IdempotencyStore({ clock, maxEntries: 10 });
    const runtime = makeRuntimeAdapter();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock,
      idFactory: () => SANDBOX_ID,
      idempotencyStore: createStore,
    });
    const createInput = {
      runtime: RUNTIME_ID,
      request_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    };
    const [createdA, createdB] = await Promise.all([
      manager.create("owner-a", createInput),
      manager.create("owner-a", createInput),
    ]);
    await Promise.resolve();
    expect(createdA).toEqual(createdB);
    expect(runtime.createCalls).toBe(1);

    runtime.readyGate.resolve(readyGuest());
    await flushPromises();
    const destroyStore = new IdempotencyStore({ clock, maxEntries: 10 });
    const readyRuntime = makeRuntimeAdapter();
    const readyManager = new SandboxManager({
      adapter: readyRuntime.adapter,
      policy: makePolicy(),
      clock,
      idFactory: () => SANDBOX_ID,
      idempotencyStore: destroyStore,
    });
    await readyManager.create("owner-a", { runtime: RUNTIME_ID });
    readyRuntime.readyGate.resolve(readyGuest());
    await flushPromises();
    let destroyCalls = 0;
    readyRuntime.instance.destroy = async () => {
      destroyCalls += 1;
      return "runtime_stopped";
    };
    const destroyInputId = "d4722101-07a8-4de9-8b44-e456dceee293";
    const [destroyedA, destroyedB] = await Promise.all([
      readyManager.destroy("owner-a", SANDBOX_ID, destroyInputId),
      readyManager.destroy("owner-a", SANDBOX_ID, destroyInputId),
    ]);
    expect(destroyedA).toEqual(destroyedB);
    expect(destroyCalls).toBe(1);
  });
});
