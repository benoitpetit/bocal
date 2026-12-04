import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { afterEach, describe, expect, it } from "vitest";
import {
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

describe("fork exit criteria over the daemon socket path", () => {
  it("runs open, mutate, fork both candidates and applies the child's winner", async () => {
    const hostRepo = await mkdtemp(join(tmpdir(), "bocal-m3-host-"));
    directories.push(hostRepo);
    await writeFile(join(hostRepo, "notes.md"), "open\n");
    const dataDirectory = await mkdtemp(join(tmpdir(), "bocal-m3-data-"));
    directories.push(dataDirectory);

    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      repoSources: [{ name: "demo", path: hostRepo }],
      allowRepoApply: true,
      allowSnapshots: true,
      sweepIntervalMs: 60_000,
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: [
          "shell.exec",
          "fs.read",
          "fs.write",
          "fs.list",
          "repo.apply",
          "snapshot",
        ],
        maxSandboxes: 8,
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
      const parentId = await readySandbox(client);
      await client.callTool("sandbox_repo_open", { sandbox_id: parentId, source: "demo" });

      // candidate A on the parent: the fix that works
      await client.callTool("sandbox_file_write", {
        sandbox_id: parentId,
        path: "/workspace/notes.md",
        data_b64: Buffer.from("fixed\n", "utf8").toString("base64"),
        overwrite: true,
      });

      // candidate B on a fork: a different change the loop rejects
      const forked = (await client.callTool("sandbox_fork", {
        sandbox_id: parentId,
      })) as { sandbox: { sandbox_id: string; state: string; forked_from: string } };
      expect(forked.sandbox.state).toBe("ready");
      expect(forked.sandbox.forked_from).toBe(parentId);
      await client.callTool("sandbox_file_write", {
        sandbox_id: forked.sandbox.sandbox_id,
        path: "/workspace/notes.md",
        data_b64: Buffer.from("wrong fix\n", "utf8").toString("base64"),
        overwrite: true,
      });

      // both candidates diff independently against the same inherited index
      const parentDiff = (await client.callTool("sandbox_repo_diff", {
        sandbox_id: parentId,
      })) as { changes: Array<{ path: string; kind: string }> };
      expect(parentDiff.changes.map((change) => change.kind)).toEqual(["modified"]);
      const childDiff = (await client.callTool("sandbox_repo_diff", {
        sandbox_id: forked.sandbox.sandbox_id,
      })) as { changes: Array<{ path: string; kind: string }> };
      expect(childDiff.changes.map((change) => change.kind)).toEqual(["modified"]);

      // apply the winner from the child
      const applied = (await client.callTool("sandbox_repo_apply", {
        sandbox_id: forked.sandbox.sandbox_id,
      })) as { written: number };
      expect(applied.written).toBe(1);
      expect(await readFile(join(hostRepo, "notes.md"), "utf8")).toBe("wrong fix\n");
    } finally {
      client.close();
    }
    await services.shutdown();
  });

  it("hands out a warm sandbox ready over the socket", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "bocal-m3-warm-"));
    directories.push(dataDirectory);
    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      warmSandboxes: 1,
      warmCreateInput: { memory_mib: 64 },
      sweepIntervalMs: 60_000,
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: ["fs.read", "fs.write", "fs.list"],
        maxSandboxes: 4,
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
      // wait for the warm fill to produce a ready sandbox
      const deadline = Date.now() + 2_000;
      let warmed: string | undefined;
      while (Date.now() < deadline) {
        const created = (await client.callTool("sandbox_create", {})) as {
          sandbox: { state: string; sandbox_id: string };
        };
        if (created.sandbox.state === "ready") {
          warmed = created.sandbox.sandbox_id;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(warmed).toBeDefined();
    } finally {
      client.close();
    }
    await services.shutdown();
  });
});
