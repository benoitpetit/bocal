import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileService,
  IdempotencyStore,
  JobManager,
  PolicyEngine,
  SandboxManager,
  SystemClock,
  StructuredLogger,
} from "@bocal/core";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { afterEach, describe, expect, it } from "vitest";
import { createFileMutationService } from "../src/file-mutations.js";
import { computeRepoDigest, type RepoIndexEntry } from "../src/repo-diff.js";
import { createHash } from "node:crypto";
import { createRepoService } from "../src/repo-service.js";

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

interface Harness {
  sandboxes: SandboxManager;
  files: FileService;
  mutations: ReturnType<typeof createFileMutationService>;
  repo: ReturnType<typeof createRepoService>;
  hostRepo: string;
}

async function harness(
  repoFiles: Record<string, string | Buffer>,
  overrides: Partial<Parameters<typeof createRepoService>[0]> = {},
): Promise<Harness> {
  const hostRepo = await directory("bocal-m2-host-");
  for (const [relative, content] of Object.entries(repoFiles)) {
    const target = join(hostRepo, relative);
    await mkdir(target.slice(0, target.lastIndexOf("/")), { recursive: true });
    await writeFile(target, content);
  }
  const clock = new SystemClock();
  const idempotencyStore = new IdempotencyStore({ clock, maxEntries: 4096 });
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
    ...overrides,
  });
  return { sandboxes, files, mutations, repo, hostRepo };
}

