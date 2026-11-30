import { describe, expect, it } from "vitest";
import {
  buildWorkerSandboxInvocation,
  normalizeHostIsolationMode,
  resolveHostIsolation,
} from "../src/host-isolation.js";
import {
  buildSystemdScopeArgs,
  buildSystemdWorkerInvocation,
  describeHostIsolation,
} from "../src/host-resources.js";
import { WorkerSupervisor } from "../src/supervisor.js";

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

  it("builds a worker sandbox that unshares namespaces and applies rlimits", () => {
    const invocation = buildWorkerSandboxInvocation({
      unsharePath: "/usr/bin/unshare",
      bashPath: "/bin/bash",
      setprivPath: "/usr/bin/setpriv",
      seccompFilterPath: "/tmp/bocal-seccomp-test.bpf",
      nodePath: "/usr/bin/node",
      packageRoot: "/home/ben/workspace/bocal/packages/runtime-unkernel",
      repositoryRoot: "/home/ben/workspace/bocal",
      imageDirectory: "/home/ben/workspace/bocal/.build/unkernel-image/distro",
      homeDirectory: "/home/ben",
    });

    expect(invocation.execPath).toBe("/usr/bin/unshare");
    expect(invocation.execArgv).toEqual(
      expect.arrayContaining([
        "--user",
        "--map-root-user",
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
    expect(script).toContain("--seccomp-filter '/tmp/bocal-seccomp-test.bpf'");
    expect(invocation.execArgv.at(-1)).toBe("/usr/bin/node");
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
