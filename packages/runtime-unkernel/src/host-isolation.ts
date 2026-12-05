import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

export type HostIsolationMode = "best-effort" | "required" | "disabled";

export type HostIsolationStatus = "disabled" | "best-effort" | "active" | "unavailable";

export interface HostIsolationReport {
  mode: HostIsolationMode;
  status: HostIsolationStatus;
  detail: string;
}

const HOST_ISOLATION_MODES = new Set<string>(["best-effort", "required", "disabled"]);

export interface SubidRange {
  start: number;
  count: number;
}

export function parseSubidFile(content: string, username: string): SubidRange | undefined {
  for (const line of content.split("\n")) {
    const [name, rawStart, rawCount] = line.split(":");
    if (name !== username || rawStart === undefined || rawCount === undefined) continue;
    const start = Number(rawStart);
    const count = Number(rawCount);
    if (
      !Number.isSafeInteger(start) ||
      start < 1 ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      start + count > 4_294_967_295
    ) {
      return undefined;
    }
    return { start, count };
  }
  return undefined;
}

export function readSubidRange(path: string, username: string): SubidRange | undefined {
  try {
    return parseSubidFile(readFileSync(path, "utf8"), username);
  } catch {
    return undefined;
  }
}

export interface WorkerIdentity {
  hostUid: number;
  hostGid: number;
  workerUid: number;
  workerGid: number;
}

export function readWorkerIdentity(
  username: string,
  subuidPath = "/etc/subuid",
  subgidPath = "/etc/subgid",
): WorkerIdentity | undefined {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined || uid === 0 || gid === 0) return undefined;
  const subuids = readSubidRange(subuidPath, username);
  const subgids = readSubidRange(subgidPath, username);
  if (!subuids || !subgids) return undefined;
  return { hostUid: uid, hostGid: gid, workerUid: subuids.start, workerGid: subgids.start };
}

export interface WorkerSandboxInvocationInput {
  unsharePath: string;
  bashPath: string;
  setprivPath: string;
  seccompFilterPath: string;
  workerIdentity: WorkerIdentity;
  nodePath: string;
  workerEntryPath?: string;
  packageRoot: string;
  repositoryRoot: string;
  imageDirectory: string;
  trustedManifestPath: string;
  homeDirectory: string;
}

export interface WorkerSandboxInvocation {
  execPath: string;
  execArgv: string[];
}

export type ConfiguredWorkerSandboxInvocationInput = Omit<
  WorkerSandboxInvocationInput,
  "trustedManifestPath"
> & {
  trustedManifestPath?: string;
};

function shellQuote(value: string): string {
  if (!value || value.includes("\0") || value.includes("'")) {
    throw new TypeError("Worker sandbox paths must not contain NUL or single quotes.");
  }
  return `'${value}'`;
}

function mountReadOnly(source: string, destination: string): string[] {
  return [
    `mkdir -p ${shellQuote(destination)}`,
    `mount --bind ${shellQuote(source)} ${shellQuote(destination)}`,
    `mount -o remount,bind,ro ${shellQuote(destination)}`,
  ];
}

function mountReadOnlyIfPresent(source: string, destination: string): string[] {
  return [
    `if [ -e ${shellQuote(source)} ]; then`,
    ...mountReadOnly(source, destination).map((line) => `  ${line}`),
    "fi",
  ];
}

function workerEntryInSandbox(input: WorkerSandboxInvocationInput): string | undefined {
  if (!input.workerEntryPath) return undefined;
  const entryRelativeToRepository = relative(input.repositoryRoot, input.workerEntryPath);
  if (
    !entryRelativeToRepository ||
    entryRelativeToRepository === ".." ||
    entryRelativeToRepository.startsWith(`..${sep}`) ||
    isAbsolute(entryRelativeToRepository)
  ) {
    throw new TypeError("Worker entry must be inside the read-only repository root.");
  }
  const repositoryMountPath =
    basename(input.repositoryRoot) === "node_modules"
      ? "/tmp/bocal-repo/node_modules"
      : "/tmp/bocal-repo";
  return resolve(repositoryMountPath, entryRelativeToRepository);
}

/**
 * Builds the Linux namespace wrapper for a worker. The unshare process keeps
 * the inherited Node IPC descriptor, so no host shell command is ever run for
 * guest-supplied input. A small fixed bootstrap sets up a minimal mount view
 * and rlimits before exec'ing the pinned Node worker entry.
 */
