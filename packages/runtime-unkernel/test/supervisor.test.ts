import { afterEach, describe, expect, it, vi } from "vitest";
import { isolationProbeCacheKey, isRootWorkerUser, WorkerSupervisor } from "../src/supervisor.js";

describe("host isolation probe cache", () => {
  it("separates probes by environment and trusted manifest path", () => {
    const environment = { PATH: "/usr/bin:/bin" };
    expect(isolationProbeCacheKey(environment, "/a/manifest.json")).toBe(
      isolationProbeCacheKey(environment, "/a/manifest.json"),
    );
    expect(isolationProbeCacheKey(environment, "/a/manifest.json")).not.toBe(
      isolationProbeCacheKey(environment, "/b/manifest.json"),
    );
  });
});

const supervisors: WorkerSupervisor[] = [];

function createSupervisor(fixture = "protocol-worker.mjs", gracefulStopMsForTests = 50) {
  const supervisor = new WorkerSupervisor(17, {
    workerEntryForTests: fixture,
    hostResourceLimits: "disabled",
    gracefulStopMsForTests,
    sigtermWaitMsForTests: 50,
    sigkillWaitMsForTests: 500,
  });
  supervisors.push(supervisor);
  return supervisor;
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map((supervisor) => supervisor.destroy()));
});

describe("guest-initiated network requests", () => {
  it("calls the host proxy and returns a bounded net.respond to the worker", async () => {
    const netRequest = vi.fn(async () => ({
      ok: true as const,
      response: { status: 200, content_type: "text/plain", body_b64: "aGk=" },
    }));
    const supervisor = new WorkerSupervisor(17, {
      workerEntryForTests: "net-worker.mjs",
      hostResourceLimits: "disabled",
      gracefulStopMsForTests: 50,
      sigtermWaitMsForTests: 50,
      sigkillWaitMsForTests: 500,
      netRequest,
    });
    supervisors.push(supervisor);
    await supervisor.start(96);
    expect(netRequest).toHaveBeenCalledWith({
      gsp_id: "99999999-2222-4333-8444-555555555555",
      url: "https://example.com/",
      method: "GET",
      timeout_ms: 10_000,
    });
  });
});

describe("abandoned terminal reads", () => {
  it("ignores a late response without poisoning the supervisor", async () => {
    const supervisor = createSupervisor();
    await supervisor.start(96);
    const readRequestId = "8f5c0c2e-0d9b-4b6f-9c21-4f4e3f43c8a1";
    const internal = supervisor as unknown as {
      abandonTerminalRead(id: string): void;
      acceptChildMessage(message: unknown): void;
    };
    internal.abandonTerminalRead(readRequestId);
    internal.acceptChildMessage({
      v: 1,
      type: "response",
      request_id: readRequestId,
      generation: 17,
      op: "terminal.read",
      ok: true,
      payload: { data_b64: "", ended: false },
    });
    expect(supervisor.failure).toBeUndefined();
  });
});

describe("worker environment", () => {
  it("propagates TMPDIR so the worker can use an operator-owned scratch directory", async () => {
    const previous = process.env.TMPDIR;
    const marker = "/tmp/bocal-worker-env-test";
    process.env.TMPDIR = marker;
    const supervisor = createSupervisor("env-worker.mjs");
    try {
      const guest = await supervisor.start(96);
      expect(guest.image_id).toBe(marker);
    } finally {
      process.env.TMPDIR = previous;
    }
  });
});

describe("Unkernel child process supervision", () => {
  it("identifies root so no sandbox worker can be launched with host privileges", () => {
    expect(isRootWorkerUser(0)).toBe(true);
    expect(isRootWorkerUser(1000)).toBe(false);
    expect(isRootWorkerUser(undefined)).toBe(false);
  });

  it("refuses to spawn a worker when the effective host UID is root", async () => {
    const effectiveUid = vi.spyOn(process, "geteuid").mockReturnValue(0);
    const supervisor = createSupervisor();
    try {
      await expect(supervisor.start(64)).rejects.toThrow(/as root/);
      expect(supervisor.pid).toBeUndefined();
    } finally {
      effectiveUid.mockRestore();
    }
  });

  it("rejects arbitrary worker paths and stale generation replies", async () => {
    expect(() => new WorkerSupervisor(1, { workerEntryForTests: "../../bad.mjs" })).toThrow(
      /fixed/i,
    );
    const supervisor = createSupervisor("stale-generation-worker.mjs");
    await expect(supervisor.start(96)).rejects.toThrow(/generation|stale|protocol/i);
    await expect(supervisor.exit).resolves.toMatchObject({ signal: null });
  });

  it("passes the trusted image manifest path to the worker process", async () => {
    const supervisor = new WorkerSupervisor(17, {
      workerEntryForTests: "trusted-manifest-worker.mjs",
      trustedManifestPath: "/tmp/bocal-trusted-manifest/manifest.json",
      hostResourceLimits: "disabled",
    });
    supervisors.push(supervisor);

    await expect(supervisor.start(64)).resolves.toMatchObject({
      image_id: "bocal-unkernel-aarch64-v1",
    });
    expect(supervisor.stderrTail).toContain(
      "BOCAL_TRUSTED_MANIFEST_PATH:/tmp/bocal-trusted-manifest/manifest.json",
    );
  });

  it("cancels an aborted boot, confirms exit and allows repeat destroy", async () => {
    const supervisor = createSupervisor("slow-worker.mjs", 500);
    const controller = new AbortController();
    const start = supervisor.start(96, controller.signal);
    setTimeout(() => controller.abort(), 30);

    await expect(start).rejects.toMatchObject({ name: "AbortError" });
    await expect(supervisor.exit).resolves.toMatchObject({ signal: null });
    await expect(supervisor.destroy()).resolves.toBe("runtime_stopped");
    await expect(supervisor.destroy()).resolves.toBe("runtime_stopped");
  });

  it("escalates a stuck worker and waits for the child close event", async () => {
    const supervisor = createSupervisor("stuck-worker.mjs");
    await supervisor.start(64);
    await expect(supervisor.destroy()).resolves.toBe("runtime_stopped");
    await expect(supervisor.exit).resolves.toMatchObject({ signal: "SIGKILL" });
  });

  it("routes bounded terminal operations through the worker IPC", async () => {
    const supervisor = createSupervisor("terminal-worker.mjs");
    await supervisor.start(64);
    const opened = await supervisor.openTerminal("bash");
    expect(opened).toMatchObject({ shell: "bash", cols: 80, rows: 24 });

    const first = await supervisor.readTerminal(opened.terminal_id);
    expect(Buffer.from(first.data).toString("utf8")).toBe("hello");
    expect(first.ended).toBe(false);
    const second = await supervisor.readTerminal(opened.terminal_id);
    expect(second.data.byteLength).toBe(0);
    expect(second.ended).toMatchObject({ type: "exit", code: 0 });

    await supervisor.writeTerminal(opened.terminal_id, Uint8Array.from("id -u\n"));
    await supervisor.resizeTerminal(opened.terminal_id, 100, 30);
    await expect(
      supervisor.writeTerminal(opened.terminal_id, new Uint8Array(4_097)),
    ).rejects.toThrow(/4096|exceeds/i);
    await expect(supervisor.openTerminal("/bin/bash" as "bash")).rejects.toThrow(/allowlisted/i);
    await expect(supervisor.closeTerminal(opened.terminal_id)).resolves.toBeUndefined();
  });
});
