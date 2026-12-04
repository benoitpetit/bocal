import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUDIT_FILE_NAME,
  AuditService,
  createBocalServices,
  createServiceBackend,
  LocalControlClient,
  LocalControlServer,
} from "../src/index.js";

const directories: string[] = [];
const servers: LocalControlServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function readySandbox(client: LocalControlClient): Promise<string> {
  const created = (await client.callTool("sandbox_create", {})) as {
    sandbox: { sandbox_id: string };
  };
  const sandboxId = created.sandbox.sandbox_id;
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const status = (await client.callTool("sandbox_status", { sandbox_id: sandboxId })) as {
      sandbox: { state: string };
    };
    if (status.sandbox.state === "ready") return sandboxId;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("sandbox never became ready");
}

describe("repository workspace exit criteria over the daemon socket path", () => {
  it("runs the loop open, mutate, diff, apply and detects host conflicts", async () => {
    const hostRepo = await mkdtemp(join(tmpdir(), "bocal-m2-e2e-host-"));
    directories.push(hostRepo);
    await writeFile(join(hostRepo, "notes.md"), "old line\n");
    await mkdir(join(hostRepo, "src"), { recursive: true });
    await writeFile(join(hostRepo, "src/a.txt"), "a\n");
    const dataDirectory = await mkdtemp(join(tmpdir(), "bocal-m2-e2e-data-"));
    directories.push(dataDirectory);

    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      audit: { enabled: true },
      auditDataDirectory: dataDirectory,
      repoSources: [{ name: "demo", path: hostRepo }],
      allowRepoApply: true,
      sweepIntervalMs: 60_000,
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: [
          "shell.exec",
          "shell.cancel",
          "fs.read",
          "fs.write",
          "fs.list",
          "repo.apply",
        ],
        maxSandboxes: 2,
        maxMemoryMiB: 256,
        maxTtlMs: 3_600_000,
      },
    });
    const server = new LocalControlServer({
      dataDirectory,
      backend: createServiceBackend(services),
    });
    servers.push(server);
    await server.start();
    const client = new LocalControlClient({ dataDirectory });
    try {
      const sandboxId = await readySandbox(client);
      const opened = (await client.callTool("sandbox_repo_open", {
        sandbox_id: sandboxId,
        source: "demo",
      })) as { files: number; repo_digest: string };
      expect(opened.files).toBe(2);

      // agent-style mutations
      await client.callTool("sandbox_file_write", {
        sandbox_id: sandboxId,
        path: "/workspace/notes.md",
        data_b64: Buffer.from("new line\n", "utf8").toString("base64"),
        overwrite: true,
      });
      await client.callTool("sandbox_file_write", {
        sandbox_id: sandboxId,
        path: "/workspace/fresh.txt",
        data_b64: Buffer.from("hello world\n", "utf8").toString("base64"),
      });
      await client.callTool("sandbox_exec", {
        sandbox_id: sandboxId,
        command: "rm -f /workspace/src/a.txt",
      });

      const diff = (await client.callTool("sandbox_repo_diff", {
        sandbox_id: sandboxId,
      })) as {
        changes: Array<{ path: string; kind: string }>;
        truncated: boolean;
      };
      expect(diff.changes.map((change) => [change.path, change.kind])).toEqual([
        ["/workspace/fresh.txt", "added"],
        ["/workspace/notes.md", "modified"],
        ["/workspace/src/a.txt", "deleted"],
      ]);

      const applied = (await client.callTool("sandbox_repo_apply", {
        sandbox_id: sandboxId,
      })) as { written: number; deleted: number };
      expect(applied.written).toBe(2);
      expect(applied.deleted).toBe(1);
      expect(await readFile(join(hostRepo, "notes.md"), "utf8")).toBe("new line\n");
      expect(await readFile(join(hostRepo, "fresh.txt"), "utf8")).toBe("hello world\n");
      await expect(stat(join(hostRepo, "src", "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });

      // the audit log names the repo calls and never a host path
      const audit = await AuditService.open({
        auditPath: join(dataDirectory, AUDIT_FILE_NAME),
        clock: { monotonicMs: () => 0, wallNow: () => new Date(), schedule: () => () => undefined },
        create: false,
      });
      try {
        const records = await audit.readAll();
        const toolsCalled = records.map((record) => record.tool);
        expect(toolsCalled).toContain("sandbox_repo_open");
        expect(toolsCalled).toContain("sandbox_repo_apply");
        expect(JSON.stringify(records)).not.toContain(hostRepo);
      } finally {
        await audit.close();
      }
    } finally {
      client.close();
    }
    await services.shutdown();
  });

  it("refuses apply when the host moved since open", async () => {
    const hostRepo = await mkdtemp(join(tmpdir(), "bocal-m2-conflict-"));
    directories.push(hostRepo);
    await writeFile(join(hostRepo, "notes.md"), "open-time\n");
    const dataDirectory = await mkdtemp(join(tmpdir(), "bocal-m2-conflict-data-"));
    directories.push(dataDirectory);

    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      repoSources: [{ name: "demo", path: hostRepo }],
      allowRepoApply: true,
      sweepIntervalMs: 60_000,
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: ["shell.exec", "fs.read", "fs.write", "fs.list", "repo.apply"],
        maxSandboxes: 2,
        maxMemoryMiB: 256,
        maxTtlMs: 3_600_000,
      },
    });
    const server = new LocalControlServer({
      dataDirectory,
      backend: createServiceBackend(services),
    });
    servers.push(server);
    await server.start();
    const client = new LocalControlClient({ dataDirectory });
    try {
      const sandboxId = await readySandbox(client);
      await client.callTool("sandbox_repo_open", { sandbox_id: sandboxId, source: "demo" });
      await writeFile(join(hostRepo, "notes.md"), "host moved\n");
      await client.callTool("sandbox_file_write", {
        sandbox_id: sandboxId,
        path: "/workspace/notes.md",
        data_b64: Buffer.from("guest change\n", "utf8").toString("base64"),
        overwrite: true,
      });
      await expect(
        client.callTool("sandbox_repo_apply", { sandbox_id: sandboxId }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await readFile(join(hostRepo, "notes.md"), "utf8")).toBe("host moved\n");
    } finally {
      client.close();
    }
    await services.shutdown();
  });
});
