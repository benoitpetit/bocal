import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { afterEach, describe, expect, it } from "vitest";
import { createFileRecoveryStore, RecoveryFileSchema } from "../src/recovery.js";
import { createBocalServices } from "../src/services.js";

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function directory() {
  const path = await mkdtemp(join(tmpdir(), "bocal-mcp-recovery-"));
  scratch.push(path);
  return path;
}

const sandbox = {
  sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
  runtime: "unkernel",
  image: "bocal-unkernel-aarch64-v1",
  arch: "aarch64",
  state: "creating" as const,
  capabilities: ["shell.exec"],
  created_at: "2026-11-30T00:00:00.000Z",
  expires_at: "2026-11-30T00:15:00.000Z",
  limits: {
    memory_mib: 128,
    ttl_ms: 900_000,
    max_exec_ms: 10_000,
    max_output_bytes: 65_536,
    max_file_bytes: 1_048_576,
    workspace_bytes: 33_554_432,
    max_processes: 32,
  },
};

const record = { ownerId: "8bf622f0-a9c1-4b38-81b0-9b5c124a43cb", sandbox };

describe("sandbox recovery store", () => {
  it("round-trips records in a private bounded file", async () => {
    const dir = await directory();
    const store = createFileRecoveryStore(dir);
    await expect(store.load()).resolves.toEqual([]);
    await store.save(record);

    const info = await stat(join(dir, "sandboxes.json"));
    expect(info.mode & 0o777).toBe(0o600);
    await expect(store.load()).resolves.toEqual([record]);

    await store.delete(sandbox.sandbox_id);
    await expect(store.load()).resolves.toEqual([]);
  });

  it("rejects a malformed recovery file", async () => {
    const dir = await directory();
    await writeFile(join(dir, "sandboxes.json"), "{", { mode: 0o600 });
    await expect(createFileRecoveryStore(dir).load()).rejects.toThrow(/recovery/i);
  });

  it("restores records as failed tombstones in created services", async () => {
    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => record.ownerId,
      recoveryRecords: [record],
      logLevel: "silent",
      sweepIntervalMs: 60_000,
    });
    try {
      const status = await services.sandboxes.status(record.ownerId, sandbox.sandbox_id);
      expect(status.sandbox.state).toBe("failed");
      expect(status.last_error?.code).toBe("RUNTIME_LOST");
    } finally {
      await services.shutdown();
    }
  });

  it("validates the persisted record shape", () => {
    expect(RecoveryFileSchema.safeParse({ records: [record] }).success).toBe(true);
    expect(
      RecoveryFileSchema.safeParse({
        records: [{ ...record, sandbox: { ...sandbox, state: "unknown" } }],
      }).success,
    ).toBe(false);
  });
});
