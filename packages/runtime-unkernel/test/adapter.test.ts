import { randomUUID } from "node:crypto";
import { type GspV02Message, RuntimeDescriptorSchema } from "@bocal/protocol";
import { describe, expect, it, vi } from "vitest";
import { UnkernelRuntimeAdapter } from "../src/adapter.js";
import { UnkernelRuntimeInstance } from "../src/instance.js";
import type { WorkerSupervisor } from "../src/supervisor.js";

function options(adapter: UnkernelRuntimeAdapter, overrides: Record<string, unknown> = {}) {
  return {
    sandbox_id: randomUUID(),
    runtime: "unkernel",
    image: "bocal-unkernel-aarch64-v1",
    memory_mib: 96,
    ttl_ms: 60_000,
    limits: adapter.describe().limits,
    generation: 1,
    ...overrides,
  };
}

describe("Unkernel runtime adapter contract", () => {
  it("describes the verified AArch64 Linux/WASM guest and GSP-supported operations", () => {
    const adapter = new UnkernelRuntimeAdapter();
    const descriptor = RuntimeDescriptorSchema.parse(adapter.describe());

    expect(descriptor).toMatchObject({
      id: "unkernel",
      kind: "linux-wasm",
      architectures: ["aarch64"],
      images: ["bocal-unkernel-aarch64-v1"],
      capabilities: [
        "shell.exec",
        "shell.cancel",
        "fs.read",
        "fs.write",
        "fs.list",
        "network.none",
      ],
      isolation: "wasm",
    });
  });

  it.each([
    ["unsupported runtime", { runtime: "other" }],
    ["unknown image", { image: "untrusted-image" }],
  ])("rejects %s before creating a worker", async (_label, overrides) => {
    const adapter = new UnkernelRuntimeAdapter();
    await expect(
      adapter.create(options(adapter, overrides), new AbortController().signal),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });
  });

  it("refuses guest paths outside /workspace before contacting the worker", async () => {
    const adapter = new UnkernelRuntimeAdapter({ hostResourceLimits: "disabled" });
    const instance = await adapter.create(options(adapter), new AbortController().signal);
    await expect(
      instance.readFile("/etc/passwd", new AbortController().signal),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
  });

  it("refuses reserved guest environment names before contacting the worker", async () => {
    const adapter = new UnkernelRuntimeAdapter({ hostResourceLimits: "disabled" });
    const instance = await adapter.create(options(adapter), new AbortController().signal);
    await expect(
      instance.exec(
        {
          job_id: randomUUID(),
          command: "true",
          cwd: "/workspace",
          env: { LD_PRELOAD: "x" },
          timeout_ms: 1_000,
          max_output_bytes: 1_024,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("refuses a multibyte command above the GSP byte limit", async () => {
    const adapter = new UnkernelRuntimeAdapter({ hostResourceLimits: "disabled" });
    const instance = await adapter.create(options(adapter), new AbortController().signal);
    await expect(
      instance.exec(
        {
          job_id: randomUUID(),
          command: "é".repeat(16_384),
          cwd: "/workspace",
          env: {},
          timeout_ms: 1_000,
          max_output_bytes: 1_024,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });

  it("propagates the required host isolation mode to the worker supervisor", async () => {
    const adapter = new UnkernelRuntimeAdapter({
      hostResourceLimits: "disabled",
      hostIsolation: "required",
    });
    const instance = await adapter.create(options(adapter), new AbortController().signal);

    expect(instance.hostIsolationMode).toBe("required");
    await expect(instance.ready(new AbortController().signal)).rejects.toThrow(/cgroup/i);
  });

  it("passes the trusted image manifest path through to the worker", async () => {
    const trustedManifestPath =
      "/tmp/bocal-package/resources/bocal-unkernel-aarch64-v1/manifest.json";
    const adapter = new UnkernelRuntimeAdapter({
      workerEntryForTests: "trusted-manifest-worker.mjs",
      hostResourceLimits: "disabled",
      trustedManifestPath,
    });
    const instance = await adapter.create(options(adapter), new AbortController().signal);

    try {
      await expect(instance.ready(new AbortController().signal)).resolves.toMatchObject({
        image_id: "bocal-unkernel-aarch64-v1",
      });
      expect(instance.workerStderr).toContain(`BOCAL_TRUSTED_MANIFEST_PATH:${trustedManifestPath}`);
    } finally {
      await instance.destroy();
    }
  });

  it("rejects an aborted create and invalid image-directory configuration", async () => {
    expect(() => new UnkernelRuntimeAdapter({ imageDirectory: "relative/path" })).toThrow(
      /absolute/i,
    );
    const adapter = new UnkernelRuntimeAdapter();
    const controller = new AbortController();
    controller.abort();
    await expect(adapter.create(options(adapter), controller.signal)).rejects.toMatchObject({
      code: "RUNTIME_LOST",
    });
  });

  it("exposes one bounded read at a time and releases the terminal on close", async () => {
    const adapter = new UnkernelRuntimeAdapter();
    const writeTerminal = vi.fn(async () => undefined);
    const resizeTerminal = vi.fn(async () => undefined);
    const closeTerminal = vi.fn(async () => undefined);
    const terminalId = randomUUID();
    const supervisor = {
      generation: 1,
      pid: 123,
      failure: undefined,
      stderrTail: "",
      start: async () => ({
        guest_protocol: "GSP/0.2",
        arch: "aarch64",
        image_id: "bocal-unkernel-aarch64-v1",
        image_digest: "a".repeat(64),
        capabilities: [
          "shell.exec",
          "shell.cancel",
          "fs.read",
          "fs.write",
          "fs.list",
          "network.none",
        ],
      }),
      openTerminal: async () => ({ terminal_id: terminalId, shell: "bash", cols: 80, rows: 24 }),
      readTerminal: vi.fn(async () => ({
        data: Uint8Array.from(Buffer.from("hello")),
        ended: false as const,
      })),
      writeTerminal,
      resizeTerminal,
      closeTerminal,
      exit: new Promise(() => undefined),
      destroy: async () => "runtime_stopped",
      onGspMessage: () => () => undefined,
      onPortData: () => () => undefined,
      sendGspRequest: async () => ({ ok: true }),
      expectWorkerExit: () => undefined,
    } as unknown as WorkerSupervisor;
    const instance = new UnkernelRuntimeInstance(supervisor, options(adapter));
    await instance.ready(new AbortController().signal);

    const terminal = await instance.openTerminal({ shell: "bash" }, new AbortController().signal);
    expect(terminal.id).toBe(terminalId);
    const first = terminal.read();
    await expect(terminal.read()).rejects.toMatchObject({ code: "BUSY" });
    expect(Buffer.from((await first).data).toString("utf8")).toBe("hello");
    await expect(terminal.write(new Uint8Array(4_097))).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    const input = Uint8Array.from(Buffer.from("id -u\n"));
    await terminal.write(input);
    await terminal.resize(120, 40);
    expect(writeTerminal).toHaveBeenCalledWith(terminalId, input);
    expect(resizeTerminal).toHaveBeenCalledWith(terminalId, 120, 40);

    await expect(terminal.close()).resolves.toBeUndefined();
    await expect(terminal.close()).resolves.toBeUndefined();
    expect(closeTerminal).toHaveBeenCalledTimes(1);
    await expect(terminal.ended).resolves.toMatchObject({ type: "closed" });
    await expect(terminal.read()).rejects.toMatchObject({ code: "RUNTIME_LOST" });
  });

  it("bounds and rejects port data buffered before the publish response", async () => {
    const adapter = new UnkernelRuntimeAdapter();
    const relayId = randomUUID();
    let receiveGsp: ((message: GspV02Message) => void) | undefined;
    let receivePortData:
      | ((payload: { relay_id: string; seq: number; data_b64: string }) => void)
      | undefined;
    const requestedOps: string[] = [];
    const supervisor = {
      pid: 123,
      failure: undefined,
      stderrTail: "",
      start: async () => ({
        guest_protocol: "GSP/0.2",
        arch: "aarch64",
        image_id: "bocal-unkernel-aarch64-v1",
        image_digest: "a".repeat(64),
        capabilities: adapter.describe().capabilities,
      }),
      exit: new Promise(() => undefined),
      destroy: async () => "runtime_stopped" as const,
      onGspMessage(listener: (message: GspV02Message) => void) {
        receiveGsp = listener;
        return () => undefined;
      },
      onPortData(listener: (payload: { relay_id: string; seq: number; data_b64: string }) => void) {
        receivePortData = listener;
        return () => undefined;
      },
      sendGspRequest: async (request: { id: string; op: string }) => {
        requestedOps.push(request.op);
        if (request.op === "port.publish") {
          const data_b64 = Buffer.alloc(16_384, 1).toString("base64");
          for (let seq = 0; seq < 65; seq += 1) {
            receivePortData?.({ relay_id: relayId, seq, data_b64 });
          }
        }
        receiveGsp?.({
          v: 2,
          type: "response",
          id: request.id,
          ok: true,
          payload:
            request.op === "port.publish"
              ? { relay_id: relayId }
              : request.op === "runtime.shutdown"
                ? { shutdown_started: true }
                : {},
        } as GspV02Message);
        return { ok: true };
      },
      expectWorkerExit: () => undefined,
    } as unknown as WorkerSupervisor;
    const instance = new UnkernelRuntimeInstance(supervisor, options(adapter));
    await instance.ready(new AbortController().signal);

    await expect(instance.publishPort(3000, () => undefined)).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    expect(requestedOps).toContain("port.close");

    await instance.destroy();
  });

  it("confirms worker exit when ready is aborted during process startup", async () => {
    const adapter = new UnkernelRuntimeAdapter({
      workerEntryForTests: "slow-worker.mjs",
      hostResourceLimits: "disabled",
    });
    const instance = await adapter.create(options(adapter), new AbortController().signal);
    const controller = new AbortController();
    const ready = instance.ready(controller.signal);
    setTimeout(() => controller.abort(), 30);

    await expect(ready).rejects.toMatchObject({ name: "AbortError" });
    await expect(instance.waitForWorkerExit()).resolves.toMatchObject({ signal: null });
    await expect(instance.destroy()).resolves.toBe("runtime_stopped");
  });
});
