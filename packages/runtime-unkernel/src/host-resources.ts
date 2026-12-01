import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  buildConfiguredWorkerSandboxInvocation,
  type HostIsolationMode,
  type HostIsolationReport,
  readWorkerIdentity,
  resolveHostIsolation,
} from "./host-isolation.js";
import { buildSeccompFilter } from "./seccomp.js";

export const WORKER_HOST_LIMITS = {
  memoryMax: "1024M",
  memorySwapMax: "0",
  cpuQuota: "100%",
  tasksMax: "128",
  noFile: "64",
  nProc: "128",
  core: "0",
} as const;

export const WORKER_IPC_FD = 3;

export interface SystemdWorkerInvocationInput {
  unitName: string;
  systemdRunPath?: string;
  nodePath: string;
  envPath: string;
  managerEnvironment: Record<string, string>;
  workerEnvironment: Record<string, string>;
  workerArgs?: string[];
}

export interface SystemdWorkerInvocation {
  execPath: string;
  execArgv: string[];
  env: Record<string, string>;
}

function validateCommand(command: string[]): void {
  if (command.length === 0 || command.some((part) => part.length === 0 || part.includes("\0"))) {
    throw new TypeError("Systemd worker command arguments must be non-empty strings without NUL.");
  }
}

export function buildSystemdScopeArgs(unitName: string, command: string[]): string[] {
  if (!/^[A-Za-z0-9_.:-]+\.scope$/.test(unitName)) {
    throw new TypeError("Systemd worker scope name is invalid.");
  }
  validateCommand(command);

  return [
    "--user",
    "--scope",
    "--quiet",
    `--unit=${unitName}`,
    `--property=MemoryMax=${WORKER_HOST_LIMITS.memoryMax}`,
    `--property=MemorySwapMax=${WORKER_HOST_LIMITS.memorySwapMax}`,
    `--property=CPUQuota=${WORKER_HOST_LIMITS.cpuQuota}`,
    `--property=TasksMax=${WORKER_HOST_LIMITS.tasksMax}`,
    "--",
    ...command,
  ];
}

function environmentArguments(environment: Record<string, string>): string[] {
  return Object.entries(environment).map(([name, value]) => {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      name === "NODE_CHANNEL_FD" ||
      value.includes("\0")
    ) {
      throw new TypeError(`Systemd worker environment entry is invalid: ${name}.`);
    }
    return `${name}=${value}`;
  });
}

export function buildSystemdWorkerInvocation(
  input: SystemdWorkerInvocationInput,
): SystemdWorkerInvocation {
  const systemdRunPath = input.systemdRunPath ?? "/usr/bin/systemd-run";
  validateCommand([systemdRunPath, input.nodePath, input.envPath]);
  const workerEnvironment = environmentArguments(input.workerEnvironment);
  const managerEnvironment = environmentArguments(input.managerEnvironment);

  return {
    execPath: systemdRunPath,
    execArgv: buildSystemdScopeArgs(input.unitName, [
      input.envPath,
      "-i",
      ...workerEnvironment,
      `NODE_CHANNEL_FD=${WORKER_IPC_FD}`,
      input.nodePath,
      ...(input.workerArgs ?? []),
    ]),
    env: Object.fromEntries(
      managerEnvironment.map((entry) => {
        const separator = entry.indexOf("=");
        return [entry.slice(0, separator), entry.slice(separator + 1)];
      }),
    ),
  };
}

export function systemdManagerEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const environment: Record<string, string> = { PATH: "/usr/bin:/bin", LANG: "C", TZ: "UTC" };
  for (const name of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
    const value = source[name];
    if (value) environment[name] = value;
  }
  return environment;
}

function executablePath(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue with the next fixed system executable path.
    }
  }
  return undefined;
}

export function systemdRunPath(): string | undefined {
  return executablePath(["/usr/bin/systemd-run", "/bin/systemd-run"]);
}

export function systemEnvPath(): string | undefined {
  return executablePath(["/usr/bin/env", "/bin/env"]);
}

