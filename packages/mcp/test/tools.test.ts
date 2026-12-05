import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_CAPABILITIES } from "@bocal/protocol";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBocalMcpServer,
  createBocalServices,
  createServiceToolBackend,
} from "../src/index.js";

const servicesForCleanup: Array<ReturnType<typeof createBocalServices>> = [];
const scratchDirectoriesMcp: string[] = [];

afterEach(async () => {
  await Promise.all(
    scratchDirectoriesMcp
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

afterEach(async () => {
  await Promise.all(servicesForCleanup.splice(0).map((services) => services.shutdown()));
});

async function connectTools(
  options: {
    defaultPolicy?: boolean;
    hostIsolation?: {
      mode: "best-effort" | "required" | "disabled";
      status: "disabled" | "best-effort" | "active" | "unavailable";
      detail: string;
    };
    logLines?: string[];
    allowAgentTerminal?: boolean;
    allowSnapshots?: boolean;
    allowPackages?: boolean;
    allowGuestRoot?: boolean;
    allowTunnel?: boolean;
    execInputs?: Array<Record<string, unknown>>;
    audit?: { enabled: boolean; recordCommands?: boolean };
    auditDataDirectory?: string;
    repoSources?: { name: string; path: string }[];
    allowRepoApply?: boolean;
    warmSandboxes?: number;
    maxSandboxes?: number;
    warmCreateInput?: { memory_mib: number };
  } = {},
) {
  const executedCommands: string[] = [];
  const runtime = new MockRuntimeAdapter({
    exec: async (input) => {
      options.execInputs?.push(input as unknown as Record<string, unknown>);
      executedCommands.push(input.command);
      return {
        job_id: input.job_id,
        exit_code: input.command === "exit-seven" ? 7 : 0,
        signal: null,
        duration_ms: 1,
        stdout_b64: Buffer.from("guest-out").toString("base64"),
        stderr_b64: Buffer.from("guest-err").toString("base64"),
        stdout_bytes: 9,
        stderr_bytes: 9,
        stdout_truncated: false,
        stderr_truncated: false,
        termination: "normal",
      };
    },
  });
  const services = createBocalServices({
    adapter: runtime,
    ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    ...(!options.defaultPolicy
      ? {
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
              ...(options.allowAgentTerminal ? (["terminal"] as const) : []),
              ...(options.allowSnapshots ? (["snapshot"] as const) : []),
              ...(options.allowPackages ? (["package.install"] as const) : []),
              ...(options.allowGuestRoot ? (["shell.root"] as const) : []),
              ...(options.allowTunnel ? (["network.tunnel"] as const) : []),
              ...(options.allowRepoApply ? (["repo.apply"] as const) : []),
            ],
            maxSandboxes: options.maxSandboxes ?? 2,
            maxMemoryMiB: 256,
            maxTtlMs: 3_600_000,
          },
        }
      : {}),
    ...(options.hostIsolation ? { hostIsolation: options.hostIsolation } : {}),
    ...(options.logLines ? { logSink: (line: string) => options.logLines?.push(line) } : {}),
    ...(options.allowAgentTerminal ? { allowAgentTerminal: true } : {}),
    ...(options.allowSnapshots ? { allowSnapshots: true } : {}),
    ...(options.allowPackages ? { allowPackages: true } : {}),
    ...(options.allowGuestRoot ? { allowGuestRoot: true } : {}),
    ...(options.allowTunnel ? { allowTunnel: true } : {}),
    ...(options.repoSources ? { repoSources: options.repoSources } : {}),
    ...(options.allowRepoApply ? { allowRepoApply: true } : {}),
    ...(options.warmSandboxes !== undefined
      ? {
          warmSandboxes: options.warmSandboxes,
          ...(options.warmCreateInput ? { warmCreateInput: options.warmCreateInput } : {}),
        }
      : {}),
    ...(options.audit && options.auditDataDirectory
      ? {
          audit: {
            enabled: options.audit.enabled,
            ...(options.audit.recordCommands !== undefined
              ? { recordCommands: options.audit.recordCommands }
              : {}),
          },
          auditDataDirectory: options.auditDataDirectory,
        }
      : {}),
    sweepIntervalMs: 60_000,
  });
  servicesForCleanup.push(services);
  const server = createBocalMcpServer(createServiceToolBackend(services));
  const client = new Client({ name: "bocal-tests", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { runtime, services, server, client, executedCommands };
}

function structured<T>(result: {
  structuredContent?: unknown;
  content: Array<{ type: string; text?: string }>;
}) {
  expect(result.structuredContent).toBeDefined();
  const data = result.structuredContent as T;
  const text = result.content.find((item) => item.type === "text")?.text;
  expect(text).toBe(JSON.stringify(data));
  return data;
}

function toolErrorCode(result: {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}) {
  expect(result.isError).toBe(true);
  const text = result.content.find((item) => item.type === "text")?.text;
  expect(text).toBeDefined();
  return JSON.parse(text ?? "{}").error.code as string;
}

function expectMcpSchemaRejection(result: {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}) {
  expect(result.isError).toBe(true);
  const text = result.content.find((item) => item.type === "text")?.text;
  expect(text).toMatch(/input validation (?:failed|error)/i);
}

async function waitForJob(
  client: Client,
  sandboxId: string,
  jobId: string,
): Promise<{ state: string; result: { exit_code: number | null } | null }> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const result = await client.callTool({
      name: "sandbox_job_status",
      arguments: { sandbox_id: sandboxId, job_id: jobId },
    });
    const status = structured<{ state: string; result: { exit_code: number | null } | null }>(
      result,
    );
    if (status.state !== "running" && status.state !== "queued") return status;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("Mock job did not reach a terminal state.");
}

describe("port tool dispatch", () => {
  it("does not advertise publish or close as idempotent without a replay key", async () => {
    const { client } = await connectTools();
    try {
      const { tools } = await client.listTools();
      for (const name of ["sandbox_port_publish", "sandbox_port_close"]) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool?.annotations?.idempotentHint).toBe(false);
      }
    } finally {
      await client.close();
    }
  });

  it("passes request_id to publish and close", async () => {
    const calls: unknown[][] = [];
    const backend = createServiceToolBackend({
      ownerId: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      ports: {
        publish: async (...args: unknown[]) => {
          calls.push(args);
          return {
            relay_id: "11111111-1111-4111-8111-111111111111",
            guest_port: 3000,
            host_port: 44000,
          };
        },
        list: () => ({ ports: [] }),
        close: async (...args: unknown[]) => {
          calls.push(args);
          return { closed: true };
        },
        forget: () => undefined,
      },
      capabilities: () => ({ runtimes: [{ capabilities: ["port.publish"] }] }),
    } as never);

    await backend.callTool("sandbox_port_publish", {
      sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      guest_port: 3000,
      request_id: "22222222-2222-4222-8222-222222222222",
    });
    const closed = await backend.callTool("sandbox_port_close", {
      sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      relay_id: "11111111-1111-4111-8111-111111111111",
      request_id: "33333333-3333-4333-8333-333333333333",
    });

    expect(calls).toEqual([
      [
        "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        3000,
        "22222222-2222-4222-8222-222222222222",
      ],
      [
        "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        "11111111-1111-4111-8111-111111111111",
        "33333333-3333-4333-8333-333333333333",
      ],
    ]);
    expect(closed).toMatchObject({ closed: true });
  });
});

