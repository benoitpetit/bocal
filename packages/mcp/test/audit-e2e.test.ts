import { mkdtemp, rm } from "node:fs/promises";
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

describe("audit exit criteria over the daemon socket path", () => {
  it("replays a scripted session, exports every mutating call and detects tampering", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-audit-e2e-"));
    directories.push(directory);
    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      audit: { enabled: true },
      auditDataDirectory: directory,
      sweepIntervalMs: 60_000,
    });
    const server = new LocalControlServer({
      dataDirectory: directory,
      backend: createServiceBackend(services),
    });
    servers.push(server);
    await server.start();
    const client = new LocalControlClient({ dataDirectory: directory });
    let sandboxId = "";
    try {
      const created = (await client.callTool("sandbox_create", {})) as {
        sandbox: { sandbox_id: string };
      };
      sandboxId = created.sandbox.sandbox_id;
      const deadline = Date.now() + 2_000;
      let state = "creating";
      while (Date.now() < deadline) {
        const status = (await client.callTool("sandbox_status", { sandbox_id: sandboxId })) as {
          sandbox: { state: string };
        };
        state = status.sandbox.state;
        if (state === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(state).toBe("ready");

      await client.callTool("sandbox_exec", { sandbox_id: sandboxId, command: "echo hello" });
      await client.callTool("sandbox_file_write", {
        sandbox_id: sandboxId,
        path: "/workspace/hello.txt",
        data_b64: Buffer.from("hello").toString("base64"),
      });
      await client.callTool("sandbox_file_read", {
        sandbox_id: sandboxId,
        path: "/workspace/hello.txt",
      });
      await client.callTool("sandbox_destroy", { sandbox_id: sandboxId });
    } finally {
      client.close();
    }
    await services.shutdown();

    const audit = await AuditService.open({
      auditPath: join(directory, AUDIT_FILE_NAME),
      clock: { monotonicMs: () => 0, wallNow: () => new Date(), schedule: () => () => undefined },
      create: false,
    });
    try {
      const records = await audit.readAll();
      expect(records.map((record) => record.tool)).toEqual([
        "sandbox_create",
        "sandbox_exec",
        "sandbox_file_write",
        "sandbox_destroy",
      ]);
      for (const record of records) {
        expect(record.sandbox_id).toBe(sandboxId);
      }
      expect(await audit.verify()).toMatchObject({ ok: true, records: 4 });

      const raw = await import("node:fs/promises").then((fs) =>
        fs.readFile(join(directory, AUDIT_FILE_NAME), "utf8"),
      );
      await (await import("node:fs/promises")).writeFile(
        join(directory, AUDIT_FILE_NAME),
        raw
          .replace('"tool":"sandbox_exec"', '"tool":"sandbox_exec"')
          .replace('"ok":true', '"ok":false'),
        "utf8",
      );
      const tampered = await audit.verify();
      expect(tampered.ok).toBe(false);
      expect(tampered.first_gap?.seq).toBeGreaterThanOrEqual(1);
    } finally {
      await audit.close();
    }
  });
});
