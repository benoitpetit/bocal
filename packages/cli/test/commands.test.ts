import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeAdapter, RuntimeCreateOptions, RuntimeInstance } from "@bocal/core";
import { AUDIT_FILE_NAME, AuditService, LocalControlServer } from "@bocal/mcp";
import { PRODUCT_VERSION } from "@bocal/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

/** A minimal in-memory runtime for the CLI mapping test — the real mock
 * runtime lives in @bocal/runtime-mock, which the cli package must not
 * depend on (check-package-edges policy). */
function stubRepoAdapter(): RuntimeAdapter {
  const instances: RuntimeInstance[] = [];
  const makeInstance = (createOptions: RuntimeCreateOptions): RuntimeInstance => {
    const files = new Map<string, Uint8Array>();
    let generation = 0;
    const interpretRm = (command: string) => {
      if (!/^rm\s/.test(command)) return;
      const recursive = /-[A-Za-z]*r/.test(command);
      const tokens = command
        .split(/\s+/)
        .slice(1)
        .filter((token) => token.length > 0 && !token.startsWith("-"))
        .map((token) => token.replace(/^'+|'+$/g, ""));
      for (const path of tokens) {
        for (const key of [...files.keys()]) {
          if (key === path || (recursive && key.startsWith(path + "/"))) files.delete(key);
        }
      }
    };
    return {
      ready: async () => ({
        guest_protocol: "GSP/0.2",
        arch: "aarch64",
        image_id: createOptions.image,
        image_digest: "a".repeat(64),
        capabilities: ["shell.exec", "fs.read", "fs.write", "fs.list"],
      }),
      exec: async (input) => {
        interpretRm(input.command);
        generation += 1;
        return {
          job_id: input.job_id,
          exit_code: 0,
          signal: null,
          duration_ms: 0,
          stdout_b64: "",
          stderr_b64: "",
          stdout_bytes: 0,
          stderr_bytes: 0,
          stdout_truncated: false,
          stderr_truncated: false,
          termination: "normal",
        };
      },
      cancel: async () => "process_group_stopped",
      readFile: async (path) => {
        const data = files.get(path);
        if (!data) throw new Error("FILE_NOT_FOUND");
        return data.slice();
      },
      writeFile: async (path, data, overwrite) => {
        if (!overwrite && files.has(path)) throw new Error("FILE_EXISTS");
        files.set(path, data.slice());
        generation += 1;
      },
      listFiles: async (path) => {
        const prefix = path === "/workspace" ? "/workspace/" : path + "/";
        const names = new Set<string>();
        for (const key of files.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          names.add(rest.includes("/") ? rest.slice(0, rest.indexOf("/")) + "/" : rest);
        }
        return {
          entries: [...names].sort().map((name) => ({
            name,
            type: name.endsWith("/") ? ("dir" as const) : ("file" as const),
            size_bytes: 0,
          })),
          generation: String(generation),
          next_cursor: null,
        };
      },
      openTerminal: async () => {
        throw new Error("terminals are not exercised by the CLI mapping test");
      },
      health: async () => ({ status: "healthy" }),
      destroy: async () => "runtime_stopped",
    } satisfies RuntimeInstance;
  };
  return {
    describe: () => ({
      id: "mock",
      kind: "mock",
      version: "0.1.0-test",
      architectures: ["aarch64"],
      images: ["bocal-unkernel-aarch64-v1"],
      capabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list"],
      limits: {
        memory_mib: 256,
        ttl_ms: 3_600_000,
        max_exec_ms: 60_000,
        max_output_bytes: 262_144,
        max_file_bytes: 4_194_304,
        workspace_bytes: 67_108_864,
        max_processes: 64,
      },
      isolation: "cpu-emulation",
    }),
    create: async (options) => {
      const instance = makeInstance(options);
      instances.push(instance);
      return instance;
    },
  };
}

import { parseArgs } from "../src/args.js";
import { CLI_HELP, runOperatorCommand, waitForJob, waitForSandboxReady } from "../src/commands.js";