describe("MCP tool guidance", () => {
  it("explains asynchronous creation and workspace-only snapshots", async () => {
    const { client } = await connectTools();
    try {
      const { tools } = await client.listTools();
      const description = (name: string) => tools.find((tool) => tool.name === name)?.description;
      expect(description("sandbox_create")).toMatch(/asynchronous|creating/i);
      expect(description("sandbox_snapshot_create")).toMatch(/workspace only/i);
      expect(description("sandbox_snapshot_restore")).toMatch(/workspace only/i);
    } finally {
      await client.close();
    }
  });
});

describe("effective capability contract", () => {
  it("announces only the intersection of runtime, operator and flags", () => {
    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      allowAgentTerminal: true,
      networkAllowlist: ["https://example.com"],
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: ["shell.exec", "fs.read"],
        maxSandboxes: 1,
        maxMemoryMiB: 256,
        maxTtlMs: 3_600_000,
      },
    });
    servicesForCleanup.push(services);
    const capabilities = services.capabilities();
    expect(capabilities.runtimes[0]?.capabilities).toEqual(["shell.exec", "fs.read"]);
  });

  it("advertises only the runtime supplied by the adapter", async () => {
    const { client } = await connectTools();
    const capabilities = structured<{
      runtimes: Array<{ id: string; capabilities: string[] }>;
    }>(await client.callTool({ name: "sandbox_capabilities", arguments: {} }));
    expect(capabilities.runtimes.map((runtime) => runtime.id)).toEqual(["mock"]);
    expect(capabilities.runtimes.some((runtime) => runtime.id === "browser-worker")).toBe(false);
  });

  it("gates tunnel requests on the network.tunnel capability", async () => {
    const denied = await connectTools({ allowTunnel: false });
    const rejected = await denied.client.callTool({
      name: "sandbox_network_request",
      arguments: {
        sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        url: "https://example.com",
        tunnel: true,
      },
    });
    expect(JSON.parse((rejected.content[0] as { text: string }).text)).toMatchObject({
      error: { code: "UNSUPPORTED_CAPABILITY" },
    });
    await denied.client.close();
    await denied.services.shutdown();

    const allowed = await connectTools({ allowTunnel: true });
    const created = structured<{ sandbox: { sandbox_id: string } }>(
      await allowed.client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    const accepted = await allowed.client.callTool({
      name: "sandbox_network_request",
      arguments: { sandbox_id: created.sandbox_id, url: "https://example.com", tunnel: true },
    });
    // The origin is not allowlisted in the mock harness; the capability gate
    // has already passed, so the failure comes from the proxy itself.
    expect(JSON.parse((accepted.content[0] as { text: string }).text)).not.toMatchObject({
      error: { code: "UNSUPPORTED_CAPABILITY" },
    });
    await allowed.client.close();
    await allowed.services.shutdown();
  });

  it("gates guest root execution on both the flag and the capability", async () => {
    const denied = await connectTools();
    const rejected = await denied.client.callTool({
      name: "sandbox_exec",
      arguments: {
        sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        command: "id -u",
        run_as_root: true,
      },
    });
    expect(JSON.parse((rejected.content[0] as { text: string }).text)).toMatchObject({
      error: { code: "UNSUPPORTED_CAPABILITY" },
    });
    await denied.client.close();
    await denied.services.shutdown();

    const execInputs: Array<Record<string, unknown>> = [];
    const allowed = await connectTools({ allowGuestRoot: true, execInputs });
    const created = structured<{ sandbox: { sandbox_id: string } }>(
      await allowed.client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    await allowed.client.callTool({
      name: "sandbox_exec",
      arguments: { sandbox_id: created.sandbox_id, command: "id -u", run_as_root: true },
    });
    expect(execInputs[0]?.runAsRoot).toBe(true);
    await allowed.client.close();
    await allowed.services.shutdown();
  });

  it("refuses a capability-gated tool in the backend before its handler runs", async () => {
    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      // The service itself is enabled; only the effective capability is absent.
      allowSnapshots: true,
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list"],
        maxSandboxes: 1,
        maxMemoryMiB: 256,
        maxTtlMs: 3_600_000,
      },
      sweepIntervalMs: 60_000,
    });
    servicesForCleanup.push(services);
    const backend = createServiceToolBackend(services);
    await expect(
      backend.callTool("sandbox_snapshot_create", {
        sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(TOOL_CAPABILITIES.sandbox_snapshot_create).toBe("snapshot");
  });

  it("gates every port tool on the port.publish capability, including list", async () => {
    expect(TOOL_CAPABILITIES.sandbox_port_publish).toBe("port.publish");
    expect(TOOL_CAPABILITIES.sandbox_port_list).toBe("port.publish");
    expect(TOOL_CAPABILITIES.sandbox_port_close).toBe("port.publish");
    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      ownerIdFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      allowPorts: true,
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list"],
        maxSandboxes: 1,
        maxMemoryMiB: 256,
        maxTtlMs: 3_600_000,
      },
      sweepIntervalMs: 60_000,
    });
    servicesForCleanup.push(services);
    const backend = createServiceToolBackend(services);
    for (const tool of [
      "sandbox_port_publish",
      "sandbox_port_list",
      "sandbox_port_close",
    ] as const) {
      await expect(
        backend.callTool(tool, { sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_CAPABILITY",
      });
    }
  });

  it("rejects a network request for a sandbox the principal does not own", async () => {
    const { client } = await connectTools();
    const result = await client.callTool({
      name: "sandbox_network_request",
      arguments: {
        sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        url: "https://example.com",
        method: "GET",
      },
    });
    expect(result).toMatchObject({ isError: true });
  });
});

