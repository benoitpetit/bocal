import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseOperatorConfig } from "../src/config.js";
import { auditWritableCheck, inspectDoctor } from "../src/doctor.js";

const scratchDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    scratchDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("doctor", () => {
  it("accepts an HTTPS allowlist configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-"));
    scratchDirectories.push(directory);
    const config = parseOperatorConfig({
      network: "allowlist",
      network_allowlist: ["https://example.com"],
    });
    const report = await inspectDoctor({ dataDirectory: directory, config });
    expect(report.checks.find((check) => check.name === "network")).toMatchObject({
      status: "ok",
    });
  });

  it("reports allowed capabilities from operator config", () => {
    const config = parseOperatorConfig({ allowed_capabilities: ["shell.exec"] });
    expect(config.allowed_capabilities).toEqual(["shell.exec"]);
  });

  it("reports the effective host isolation mode", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-"));
    scratchDirectories.push(directory);

    const report = await inspectDoctor({
      dataDirectory: directory,
      hostIsolationReport: {
        mode: "required",
        status: "active",
        detail: "Hardened systemd worker scope is active.",
      },
    });
    expect(report.checks.find((check) => check.name === "host_isolation")).toMatchObject({
      status: "ok",
      detail: "Hardened systemd worker scope is active.",
    });
  });

  it("reports the mandatory access control state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-"));
    scratchDirectories.push(directory);

    const report = await inspectDoctor({
      dataDirectory: directory,
      hostIsolationReport: {
        mode: "disabled",
        status: "disabled",
        detail: "Host isolation is disabled.",
      },
      mandatoryAccessControl: {
        kind: "apparmor",
        confined: true,
        detail: "AppArmor profile bocal-worker (enforce) is active.",
      },
    });
    expect(report.checks.find((check) => check.name === "mandatory_access_control")).toMatchObject({
      status: "ok",
      detail: "AppArmor profile bocal-worker (enforce) is active.",
    });
  });

  it("reports missing image prerequisites and never downloads or builds implicitly", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-"));
    scratchDirectories.push(directory);

    const report = await inspectDoctor({ dataDirectory: directory });
    expect(report.checks.find((check) => check.name === "runtime")).toMatchObject({
      status: "ok",
      detail: expect.stringMatching(/unkernel.*aarch64/i),
    });
    expect(report.checks.find((check) => check.name === "image")?.status).toBe("missing");
    expect(report.checks.find((check) => check.name === "image")?.detail).toMatch(
      /bocal-unkernel-aarch64-v1.*aarch64/i,
    );
    expect(report.checks.find((check) => check.name === "guest_boot")?.status).toBe("not_run");
    expect(await readdir(directory)).toEqual(["tmp"]);
  });
});

describe("doctor audit_writable", () => {
  it("reports ok on a fresh data directory with default config", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-audit-"));
    scratchDirectories.push(directory);
    const report = await inspectDoctor({ dataDirectory: directory });
    expect(report.checks.find((check) => check.name === "audit_writable")).toMatchObject({
      status: "ok",
    });
  });

  it("warns when the audit is disabled by the operator", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-audit-off-"));
    scratchDirectories.push(directory);
    const report = await inspectDoctor({
      dataDirectory: directory,
      config: parseOperatorConfig({ audit: { enabled: false } }),
    });
    expect(report.checks.find((check) => check.name === "audit_writable")).toMatchObject({
      status: "warning",
      detail: expect.stringContaining("Audit disabled by operator"),
    });
  });

  it("fails when the data directory cannot host the audit file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-audit-ro-"));
    scratchDirectories.push(directory);
    const readOnly = join(directory, "ro");
    const fs = await import("node:fs/promises");
    await fs.mkdir(readOnly, { mode: 0o555 });
    const check = await auditWritableCheck(parseOperatorConfig({}), readOnly);
    expect(check).toMatchObject({ status: "failed" });
  });
});

describe("doctor repo_apply", () => {
  it("warns when repository apply-back is enabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-repo-"));
    scratchDirectories.push(directory);
    const report = await inspectDoctor({
      dataDirectory: directory,
      config: parseOperatorConfig({ allow_repo_apply: true }),
    });
    expect(report.checks.find((check) => check.name === "repo_apply")).toMatchObject({
      status: "warning",
    });
  });

  it("reports ok when repository apply-back is disabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-repo-off-"));
    scratchDirectories.push(directory);
    const report = await inspectDoctor({ dataDirectory: directory });
    expect(report.checks.find((check) => check.name === "repo_apply")).toMatchObject({
      status: "ok",
    });
  });
});
