import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildConfiguredWorkerSandboxInvocation,
  buildWorkerSandboxInvocation,
  normalizeHostIsolationMode,
  parseSubidFile,
  resolveHostIsolation,
  resourceLimitExitReason,
} from "../src/host-isolation.js";
import {
  buildSystemdScopeArgs,
  buildSystemdWorkerInvocation,
  describeHostIsolation,
  probeSetprivSeccompSupport,
} from "../src/host-resources.js";
import { WorkerSupervisor } from "../src/supervisor.js";

const scratchDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    scratchDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("worker host isolation", () => {
  it("keeps bounded cgroup properties on the systemd scope", () => {
    const args = buildSystemdScopeArgs("bocal-unkernel-worker-1.scope", ["/usr/bin/true"]);

    expect(args).toContain("--property=MemoryMax=1024M");
    expect(args).toContain("--property=CPUQuota=100%");
    expect(args).toContain("--property=TasksMax=128");
    expect(args.at(-1)).toBe("/usr/bin/true");
  });

  it("propagates the namespace-wrapped worker through the systemd invocation", () => {
    const invocation = buildSystemdWorkerInvocation({
      unitName: "bocal-unkernel-worker-2.scope",
      systemdRunPath: "/usr/bin/systemd-run",
      nodePath: "/usr/bin/unshare",
      envPath: "/usr/bin/env",
      managerEnvironment: { PATH: "/usr/bin:/bin" },
      workerEnvironment: { PATH: "/usr/bin:/bin", LANG: "C", TZ: "UTC" },
      workerArgs: ["--user", "--map-root-user", "--", "/bin/bash", "-c", 'exec "$1"', "x"],
    });

    expect(invocation.execPath).toBe("/usr/bin/systemd-run");
    expect(invocation.execArgv).toContain("NODE_CHANNEL_FD=3");
    expect(invocation.execArgv).toContain("/usr/bin/unshare");
    expect(invocation.execArgv).toContain("--map-root-user");
    expect(invocation.env).toEqual({ PATH: "/usr/bin:/bin" });
  });

  it("guards optional read-only mounts when the source path is absent", () => {
    const invocation = buildWorkerSandboxInvocation({
      unsharePath: "/usr/bin/unshare",
      bashPath: "/bin/bash",
      setprivPath: "/usr/bin/setpriv",
      seccompFilterPath: "/home/ben/.local/share/bocal/tmp/bocal-seccomp-test.bpf",
      workerIdentity: {
        hostUid: 1000,
        hostGid: 1000,
        workerUid: 100000,
        workerGid: 100000,
      },
      nodePath: "/usr/bin/node",
      packageRoot: "/home/ben/workspace/bocal/packages/runtime-unkernel",
      repositoryRoot: "/home/ben/workspace/bocal",
      imageDirectory: "/home/ben/workspace/bocal/.build/unkernel-image/distro",
      trustedManifestPath: "/home/ben/workspace/bocal/images/unkernel-aarch64-v1/manifest.json",
      homeDirectory: "/home/ben",
    });
    const script = JSON.stringify(invocation);
    expect(script).toContain("if [ -e '/lib64' ]");
    expect(script).toContain("if [ -e '/lib' ]");
    expect(script).toContain("if [ -e '/usr' ]");
    expect(script).toContain("mount --bind '/etc' '/etc'");
  });

  it("builds a worker sandbox that unshares namespaces and applies rlimits", () => {
    const invocation = buildWorkerSandboxInvocation({
      unsharePath: "/usr/bin/unshare",
      bashPath: "/bin/bash",
      setprivPath: "/usr/bin/setpriv",
      seccompFilterPath: "/home/ben/.local/share/bocal/tmp/bocal-seccomp-test.bpf",
      workerIdentity: {
        hostUid: 1000,
        hostGid: 1000,
        workerUid: 100000,
        workerGid: 100000,
      },
      nodePath: "/usr/bin/node",
      packageRoot: "/home/ben/workspace/bocal/packages/runtime-unkernel",
      repositoryRoot: "/home/ben/workspace/bocal",
      imageDirectory: "/home/ben/workspace/bocal/.build/unkernel-image/distro",
      trustedManifestPath: "/home/ben/workspace/bocal/images/unkernel-aarch64-v1/manifest.json",
      homeDirectory: "/home/ben",
    });

    expect(invocation.execPath).toBe("/usr/bin/unshare");
    expect(invocation.execArgv).toEqual(
      expect.arrayContaining([
        "--user",
        "--mount",
        "--pid",
        "--fork",
        "--net",
        "--kill-child",
        "--propagation",
        "private",
      ]),
    );
    const script = invocation.execArgv.find((part) => part.includes("ulimit -n 64"));
    expect(script).toContain("ulimit -u 128");
    expect(script).toContain("ulimit -c 0");
    expect(script).toContain("--no-new-privs");
    expect(script).toContain(
      "/usr/bin/cp -a '/home/ben/.local/share/bocal/tmp/bocal-seccomp-test.bpf' /tmp/bocal-trusted/seccomp.bpf",
    );
    expect(script).toContain("--seccomp-filter /tmp/bocal-trusted/seccomp.bpf");
    expect(invocation.execArgv).toEqual(
      expect.arrayContaining([
        "--map-users",
        "0:1000:1",
        "--map-users",
        "1:100000:1",
        "--map-groups",
        "0:1000:1",
        "--map-groups",
        "1:100000:1",
      ]),
    );
    expect(script).toContain("--reuid 1 --regid 1 --clear-groups");
    expect(script).toContain("chown -R 1:1 /tmp/bocal-image");
    expect(script).toContain("/tmp/bocal-trusted/manifest.json");
    expect(script.indexOf("/tmp/bocal-trusted/seccomp.bpf")).toBeLessThan(
      script.indexOf("mount -t tmpfs tmpfs '/home/ben'"),
    );
    expect(invocation.execArgv.at(-1)).toBe("/usr/bin/node");
  });

  it("uses bundled worker paths and masks the host home for an installed package", () => {
    const repositoryRoot = "/tmp/bocal-package/node_modules";
    const workerEntryPath =
      "/tmp/bocal-package/node_modules/bocal/node_modules/@bocal/runtime-unkernel/dist/worker.js";
    const trustedManifestPath =
      "/tmp/bocal-package/resources/bocal-unkernel-aarch64-v1/manifest.json";
    const input = {
      unsharePath: "/usr/bin/unshare",
      bashPath: "/bin/bash",
      setprivPath: "/usr/bin/setpriv",
      seccompFilterPath: "/tmp/bocal-seccomp-test.bpf",
      workerIdentity: {
        hostUid: 1000,
        hostGid: 1000,
        workerUid: 100000,
        workerGid: 100000,
      },
      nodePath: "/usr/bin/node",
      packageRoot: "/tmp/bocal-package/node_modules/bocal/node_modules/@bocal/runtime-unkernel",
      repositoryRoot,
      imageDirectory: "/tmp/bocal-package/data/images/bocal-unkernel-aarch64-v1",
      trustedManifestPath,
      workerEntryPath,
      homeDirectory: "/home/ben",
    };
    const invocation = buildConfiguredWorkerSandboxInvocation(input);

    const script = invocation.execArgv.find((part) => part.includes("ulimit -n 64"));
    expect(script).toContain(
      `/usr/bin/cp -a '${trustedManifestPath}' /tmp/bocal-trusted/manifest.json`,
    );
    expect(script).not.toContain(`${repositoryRoot}/images/unkernel-aarch64-v1/manifest.json`);
    expect(script).toContain(
      "mount --bind '/tmp/bocal-package/node_modules' '/tmp/bocal-repo/node_modules'",
    );
    expect(script).toContain(
      `-- "$1" '/tmp/bocal-repo/node_modules/bocal/node_modules/@bocal/runtime-unkernel/dist/worker.js'`,
    );
    expect(script).toContain("mount -t tmpfs tmpfs '/home/ben'");
    expect(script).toContain("cd /tmp/bocal-worker");
  });

  it("recognizes a SIGKILL under cgroup control as a likely resource limit", () => {
    expect(resourceLimitExitReason({ code: null, signal: "SIGKILL" }, "systemd-cgroup")).toBe(
      "cgroup-limit",
    );
    expect(resourceLimitExitReason({ code: null, signal: "SIGTERM" }, "systemd-cgroup")).toBe(
      undefined,
    );
    expect(resourceLimitExitReason({ code: null, signal: "SIGKILL" }, "none")).toBe(undefined);
  });

  it("parses the first subordinate UID/GID range for the current operator", () => {
    const content = "# comment\nalice:100000:65536\nbob:200000:65536\n";
    expect(parseSubidFile(content, "bob")).toEqual({ start: 200000, count: 65536 });
    expect(parseSubidFile(content, "carol")).toBeUndefined();
    expect(parseSubidFile("alice:not-a-number:65536\n", "alice")).toBeUndefined();
  });

  it("detects whether setpriv supports raw seccomp filters", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-setpriv-probe-"));
    scratchDirectories.push(directory);
    const supported = join(directory, "supported");
    const unsupported = join(directory, "unsupported");
    await writeFile(supported, '#!/bin/sh\necho "  --seccomp-filter file"\n', { mode: 0o700 });
    await writeFile(unsupported, '#!/bin/sh\necho "Usage: setpriv"\nexit 1\n', { mode: 0o700 });
    await chmod(supported, 0o700);
    await chmod(unsupported, 0o700);

    await expect(probeSetprivSeccompSupport(supported, { PATH: "/usr/bin:/bin" })).resolves.toBe(
      true,
    );
    await expect(probeSetprivSeccompSupport(unsupported, { PATH: "/usr/bin:/bin" })).resolves.toBe(
      false,
    );
  });

  it("accepts only the two host isolation modes", () => {
    expect(normalizeHostIsolationMode(undefined)).toBe("best-effort");
    expect(normalizeHostIsolationMode("required")).toBe("required");
    expect(normalizeHostIsolationMode("disabled")).toBe("disabled");
    expect(() => normalizeHostIsolationMode("strict")).toThrow(/host isolation/i);
  });

  it("rejects an invalid supervisor isolation mode before any worker starts", () => {
    expect(
      () =>
        new WorkerSupervisor(1, {
          hostResourceLimits: "disabled",
          hostIsolation: "strict" as "best-effort",
        }),
    ).toThrow(/host isolation/i);
  });

  it("exposes the configured isolation mode on the supervisor", () => {
    const supervisor = new WorkerSupervisor(1, {
      hostResourceLimits: "disabled",
      hostIsolation: "required",
    });

    expect(supervisor.hostIsolationMode).toBe("required");
    expect(supervisor.hostIsolationStatus).toBe("disabled");
  });

  it("refuses to start a required-isolation worker when cgroup controls are disabled", async () => {
    const supervisor = new WorkerSupervisor(1, {
      hostResourceLimits: "disabled",
      hostIsolation: "required",
    });

    await expect(supervisor.start(64)).rejects.toThrow(/cgroup/i);
    expect(supervisor.pid).toBeUndefined();
  });

  it("activates an isolated scope only when the probe confirms support", () => {
    const resolution = resolveHostIsolation({
      platform: "linux",
      resourceMode: "auto",
      mode: "best-effort",
      systemdAvailable: true,
      isolationAvailable: true,
    });

    expect(resolution).toEqual({ status: "active", enabled: true });
  });

  it("fails closed in required mode when the isolation probe is unavailable", () => {
    const resolution = resolveHostIsolation({
      platform: "linux",
      resourceMode: "auto",
      mode: "required",
      systemdAvailable: true,
      isolationAvailable: false,
    });

    expect(resolution.enabled).toBe(false);
    expect(resolution.error).toMatch(/host isolation/i);
  });

  it("requires cgroup resource controls for required host isolation", () => {
    const resolution = resolveHostIsolation({
      platform: "linux",
      resourceMode: "disabled",
      mode: "required",
      systemdAvailable: true,
      isolationAvailable: true,
    });

    expect(resolution.error).toMatch(/cgroup/i);
  });

  it("describes an active isolated scope from probe results", async () => {
    const report = await describeHostIsolation("required", {
      platform: "linux",
      resourceControlsAvailable: true,
      isolationAvailable: true,
      managerEnvironment: { PATH: "/usr/bin:/bin" },
    });

    expect(report).toEqual({
      mode: "required",
      status: "active",
      detail: "Hardened systemd worker scope is active.",
    });
  });

  it("describes an unavailable required scope without claiming isolation", async () => {
    const report = await describeHostIsolation("required", {
      platform: "linux",
      resourceControlsAvailable: true,
      isolationAvailable: false,
      managerEnvironment: { PATH: "/usr/bin:/bin" },
    });

    expect(report).toMatchObject({ mode: "required", status: "unavailable" });
    expect(report.detail).toMatch(/required|unavailable/i);
  });
});
