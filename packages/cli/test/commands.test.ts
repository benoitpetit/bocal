import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUDIT_FILE_NAME, AuditService } from "@bocal/mcp";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import { CLI_HELP, runOperatorCommand, waitForJob, waitForSandboxReady } from "../src/commands.js";

describe("CLI command dispatch", () => {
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
    expect(CLI_HELP).toContain("sandbox shell");
    expect(CLI_HELP).toContain("daemon start|status|stop");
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

describe("audit commands", () => {
  it("lists seeded records and filters by tool without the daemon", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-audit-"));
    auditScratch.push(directory);
    const audit = await AuditService.open({ auditPath: join(directory, AUDIT_FILE_NAME), clock: auditClock() });
    await audit.record({ tool: "sandbox_create", ok: true, duration_ms: 300, sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb" });
    await audit.record({ tool: "sandbox_exec", ok: true, duration_ms: 40, sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb" });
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
    const audit = await AuditService.open({ auditPath: join(directory, AUDIT_FILE_NAME), clock: auditClock() });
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
    const audit = await AuditService.open({ auditPath: join(directory, AUDIT_FILE_NAME), clock: auditClock() });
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