export function systemctlPath(): string | undefined {
  return executablePath(["/usr/bin/systemctl", "/bin/systemctl"]);
}

export function unsharePath(): string | undefined {
  return executablePath(["/usr/bin/unshare", "/bin/unshare"]);
}

export function workerShellPath(): string | undefined {
  return executablePath(["/bin/bash", "/usr/bin/bash"]);
}

export function setprivPath(): string | undefined {
  return executablePath(["/usr/bin/setpriv", "/bin/setpriv"]);
}

export async function probeSetprivSeccompSupport(
  setpriv: string,
  managerEnvironment: Record<string, string>,
): Promise<boolean> {
  const result = await runCommand(setpriv, ["--help"], managerEnvironment, 5_000);
  return (
    result.error === undefined && result.status === 0 && result.stdout.includes("--seccomp-filter")
  );
}

export function buildSystemdScopeStopArgs(unitName: string): string[] {
  if (!/^bocal-unkernel-(?:worker|probe)-[a-f0-9-]{36}\.scope$/.test(unitName)) {
    throw new TypeError("Systemd worker scope name is invalid.");
  }
  return ["--user", "stop", unitName];
}

interface CommandResult {
  status: number | null;
  stdout: string;
  error?: Error;
}

function runCommand(
  command: string,
  args: string[],
  environment: Record<string, string>,
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        env: environment,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      resolvePromise({
        status: null,
        stdout: "",
        error: error instanceof Error ? error : new Error("Could not start system command."),
      });
      return;
    }

    let stdout = "";
    let capturedBytes = 0;
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ status: null, stdout, error: new Error("System command timed out.") });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (capturedBytes >= 8_192) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const kept = bytes.subarray(0, 8_192 - capturedBytes);
      capturedBytes += kept.byteLength;
      stdout += kept.toString("utf8");
    });
    child.once("error", (error) => finish({ status: null, stdout, error }));
    child.once("close", (status) => finish({ status, stdout }));
  });
}

