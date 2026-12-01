import { describe, expect, it } from "vitest";
import { JobManager } from "../src/index.js";
import { deferred, flushPromises } from "./helpers.js";
import { makeReadySandbox } from "./service-fixtures.js";

const resultFor = (jobId: string) => ({
  job_id: jobId,
  exit_code: 0,
  signal: null,
  duration_ms: 1,
  stdout_b64: "",
  stderr_b64: "",
  stdout_bytes: 0,
  stderr_bytes: 0,
  stdout_truncated: false,
  stderr_truncated: false,
  termination: "normal" as const,
});

const cancelledResultFor = (jobId: string) => ({
  ...resultFor(jobId),
  termination: "cancelled" as const,
});

describe("job terminal-state races", () => {
  it("does not let a late exec result overwrite confirmed cancellation", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    runtime.instance.cancel = async () => "process_group_stopped";
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
    });

    expect(
      (await jobs.cancel("owner-a", { sandbox_id: sandbox.sandbox_id, job_id: started.job_id }))
        .state,
    ).toBe("cancelled");
    gate.resolve(resultFor(started.job_id));
    await flushPromises();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "cancelled",
    );
  });

  it("keeps an unconfirmed cancellation running and retries it explicitly", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    let stopEvidence: "process_group_stopped" | "unconfirmed" = "unconfirmed";
    runtime.instance.cancel = async () => stopEvidence;
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
    });

    expect(
      await jobs.cancel("owner-a", { sandbox_id: sandbox.sandbox_id, job_id: started.job_id }),
    ).toMatchObject({ state: "running", cancel_requested: true });
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "running",
    );
    stopEvidence = "process_group_stopped";
    expect(
      (await jobs.cancel("owner-a", { sandbox_id: sandbox.sandbox_id, job_id: started.job_id }))
        .state,
    ).toBe("cancelled");
  });

  it("keeps an explicitly cancelled job cancelled when exec resolves normally", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    runtime.instance.cancel = async () => "unconfirmed";
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
    });

    expect(
      await jobs.cancel("owner-a", { sandbox_id: sandbox.sandbox_id, job_id: started.job_id }),
    ).toMatchObject({ state: "running", cancel_requested: true });
    gate.resolve(resultFor(started.job_id));
    await flushPromises();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "cancelled",
    );
  });

  it("keeps cancellation as the terminal cause when confirmation arrives after the deadline", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<"process_group_stopped">();
    runtime.instance.exec = async () => deferred<ReturnType<typeof resultFor>>().promise;
    runtime.instance.cancel = async () => gate.promise;
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
      timeout_ms: 1000,
    });

    const cancelling = jobs.cancel("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      job_id: started.job_id,
    });
    clock.advance(1000);
    gate.resolve("process_group_stopped");
    await cancelling;
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "cancelled",
    );
  });

  it("marks a timeout only after confirmed stop and retains a running job when stop is uncertain", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    let stopEvidence: "process_group_stopped" | "unconfirmed" = "unconfirmed";
    runtime.instance.cancel = async () => stopEvidence;
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
      timeout_ms: 1000,
    });

    clock.advance(1000);
    await flushPromises();
    expect(await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).toMatchObject({
      state: "running",
    });
    stopEvidence = "process_group_stopped";
    await jobs.sweepTimeouts();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "timed_out",
    );
    gate.resolve(resultFor(started.job_id));
    await flushPromises();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "timed_out",
    );
  });

  it("marks a job timed out when its exec result arrives after an unconfirmed timeout", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    runtime.instance.cancel = async () => "unconfirmed";
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
      timeout_ms: 1000,
    });

    clock.advance(1000);
    await flushPromises();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "running",
    );
    gate.resolve(resultFor(started.job_id));
    await flushPromises();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "timed_out",
    );
  });

  it("uses the monotonic deadline when an exec result beats a delayed timer callback", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    clock.schedule = () => () => {};
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
      timeout_ms: 1000,
    });

    clock.advance(1000);
    gate.resolve(resultFor(started.job_id));
    await flushPromises();

    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "timed_out",
    );
  });

  it("keeps timeout as the cause when the runtime reports cancellation after expiry", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof cancelledResultFor>>();
    runtime.instance.exec = async () => gate.promise;
    let stopCalls = 0;
    runtime.instance.cancel = async () => {
      stopCalls += 1;
      return stopCalls === 1 ? "unconfirmed" : "process_group_stopped";
    };
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
      timeout_ms: 1000,
    });

    clock.advance(1000);
    await flushPromises();
    gate.resolve(cancelledResultFor(started.job_id));
    await flushPromises();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "timed_out",
    );
  });

  it("keeps timeout when expiry occurs while cancellation stop confirmation is pending", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.exec = async ({ job_id }) => cancelledResultFor(job_id);
    const firstStop = deferred<"process_group_stopped">();
    let stopCalls = 0;
    runtime.instance.cancel = async () => {
      stopCalls += 1;
      return stopCalls === 1 ? firstStop.promise : "unconfirmed";
    };
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
      timeout_ms: 1000,
    });

    await flushPromises();
    clock.advance(1000);
    await flushPromises();
    firstStop.resolve("process_group_stopped");
    await flushPromises();

    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "timed_out",
    );
  });

  it("keeps a timeout as the terminal cause when a later cancel confirms the stop", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    let stopCalls = 0;
    runtime.instance.cancel = async () => {
      stopCalls += 1;
      return stopCalls === 1 ? "unconfirmed" : "process_group_stopped";
    };
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
      timeout_ms: 1000,
    });

    clock.advance(1000);
    await Promise.resolve();
    await jobs.cancel("owner-a", { sandbox_id: sandbox.sandbox_id, job_id: started.job_id });
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "timed_out",
    );
  });

  it("does not report a destroyed job as cancelled until the VM stop is confirmed", async () => {
    const { runtime, clock, manager, sandbox, policy } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    let stopCalls = 0;
    runtime.instance.destroy = async () => {
      stopCalls += 1;
      return stopCalls === 1 ? "unconfirmed" : "runtime_stopped";
    };
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
    });

    expect((await manager.destroy("owner-a", sandbox.sandbox_id)).state).toBe("stopping");
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "running",
    );
    expect(policy.reservationCount).toBe(1);
    expect((await manager.destroy("owner-a", sandbox.sandbox_id)).state).toBe("destroyed");
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "cancelled",
    );
    expect(policy.reservationCount).toBe(0);
  });

  it("accepts job stop evidence received after destroy has advanced the generation", async () => {
    const { runtime, clock, manager, sandbox, policy } = await makeReadySandbox();
    const gate = deferred<ReturnType<typeof resultFor>>();
    runtime.instance.exec = async () => gate.promise;
    runtime.instance.destroy = async () => "unconfirmed";
    runtime.instance.cancel = async () => "runtime_stopped";
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
    });

    expect((await manager.destroy("owner-a", sandbox.sandbox_id)).state).toBe("stopping");
    expect(policy.reservationCount).toBe(1);
    await expect(
      jobs.cancel("owner-a", { sandbox_id: sandbox.sandbox_id, job_id: started.job_id }),
    ).resolves.toMatchObject({ state: "cancelled" });
    expect((await manager.status("owner-a", sandbox.sandbox_id)).sandbox.state).toBe("destroyed");
    expect(policy.reservationCount).toBe(0);
  });

  it("returns the confirmed destroyed state when a job stop wins a destroy race", async () => {
    const { runtime, clock, manager, sandbox, policy } = await makeReadySandbox();
    const execGate = deferred<ReturnType<typeof resultFor>>();
    const destroyGate = deferred<"unconfirmed" | "runtime_stopped">();
    runtime.instance.exec = async () => execGate.promise;
    runtime.instance.cancel = async () => "runtime_stopped";
    let destroyStarted = false;
    runtime.instance.destroy = async () => {
      destroyStarted = true;
      return destroyGate.promise;
    };
    const jobs = new JobManager({ sandboxes: manager, clock });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "sleep",
    });

    const destroyPromise = manager.destroy("owner-a", sandbox.sandbox_id);
    expect(destroyStarted).toBe(true);
    await jobs.cancel("owner-a", { sandbox_id: sandbox.sandbox_id, job_id: started.job_id });
    destroyGate.resolve("unconfirmed");

    await expect(destroyPromise).resolves.toMatchObject({ state: "destroyed" });
    expect((await manager.status("owner-a", sandbox.sandbox_id)).sandbox.state).toBe("destroyed");
    expect(policy.reservationCount).toBe(0);
  });

  it("reports runtime failure only after the process or VM stop is confirmed", async () => {
    const { runtime, clock, manager, sandbox, policy } = await makeReadySandbox();
    runtime.instance.exec = async () => {
      throw new Error("private host path /srv/secret");
    };
    runtime.instance.cancel = async () => "unconfirmed";
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
    });
    const started = await jobs.start("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      command: "true",
    });
    await flushPromises();
    expect((await jobs.status("owner-a", sandbox.sandbox_id, started.job_id)).state).toBe(
      "running",
    );
    expect(policy.reservationCount).toBe(1);

    await manager.destroy("owner-a", sandbox.sandbox_id);
    const status = await jobs.status("owner-a", sandbox.sandbox_id, started.job_id);
    expect(status).toMatchObject({ state: "failed", error: { code: "RUNTIME_LOST" } });
    expect(status.error?.message).not.toContain("/srv/secret");
    expect(policy.reservationCount).toBe(0);
  });

  it("evicts old terminal jobs at the per-sandbox retention bound", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.exec = async (input) => resultFor(input.job_id);
    let nextId = 0;
    const jobs = new JobManager({
      sandboxes: manager,
      clock,
      idFactory: () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`,
    });
    let oldest = "";
    for (let index = 0; index < 130; index += 1) {
      const started = await jobs.start("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        command: "true",
      });
      if (index === 0) oldest = started.job_id;
      await flushPromises();
    }

    await expect(jobs.status("owner-a", sandbox.sandbox_id, oldest)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
