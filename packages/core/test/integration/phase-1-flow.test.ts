import { describe, expect, it } from "vitest";
import { MockRuntimeAdapter } from "../../../runtime-mock/src/mock-adapter.js";
import {
  FileService,
  IdempotencyStore,
  JobManager,
  SandboxManager,
  StructuredLogger,
} from "../../src/index.js";
import { ManualClock } from "../helpers.js";
import { makePolicy } from "../test-utils.js";

const SANDBOX_ID = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";

async function waitForReady(manager: SandboxManager) {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const status = await manager.status("integration-owner", SANDBOX_ID);
    if (status.sandbox.state === "ready") return status.sandbox;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Deterministic mock sandbox did not become ready.");
}

describe("phase 1 deterministic integration", () => {
  it("runs the core lifecycle, file, job, log, and cleanup contracts through the test mock", async () => {
    const clock = new ManualClock();
    const adapter = new MockRuntimeAdapter();
    const events: string[] = [];
    const logger = new StructuredLogger({
      clock,
      sink: ({ event }) => events.push(event),
    });
    const idempotencyStore = new IdempotencyStore({ clock, maxEntries: 32 });
    const sandboxes = new SandboxManager({
      adapter,
      policy: makePolicy(),
      clock,
      idFactory: () => SANDBOX_ID,
      idempotencyStore,
      logger,
    });
    const created = await sandboxes.create("integration-owner", {});
    expect(created.state).toBe("creating");
    const sandbox = await waitForReady(sandboxes);

    const files = new FileService({ sandboxes, clock, idempotencyStore, logger });
    const written = await files.write("integration-owner", {
      sandbox_id: sandbox.sandbox_id,
      path: "/workspace/phase-1.txt",
      data_b64: "cGhhc2UgMQ==",
    });
    expect(written.size_bytes).toBe(7);
    await expect(
      files.read("integration-owner", {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/phase-1.txt",
      }),
    ).resolves.toMatchObject({ data_b64: "cGhhc2UgMQ==", size_bytes: 7 });

    const jobs = new JobManager({ sandboxes, clock, logger });
    const started = await jobs.start("integration-owner", {
      sandbox_id: sandbox.sandbox_id,
      command: "this string is passed to the deterministic test mock; it is not executed",
    });
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const status = await jobs.status("integration-owner", sandbox.sandbox_id, started.job_id);
      if (status.state === "succeeded") {
        expect(status.result).toMatchObject({
          exit_code: 0,
          stdout_bytes: 0,
          stderr_bytes: 0,
          termination: "normal",
        });
        break;
      }
      if (attempt === 24) throw new Error("Deterministic test job did not finish.");
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    await expect(sandboxes.destroy("integration-owner", sandbox.sandbox_id)).resolves.toMatchObject(
      { state: "destroyed" },
    );
    expect(sandboxes.policy.reservationCount).toBe(0);
    expect(events).toEqual(
      expect.arrayContaining([
        "sandbox.created",
        "file.written",
        "file.read",
        "job.started",
        "job.completed",
        "sandbox.destroyed",
      ]),
    );
    expect(idempotencyStore.cachedBytes).toBe(0);
  });
});