async function systemdScopeIsUnloaded(
  systemctl: string,
  unitName: string,
  managerEnvironment: Record<string, string>,
): Promise<boolean> {
  const result = await runCommand(
    systemctl,
    ["--user", "show", unitName, "-p", "LoadState", "-p", "ActiveState"],
    managerEnvironment,
    3_000,
  );
  if (result.error || result.status !== 0) return false;
  const properties = new Map(
    result.stdout
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
  return (
    properties.get("LoadState") === "not-found" && properties.get("ActiveState") === "inactive"
  );
}

async function stopSystemdScope(
  systemctl: string,
  unitName: string,
  managerEnvironment: Record<string, string>,
): Promise<boolean> {
  const result = await runCommand(
    systemctl,
    buildSystemdScopeStopArgs(unitName),
    managerEnvironment,
    5_000,
  );
  if (!result.error && result.status === 0) return true;
  return await systemdScopeIsUnloaded(systemctl, unitName, managerEnvironment);
}

export function stopSystemdWorkerScope(
  systemctl: string,
  unitName: string,
  managerEnvironment: Record<string, string>,
): Promise<boolean> {
  if (!unitName.startsWith("bocal-unkernel-worker-")) {
    throw new TypeError("Systemd worker scope name is invalid.");
  }
  return stopSystemdScope(systemctl, unitName, managerEnvironment);
}

export async function probeSystemdResourceControls(
  systemdRun: string,
  systemctl: string,
  managerEnvironment: Record<string, string>,
): Promise<boolean> {
  const truePath = executablePath(["/usr/bin/true", "/bin/true"]);
  if (!truePath) return false;

  const unitName = `bocal-unkernel-probe-${randomUUID()}.scope`;
  const result = await runCommand(
    systemdRun,
    buildSystemdScopeArgs(unitName, [truePath]),
    managerEnvironment,
    3_000,
  );
  if (result.error || result.status !== 0) {
    await stopSystemdScope(systemctl, unitName, managerEnvironment);
    return false;
  }

  return await stopSystemdScope(systemctl, unitName, managerEnvironment);
}

export async function probeWorkerSandbox(
  managerEnvironment: Record<string, string>,
  trustedManifestPath?: string,
  repositoryRoot = process.cwd(),
  tempDirectory = tmpdir(),
): Promise<boolean> {
  const unshare = unsharePath();
  const bash = workerShellPath();
  const setpriv = setprivPath();
  const truePath = executablePath(["/usr/bin/true", "/bin/true"]);
  const identity = readWorkerIdentity(userInfo().username);
  if (!unshare || !bash || !setpriv || !truePath || !identity || process.arch !== "x64") {
    return false;
  }
  if (!(await probeSetprivSeccompSupport(setpriv, managerEnvironment))) return false;

  const filterPath = join(tempDirectory, `bocal-seccomp-probe-${randomUUID()}.bpf`);
  const imageDirectory = join(tempDirectory, `bocal-image-probe-${randomUUID()}`);
  mkdirSync(imageDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(join(imageDirectory, "probe"), "ok", { mode: 0o600 });
  writeFileSync(filterPath, buildSeccompFilter("x64"), { mode: 0o600 });
  try {
    const invocation = buildConfiguredWorkerSandboxInvocation({
      unsharePath: unshare,
      bashPath: bash,
      setprivPath: setpriv,
      seccompFilterPath: filterPath,
      workerIdentity: identity,
      nodePath: truePath,
      packageRoot: repositoryRoot,
      repositoryRoot,
      imageDirectory,
      ...(trustedManifestPath ? { trustedManifestPath } : {}),
      homeDirectory: homedir(),
    });
    const result = await runCommand(
      invocation.execPath,
      [...invocation.execArgv, "probe"],
      managerEnvironment,
      10_000,
    );
    return result.error === undefined && result.status === 0;
  } finally {
    rmSync(filterPath, { force: true });
    rmSync(imageDirectory, { recursive: true, force: true });
  }
}

export interface DescribeHostIsolationInput {
  platform?: NodeJS.Platform;
  systemdRunPath?: string;
  systemctlPath?: string;
  managerEnvironment: Record<string, string>;
  resourceMode?: "auto" | "required" | "disabled";
  trustedManifestPath?: string;
  resourceControlsAvailable?: boolean;
  isolationAvailable?: boolean;
  tempDirectory?: string;
}

export async function describeHostIsolation(
  mode: HostIsolationMode,
  input: DescribeHostIsolationInput,
): Promise<HostIsolationReport> {
  const resourceMode = input.resourceMode ?? "auto";
  const platform = input.platform ?? process.platform;
  const systemdRun = input.systemdRunPath ?? systemdRunPath();
  const systemctl = input.systemctlPath ?? systemctlPath();
  const resourceControlsAvailable =
    input.resourceControlsAvailable ??
    (systemdRun !== undefined &&
      systemctl !== undefined &&
      systemEnvPath() !== undefined &&
      (await probeSystemdResourceControls(systemdRun, systemctl, input.managerEnvironment)));
  const isolationAvailable =
    input.isolationAvailable ??
    (resourceControlsAvailable && systemdRun !== undefined && systemctl !== undefined
      ? await probeWorkerSandbox(
          input.managerEnvironment,
          input.trustedManifestPath,
          process.cwd(),
          input.tempDirectory,
        )
      : false);

  const resolution = resolveHostIsolation({
    platform,
    resourceMode,
    mode,
    systemdAvailable: resourceControlsAvailable,
    isolationAvailable,
  });
  const detail =
    resolution.status === "active"
      ? "Hardened systemd worker scope is active."
      : (resolution.error ??
        (resolution.status === "best-effort"
          ? "Hardened host isolation is unavailable; cgroup limits remain active."
          : resolution.status === "disabled"
            ? "Host isolation is disabled because cgroup resource controls are disabled."
            : "Hardened host isolation is unavailable on this host."));
  return { mode, status: resolution.status, detail };
}
