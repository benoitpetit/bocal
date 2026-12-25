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

const OWNER = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";

async function harness() {
  const clock = new SystemClock();
  const idempotencyStore = new IdempotencyStore({ clock, maxEntries: 64 });
  const logger = new StructuredLogger({ clock, sink: () => undefined });
  const adapter = new MockRuntimeAdapter();
  const sandboxes = new SandboxManager({
    adapter,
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
  const created = await sandboxes.create(OWNER, {});
  const sandboxId = created.sandbox_id;
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const status = await sandboxes.status(OWNER, sandboxId);
    if (status.sandbox.state === "ready") break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return { adapter, sandboxes, files, mutations, sandboxId };
}

describe("file mutation path validation (A1)", () => {
  it("rejects traversal segments before any guest command runs", async () => {
    const h = await harness();
    const instance = h.adapter.lastInstance;
    if (!instance) throw new Error("no mock instance");
    let execCalls = 0;
    const original = instance.exec.bind(instance);
    instance.exec = async (...args: Parameters<typeof original>) => {
      execCalls += 1;
      return original(...args);
    };

    // Each of these paths was accepted by the legacy shellQuote (workspace
    // prefix, no quote, no NUL) and would have been interpolated into a
    // guest shell command. They are now refused up front.
    const badPaths = [
      "/workspace/../escape",
      "/workspace/a/./b",
      "/workspace//double",
      "/workspace/a\\b",
      "/workspace/a/../../b",
    ];
    for (const path of badPaths) {
      await expect(
        h.mutations.mkdir(OWNER, { sandbox_id: h.sandboxId, path }),
      ).rejects.toMatchObject({ code: "PATH_DENIED" });
      await expect(
        h.mutations.delete(OWNER, { sandbox_id: h.sandboxId, path }),
      ).rejects.toMatchObject({ code: "PATH_DENIED" });
      await expect(
        h.mutations.rename(OWNER, { sandbox_id: h.sandboxId, path, new_path: "/workspace/ok.txt" }),
      ).rejects.toMatchObject({ code: "PATH_DENIED" });
      await expect(
        h.mutations.rename(OWNER, {
          sandbox_id: h.sandboxId,
          path: "/workspace/ok.txt",
          new_path: path,
        }),
      ).rejects.toMatchObject({ code: "PATH_DENIED" });
    }
    expect(execCalls).toBe(0);
  });

  it("still rejects quotes and accepts canonical workspace paths", async () => {
    const h = await harness();
    await expect(
      h.mutations.mkdir(OWNER, { sandbox_id: h.sandboxId, path: "/workspace/it's" }),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
    await expect(
      h.mutations.mkdir(OWNER, { sandbox_id: h.sandboxId, path: "/workspace" }),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
    await expect(
      h.mutations.mkdir(OWNER, { sandbox_id: h.sandboxId, path: "/etc/passwd" }),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });

    const made = await h.mutations.mkdir(OWNER, {
      sandbox_id: h.sandboxId,
      path: "/workspace/a/b/c",
    });
    expect(made.exit_code).toBe(0);
  });
});

describe("file mutation mkdirAll batching (F1 optimization)", () => {
  it("creates many directories in few chunked jobs under the command limit", async () => {
    const h = await harness();
    const instance = h.adapter.lastInstance;
    if (!instance) throw new Error("no mock instance");
    const commands: string[] = [];
    const original = instance.exec.bind(instance);
    instance.exec = async (...args: Parameters<typeof original>) => {
      commands.push(args[0].command);
      return original(...args);
    };

    // 300 directories: far more than fit in one 8 KB command, so this must
    // chunk into multiple jobs rather than one per directory.
    const paths: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      paths.push(`/workspace/dir-${String(index).padStart(4, "0")}/sub`);
    }
    const result = await h.mutations.mkdirAll(OWNER, { sandbox_id: h.sandboxId, paths });
    expect(result.exit_code).toBe(0);

    // Batched: far fewer jobs than directories, and every command bounded.
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.length).toBeLessThan(300);
    for (const command of commands) {
      expect(command.startsWith("mkdir -p -- ")).toBe(true);
      expect(Buffer.byteLength(command, "utf8")).toBeLessThanOrEqual(8_000 + 1_024);
    }
    // Every requested path appears in exactly one command.
    const quoted = commands.join(" ");
    for (const path of paths) {
      expect(quoted).toContain(`'${path}'`);
    }
  });

  it("validates every path before running any job", async () => {
    const h = await harness();
    const instance = h.adapter.lastInstance;
    if (!instance) throw new Error("no mock instance");
    let execCalls = 0;
    const original = instance.exec.bind(instance);
    instance.exec = async (...args: Parameters<typeof original>) => {
      execCalls += 1;
      return original(...args);
    };

    await expect(
      h.mutations.mkdirAll(OWNER, {
        sandbox_id: h.sandboxId,
        paths: ["/workspace/ok", "/workspace/../escape", "/workspace/alSOk"],
      }),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
    expect(execCalls).toBe(0);
  });

  it("returns exit code 0 for an empty path list without running a job", async () => {
    const h = await harness();
    const instance = h.adapter.lastInstance;
    if (!instance) throw new Error("no mock instance");
    let execCalls = 0;
    const original = instance.exec.bind(instance);
    instance.exec = async (...args: Parameters<typeof original>) => {
      execCalls += 1;
      return original(...args);
    };
    const result = await h.mutations.mkdirAll(OWNER, { sandbox_id: h.sandboxId, paths: [] });
    expect(result.exit_code).toBe(0);
    expect(execCalls).toBe(0);
  });
});