describe("Bocal MCP tools", () => {
  it("advertises operator configured execution and file limits", async () => {
    const adapter = new MockRuntimeAdapter();
    const services = createBocalServices({
      adapter,
      policy: {
        defaultRuntime: "mock",
        defaultImage: "bocal-unkernel-aarch64-v1",
        allowedRuntimes: ["mock"],
        allowedImages: ["bocal-unkernel-aarch64-v1"],
        allowedCapabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list"],
        maxSandboxes: 1,
        maxMemoryMiB: 256,
        maxTtlMs: 900_000,
        maxExecMs: 12_000,
        maxOutputBytes: 70_000,
        maxFileBytes: 2_000_000,
      },
      sweepIntervalMs: 60_000,
    });
    servicesForCleanup.push(services);

    expect(services.capabilities().runtimes[0]?.limits).toMatchObject({
      max_exec_ms: 12_000,
      max_output_bytes: 70_000,
      max_file_bytes: 2_000_000,
    });
  });

  it("advertises the effective host isolation mode in capabilities", async () => {
    const { client } = await connectTools({
      hostIsolation: {
        mode: "required",
        status: "active",
        detail: "Hardened systemd worker scope is active.",
      },
    });
    const capabilities = structured<{
      host_isolation?: { mode: string; status: string; detail: string };
    }>(await client.callTool({ name: "sandbox_capabilities", arguments: {} }));

    expect(capabilities.host_isolation).toEqual({
      mode: "required",
      status: "active",
      detail: "Hardened systemd worker scope is active.",
    });
  });

  it("denies agent terminal tools unless the operator enables them", async () => {
    const { client, services } = await connectTools();
    const sandbox = structured<{ sandbox: { sandbox_id: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    const denied = await client.callTool({
      name: "sandbox_terminal_open",
      arguments: { sandbox_id: sandbox.sandbox_id },
    });
    expect(toolErrorCode(denied)).toBe("UNSUPPORTED_CAPABILITY");
    expect(services.capabilities().runtimes[0]?.capabilities).not.toContain("terminal");
  });

  it("supports an operator-enabled agent terminal session", async () => {
    const { client, services } = await connectTools({ allowAgentTerminal: true });
    expect(services.capabilities().runtimes[0]?.capabilities).toContain("terminal");
    const sandbox = structured<{ sandbox: { sandbox_id: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const status = structured<{ sandbox: { state: string } }>(
        await client.callTool({
          name: "sandbox_status",
          arguments: { sandbox_id: sandbox.sandbox_id },
        }),
      );
      if (status.sandbox.state === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    const opened = structured<{ terminal_id: string; shell: string; cols: number; rows: number }>(
      await client.callTool({
        name: "sandbox_terminal_open",
        arguments: { sandbox_id: sandbox.sandbox_id, shell: "bash" },
      }),
    );
    expect(opened).toMatchObject({ shell: "bash", cols: 80, rows: 24 });
    await client.callTool({
      name: "sandbox_terminal_write",
      arguments: {
        terminal_id: opened.terminal_id,
        data_b64: Buffer.from("echo hi\n").toString("base64"),
      },
    });
    const read = structured<{ data_b64: string; ended: unknown }>(
      await client.callTool({
        name: "sandbox_terminal_read",
        arguments: { terminal_id: opened.terminal_id },
      }),
    );
    expect(Buffer.from(read.data_b64, "base64").toString("utf8")).toBe("echo hi\n");
    await client.callTool({
      name: "sandbox_terminal_resize",
      arguments: { terminal_id: opened.terminal_id, cols: 100, rows: 30 },
    });
    await client.callTool({
      name: "sandbox_terminal_close",
      arguments: { terminal_id: opened.terminal_id },
    });
  });

  it("denies snapshot tools unless the operator enables them", async () => {
    const { client, services } = await connectTools();
    const denied = await client.callTool({
      name: "sandbox_snapshot_create",
      arguments: { sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb" },
    });
    expect(toolErrorCode(denied)).toBe("UNSUPPORTED_CAPABILITY");
    expect(services.capabilities().runtimes[0]?.capabilities).not.toContain("snapshot");
  });

  it("supports an operator-enabled workspace snapshot", async () => {
    const { client, services } = await connectTools({ allowSnapshots: true });
    expect(services.capabilities().runtimes[0]?.capabilities).toContain("snapshot");
    const sandbox = structured<{ sandbox: { sandbox_id: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const status = structured<{ sandbox: { state: string } }>(
        await client.callTool({
          name: "sandbox_status",
          arguments: { sandbox_id: sandbox.sandbox_id },
        }),
      );
      if (status.sandbox.state === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const created = structured<{ snapshot_id: string; file_count: number }>(
      await client.callTool({
        name: "sandbox_snapshot_create",
        arguments: { sandbox_id: sandbox.sandbox_id },
      }),
    );
    expect(created.file_count).toBe(0);
    const restored = structured<{ file_count: number }>(
      await client.callTool({
        name: "sandbox_snapshot_restore",
        arguments: { snapshot_id: created.snapshot_id, sandbox_id: sandbox.sandbox_id },
      }),
    );
    expect(restored.file_count).toBe(0);
  });

  it("supports advanced file operations through bounded guest commands", async () => {
    const { client, executedCommands } = await connectTools();
    const sandbox = structured<{ sandbox: { sandbox_id: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const status = structured<{ sandbox: { state: string } }>(
        await client.callTool({
          name: "sandbox_status",
          arguments: { sandbox_id: sandbox.sandbox_id },
        }),
      );
      if (status.sandbox.state === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    const mkdir = structured<{ exit_code: number | null }>(
      await client.callTool({
        name: "sandbox_file_mkdir",
        arguments: { sandbox_id: sandbox.sandbox_id, path: "/workspace/newdir" },
      }),
    );
    expect(mkdir.exit_code).toBe(0);
    await client.callTool({
      name: "sandbox_file_write",
      arguments: {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/newdir/file.txt",
        data_b64: Buffer.from("").toString("base64"),
      },
    });
    const appended = structured<{ exit_code: number | null }>(
      await client.callTool({
        name: "sandbox_file_append",
        arguments: {
          sandbox_id: sandbox.sandbox_id,
          path: "/workspace/newdir/file.txt",
          data_b64: Buffer.from("hello").toString("base64"),
        },
      }),
    );
    expect(appended.exit_code).toBe(0);
    const largeAppend = structured<{ exit_code: number | null }>(
      await client.callTool({
        name: "sandbox_file_append",
        arguments: {
          sandbox_id: sandbox.sandbox_id,
          path: "/workspace/newdir/file.txt",
          data_b64: Buffer.alloc(20_000, 0x61).toString("base64"),
        },
      }),
    );
    expect(largeAppend.exit_code).toBe(0);
    await client.callTool({
      name: "sandbox_file_rename",
      arguments: {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/newdir/file.txt",
        new_path: "/workspace/newdir/renamed.txt",
      },
    });
    await client.callTool({
      name: "sandbox_file_delete",
      arguments: { sandbox_id: sandbox.sandbox_id, path: "/workspace/newdir", recursive: true },
    });

    expect(executedCommands.some((command) => command.includes("mkdir -p"))).toBe(true);
    expect(executedCommands.some((command) => command.includes("base64 -d >>"))).toBe(false);
    expect(executedCommands.some((command) => command.includes("mv --"))).toBe(true);
    expect(executedCommands.some((command) => command.includes("rm -rf --"))).toBe(true);
  });

  it("logs the effective host isolation mode once", async () => {
    const logLines: string[] = [];
    const { client } = await connectTools({
      logLines,
      hostIsolation: {
        mode: "required",
        status: "active",
        detail: "Hardened systemd worker scope is active.",
      },
    });

    await client.callTool({ name: "sandbox_capabilities", arguments: {} });
    const events = logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "host.isolation")
      .map(({ event, mode, status }) => ({ event, mode, status }));
    expect(events).toEqual([{ event: "host.isolation", mode: "required", status: "active" }]);
  });

  it("makes privileged capabilities effective from flags under the default policy", async () => {
    const { services, client } = await connectTools({
      defaultPolicy: true,
      allowPackages: true,
      allowGuestRoot: true,
      allowTunnel: true,
    });
    const capabilities = structured<{
      runtimes: Array<{ capabilities: string[] }>;
    }>(await client.callTool({ name: "sandbox_capabilities", arguments: {} }));
    expect(capabilities.runtimes[0]?.capabilities).toContain("package.install");
    expect(capabilities.runtimes[0]?.capabilities).toContain("shell.root");
    expect(capabilities.runtimes[0]?.capabilities).toContain("network.tunnel");
    expect(capabilities.runtimes[0]?.capabilities).toContain("network.none");
    await client.close();
    await services.shutdown();
  });

  it("advertises the limits enforced by default-created sandboxes", async () => {
    const { services, client } = await connectTools({ defaultPolicy: true });
    const capabilities = structured<{
      runtimes: Array<{ limits: Record<string, number> }>;
    }>(await client.callTool({ name: "sandbox_capabilities", arguments: {} }));
    const sandbox = structured<{
      sandbox: { limits: Record<string, number> };
    }>(
      await client.callTool({
        name: "sandbox_create",
        arguments: { memory_mib: 256, ttl_ms: 3_600_000 },
      }),
    ).sandbox;

    expect(capabilities.runtimes[0]?.limits).toEqual(sandbox.limits);
    await client.close();
    await services.shutdown();
  });

  it("rejects oversized shell and file payloads without guest side effects", async () => {
    const { client, executedCommands } = await connectTools();
    const sandbox = structured<{ sandbox: { sandbox_id: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    const oversizedCommand = await client.callTool({
      name: "sandbox_exec",
      arguments: { sandbox_id: sandbox.sandbox_id, command: "x".repeat(16_385) },
    });
    expectMcpSchemaRejection(oversizedCommand);
    expect(executedCommands).toEqual([]);

    const oversizedFile = await client.callTool({
      name: "sandbox_file_write",
      arguments: {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/oversized.bin",
        data_b64: Buffer.alloc(4_194_305).toString("base64"),
      },
    });
    expect(toolErrorCode(oversizedFile)).toBe("QUOTA_EXCEEDED");
    expect(executedCommands).toEqual([]);

    const absentFile = await client.callTool({
      name: "sandbox_file_read",
      arguments: { sandbox_id: sandbox.sandbox_id, path: "/workspace/oversized.bin" },
    });
    expect(toolErrorCode(absentFile)).toBe("FILE_NOT_FOUND");
    await client.close();
  });

  it("refuses package installation without the privileged capability", async () => {
    const { client } = await connectTools();
    const result = await client.callTool({
      name: "sandbox_package_install",
      arguments: {
        sandbox_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        name: "htop",
      },
    });
    expect(result).toMatchObject({ isError: true });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      error: { code: "UNSUPPORTED_CAPABILITY" },
    });
  });

  it("registers all 31 shared schemas and maps their calls to the core services", async () => {
    const { runtime, services, client } = await connectTools();
    const listed = await client.listTools();
    const tools = new Map(listed.tools.map((tool) => [tool.name, tool]));

    expect([...tools.keys()].sort()).toEqual([
      "sandbox_capabilities",
      "sandbox_create",
      "sandbox_destroy",
      "sandbox_exec",
      "sandbox_file_append",
      "sandbox_file_delete",
      "sandbox_file_list",
      "sandbox_file_mkdir",
      "sandbox_file_read",
      "sandbox_file_rename",
      "sandbox_file_write",
      "sandbox_fork",
      "sandbox_job_cancel",
      "sandbox_job_status",
      "sandbox_list",
      "sandbox_network_request",
      "sandbox_package_install",
      "sandbox_port_close",
      "sandbox_port_list",
      "sandbox_port_publish",
      "sandbox_repo_apply",
      "sandbox_repo_diff",
      "sandbox_repo_open",
      "sandbox_snapshot_create",
      "sandbox_snapshot_restore",
      "sandbox_status",
      "sandbox_terminal_close",
      "sandbox_terminal_open",
      "sandbox_terminal_read",
      "sandbox_terminal_resize",
      "sandbox_terminal_write",
    ]);
    for (const tool of tools.values()) {
      expect(tool.description?.trim().length).toBeGreaterThan(30);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations).toBeDefined();
    }
    expect(tools.get("sandbox_file_read")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.get("sandbox_exec")?.annotations?.readOnlyHint).toBe(false);

    const caps = structured<{ runtimes: Array<{ id: string; capabilities: string[] }> }>(
      await client.callTool({ name: "sandbox_capabilities", arguments: {} }),
    );
    expect(caps.runtimes[0]?.id).toBe("mock");
    expect(caps.runtimes[0]?.capabilities).not.toContain("network.allowlist");

    const invalid = await client.callTool({
      name: "sandbox_create",
      arguments: { image: "bocal-unkernel-aarch64-v1", extra: "not-in-the-contract" },
    });
    expect(invalid.isError).toBe(true);
    expect(runtime.instances).toHaveLength(0);

    const first = structured<{ sandbox: { sandbox_id: string; state: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    const second = structured<{ sandbox: { sandbox_id: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    expect(first.state).toBe("creating");
    const firstStatus = structured<{ sandbox: { state: string }; active_job_id: string | null }>(
      await client.callTool({
        name: "sandbox_status",
        arguments: { sandbox_id: first.sandbox_id },
      }),
    );
    expect(firstStatus.sandbox.state).toBe("ready");

    const page = structured<{
      sandboxes: Array<{ sandbox_id: string }>;
      next_cursor: string | null;
    }>(await client.callTool({ name: "sandbox_list", arguments: { limit: 1 } }));
    expect(page.sandboxes).toHaveLength(1);
    expect(page.next_cursor).toBeTruthy();
    const next = structured<{
      sandboxes: Array<{ sandbox_id: string }>;
      next_cursor: string | null;
    }>(
      await client.callTool({
        name: "sandbox_list",
        arguments: { limit: 1, cursor: page.next_cursor },
      }),
    );
    expect(next.sandboxes).toHaveLength(1);
    expect(next.next_cursor).toBeNull();

    const write = structured<{ size_bytes: number; sha256: string }>(
      await client.callTool({
        name: "sandbox_file_write",
        arguments: {
          sandbox_id: first.sandbox_id,
          path: "/workspace/hello.txt",
          data_b64: "aGVsbG8=",
        },
      }),
    );
    expect(write.size_bytes).toBe(5);
    const read = structured<{ data_b64: string; sha256: string }>(
      await client.callTool({
        name: "sandbox_file_read",
        arguments: { sandbox_id: first.sandbox_id, path: "/workspace/hello.txt" },
      }),
    );
    expect(read.data_b64).toBe("aGVsbG8=");
    expect(read.sha256).toBe(write.sha256);
    expect(
      structured<{ entries: Array<{ name: string }>; next_cursor: string | null }>(
        await client.callTool({
          name: "sandbox_file_list",
          arguments: { sandbox_id: first.sandbox_id, path: "/workspace" },
        }),
      ).entries.map((entry) => entry.name),
    ).toContain("hello.txt");

    const started = structured<{ job_id: string; state: string }>(
      await client.callTool({
        name: "sandbox_exec",
        arguments: { sandbox_id: first.sandbox_id, command: "exit-seven" },
      }),
    );
    expect(started.state).toBe("running");
    const job = await waitForJob(client, first.sandbox_id, started.job_id);
    expect(job.state).toBe("succeeded");
    expect(job.result?.exit_code).toBe(7);
    const cancelled = structured<{ state: string; cancel_requested: boolean }>(
      await client.callTool({
        name: "sandbox_job_cancel",
        arguments: { sandbox_id: first.sandbox_id, job_id: started.job_id },
      }),
    );
    expect(cancelled.state).toBe("succeeded");
    expect(cancelled.cancel_requested).toBe(false);

    structured<{ state: string }>(
      await client.callTool({
        name: "sandbox_destroy",
        arguments: { sandbox_id: first.sandbox_id },
      }),
    );
    structured<{ state: string }>(
      await client.callTool({
        name: "sandbox_destroy",
        arguments: { sandbox_id: second.sandbox_id },
      }),
    );
    await client.close();
    await services.shutdown();
  });

  it("binds sandbox-list continuation tokens to the owning process principal", async () => {
    const { client, services } = await connectTools();
    const one = await client.callTool({ name: "sandbox_create", arguments: {} });
    expect(one.isError).toBeFalsy();
    await client.callTool({ name: "sandbox_create", arguments: {} });
    const page = structured<{ next_cursor: string | null }>(
      await client.callTool({ name: "sandbox_list", arguments: { limit: 1 } }),
    );
    await expect(
      services.sandboxList.list("another-principal", {
        cursor: page.next_cursor ?? undefined,
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("audit wiring", () => {
  it("exposes a null audit when disabled and creates no file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-audit-off-"));
    scratchDirectoriesMcp.push(directory);
    const { services } = await connectTools({
      audit: { enabled: false },
      auditDataDirectory: directory,
    });
    expect(services.audit).toBeNull();
    const entries = await readdir(directory);
    expect(entries).not.toContain("audit.jsonl");
  });

  it("exposes an audit and creates the file when enabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-audit-on-"));
    scratchDirectoriesMcp.push(directory);
    const { services } = await connectTools({
      audit: { enabled: true },
      auditDataDirectory: directory,
    });
    expect(services.audit).not.toBeNull();
    const deadline = Date.now() + 2_000;
    let entries: string[] = [];
    while (Date.now() < deadline) {
      entries = await readdir(directory);
      if (entries.includes("audit.jsonl")) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(entries).toContain("audit.jsonl");
  });

  it("records every mutating call at the choke point only", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-audit-hook-"));
    scratchDirectoriesMcp.push(directory);
    const { services } = await connectTools({
      audit: { enabled: true },
      auditDataDirectory: directory,
    });
    const backend = createServiceToolBackend(services);
    const audit = services.audit;
    if (!audit) throw new Error("audit must be enabled for this test");

    const created = (await backend.callTool("sandbox_create", {})) as {
      sandbox: { sandbox_id: string };
    };
    const sandboxId = created.sandbox.sandbox_id;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const status = (await backend.callTool("sandbox_status", { sandbox_id: sandboxId })) as {
        sandbox: { state: string };
      };
      if (status.sandbox.state === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    const write = (await backend.callTool("sandbox_file_write", {
      sandbox_id: sandboxId,
      path: "/workspace/hello.txt",
      data_b64: Buffer.from("hi").toString("base64"),
    })) as { size_bytes: number };

    await expect(
      backend.callTool("sandbox_snapshot_create", { sandbox_id: sandboxId }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });

    await backend.callTool("sandbox_file_read", {
      sandbox_id: sandboxId,
      path: "/workspace/hello.txt",
    });

    await backend.callTool("sandbox_exec", {
      sandbox_id: sandboxId,
      command: "echo classified",
    });

    const records = await audit.readAll();
    const toolsCalled = records.map((record) => record.tool);
    expect(toolsCalled).toEqual([
      "sandbox_create",
      "sandbox_file_write",
      "sandbox_snapshot_create",
      "sandbox_exec",
    ]);
    const writeRecord = records[1];
    expect(writeRecord.ok).toBe(true);
    expect(writeRecord.sandbox_id).toBe(sandboxId);
    expect(writeRecord.bytes).toBe(write.size_bytes);
    const refused = records[2];
    expect(refused.ok).toBe(false);
    expect(refused.error_code).toBe("UNSUPPORTED_CAPABILITY");
    const execRecord = records[3];
    expect(execRecord.duration_ms).toBeGreaterThanOrEqual(0);
    expect(execRecord.command).toBeUndefined();
    expect(execRecord.isolation).toBeUndefined();
    const execOutput = (await backend.callTool("sandbox_exec", {
      sandbox_id: sandboxId,
      command: "echo again",
    })) as { job_id: string };
    const secondExec = (await audit.readAll()).at(-1);
    expect(secondExec?.job_id).toBe(execOutput.job_id);
  });

  it("records commands when record_commands is on", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-audit-cmd-"));
    scratchDirectoriesMcp.push(directory);
    const { services } = await connectTools({
      audit: { enabled: true, recordCommands: true },
      auditDataDirectory: directory,
    });
    const backend = createServiceToolBackend(services);
    const audit = services.audit;
    if (!audit) throw new Error("audit must be enabled for this test");
    const created = (await backend.callTool("sandbox_create", {})) as {
      sandbox: { sandbox_id: string };
    };
    const sandboxId = created.sandbox.sandbox_id;
    await backend.callTool("sandbox_file_write", {
      sandbox_id: sandboxId,
      path: "/workspace/hello.txt",
      data_b64: Buffer.from("hi").toString("base64"),
    });
    const records = await audit.readAll();
    const writeRecord = records[1];
    expect(writeRecord.paths).toEqual(["/workspace/hello.txt"]);
  });
});

describe("audit created-id coverage", () => {
  it("records created terminal and snapshot ids from results", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-audit-ids-"));
    scratchDirectoriesMcp.push(directory);
    const { services } = await connectTools({
      allowSnapshots: true,
      allowAgentTerminal: true,
      audit: { enabled: true },
      auditDataDirectory: directory,
    });
    const audit = services.audit;
    if (!audit) throw new Error("audit must be enabled for this test");
    const backend = createServiceToolBackend(services);
    const created = (await backend.callTool("sandbox_create", {})) as {
      sandbox: { sandbox_id: string };
    };
    const sandboxId = created.sandbox.sandbox_id;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const status = (await backend.callTool("sandbox_status", { sandbox_id: sandboxId })) as {
        sandbox: { state: string };
      };
      if (status.sandbox.state === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const terminal = (await backend.callTool("sandbox_terminal_open", {
      sandbox_id: sandboxId,
    })) as { terminal_id: string };
    const snapshot = (await backend.callTool("sandbox_snapshot_create", {
      sandbox_id: sandboxId,
    })) as { snapshot_id: string };
    const records = await audit.readAll();
    const terminalRecord = records.find((record) => record.tool === "sandbox_terminal_open");
    const snapshotRecord = records.find((record) => record.tool === "sandbox_snapshot_create");
    expect(terminalRecord?.terminal_id).toBe(terminal.terminal_id);
    expect(snapshotRecord?.snapshot_id).toBe(snapshot.snapshot_id);
  });
});

describe("repo wiring", () => {
  async function readySandbox(backend: {
    callTool(name: string, input: unknown): Promise<unknown>;
  }) {
    const created = (await backend.callTool("sandbox_create", {})) as {
      sandbox: { sandbox_id: string };
    };
    const sandboxId = created.sandbox.sandbox_id;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const status = (await backend.callTool("sandbox_status", { sandbox_id: sandboxId })) as {
        sandbox: { state: string };
      };
      if (status.sandbox.state === "ready") return sandboxId;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error("sandbox never became ready");
  }

  it("opens a configured source and audits it without host paths", async () => {
    const hostRepo = await mkdtemp(join(tmpdir(), "bocal-repo-src-"));
    scratchDirectoriesMcp.push(hostRepo);
    await (await import("node:fs/promises")).writeFile(join(hostRepo, "readme.md"), "demo\n");
    const directory = await mkdtemp(join(tmpdir(), "bocal-repo-audit-"));
    scratchDirectoriesMcp.push(directory);
    const { services } = await connectTools({
      audit: { enabled: true },
      auditDataDirectory: directory,
      repoSources: [{ name: "demo", path: hostRepo }],
    });
    const backend = createServiceToolBackend(services);
    const sandboxId = await readySandbox(backend);
    const output = (await backend.callTool("sandbox_repo_open", {
      sandbox_id: sandboxId,
      source: "demo",
    })) as { files: number; repo_digest: string };
    expect(output.files).toBe(1);
    expect(output.repo_digest).toMatch(/^[0-9a-f]{64}$/);

    const audit = services.audit;
    if (!audit) throw new Error("audit must be enabled");
    const records = await audit.readAll();
    const openRecord = records.find((record) => record.tool === "sandbox_repo_open");
    expect(openRecord?.ok).toBe(true);
    expect(JSON.stringify(records)).not.toContain(hostRepo);
  });

  it("refuses an unconfigured source and a gated apply", async () => {
    const { services } = await connectTools();
    const backend = createServiceToolBackend(services);
    const sandboxId = await readySandbox(backend);
    await expect(
      backend.callTool("sandbox_repo_open", { sandbox_id: sandboxId, source: "nope" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(
      backend.callTool("sandbox_repo_apply", { sandbox_id: sandboxId }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    await expect(
      backend.callTool("sandbox_repo_diff", { sandbox_id: sandboxId }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("forgets the index on snapshot restore", async () => {
    const { services } = await connectTools({
      allowSnapshots: true,
      repoSources: [{ name: "demo", path: "/tmp/bocal-no-such-repo" }],
    });
    const backend = createServiceToolBackend(services);
    const sandboxId = await readySandbox(backend);
    const snapshot = (await backend.callTool("sandbox_snapshot_create", {
      sandbox_id: sandboxId,
    })) as { snapshot_id: string };
    // open requires the workspace to be empty AND the source to exist; use a
    // real temp repo so the index exists, then restore the empty snapshot.
    const hostRepo = await mkdtemp(join(tmpdir(), "bocal-repo-restore-"));
    scratchDirectoriesMcp.push(hostRepo);
    await (await import("node:fs/promises")).writeFile(join(hostRepo, "x.txt"), "x\n");
    const { services: withSources } = await connectTools({
      allowSnapshots: true,
      repoSources: [{ name: "demo", path: hostRepo }],
    });
    void withSources;
    const backend2 = createServiceToolBackend(services);
    void backend2;
    // Rebuild with both snapshot + repo on one services instance instead.
    const { services: combined } = await connectTools({
      allowSnapshots: true,
      repoSources: [{ name: "demo", path: hostRepo }],
    });
    const combinedBackend = createServiceToolBackend(combined);
    const sandboxId2 = await readySandbox(combinedBackend);
    await combinedBackend.callTool("sandbox_repo_open", { sandbox_id: sandboxId2, source: "demo" });
    const snapshot2 = (await combinedBackend.callTool("sandbox_snapshot_create", {
      sandbox_id: sandboxId2,
    })) as { snapshot_id: string };
    await combinedBackend.callTool("sandbox_file_write", {
      sandbox_id: sandboxId2,
      path: "/workspace/x.txt",
      data_b64: Buffer.from("mutated\n").toString("base64"),
      overwrite: true,
    });
    await combinedBackend.callTool("sandbox_snapshot_restore", {
      snapshot_id: snapshot2.snapshot_id,
      sandbox_id: sandboxId2,
    });
    await expect(
      combinedBackend.callTool("sandbox_repo_diff", { sandbox_id: sandboxId2 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    void snapshot;
  });
});

describe("warm handout wiring", () => {
  it("hands out a ready sandbox without request_id and boots with one", async () => {
    const { client, services } = await connectTools({
      warmSandboxes: 1,
      maxSandboxes: 4,
      warmCreateInput: { memory_mib: 64 },
    });
    const warmed = structured<{ sandbox: { state: string; sandbox_id: string } }>(
      await client.callTool({ name: "sandbox_create", arguments: {} }),
    ).sandbox;
    expect(warmed.state).toBe("ready");
    const fresh = structured<{ sandbox: { state: string } }>(
      await client.callTool({
        name: "sandbox_create",
        arguments: { request_id: "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b", memory_mib: 64 },
      }),
    ).sandbox;
    expect(fresh.state).toBe("creating");
    await client.close();
    await services.shutdown();
  }, 15_000);
});

describe("warm handout option match", () => {
  it("never hands out when the caller passes create options", async () => {
    const { client, services } = await connectTools({
      warmSandboxes: 1,
      maxSandboxes: 4,
      warmCreateInput: { memory_mib: 64 },
    });
    const explicit = structured<{ sandbox: { state: string } }>(
      await client.callTool({
        name: "sandbox_create",
        arguments: { memory_mib: 128 },
      }),
    ).sandbox;
    expect(explicit.state).toBe("creating");
    await client.close();
    await services.shutdown();
  }, 15_000);
});