describe("CLI command dispatch", () => {
  it("dispatches setup to its runner without starting the daemon", async () => {
    const calls: string[] = [];
    const code = await runOperatorCommand({
      args: parseArgs(["setup"]),
      dataDirectory: "/tmp/unused-bocal-data",
      write: () => undefined,
      writeError: () => undefined,
      stdin: { isTTY: false } as never,
      setupRunner: async () => {
        calls.push("setup");
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["setup"]);
  });

  it("prints help without starting a daemon", async () => {
    const lines: string[] = [];
    const code = await runOperatorCommand({
      args: parseArgs(["--help"]),
      dataDirectory: "/tmp/unused-bocal-data",
      write: (line) => lines.push(line),
      writeError: () => undefined,
      stdin: { isTTY: false } as never,
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toBe(CLI_HELP);
    expect(CLI_HELP).toContain("sandbox <command>");
    expect(CLI_HELP).toContain("daemon start|status|stop");
  });

  it.each([
    ["sandbox", "Usage: bocal sandbox"],
    ["sandbox repo", "Usage: bocal sandbox repo"],
    ["audit", "Usage: bocal audit"],
  ])("prints contextual help for %s without starting a daemon", async (topic, synopsis) => {
    const lines: string[] = [];
    const code = await runOperatorCommand({
      args: parseArgs([...topic.split(" "), "--help"]),
      dataDirectory: "/tmp/unused-bocal-data",
      write: (line) => lines.push(line),
      writeError: () => undefined,
      stdin: { isTTY: false } as never,
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain(synopsis);
  });

  it("waits for a job to reach a terminal state", async () => {
    const states = ["running", "queued", "succeeded"];
    const callTool = async () => ({
      state: states.shift() ?? "succeeded",
      result: { exit_code: 0 },
    });
    const result = await waitForJob(
      callTool,
      "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b",
      1_000,
    );
    expect(result.state).toBe("succeeded");
    expect(states).toEqual([]);
  });

  it("waits for a creating sandbox before opening a shell", async () => {
    const states = ["creating", "creating", "ready"];
    const callTool = async () => ({
      sandbox: { state: states.shift() ?? "ready" },
    });
    const result = await waitForSandboxReady(
      callTool,
      "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      1_000,
    );
    expect(result).toBe("ready");
    expect(states).toEqual([]);
  });
});

const auditScratch: string[] = [];

afterEach(async () => {
  await Promise.all(auditScratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function auditClock() {
  return {
    monotonicMs: () => 10_000,
    wallNow: () => new Date("2026-12-04T10:00:00Z"),
    schedule: () => () => undefined,
  };
}

async function auditContext(argv: string[], dataDirectory: string) {
  const lines: string[] = [];
  const code = await runOperatorCommand({
    args: parseArgs(argv),
    dataDirectory,
    write: (line) => lines.push(line),
    writeError: () => undefined,
    stdin: { isTTY: false } as never,
  });
  return { code, lines };
}

describe("CLI port request identifiers", () => {
  it("sends a stable request id to publish and close calls", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-port-"));
    auditScratch.push(directory);
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const server = new LocalControlServer({
      dataDirectory: directory,
      backend: {
        async callTool(name, input) {
          const payload = input as Record<string, unknown>;
          calls.push({ name, input: payload });
          if (name === "sandbox_port_publish") {
            return {
              sandbox_id: payload.sandbox_id,
              relay_id: "11111111-1111-4111-8111-111111111111",
              guest_port: payload.guest_port,
              host_port: 44_000,
            };
          }
          return {
            sandbox_id: payload.sandbox_id,
            relay_id: payload.relay_id,
            closed: true,
          };
        },
        async openTerminal() {
          throw new Error("Terminal access is not part of this test.");
        },
        async shutdown() {},
      },
    });
    await server.start();

    try {
      for (const argv of [
        [
          "sandbox",
          "port",
          "publish",
          "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          "3000",
          "--request-id",
          "22222222-2222-4222-8222-222222222222",
        ],
        [
          "sandbox",
          "port",
          "close",
          "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          "11111111-1111-4111-8111-111111111111",
          "--request-id",
          "33333333-3333-4333-8333-333333333333",
        ],
      ]) {
        await runOperatorCommand({
          args: parseArgs(argv),
          dataDirectory: directory,
          write: () => undefined,
          writeError: () => undefined,
          stdin: { isTTY: false } as never,
        });
      }

      expect(calls).toMatchObject([
        {
          name: "sandbox_port_publish",
          input: { request_id: "22222222-2222-4222-8222-222222222222" },
        },
        {
          name: "sandbox_port_close",
          input: { request_id: "33333333-3333-4333-8333-333333333333" },
        },
      ]);
    } finally {
      await server.close();
    }
  });
});

describe("audit commands", () => {
  it("lists seeded records and filters by tool without the daemon", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-audit-"));
    auditScratch.push(directory);
    const audit = await AuditService.open({
      auditPath: join(directory, AUDIT_FILE_NAME),
      clock: auditClock(),
    });
    await audit.record({
      tool: "sandbox_create",
      ok: true,
      duration_ms: 300,
      sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    await audit.record({
      tool: "sandbox_exec",
      ok: true,
      duration_ms: 40,
      sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    await audit.close();

    const all = await auditContext(["audit", "list"], directory);
    expect(all.code).toBe(0);
    expect(all.lines.join("\n")).toContain("sandbox_create");
    expect(all.lines.join("\n")).toContain("sandbox_exec");

    const filtered = await auditContext(["audit", "list", "--tool", "sandbox_exec"], directory);
    expect(filtered.code).toBe(0);
    expect(filtered.lines.join("\n")).toContain("sandbox_exec");
    expect(filtered.lines.join("\n")).not.toContain("sandbox_create");
  });

  it("marks truncated records beyond 1000", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-audit-trunc-"));
    auditScratch.push(directory);
    const audit = await AuditService.open({
      auditPath: join(directory, AUDIT_FILE_NAME),
      clock: auditClock(),
    });
    for (let index = 0; index < 1002; index += 1) {
      await audit.record({ tool: "sandbox_exec", ok: true, duration_ms: 1 });
    }
    await audit.close();
    const { code, lines } = await auditContext(["audit", "list"], directory);
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("2");
    expect(lines.join("\n")).toContain("truncated");
  });

  it("verifies a healthy chain and detects tampering", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-audit-verify-"));
    auditScratch.push(directory);
    const auditPath = join(directory, AUDIT_FILE_NAME);
    const audit = await AuditService.open({ auditPath, clock: auditClock() });
    await audit.record({ tool: "sandbox_create", ok: true, duration_ms: 300 });
    await audit.record({ tool: "sandbox_exec", ok: true, duration_ms: 40 });
    await audit.close();

    const healthy = await auditContext(["audit", "verify"], directory);
    expect(healthy.code).toBe(0);
    expect(healthy.lines.join("\n")).toContain("Audit chain: ok");

    const raw = await import("node:fs/promises").then((fs) => fs.readFile(auditPath, "utf8"));
    await writeFile(auditPath, raw.replace('"ok":true', '"ok":false'), "utf8");
    const tampered = await auditContext(["audit", "verify"], directory);
    expect(tampered.code).toBe(1);
    expect(tampered.lines.join("\n")).toContain("COMPROMISED");
  });

  it("exports records as JSONL and refuses to overwrite", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-audit-export-"));
    auditScratch.push(directory);
    const audit = await AuditService.open({
      auditPath: join(directory, AUDIT_FILE_NAME),
      clock: auditClock(),
    });
    await audit.record({ tool: "sandbox_create", ok: true, duration_ms: 300 });
    await audit.record({ tool: "sandbox_exec", ok: true, duration_ms: 40 });
    await audit.close();

    const target = join(directory, "export.jsonl");
    const exported = await auditContext(["audit", "export", target], directory);
    expect(exported.code).toBe(0);
    const raw = await import("node:fs/promises").then((fs) => fs.readFile(target, "utf8"));
    expect(raw.trimEnd().split("\n")).toHaveLength(2);

    await expect(auditContext(["audit", "export", target], directory)).rejects.toMatchObject({
      code: "FILE_EXISTS",
    });
  });

  it("lists an empty audit without crashing when no file exists", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-audit-empty-"));
    auditScratch.push(directory);
    const { code, lines } = await auditContext(["audit", "list"], directory);
    expect(code).toBe(0);
    expect(lines.join("\n")).not.toContain("sandbox_");
  });
});

vi.mock("../src/server.js", () => ({
  inspectOperatorDaemon: vi.fn(async () => ({
    active: true,
    version: PRODUCT_VERSION,
    configFingerprint: undefined,
  })),
  startOperatorDaemon: vi.fn(async () => {
    throw new Error("the mapping test must not spawn a daemon");
  }),
  stopOperatorDaemon: vi.fn(async () => undefined),
  createOperatorServices: vi.fn(),
  describeOperatorHostIsolation: vi.fn(),
}));

describe("sandbox repo command mapping", () => {
  it("maps the three CLI verbs to the daemon tool calls", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const hostRepo = await mkdtemp(join(tmpdir(), "bocal-cli-repo-host-"));
    auditScratch.push(hostRepo);
    await writeFile(join(hostRepo, "notes.md"), "old\n");
    const dataDirectory = await mkdtemp(join(tmpdir(), "bocal-cli-repo-data-"));
    auditScratch.push(dataDirectory);

    const { createBocalServices, createServiceBackend, LocalControlServer } = await import(
      "@bocal/mcp"
    );
    const services = createBocalServices({
      adapter: stubRepoAdapter(),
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
    await server.start();
    try {
      const run = async (argv: string[]) => {
        const lines: string[] = [];
        const code = await runOperatorCommand({
          args: parseArgs(argv),
          dataDirectory,
          write: (line) => lines.push(line),
          writeError: () => undefined,
          stdin: { isTTY: false } as never,
        });
        return { code, lines };
      };

      const created = await run(["sandbox", "create", "--json"]);
      expect(created.code).toBe(0);
      const id = JSON.parse(created.lines.join(""))["sandbox"]["sandbox_id"] as string;

      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const status = await run(["sandbox", "status", id, "--json"]);
        if (JSON.parse(status.lines.join(""))["sandbox"]["state"] === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const opened = await run(["sandbox", "repo", "open", id, "demo"]);
      expect(opened.code).toBe(0);
      expect(opened.lines.join("\n")).toContain("demo");

      const diffed = await run(["sandbox", "repo", "diff", id]);
      expect(diffed.code).toBe(0);
      expect(diffed.lines.join("\n")).toContain("(no changes)");

      const applied = await run(["sandbox", "repo", "apply", id]);
      expect(applied.code).toBe(0);
      expect(applied.lines.join("\n")).toContain("0 change(s)");

      await run(["sandbox", "destroy", id]);
    } finally {
      await server.close();
      await services.shutdown();
    }
  }, 15_000);
});
