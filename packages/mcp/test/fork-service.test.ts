import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CoreError,
  FileService,
  IdempotencyStore,
  JobManager,
  PolicyEngine,
  SandboxManager,
  StructuredLogger,
  SystemClock,
} from "@bocal/core";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { afterEach, describe, expect, it } from "vitest";
import { createFileMutationService } from "../src/file-mutations.js";
import { createForkService } from "../src/fork-service.js";
import { createRepoService } from "../src/repo-service.js";
import { createSnapshotService } from "../src/snapshot-service.js";

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function directory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  scratch.push(path);
  return path;
}

const OWNER = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
const JOB = "8bf622f0-a9c1-4b38-81b0-9b5c124a43cb";

interface Harness {
  jobs: JobManager;
  sandboxes: SandboxManager;
  files: FileService;
  mutations: ReturnType<typeof createFileMutationService>;
  snapshots: ReturnType<typeof createSnapshotService>;
  repo: ReturnType<typeof createRepoService>;
  fork: ReturnType<typeof createForkService>;
  hostRepo: string;
}

async function harness(
  repoFiles: Record<string, string | Buffer> = {},
  overrides: {
    snapshots?: Parameters<typeof createSnapshotService>;
    maxMemoryMiB?: number;
    enabled?: boolean;
    slowExec?: boolean;
  } = {},
): Promise<Harness> {
  const hostRepo = await directory("bocal-m3-host-");
  for (const [relative, content] of Object.entries(repoFiles)) {
    const target = join(hostRepo, relative);
    await (await import("node:fs/promises")).mkdir(target.slice(0, target.lastIndexOf("/")), {
      recursive: true,
    });
    await (await import("node:fs/promises")).writeFile(target, content);
  }
  const clock = new SystemClock();
  const idempotencyStore = new IdempotencyStore({ clock, maxEntries: 4096 });
  const logger = new StructuredLogger({ clock, sink: () => undefined });
  const sandboxes = new SandboxManager({
    adapter: new MockRuntimeAdapter(
      overrides.slowExec
        ? {
            exec: async (input) => {
              await new Promise((resolve) => setTimeout(resolve, 250));
              return {
                job_id: input.job_id,
                exit_code: 0,
                signal: null,
                duration_ms: 250,
                stdout_b64: "",
                stderr_b64: "",
                stdout_bytes: 0,
                stderr_bytes: 0,
                stdout_truncated: false,
                stderr_truncated: false,
                termination: "normal" as const,
              };
            },
          }
        : {},
    ),
    policy: new PolicyEngine({
      defaultRuntime: "mock",
      defaultImage: "bocal-unkernel-aarch64-v1",
      allowedRuntimes: ["mock"],
      allowedImages: ["bocal-unkernel-aarch64-v1"],
      allowedCapabilities: ["shell.exec", "fs.read", "fs.write", "fs.list"],
      maxSandboxes: 8,
      maxMemoryMiB: overrides.maxMemoryMiB ?? 256,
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
  const snapshots = createSnapshotService(files, mutations, overrides.enabled ?? true);
  const repo = createRepoService({
    files,
    mutations,
    sandboxes,
    idempotencyStore,
    clock,
    logger,
    sources: [{ name: "demo", path: hostRepo }],
    allowApply: true,
    maxFiles: 4000,
    maxBytes: 33_554_432,
    diffMaxBytes: 262_144,
    applyMaxBytes: 8_388_608,
  });
  const fork = createForkService({
    snapshots,
    sandboxes,
    repo,
    idempotencyStore,
    clock,
    logger,
  });
  return { jobs, sandboxes, files, mutations, snapshots, repo, fork, hostRepo };
}

async function readySandbox(h: Harness, memory?: number): Promise<string> {
  const created = await h.sandboxes.create(OWNER, memory ? { memory_mib: memory } : {});
  const sandboxId = created.sandbox_id;
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const status = await h.sandboxes.status(OWNER, sandboxId);
    if (status.sandbox.state === "ready") return sandboxId;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("sandbox never became ready");
}

async function seed(h: Harness, files: Record<string, string>) {
  const sandboxId = await readySandbox(h);
  for (const [path, content] of Object.entries(files)) {
    await h.files.write(OWNER, {
      sandbox_id: sandboxId,
      path,
      data_b64: Buffer.from(content, "utf8").toString("base64"),
      overwrite: true,
    });
  }
  return sandboxId;
}

describe("fork service", () => {
  it("forks a populated parent into a ready identical child", async () => {
    const h = await harness();
    const parentId = await seed(h, {
      "/workspace/notes.md": "old\n",
      "/workspace/src/a.txt": "a\n",
    });
    const output = await h.fork.fork(OWNER, { sandbox_id: parentId });
    expect(output.sandbox.forked_from).toBe(parentId);
    expect(output.sandbox.state).toBe("ready");
    const read = await h.files.read(OWNER, {
      sandbox_id: output.sandbox.sandbox_id,
      path: "/workspace/notes.md",
    });
    expect(Buffer.from(read.data_b64, "base64").toString("utf8")).toBe("old\n");
    // the parent is untouched
    const parentStatus = await h.sandboxes.status(OWNER, parentId);
    expect(parentStatus.sandbox.state).toBe("ready");
  });

  it("refuses fork while a job is active and over memory quota", async () => {
    const h = await harness({}, { maxMemoryMiB: 256, slowExec: true });
    const parentId = await seed(h, { "/workspace/x.txt": "x\n" });
    await h.jobs.start(OWNER, {
      sandbox_id: parentId,
      command: "sleep 30",
      timeout_ms: 5_000,
    });
    await expect(h.fork.fork(OWNER, { sandbox_id: parentId })).rejects.toMatchObject({
      code: "BUSY",
    });
    const list = await h.sandboxes.list(OWNER);
    expect(list.filter((entry) => entry.state !== "destroyed")).toHaveLength(1);

    // 2b: memory exhausted before any boot
    const h2 = await harness({}, { maxMemoryMiB: 256 });
    const first = await readySandbox(h2, 128);
    const second = await readySandbox(h2, 128);
    void first;
    await expect(h2.fork.fork(OWNER, { sandbox_id: second })).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    const list2 = await h2.sandboxes.list(OWNER);
    expect(list2).toHaveLength(2);
  });

  it("destroys the child when the restore fails", async () => {
    const h = await harness();
    const parentId = await seed(h, { "/workspace/notes.md": "old\n" });
    const failing = {
      create: h.snapshots.create.bind(h.snapshots),
      restore: async () => {
        throw new CoreError("INTERNAL", "injected restore failure");
      },
    };
    const clock = new SystemClock();
    const idempotencyStore = new IdempotencyStore({ clock, maxEntries: 64 });
    const fork = createForkService({
      snapshots: failing as never,
      sandboxes: h.sandboxes,
      repo: h.repo,
      idempotencyStore,
      clock,
      logger: new StructuredLogger({ clock, sink: () => undefined }),
    });
    await expect(fork.fork(OWNER, { sandbox_id: parentId })).rejects.toMatchObject({
      code: "INTERNAL",
    });
    const list = await h.sandboxes.list(OWNER);
    expect(list.filter((entry) => entry.state !== "destroyed")).toHaveLength(1);
  });

  it("inherits the repository index through the fork", async () => {
    const h = await harness({ "a.txt": "a\n" });
    const parentId = await readySandbox(h);
    await h.repo.open(OWNER, { sandbox_id: parentId, source: "demo" });
    await h.files.write(OWNER, {
      sandbox_id: parentId,
      path: "/workspace/notes.md",
      data_b64: Buffer.from("changed\n", "utf8").toString("base64"),
    });
    const forked = await h.fork.fork(OWNER, { sandbox_id: parentId });
    const diff = await h.repo.diff(OWNER, { sandbox_id: forked.sandbox.sandbox_id });
    expect(diff.changes.map((change) => [change.path, change.kind])).toEqual([
      ["/workspace/notes.md", "added"],
    ]);

    // The tool-level snapshot_restore handler forgets the index (covered by
    // tools.test.ts); a direct service call does not, so the inherited diff
    // keeps working at this layer.
    const snapshot = await h.snapshots.create(OWNER, parentId);
    await h.snapshots.restore(OWNER, snapshot.snapshot_id, forked.sandbox.sandbox_id);
    const stillInherited = await h.repo.diff(OWNER, { sandbox_id: forked.sandbox.sandbox_id });
    expect(stillInherited.changes.map((change) => change.path)).toEqual(["/workspace/notes.md"]);
  });

  it("is idempotent on retry with the same request_id", async () => {
    const h = await harness();
    const parentId = await seed(h, { "/workspace/notes.md": "old\n" });
    const requestId = "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b";
    const first = await h.fork.fork(OWNER, { sandbox_id: parentId, request_id: requestId });
    const second = await h.fork.fork(OWNER, { sandbox_id: parentId, request_id: requestId });
    expect(second.sandbox.sandbox_id).toBe(first.sandbox.sandbox_id);
  });
});

describe("fork hardening", () => {
  it("survives more forks than the snapshot capacity", async () => {
    const h = await harness();
    const parentId = await seed(h, { "/workspace/notes.md": "old\n" });
    for (let index = 0; index < 33; index += 1) {
      const output = await h.fork.fork(OWNER, { sandbox_id: parentId });
      expect(output.sandbox.forked_from).toBe(parentId);
      await h.sandboxes.destroy(OWNER, output.sandbox.sandbox_id);
    }
  });

  it("evicts snapshots of destroyed sandboxes", async () => {
    const h = await harness();
    // Each iteration: create a small sandbox, snapshot it, destroy it. The
    // prune at create time must evict the dead sandbox's snapshot so the
    // 32-snapshot capacity never exhausts.
    for (let index = 0; index < 33; index += 1) {
      const created = await h.sandboxes.create(OWNER, { memory_mib: 8 });
      const sandboxId = created.sandbox_id;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const status = await h.sandboxes.status(OWNER, sandboxId);
        if (status.sandbox.state === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      await h.files.write(OWNER, {
        sandbox_id: sandboxId,
        path: "/workspace/a.txt",
        data_b64: Buffer.from(`a${index}\n`, "utf8").toString("base64"),
      });
      await h.snapshots.create(OWNER, sandboxId);
      await h.sandboxes.destroy(OWNER, sandboxId);
    }
  });
});