async function freshSandbox(h: Harness): Promise<string> {
  const created = await h.sandboxes.create(OWNER, {});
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
  const sandboxId = await freshSandbox(h);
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

const ignoredFile = Buffer.alloc(16, 120);
const bigFile = Buffer.alloc(2 * 1024 * 1024, 7);

describe("repo service", () => {
  it("streams a configured repository into an empty workspace", async () => {
    const h = await harness({
      "src/a.txt": "a\n",
      "notes.md": "hello\n",
      "node_modules/x.js": ignoredFile,
      ".git/config": ignoredFile,
      "big.bin": bigFile,
    });
    const sandboxId = await freshSandbox(h);
    const output = await h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" });

    expect(output.files).toBe(2);
    expect(output.source).toBe("demo");
    const skipped = output.skipped.map((entry) => [entry.path, entry.reason]);
    expect(skipped).toEqual([
      ["/workspace/.git", "ignored"],
      ["/workspace/big.bin", "too-large"],
      ["/workspace/node_modules", "ignored"],
    ]);
    const digest = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");
    const expected: RepoIndexEntry[] = [
      { path: "/workspace/notes.md", size: 6, sha256: digest("hello\n") },
      { path: "/workspace/src/a.txt", size: 2, sha256: digest("a\n") },
    ];
    expect(output.repo_digest).toBe(computeRepoDigest(expected));
    const read = await h.files.read(OWNER, { sandbox_id: sandboxId, path: "/workspace/src/a.txt" });
    expect(Buffer.from(read.data_b64, "base64").toString("utf8")).toBe("a\n");
  });

  it("refuses an unconfigured source", async () => {
    const h = await harness({ "a.txt": "a\n" });
    const sandboxId = await freshSandbox(h);
    await expect(h.repo.open(OWNER, { sandbox_id: sandboxId, source: "other" })).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });

  it("refuses a second open and a non-empty workspace", async () => {
    const h = await harness({ "a.txt": "a\n" });
    const sandboxId = await freshSandbox(h);
    await h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" });
    await expect(h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" })).rejects.toMatchObject({
      code: "CONFLICT",
    });

    const dirty = await seed(h, { "/workspace/already.txt": "x\n" });
    await expect(h.repo.open(OWNER, { sandbox_id: dirty, source: "demo" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("diffs mutations against the open-time index", async () => {
    const h = await harness({ "src/a.txt": "a\n", "notes.md": "old line\n" });
    const sandboxId = await freshSandbox(h);
    await h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" });

    await h.files.write(OWNER, {
      sandbox_id: sandboxId,
      path: "/workspace/notes.md",
      data_b64: Buffer.from("new line\n", "utf8").toString("base64"),
      overwrite: true,
    });
    await h.files.write(OWNER, {
      sandbox_id: sandboxId,
      path: "/workspace/new.txt",
      data_b64: Buffer.from("hello world\n", "utf8").toString("base64"),
    });
    await h.mutations.delete(OWNER, { sandbox_id: sandboxId, path: "/workspace/src/a.txt" });

    const diff = await h.repo.diff(OWNER, { sandbox_id: sandboxId });
    const kinds = diff.changes.map((change) => [change.path, change.kind]);
    expect(kinds).toEqual([
      ["/workspace/new.txt", "added"],
      ["/workspace/notes.md", "modified"],
      ["/workspace/src/a.txt", "deleted"],
    ]);
    const modified = diff.changes.find((change) => change.kind === "modified");
    const text = Buffer.from(modified?.diff_b64 ?? "", "base64").toString("utf8");
    expect(text).toContain("-old line");
    expect(text).toContain("+new line");
  });

  it("applies changes back, stops at conflicts and at ignored paths", async () => {
    // apply-back success
    const h = await harness({ "src/a.txt": "a\n", "notes.md": "old line\n" });
    const sandboxId = await freshSandbox(h);
    await h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" });
    await h.files.write(OWNER, {
      sandbox_id: sandboxId,
      path: "/workspace/notes.md",
      data_b64: Buffer.from("new line\n", "utf8").toString("base64"),
      overwrite: true,
    });
    await h.files.write(OWNER, {
      sandbox_id: sandboxId,
      path: "/workspace/new.txt",
      data_b64: Buffer.from("hello world\n", "utf8").toString("base64"),
    });
    await h.mutations.delete(OWNER, { sandbox_id: sandboxId, path: "/workspace/src/a.txt" });
    const applied = await h.repo.apply(OWNER, { sandbox_id: sandboxId });
    expect(applied.written).toBe(2);
    expect(applied.deleted).toBe(1);
    expect(await readFile(join(h.hostRepo, "notes.md"), "utf8")).toBe("new line\n");
    expect(await readFile(join(h.hostRepo, "new.txt"), "utf8")).toBe("hello world\n");
    await expect(stat(join(h.hostRepo, "src", "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    // conflict: the host file changed after open
    const h2 = await harness({ "notes.md": "open-time\n" });
    const second = await freshSandbox(h2);
    await h2.repo.open(OWNER, { sandbox_id: second, source: "demo" });
    await writeFile(join(h2.hostRepo, "notes.md"), "host changed\n");
    await h2.files.write(OWNER, {
      sandbox_id: second,
      path: "/workspace/notes.md",
      data_b64: Buffer.from("guest change\n", "utf8").toString("base64"),
      overwrite: true,
    });
    await expect(h2.repo.apply(OWNER, { sandbox_id: second })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readFile(join(h2.hostRepo, "notes.md"), "utf8")).toBe("host changed\n");

    // ignored paths never reach the host
    const h3 = await harness({ "a.txt": "a\n" });
    const third = await freshSandbox(h3);
    await h3.repo.open(OWNER, { sandbox_id: third, source: "demo" });
    await h3.files.write(OWNER, {
      sandbox_id: third,
      path: "/workspace/node_modules/new.js",
      data_b64: Buffer.from("x\n", "utf8").toString("base64"),
    });
    await expect(h3.repo.apply(OWNER, { sandbox_id: third })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("refuses traversal through host symlinks", async () => {
    const victimTarget = join(await directory("bocal-m2-victim-"), "victim.txt");
    await writeFile(victimTarget, "target\n");
    const h = await harness({ "victim.txt": "open-time\n" });
    const sandboxId = await freshSandbox(h);
    await h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" });

    // a symlink inside the repo is skipped at open time
    const h2 = await harness({});
    await symlink(victimTarget, join(h2.hostRepo, "evil"));
    const second = await freshSandbox(h2);
    const opened = await h2.repo.open(OWNER, { sandbox_id: second, source: "demo" });
    expect(opened.files).toBe(0);

    // a symlink planted where the index expects a regular file refuses apply
    await rm(join(h.hostRepo, "victim.txt"));
    await symlink(victimTarget, join(h.hostRepo, "victim.txt"));
    await h.files.write(OWNER, {
      sandbox_id: sandboxId,
      path: "/workspace/victim.txt",
      data_b64: Buffer.from("guest change\n", "utf8").toString("base64"),
      overwrite: true,
    });
    await expect(h.repo.apply(OWNER, { sandbox_id: sandboxId })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await readFile(victimTarget, "utf8")).toBe("target\n");
  });

  it("aborts an oversize repository without leaving state", async () => {
    const h = await harness(
      { "a.txt": "a\n", "big.bin": Buffer.alloc(1024 * 1024, 9) },
      { maxBytes: 100 },
    );
    const sandboxId = await freshSandbox(h);
    await expect(h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" })).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    await expect(h.repo.diff(OWNER, { sandbox_id: sandboxId })).rejects.toMatchObject({ code: "CONFLICT" });
    const listing = await h.files.list(OWNER, { sandbox_id: sandboxId, path: "/workspace" });
    expect(listing.entries).toHaveLength(0);
  });

  it("is idempotent on apply with the same request_id", async () => {
    const h = await harness({ "notes.md": "old\n" });
    const sandboxId = await freshSandbox(h);
    await h.repo.open(OWNER, { sandbox_id: sandboxId, source: "demo" });
    await h.files.write(OWNER, {
      sandbox_id: sandboxId,
      path: "/workspace/notes.md",
      data_b64: Buffer.from("new\n", "utf8").toString("base64"),
      overwrite: true,
    });
    const requestId = "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b";
    const first = await h.repo.apply(OWNER, { sandbox_id: sandboxId, request_id: requestId });
    const second = await h.repo.apply(OWNER, { sandbox_id: sandboxId, request_id: requestId });
    expect(second).toEqual(first);
    expect(await readFile(join(h.hostRepo, "notes.md"), "utf8")).toBe("new\n");
  });
});