export function buildWorkerSandboxInvocation(
  input: WorkerSandboxInvocationInput,
): WorkerSandboxInvocation {
  const homeDirectory = input.homeDirectory;
  const nodeDirectory = dirname(input.nodePath);
  const repositoryMountPath =
    basename(input.repositoryRoot) === "node_modules"
      ? "/tmp/bocal-repo/node_modules"
      : "/tmp/bocal-repo";
  const workerEntryPath = workerEntryInSandbox(input);
  const lines = [
    "set -e",
    "mount --make-rprivate /",
    "mount -t proc proc /proc",
    "mkdir -p /tmp/bocal-worker",
    "mount -t tmpfs tmpfs /tmp/bocal-worker",
    "chmod 1777 /tmp/bocal-worker",
    "ulimit -n 64",
    "ulimit -u 128",
    "ulimit -c 0",
    ...mountReadOnlyIfPresent("/usr", "/usr"),
    ...mountReadOnlyIfPresent("/lib", "/lib"),
    ...mountReadOnlyIfPresent("/lib64", "/lib64"),
    ...mountReadOnly("/etc", "/etc"),
    "mkdir -p /tmp/bocal-repo /tmp/bocal-image /tmp/bocal-node /tmp/bocal-trusted",
    ...mountReadOnly(input.repositoryRoot, repositoryMountPath),
    ...mountReadOnly(nodeDirectory, "/tmp/bocal-node"),
  ];

  lines.push("mkdir -p /tmp/bocal-image");
  lines.push("mount -t tmpfs tmpfs /tmp/bocal-image");
  lines.push(`/usr/bin/cp -a ${shellQuote(input.imageDirectory)}/. /tmp/bocal-image/`);
  lines.push("chown -R 1:1 /tmp/bocal-image");
  lines.push("mount -t tmpfs tmpfs /tmp/bocal-trusted");
  lines.push(
    `/usr/bin/cp -a ${shellQuote(input.trustedManifestPath)} /tmp/bocal-trusted/manifest.json`,
  );
  lines.push(
    `/usr/bin/cp -a ${shellQuote(input.seccompFilterPath)} /tmp/bocal-trusted/seccomp.bpf`,
  );
  lines.push("chown -R 1:1 /tmp/bocal-trusted");
  lines.push(`mount -t tmpfs tmpfs ${shellQuote(homeDirectory)}`);
  if (nodeDirectory.startsWith(`${homeDirectory}/`)) {
    lines.push(`mkdir -p ${shellQuote(nodeDirectory)}`);
    lines.push(`mount --bind /tmp/bocal-node ${shellQuote(nodeDirectory)}`);
    lines.push(`mount -o remount,bind,ro ${shellQuote(nodeDirectory)}`);
  }
  lines.push("cd /tmp/bocal-worker");
  const workerEntryArgument = workerEntryPath ? shellQuote(workerEntryPath) : '"$2"';
  lines.push(
    `${shellQuote(input.setprivPath)} --no-new-privs --reuid 1 --regid 1 --clear-groups --seccomp-filter /tmp/bocal-trusted/seccomp.bpf -- "$1" ${workerEntryArgument}`,
  );

  return {
    execPath: input.unsharePath,
    execArgv: [
      "--user",
      "--map-users",
      `0:${input.workerIdentity.hostUid}:1`,
      "--map-users",
      `1:${input.workerIdentity.workerUid}:1`,
      "--map-groups",
      `0:${input.workerIdentity.hostGid}:1`,
      "--map-groups",
      `1:${input.workerIdentity.workerGid}:1`,
      "--mount",
      "--pid",
      "--fork",
      "--net",
      "--uts",
      "--ipc",
      "--propagation",
      "private",
      "--kill-child",
      "--",
      input.bashPath,
      "-c",
      lines.join("\n"),
      "bocal-worker",
      input.nodePath,
    ],
  };
}

export function buildConfiguredWorkerSandboxInvocation(
  input: ConfiguredWorkerSandboxInvocationInput,
): WorkerSandboxInvocation {
  const trustedManifestPath =
    input.trustedManifestPath ??
    resolve(input.repositoryRoot, "images/unkernel-aarch64-v1/manifest.json");
  return buildWorkerSandboxInvocation({ ...input, trustedManifestPath });
}

export type WorkerExitLike = { code: number | null; signal: string | null };

export function resourceLimitExitReason(
  exit: WorkerExitLike,
  control: "none" | "systemd-cgroup",
): "cgroup-limit" | undefined {
  if (control === "systemd-cgroup" && exit.signal === "SIGKILL") return "cgroup-limit";
  return undefined;
}

export function normalizeHostIsolationMode(value: unknown): HostIsolationMode {
  if (value === undefined) return "best-effort";
  if (typeof value !== "string" || !HOST_ISOLATION_MODES.has(value)) {
    throw new TypeError("Host isolation mode must be best-effort or required.");
  }
  return value as HostIsolationMode;
}

export interface HostIsolationResolutionInput {
  platform: NodeJS.Platform;
  resourceMode: "auto" | "required" | "disabled";
  mode: HostIsolationMode;
  systemdAvailable: boolean;
  isolationAvailable: boolean;
}

export interface HostIsolationResolution {
  status: HostIsolationStatus;
  enabled: boolean;
  error?: string;
}

export function resolveHostIsolation(input: HostIsolationResolutionInput): HostIsolationResolution {
  if (input.mode === "disabled") {
    return { status: "disabled", enabled: false };
  }
  if (input.mode === "required" && input.resourceMode === "disabled") {
    return {
      status: "unavailable",
      enabled: false,
      error: "Required host isolation needs Linux cgroup resource controls.",
    };
  }
  if (input.platform !== "linux") {
    return input.mode === "required"
      ? {
          status: "unavailable",
          enabled: false,
          error: "Required host isolation is only available on Linux.",
        }
      : { status: "unavailable", enabled: false };
  }
  if (!input.systemdAvailable) {
    return input.mode === "required"
      ? {
          status: "unavailable",
          enabled: false,
          error: "Required host isolation needs an available user systemd manager.",
        }
      : { status: "unavailable", enabled: false };
  }
  if (!input.isolationAvailable) {
    return input.mode === "required"
      ? {
          status: "unavailable",
          enabled: false,
          error: "Required host isolation was rejected by the user systemd manager.",
        }
      : { status: "best-effort", enabled: false };
  }
  return { status: "active", enabled: true };
}
