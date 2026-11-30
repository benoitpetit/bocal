import { dirname } from "node:path";

export type HostIsolationMode = "best-effort" | "required" | "disabled";

export type HostIsolationStatus = "disabled" | "best-effort" | "active" | "unavailable";

export interface HostIsolationReport {
  mode: HostIsolationMode;
  status: HostIsolationStatus;
  detail: string;
}

const HOST_ISOLATION_MODES = new Set<string>(["best-effort", "required", "disabled"]);

export interface WorkerSandboxInvocationInput {
  unsharePath: string;
  bashPath: string;
  setprivPath: string;
  seccompFilterPath: string;
  nodePath: string;
  packageRoot: string;
  repositoryRoot: string;
  imageDirectory: string;
  homeDirectory?: string;
}

export interface WorkerSandboxInvocation {
  execPath: string;
  execArgv: string[];
}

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
  const lines = [
    "set -e",
    "mount --make-rprivate /",
    "mount -t proc proc /proc",
    "mkdir -p /tmp/bocal-worker",
    "mount -t tmpfs tmpfs /tmp/bocal-worker",
    "ulimit -n 64",
    "ulimit -u 128",
    "ulimit -c 0",
    ...mountReadOnly("/usr", "/usr"),
    ...mountReadOnly("/lib", "/lib"),
    ...mountReadOnly("/lib64", "/lib64"),
    ...mountReadOnly("/etc", "/etc"),
    "mkdir -p /tmp/bocal-repo /tmp/bocal-image /tmp/bocal-node",
    ...mountReadOnly(input.repositoryRoot, "/tmp/bocal-repo"),
    ...mountReadOnly(nodeDirectory, "/tmp/bocal-node"),
  ];

  if (homeDirectory && input.imageDirectory.startsWith(`${homeDirectory}/`)) {
    lines.push(...mountReadOnly(input.imageDirectory, "/tmp/bocal-image"));
  }
  if (homeDirectory && input.repositoryRoot.startsWith(`${homeDirectory}/`)) {
    lines.push(`mount -t tmpfs tmpfs ${shellQuote(homeDirectory)}`);
    lines.push(`mkdir -p ${shellQuote(input.repositoryRoot)}`);
    lines.push(`mount --bind /tmp/bocal-repo ${shellQuote(input.repositoryRoot)}`);
    lines.push(`mount -o remount,bind,ro ${shellQuote(input.repositoryRoot)}`);
  }
  if (homeDirectory && nodeDirectory.startsWith(`${homeDirectory}/`)) {
    lines.push(`mkdir -p ${shellQuote(nodeDirectory)}`);
    lines.push(`mount --bind /tmp/bocal-node ${shellQuote(nodeDirectory)}`);
    lines.push(`mount -o remount,bind,ro ${shellQuote(nodeDirectory)}`);
  }
  if (
    homeDirectory &&
    input.imageDirectory.startsWith(`${homeDirectory}/`) &&
    !input.imageDirectory.startsWith(`${input.repositoryRoot}/`)
  ) {
    lines.push(`mkdir -p ${shellQuote(input.imageDirectory)}`);
    lines.push(`mount --bind /tmp/bocal-image ${shellQuote(input.imageDirectory)}`);
    lines.push(`mount -o remount,bind,ro ${shellQuote(input.imageDirectory)}`);
  }
  lines.push(
    `${shellQuote(input.setprivPath)} --no-new-privs --seccomp-filter ${shellQuote(input.seccompFilterPath)} -- "$1" "$2"`,
  );

  return {
    execPath: input.unsharePath,
    execArgv: [
      "--user",
      "--map-root-user",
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
