import {
  FileService,
  IdempotencyStore,
  JobManager,
  PolicyEngine,
  SandboxManager,
  StructuredLogger,
  SystemClock,
} from "@bocal/core";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { describe, expect, it } from "vitest";
import { createFileMutationService } from "../src/file-mutations.js";
import { createSnapshotService } from "../src/snapshot-service.js";

const OWNER = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
const MAX_SNAPSHOTS = 32;

async function harness() {
  const clock = new SystemClock();
  const idempotencyStore = new IdempotencyStore({ clock, maxEntries: 64 });
  const logger = new StructuredLogger({ clock, sink: () => undefined });
  const sandboxes = new SandboxManager({
    adapter: new MockRuntimeAdapter(),
    policy: new PolicyEngine({
      defaultRuntime: "mock",
      defaultImage: "bocal-unkernel-aarch64-v1",
      allowedRuntimes: ["mock"],
      allowedImages: ["bocal-unkernel-aarch64-v1"],
      allowedCapabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list"],
      maxSandboxes: 2,
      maxMemoryMiB: 256,
      maxTtlMs: 3_600_000,
    }),
    clock,
    idempotencyStore,
    logger,
  });
  const jobs = new JobManager({
    sandboxes,
    clock,
    idempotencyStore,
    logger,
    maxJobsPerSandbox: 64,
    allowGuestRoot: false,
  });
  const files = new FileService({ sandboxes, clock, idempotencyStore, logger });
  const mutations = createFileMutationService(jobs, sandboxes);
  const snapshots = createSnapshotService(files, mutations, true, sandboxes);
  const created = await sandboxes.create(OWNER, {});
  const sandboxId = created.sandbox_id;
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const status = await sandboxes.status(OWNER, sandboxId);
    if (status.sandbox.state === "ready") break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await files.write(OWNER, {
    sandbox_id: sandboxId,
    path: "/workspace/note.txt",
    data_b64: Buffer.from("content\n", "utf8").toString("base64"),
  });
  return { files, mutations, snapshots, sandboxId };
}

describe("snapshot service eviction (A2)", () => {
  it("evicts the least recently used snapshot, not the oldest created", async () => {
    const h = await harness();
    const ids: string[] = [];
    for (let index = 0; index < MAX_SNAPSHOTS; index += 1) {
      const created = await h.snapshots.create(OWNER, h.sandboxId);
      ids.push(created.snapshot_id);
    }

    // Touch the oldest snapshot: a restore marks it recently used.
    await h.snapshots.restore(OWNER, ids[0] as string, h.sandboxId);

    // One more create exceeds the capacity and evicts the LRU entry.
    await h.snapshots.create(OWNER, h.sandboxId);

    // The touched snapshot survives; the next-oldest untouched one was evicted.
    await expect(h.snapshots.restore(OWNER, ids[0] as string, h.sandboxId)).resolves.toMatchObject({
      file_count: 1,
    });
    await expect(h.snapshots.restore(OWNER, ids[1] as string, h.sandboxId)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses restore of an unknown snapshot and of another owner's snapshot", async () => {
    const h = await harness();
    const created = await h.snapshots.create(OWNER, h.sandboxId);
    await expect(
      h.snapshots.restore(OWNER, `${"0".repeat(8)}-0000-4000-8000-000000000000`, h.sandboxId),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      h.snapshots.restore("8bf622f0-a9c1-4b38-81b0-9b5c124a43cb", created.snapshot_id, h.sandboxId),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
