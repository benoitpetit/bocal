import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "@bocal/core";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_CHAIN_ORIGIN, AUDIT_FILE_NAME, AuditService } from "../src/audit.js";

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "bocal-mcp-audit-"));
  scratch.push(path);
  return path;
}

function manualClock(): Clock {
  const monotonic = 10_000;
  const wall = Date.parse("2026-11-27T10:00:00Z");
  return {
    monotonicMs: () => monotonic,
    wallNow: () => new Date(wall),
    schedule: () => () => undefined,
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function digest(recordWithoutSha256: Record<string, unknown>): string {
  return createHash("sha256").update(canonical(recordWithoutSha256)).digest("hex");
}

function execPayload() {
  return {
    tool: "sandbox_exec" as const,
    ok: true,
    duration_ms: 5,
    sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    command: "secret-cmd",
  };
}

async function lines(path: string): Promise<string[]> {
  const raw = await readFile(path, "utf8");
  return raw.split("\n").filter((line) => line.length > 0);
}

describe("audit service", () => {
  it("writes a chained record", async () => {
    const auditPath = join(await directory(), AUDIT_FILE_NAME);
    const clock = manualClock();
    const service = await AuditService.open({ auditPath, clock });
    await service.record(execPayload());
    await service.record(execPayload());
    await service.close();

    const records = (await lines(auditPath)).map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(records).toHaveLength(2);
    expect(records[0].prev).toBe(AUDIT_CHAIN_ORIGIN);
    expect(records[1].prev).toBe(records[0].sha256);
    expect(records[0].seq).toBe(1);
    expect(records[1].seq).toBe(2);
    expect(records[0].ts).toBe("2026-11-27T10:00:00.000Z");
    for (const record of records) {
      const { sha256, ...rest } = record as { sha256: string };
      expect(digest(rest)).toBe(sha256);
    }
  });

  it("redacts commands and paths by default", async () => {
    const dir = await directory();
    const auditPath = join(dir, AUDIT_FILE_NAME);
    const redacting = await AuditService.open({ auditPath, clock: manualClock() });
    await redacting.record(execPayload());
    await redacting.close();
    const raw = await readFile(auditPath, "utf8");
    expect(raw).not.toContain("secret-cmd");
    expect(raw).not.toContain("command");

    const revealing = await AuditService.open({
      auditPath: join(dir, "revealing", AUDIT_FILE_NAME),
      clock: manualClock(),
      recordCommands: true,
    });
    await revealing.record(execPayload());
    await revealing.close();
    expect(await readFile(join(dir, "revealing", AUDIT_FILE_NAME), "utf8")).toContain("secret-cmd");
  });

  it("rotates at max_bytes keeping the chain", async () => {
    const auditPath = join(await directory(), AUDIT_FILE_NAME);
    const service = await AuditService.open({ auditPath, clock: manualClock(), maxBytes: 2048 });
    for (let index = 0; index < 40; index += 1) {
      await service.record(execPayload());
      if (
        await stat(`${auditPath}.1`).then(
          () => true,
          () => false,
        )
      )
        break;
    }
    await service.record(execPayload());
    await service.close();

    const verifier = await AuditService.open({ auditPath, clock: manualClock() });
    const report = await verifier.verify();
    await verifier.close();
    expect(report.ok).toBe(true);
    expect(report.files).toHaveLength(2);
    expect(report.records).toBe(
      (await lines(`${auditPath}.1`)).length + (await lines(auditPath)).length,
    );
  });

  it("verify detects an edited record", async () => {
    const auditPath = join(await directory(), AUDIT_FILE_NAME);
    const service = await AuditService.open({ auditPath, clock: manualClock() });
    await service.record(execPayload());
    await service.record(execPayload());
    await service.close();

    const raw = await lines(auditPath);
    const edited = raw.map((line, index) =>
      index === 0 ? line.replace('"ok":true', '"ok":false') : line,
    );
    await writeFile(auditPath, edited.join("\n") + "\n");

    const verifier = await AuditService.open({ auditPath, clock: manualClock(), create: false });
    const report = await verifier.verify();
    await verifier.close();
    expect(report.ok).toBe(false);
    expect(report.first_gap?.seq).toBe(1);
  });

  it("open truncates a partial trailing line", async () => {
    const auditPath = join(await directory(), AUDIT_FILE_NAME);
    const service = await AuditService.open({ auditPath, clock: manualClock() });
    await service.record(execPayload());
    await service.close();
    await writeFile(auditPath, (await readFile(auditPath, "utf8")) + '{"seq":3,');
    const opener = await AuditService.open({ auditPath, clock: manualClock() });
    await opener.close();
    const verifier = await AuditService.open({ auditPath, clock: manualClock(), create: false });
    const report = await verifier.verify();
    await verifier.close();
    expect(report.ok).toBe(true);
    expect((await lines(auditPath)).every((line) => line.endsWith("}"))).toBe(true);
  });

  it("record never throws on write failure", async () => {
    const directoryPath = await directory();
    const failures: string[] = [];
    const service = await AuditService.open({
      auditPath: directoryPath,
      clock: manualClock(),
      onFailure: (reason) => failures.push(reason),
    });
    await expect(service.record(execPayload())).resolves.toBeUndefined();
    expect(service.writeFailures).toBeGreaterThan(0);
    expect(failures.length).toBeGreaterThan(0);
    await service.close();
  });

  it("file mode is 0600 and symlinks are refused", async () => {
    const dir = await directory();
    const auditPath = join(dir, AUDIT_FILE_NAME);
    const service = await AuditService.open({ auditPath, clock: manualClock() });
    await service.record(execPayload());
    await service.close();
    const info = await stat(auditPath);
    expect(info.mode & 0o777).toBe(0o600);

    const victim = join(await directory(), "victim.jsonl");
    await rename(auditPath, victim);
    await symlink(victim, auditPath);
    await expect(AuditService.open({ auditPath, clock: manualClock() })).rejects.toThrow();
  });
});

describe("audit service hardening", () => {
  it("serializes concurrent records into one intact chain", async () => {
    const auditPath = join(await directory(), AUDIT_FILE_NAME);
    const service = await AuditService.open({ auditPath, clock: manualClock() });
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        service.record({ tool: "sandbox_exec", ok: true, duration_ms: index }),
      ),
    );
    await service.close();
    const verifier = await AuditService.open({ auditPath, clock: manualClock(), create: false });
    const report = await verifier.verify();
    await verifier.close();
    expect(report).toMatchObject({ ok: true, records: 5 });
  });

  it("keeps the record that triggers rotation", async () => {
    const auditPath = join(await directory(), AUDIT_FILE_NAME);
    const service = await AuditService.open({ auditPath, clock: manualClock(), maxBytes: 1_500 });
    for (let index = 0; index < 12; index += 1) {
      await service.record({ tool: "sandbox_exec", ok: true, duration_ms: index });
    }
    await service.close();
    const reopened = await AuditService.open({ auditPath, clock: manualClock(), create: false });
    const records = await reopened.readAll();
    expect(records).toHaveLength(12);
    expect(await reopened.verify()).toMatchObject({ ok: true, records: 12 });
    await reopened.close();
  });

  it("truncates a partial write away so the chain stays repairable", async () => {
    const auditPath = join(await directory(), AUDIT_FILE_NAME);
    const service = await AuditService.open({ auditPath, clock: manualClock() });
    await service.record({ tool: "sandbox_exec", ok: true, duration_ms: 1 });

    const internals = service as unknown as {
      handle: import("node:fs/promises").FileHandle | null;
    };
    const real = internals.handle;
    if (real === null) throw new Error("handle must be open");
    internals.handle = {
      writeFile: async () => {
        await real.writeFile('{"seq":2,"torn');
        throw new Error("synthetic EIO");
      },
      stat: real.stat.bind(real),
      close: real.close.bind(real),
    } as unknown as import("node:fs/promises").FileHandle;

    await service.record({ tool: "sandbox_exec", ok: true, duration_ms: 2 });
    await service.record({ tool: "sandbox_exec", ok: true, duration_ms: 3 });
    await service.close();

    const reopened = await AuditService.open({ auditPath, clock: manualClock(), create: false });
    const report = await reopened.verify();
    expect(report).toMatchObject({ ok: true, records: 2 });
    const raw = await readFile(auditPath, "utf8");
    expect(raw).not.toContain("torn");
    await reopened.close();
  });
});
