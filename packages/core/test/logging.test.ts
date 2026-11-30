import { describe, expect, it } from "vitest";
import { StructuredLogger } from "../src/index.js";
import { ManualClock } from "./helpers.js";

describe("allowlisted structured logging", () => {
  it("drops command, environment, token, output, and file contents", () => {
    const entries: unknown[] = [];
    const logger = new StructuredLogger({
      clock: new ManualClock(),
      sink: (entry) => entries.push(entry),
    });
    logger.log("job.completed", {
      sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      job_id: "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
      state: "succeeded",
      duration_ms: 5,
      command: "secret-command",
      env: { TOKEN: "secret-token" },
      stdout: "secret-output",
      file_bytes: "secret-file",
    });

    expect(entries).toEqual([
      {
        timestamp: "2026-11-27T10:00:00.000Z",
        event: "job.completed",
        sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        job_id: "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
        state: "succeeded",
        duration_ms: 5,
      },
    ]);
    expect(JSON.stringify(entries)).not.toContain("secret-");
  });

  it("records bounded host isolation and resource limit events", () => {
    const entries: unknown[] = [];
    const logger = new StructuredLogger({
      clock: new ManualClock(),
      sink: (entry) => entries.push(entry),
    });
    logger.log("host.isolation", { mode: "required", status: "active" });
    logger.log("worker.resource_limit", {
      reason: "cgroup-limit",
      scope: "bocal-unkernel-worker-1.scope",
      command: "secret",
    });

    expect(entries).toEqual([
      {
        timestamp: "2026-11-27T10:00:00.000Z",
        event: "host.isolation",
        mode: "required",
        status: "active",
      },
      {
        timestamp: "2026-11-27T10:00:00.000Z",
        event: "worker.resource_limit",
        reason: "cgroup-limit",
        scope: "bocal-unkernel-worker-1.scope",
      },
    ]);
  });

  it("rejects unknown event names and ignores unsupported fields", () => {
    const entries: unknown[] = [];
    const logger = new StructuredLogger({
      clock: new ManualClock(),
      sink: (entry) => entries.push(entry),
    });
    expect(() => logger.log("untrusted.event" as never, { sandbox_id: "x" })).toThrow();
    logger.log("file.read", { sandbox_id: "id", path: "/workspace/private", bytes: 3 });
    expect(entries).toEqual([
      { timestamp: "2026-11-27T10:00:00.000Z", event: "file.read", bytes: 3 },
    ]);
  });
});
