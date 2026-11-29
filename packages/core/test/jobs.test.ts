import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { JobManager } from "../src/index.js";
import { deferred, flushPromises } from "./helpers.js";
import { makeReadySandbox } from "./service-fixtures.js";

function runtimeResult(
  jobId: string,
  stdout = Buffer.alloc(0),
  stderr = Buffer.alloc(0),
  exitCode: number | null = 0,
) {
  return {
    job_id: jobId,
    exit_code: exitCode,
    signal: null,
    duration_ms: 1,
    stdout_b64: stdout.toString("base64"),
    stderr_b64: stderr.toString("base64"),
    stdout_bytes: stdout.byteLength,
    stderr_bytes: stderr.byteLength,
    stdout_truncated: false,
    stderr_truncated: false,
    termination: "normal" as const,
  };
}

describe("bounded guest jobs", () => {
  it("rejects execution limits and operator environment overrides before runtime calls", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    let execCalls = 0;
    runtime.instance.exec = async (input) => {
      execCalls += 1;
      return runtimeResult(input.job_id);
    };
    const jobs = new JobManager({ sandboxes: manager, clock });

    await expect(
      jobs.start("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        command: "true",
        timeout_ms: sandbox.limits.max_exec_ms + 1,
      }),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    for (const name of ["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH"]) {
      await expect(
        jobs.start("owner-a", {
          sandbox_id: sandbox.sandbox_id,
          command: "true",
          env: { [name]: "/tmp/agent-controlled" },
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(execCalls).toBe(0);
    expect((await manager.status("owner-a", sandbox.sandbox_id)).active_job_id).toBeNull();
  });

  it("rejects jobs while an operator terminal is attached", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.exec = async (input) => runtimeResult(input.job_id);
    const jobs = new JobManager({ sandboxes: manager, clock });
    const lease = await manager.openTerminal(
      "owner-a",
      sandbox.sandbox_id,
      { shell: "bash" },
      new AbortController().signal,
    );
    await expect(
      jobs.start("owner-a", { sandbox_id: sandbox.sandbox_id, command: "true" }),
    ).rejects.toMatchObject({ code: "BUSY" });
    await lease.release();
    await expect(
      jobs.start("owner-a", { sandbox_id: sandbox.sandbox_id, command: "true" }),
    ).resolves.toMatchObject({ job_id: expect.any(String) });
  });

  it("allows one active job and reports a nonzero shell exit as succeeded", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof runtimeResult>>();
    runtime.instance.exec = async () => gate.promise;
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "exit 7",
    });

    expect(started.state).toBe("running");
    expect((await manager.status("owner-a", sandbox.sandbox_id)).active_job_id).toBe(
      started.job_id,
    );
    await expect(
      jobs.start("owner-a", { sandbox_id: sandbox.sandbox_id, command: "true" }),
    ).rejects.toMatchObject({ code: "BUSY" });
    gate.resolve(runtimeResult(started.job_id, Buffer.from("hello"), Buffer.from("error"), 7));
    await flushPromises();

    const status = await jobs.status("owner-a", sandbox.sandbox_id, started.job_id);
    expect(status.state).toBe("succeeded");
    expect(status.result?.exit_code).toBe(7);
    expect(status.error).toBeNull();
  });

  it("bounds stdout and stderr independently while retaining observed byte counts", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.exec = async (input) =>
      runtimeResult(input.job_id, Buffer.alloc(70_000, 0xff), Buffer.alloc(66_000, 0xfe));
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "binary-output",
    });
    await flushPromises();
    const result = (await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).result;

    expect(Buffer.from(result?.stdout_b64, "base64").byteLength).toBe(65_536);
    expect(Buffer.from(result?.stderr_b64, "base64").byteLength).toBe(65_536);
    expect(result).toMatchObject({
      stdout_bytes: 70_000,
      stderr_bytes: 66_000,
      stdout_truncated: true,
      stderr_truncated: true,
    });
  });

  it("fails safely if a runtime reports an impossible stream byte count", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.exec = async (input) => ({
      ...runtimeResult(input.job_id, Buffer.from("hello")),
      stdout_bytes: 1,
    });
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "produce-output",
    });
    await flushPromises();

    expect(await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).toMatchObject({
      state: "failed",
      error: { code: "INTERNAL" },
      result: null,
    });
  });

  it("rejects an execution result correlated to a different job ID", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.exec = async (input) => ({
      ...runtimeResult(input.job_id),
      job_id: "d4722101-07a8-4de9-8b44-e456dceee293",
    });
    runtime.instance.cancel = async () => "process_group_stopped";
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "correlation-check",
    });
    await flushPromises();

    expect(await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).toMatchObject({
      state: "failed",
      result: null,
      error: { code: "INTERNAL" },
    });
  });

  it("bounds retained result bytes as well as retained job count", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.exec = async (input) => runtimeResult(input.job_id, Buffer.from("123456"));
    let nextId = 0;
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`,
      maxRetainedResultBytesPerSandbox: 8,
    });
    const first = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "first",
    });
    await flushPromises();
    const second = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "second",
    });
    await flushPromises();

    await expect(jobs.status("owner-a", sandbox.sandbox_id, first.job_id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect((await jobs.status("owner-a", sandbox.sandbox_id, second.job_id)).state).toBe(
      "succeeded",
    );
  });
});
