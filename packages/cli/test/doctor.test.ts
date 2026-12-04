import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNKERNEL_RUNTIME_VERSION } from "@bocal/protocol";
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

describe("doctor third-party images", () => {
  it("reports a fetched third-party image ok and names its signer", async () => {
    const { generateKeyPairSync, createHash, createPrivateKey, sign } = await import("node:crypto");
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-tp-"));
    scratchDirectories.push(directory);
    const keys = generateKeyPairSync("ed25519");
    const publicDer = keys.publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const rootfs = Buffer.from("third party rootfs");
    const manifest = {
      id: "demo",
      arch: "aarch64",
      runtime: "unkernel",
      runtime_version: UNKERNEL_RUNTIME_VERSION,
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "bocal.erofs",
        size_bytes: rootfs.length,
        sha256: createHash("sha256").update(rootfs).digest("hex"),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    delete (manifest as Record<string, unknown>).signature;
    const canonical = Buffer.from(
      (await import("@bocal/protocol")).canonicalJson(manifest),
      "utf8",
    );
    const signature = sign(
      null,
      canonical,
      createPrivateKey({
        key: keys.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer,
        format: "der",
        type: "pkcs8",
      }),
    );
    const imagesDirectory = join(directory, "images", "demo");
    const fs = await import("node:fs/promises");
    await fs.mkdir(imagesDirectory, { recursive: true, mode: 0o700 });
    const manifestBytes = Buffer.from(
      JSON.stringify({ ...manifest, signature: signature.toString("base64") }),
      "utf8",
    );
    await fs.writeFile(join(imagesDirectory, "manifest.json"), manifestBytes, { mode: 0o600 });
    await fs.writeFile(join(imagesDirectory, "bocal.erofs"), rootfs, { mode: 0o600 });
    await fs.writeFile(
      join(imagesDirectory, "provenance.json"),
      JSON.stringify({
        image_id: "demo",
        manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
        signer: "demo-key",
        source: "fixture",
        fetched_at: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    const report = await inspectDoctor({
      dataDirectory: directory,
      config: parseOperatorConfig({
        allowed_images: ["demo", "bocal-unkernel-aarch64-v1"],
        image_trust_keys: [{ name: "demo-key", public_key: publicDer.toString("base64") }],
      }),
    });
    const imageCheck = report.checks.find((check) => check.name === "image");
    expect(imageCheck).toMatchObject({ status: "ok" });
    expect(imageCheck?.detail).toContain("demo-key");
  });

  it("reports a tampered third-party image invalid", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-tampered-"));
    scratchDirectories.push(directory);
    const fs = await import("node:fs/promises");
    const imagesDirectory = join(directory, "images", "demo");
    await fs.mkdir(imagesDirectory, { recursive: true, mode: 0o700 });
    await fs.writeFile(join(imagesDirectory, "manifest.json"), Buffer.from('{"id":"demo"}'), {
      mode: 0o600,
    });
    await fs.writeFile(join(imagesDirectory, "bocal.erofs"), Buffer.from("x"), { mode: 0o600 });
    await fs.writeFile(join(imagesDirectory, "provenance.json"), Buffer.from("{}"), {
      mode: 0o600,
    });

    const report = await inspectDoctor({ dataDirectory: directory });
    const imageCheck = report.checks.find((check) => check.name === "image");
    expect(imageCheck).toMatchObject({ status: "invalid" });
  });
});

describe("doctor darwin degraded isolation", () => {
  it("stays ready with a warning when isolation is unavailable in best-effort mode", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-darwin-"));
    scratchDirectories.push(directory);
    const report = await inspectDoctor({
      dataDirectory: directory,
      hostIsolationReport: {
        mode: "best-effort",
        status: "unavailable",
        detail: "Host isolation is only available on Linux.",
      },
    });
    expect(report.checks.find((check) => check.name === "host_isolation")).toMatchObject({
      status: "warning",
      detail: "Host isolation is only available on Linux.",
    });
    // the degraded isolation itself must never be the readiness blocker:
    // the only non-ok/non-warning checks are the missing official image and
    // its deferred boot probe.
    expect(
      report.checks
        .filter((check) => check.status !== "ok" && check.status !== "warning")
        .map((check) => check.name),
    ).toEqual(["image", "guest_boot"]);
  });

  it("fails closed when required isolation is unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-required-"));
    scratchDirectories.push(directory);
    const report = await inspectDoctor({
      dataDirectory: directory,
      hostIsolationReport: {
        mode: "required",
        status: "unavailable",
        detail: "Required host isolation is only available on Linux.",
      },
    });
    expect(report.checks.find((check) => check.name === "host_isolation")).toMatchObject({
      status: "failed",
    });
    expect(report.ready).toBe(false);
  });
});

describe("doctor port_publish", () => {
  it("warns when the privileged mode is enabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-doctor-port-"));
    scratchDirectories.push(directory);
    const report = await inspectDoctor({
      dataDirectory: directory,
      config: parseOperatorConfig({ allow_ports: true }),
    });
    expect(report.checks.find((check) => check.name === "port_publish")).toMatchObject({
      status: "warning",
    });
  });
});
