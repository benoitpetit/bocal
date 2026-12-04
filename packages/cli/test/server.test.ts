import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultOperatorConfig } from "../src/config.js";
import { createOperatorServices, createRecoveredOperatorServices } from "../src/server.js";

const scratchDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    scratchDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("operator services", () => {
  it("restores persisted sandboxes through the operator service factory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-recovery-"));
    scratchDirectories.push(directory);
    const sandboxId = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
    const sandbox = {
      sandbox_id: sandboxId,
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
    const { createFileRecoveryStore } = await import("@bocal/mcp");
    await createFileRecoveryStore(directory).save({
      ownerId: "8bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      sandbox,
    });

    const services = await createRecoveredOperatorServices({
      config: defaultOperatorConfig(),
      dataDirectory: directory,
      logLevel: "silent",
    });
    try {
      const status = await services.sandboxes.status(
        "8bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        sandboxId,
      );
      expect(status.sandbox.state).toBe("failed");
    } finally {
      await services.shutdown();
    }
  });

  it("passes the host isolation report through to MCP capabilities", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-server-"));
    scratchDirectories.push(directory);
    const hostIsolation = {
      mode: "required" as const,
      status: "active" as const,
      detail: "Hardened systemd worker scope is active.",
    };

    const services = await createOperatorServices({
      config: defaultOperatorConfig(),
      dataDirectory: directory,
      hostIsolation,
    });
    try {
      expect(services.capabilities().host_isolation).toEqual(hostIsolation);
    } finally {
      await services.shutdown();
    }
  });
});

describe("operator services audit mapping", () => {
  it("maps snake_case audit config to the camelCase writer", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-audit-map-"));
    scratchDirectories.push(directory);
    const { parseOperatorConfig } = await import("../src/config.js");
    const config = parseOperatorConfig({ audit: { record_commands: true } });
    const services = await createOperatorServices({ config, dataDirectory: directory });
    try {
      if (!services.audit) throw new Error("audit must be enabled by default");
      await services.audit.record({
        tool: "sandbox_exec",
        ok: true,
        duration_ms: 1,
        command: "topsecret-command",
      });
      const raw = await (await import("node:fs/promises")).readFile(
        join(directory, "audit.jsonl"),
        "utf8",
      );
      expect(raw).toContain("topsecret-command");
    } finally {
      await services.shutdown();
    }
  });
});
