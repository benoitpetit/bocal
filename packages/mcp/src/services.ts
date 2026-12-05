import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Clock,
  DEFAULT_SANDBOX_LIMITS,
  FileService,
  IdempotencyStore,
  JobManager,
  type PolicyConfig,
  PolicyEngine,
  type RuntimeAdapter,
  SandboxManager,
  type SandboxStateSink,
  StructuredLogger,
  SystemClock,
} from "@bocal/core";
import {
  ALL_CAPABILITIES,
  BROWSER_WORKER_CAPABILITIES,
  type Capability,
  type CapabilityResolutionOptions,
  type CapabilitySet,
  type HostIsolation,
  type RuntimeDescriptor,
  RuntimeDescriptorSchema,
  resolveCapabilities,
  SPEC_VERSION,
  type ToolOutput,
  UuidSchema,
  validateOutput,
} from "@bocal/protocol";
import { AUDIT_FILE_NAME, AuditService } from "./audit.js";
import { createFileMutationService, type FileMutationService } from "./file-mutations.js";
import { createForkService, type ForkService } from "./fork-service.js";
import { SandboxListService } from "./list-cursors.js";
import { createNetworkService, type NetworkService } from "./network-service.js";
import { createPackageService, type PackageService } from "./package-service.js";
import { createPortService, type PortService } from "./port-service.js";
import type { RecoveryRecord } from "./recovery.js";
import { createRepoService, type RepoService } from "./repo-service.js";
import { createSnapshotService, type SnapshotService } from "./snapshot-service.js";
import { type AgentTerminalService, createTerminalService } from "./terminal-service.js";
import { createWarmPool, type WarmPool } from "./warm-pool.js";

export type BocalLogLevel = "silent" | "error" | "info" | "debug";

export interface BocalServicesOptions {
  adapter: RuntimeAdapter;
  policy?: PolicyConfig;
  clock?: Clock;
  ownerIdFactory?: () => string;
  logLevel?: BocalLogLevel;
  hostIsolation?: HostIsolation;
  recoveryRecords?: RecoveryRecord[];
  stateSink?: SandboxStateSink;
  allowAgentTerminal?: boolean;
  allowSnapshots?: boolean;
  allowBrowserWorkers?: boolean;
  allowPackages?: boolean;
  packageSources?: readonly string[];
  packagePins?: readonly { name: string; version: string; sha256: string }[];
  allowGuestRoot?: boolean;
  allowTunnel?: boolean;
  networkAllowlist?: readonly string[];
  tunnelAllowlist?: readonly string[];
  tunnelMaxRequests?: number;
  tunnelService?: NetworkService;
  logSink?: (line: string) => void;
  sweepIntervalMs?: number;
  shutdownTimeoutMs?: number;
  audit?: { enabled: boolean; recordCommands?: boolean; maxBytes?: number };
  auditDataDirectory?: string;
  repoSources?: readonly { name: string; path: string }[];
  allowRepoApply?: boolean;
  repoMaxFiles?: number;
  repoMaxBytes?: number;
  repoDiffMaxBytes?: number;
  repoApplyMaxBytes?: number;
  allowPorts?: boolean;
  maxPublishedPorts?: number;
  portByteBudget?: number;
  portIdleMs?: number;
  warmSandboxes?: number;
  warmCreateInput?: Partial<import("@bocal/protocol").ToolInput<"sandbox_create">>;
}

export interface BocalServices {
  readonly ownerId: string;
  readonly clock: Clock;
  readonly isolationMode: string | undefined;
  readonly audit: AuditService | null;
  readonly repo: RepoService;
  readonly ports: PortService;
  readonly fork: ForkService;
  readonly warm?: WarmPool;
  readonly sandboxes: SandboxManager;
  readonly jobs: JobManager;
  readonly files: FileService;
  readonly sandboxList: SandboxListService;
  readonly terminals: AgentTerminalService;
  readonly mutations: FileMutationService;
  readonly snapshots: SnapshotService;
  readonly network: NetworkService;
  readonly tunnel: NetworkService;
  readonly packages: PackageService;
  capabilities(): ToolOutput<"sandbox_capabilities">;
  shutdown(): Promise<void>;
}

type ServiceFlags = NonNullable<CapabilityResolutionOptions["flags"]>;

function defaultPolicy(
  descriptor: RuntimeDescriptor,
  flags: ServiceFlags,
  networkAllowlist: readonly string[],
): PolicyConfig {
  const image = descriptor.images[0];
  if (!image) throw new Error("The runtime has no allowlisted image.");
  return {
    defaultRuntime: descriptor.id,
    defaultImage: image,
    allowedRuntimes: [descriptor.id],
    allowedImages: [...descriptor.images],
    // Derived through the single gate so an operator flag cannot silently turn
    // a privileged capability on for callers that omitted an explicit policy.
    allowedCapabilities: resolveCapabilities({
      adapterCapabilities: ALL_CAPABILITIES,
      operatorAllowlist: ALL_CAPABILITIES,
      flags,
      network: networkAllowlist.length > 0 ? "allowlist" : "none",
    }),
    maxSandboxes: 1,
    maxMemoryMiB: Math.min(256, descriptor.limits.memory_mib),
    maxTtlMs: Math.min(3_600_000, descriptor.limits.ttl_ms),
    maxExecMs: Math.min(DEFAULT_SANDBOX_LIMITS.max_exec_ms, descriptor.limits.max_exec_ms),
    maxOutputBytes: Math.min(
      DEFAULT_SANDBOX_LIMITS.max_output_bytes,
      descriptor.limits.max_output_bytes,
    ),
    maxFileBytes: Math.min(DEFAULT_SANDBOX_LIMITS.max_file_bytes, descriptor.limits.max_file_bytes),
  };
}

function isErrorEvent(event: string) {
  return event === "policy.denied" || event === "job.failed";
}

function makeLogger(clock: Clock, level: BocalLogLevel, sink: (line: string) => void) {
  return new StructuredLogger({
    clock,
    sink: (record) => {
      if (level === "silent" || (level === "error" && !isErrorEvent(record.event))) return;
      sink(`${JSON.stringify(record)}\n`);
    },
  });
}

function effectiveDescriptor(
  descriptor: RuntimeDescriptor,
  config: PolicyConfig,
  capabilities: Capability[],
): RuntimeDescriptor[] {
  if (!config.allowedRuntimes.includes(descriptor.id)) return [];
  const images = descriptor.images.filter((image) => config.allowedImages.includes(image));
  if (images.length === 0) return [];
  return [
    RuntimeDescriptorSchema.parse({
      ...descriptor,
      images,
      capabilities,
      limits: {
        ...descriptor.limits,
        memory_mib: Math.min(descriptor.limits.memory_mib, config.maxMemoryMiB),
        ttl_ms: Math.min(descriptor.limits.ttl_ms, config.maxTtlMs),
        max_exec_ms: Math.min(
          descriptor.limits.max_exec_ms,
          config.maxExecMs ?? DEFAULT_SANDBOX_LIMITS.max_exec_ms,
        ),
        max_output_bytes: Math.min(
          descriptor.limits.max_output_bytes,
          config.maxOutputBytes ?? DEFAULT_SANDBOX_LIMITS.max_output_bytes,
        ),
        max_file_bytes: Math.min(
          descriptor.limits.max_file_bytes,
          config.maxFileBytes ?? DEFAULT_SANDBOX_LIMITS.max_file_bytes,
        ),
        workspace_bytes: Math.min(
          descriptor.limits.workspace_bytes,
          DEFAULT_SANDBOX_LIMITS.workspace_bytes,
        ),
        max_processes: Math.min(
          descriptor.limits.max_processes,
          DEFAULT_SANDBOX_LIMITS.max_processes,
        ),
      },
    }),
  ];
}

export function createBocalServices(options: BocalServicesOptions): BocalServices {
  const clock = options.clock ?? new SystemClock();
  const descriptor = RuntimeDescriptorSchema.parse(options.adapter.describe());
  const flags: ServiceFlags = {
    allowAgentTerminal: options.allowAgentTerminal,
    allowSnapshots: options.allowSnapshots,
    allowBrowserWorkers: options.allowBrowserWorkers,
    allowPackages: options.allowPackages,
    allowGuestRoot: options.allowGuestRoot,
    allowRepoApply: options.allowRepoApply,
    allowPorts: options.allowPorts,
    allowTunnel: options.allowTunnel,
  };
  const networkAllowlist = options.networkAllowlist ?? [];
  const policyConfig = options.policy ?? defaultPolicy(descriptor, flags, networkAllowlist);
  const ownerId = (options.ownerIdFactory ?? randomUUID)();
  if (!UuidSchema.safeParse(ownerId).success) {
    throw new TypeError("The local Bocal principal factory must return a UUID.");
  }

  const logger = makeLogger(
    clock,
    options.logLevel ?? "info",
    options.logSink ?? ((line) => process.stderr.write(line)),
  );
  if (options.hostIsolation) {
    logger.log("host.isolation", {
      mode: options.hostIsolation.mode,
      status: options.hostIsolation.status,
    });
  }
  const audit =
    options.audit?.enabled === true && options.auditDataDirectory !== undefined
      ? AuditService.create({
          auditPath: join(options.auditDataDirectory, AUDIT_FILE_NAME),
          clock,
          ...(options.audit.maxBytes !== undefined ? { maxBytes: options.audit.maxBytes } : {}),
          ...(options.audit.recordCommands !== undefined
            ? { recordCommands: options.audit.recordCommands }
            : {}),
          onFailure: (reason) => logger.log("audit.write_failed", { reason }),
        })
      : null;
  const idempotencyStore = new IdempotencyStore({ clock, maxEntries: 4096 });
  // Terminal, snapshots, egress and privileged operations are implemented at
  // the MCP layer. Advertise them before the single intersection gate so the
  // announced and enforced capability sets cannot diverge.
  const advertisedCapabilities: CapabilitySet = [
    ...descriptor.capabilities,
    "terminal",
    "snapshot",
    "network.allowlist",
    "package.install",
    "shell.root",
    "network.tunnel",
    "repo.apply",
    "port.publish",
  ];
  const effectiveCapabilities = resolveCapabilities({
    adapterCapabilities: advertisedCapabilities,
    operatorAllowlist: policyConfig.allowedCapabilities as CapabilitySet,
    flags,
    network: networkAllowlist.length > 0 ? "allowlist" : "none",
  });
  const policy = new PolicyEngine({
    ...policyConfig,
    additionalCapabilities: effectiveCapabilities,
  });
  const sandboxes = new SandboxManager({
    adapter: options.adapter,
    policy,
    clock,
    idempotencyStore,
    logger,
    additionalCapabilities: effectiveCapabilities,
    ...(options.stateSink ? { stateSink: options.stateSink } : {}),
  });
  for (const recovered of options.recoveryRecords ?? []) {
    sandboxes.restore(recovered.ownerId, recovered.sandbox, {
      code: "RUNTIME_LOST",
      message: "The sandbox runtime was lost when the Bocal daemon restarted.",
      retryable: false,
    });
  }
  const jobs = new JobManager({
    sandboxes,
    clock,
    idempotencyStore,
    logger,
    maxJobsPerSandbox: 64,
    allowGuestRoot: options.allowGuestRoot === true && effectiveCapabilities.includes("shell.root"),
  });
  const files = new FileService({ sandboxes, clock, idempotencyStore, logger });
  const sandboxList = new SandboxListService(sandboxes, { clock });

  const effectiveRuntimes = effectiveDescriptor(descriptor, policyConfig, effectiveCapabilities);
  if (options.allowBrowserWorkers) {
    effectiveRuntimes.push(
      RuntimeDescriptorSchema.parse({
        id: "browser-worker",
        kind: "linux-wasm-browser",
        version: descriptor.version,
        architectures: descriptor.architectures,
        images: descriptor.images,
        capabilities: resolveCapabilities({
          adapterCapabilities: BROWSER_WORKER_CAPABILITIES,
          operatorAllowlist: policyConfig.allowedCapabilities as CapabilitySet,
          flags: { allowAgentTerminal: false, allowSnapshots: false },
          network: "none",
        }),
        limits: descriptor.limits,
        isolation: "wasm",
      }),
    );
  }
  const terminals = createTerminalService(sandboxes, options.allowAgentTerminal === true);
  const mutations = createFileMutationService(jobs, sandboxes);
  const snapshots = createSnapshotService(
    files,
    mutations,
    options.allowSnapshots === true,
    sandboxes,
  );
  const network = createNetworkService(networkAllowlist);
  const tunnel =
    options.tunnelService ??
    createNetworkService(options.tunnelAllowlist ?? [], options.tunnelMaxRequests ?? 60);
  const packages = createPackageService({
    enabled: options.allowPackages === true,
    sources: options.packageSources ?? [],
    pins: options.packagePins ?? [],
    files,
    mutations,
    sandboxes,
    idempotencyStore,
  });
  const repo = createRepoService({
    files,
    mutations,
    sandboxes,
    idempotencyStore,
    clock,
    logger,
    ...(options.repoSources ? { sources: options.repoSources } : {}),
    allowApply: options.allowRepoApply === true,
    maxFiles: options.repoMaxFiles ?? 4000,
    maxBytes: options.repoMaxBytes ?? 33_554_432,
    diffMaxBytes: options.repoDiffMaxBytes ?? 262_144,
    applyMaxBytes: options.repoApplyMaxBytes ?? 8_388_608,
  });
  const fork = createForkService({
    snapshots,
    sandboxes,
    repo,
    idempotencyStore,
    clock,
    logger,
  });
  const warm =
    options.warmSandboxes !== undefined && options.warmSandboxes > 0
      ? createWarmPool({
          sandboxes,
          ownerId,
          clock,
          logger,
          size: options.warmSandboxes,
          ...(options.warmCreateInput ? { createInput: options.warmCreateInput } : {}),
        })
      : undefined;
  void warm?.fill().catch(() => undefined);
  const ports = createPortService({
    sandboxes,
    idempotencyStore,
    maxPorts: options.maxPublishedPorts ?? 1,
    byteBudget: options.portByteBudget ?? 1_048_576,
    idleMs: options.portIdleMs ?? 30_000,
  });
  const capabilities = () =>
    validateOutput("sandbox_capabilities", {
      spec_version: SPEC_VERSION,
      runtimes: effectiveRuntimes,
      default_runtime:
        effectiveRuntimes.length > 0 && policyConfig.defaultRuntime === descriptor.id
          ? policyConfig.defaultRuntime
          : null,
      ...(options.hostIsolation ? { host_isolation: options.hostIsolation } : {}),
    });

  const sweepIntervalMs = options.sweepIntervalMs ?? 1000;
  if (!Number.isInteger(sweepIntervalMs) || sweepIntervalMs < 10 || sweepIntervalMs > 60_000) {
    throw new RangeError("Sandbox expiry sweep interval is outside the supported bounds.");
  }
  const sweepTimer = setInterval(() => {
    void Promise.all([sandboxes.sweepExpired(), jobs.sweepTimeouts()]).catch(() => {
      if (options.logLevel !== "silent") process.stderr.write('{"event":"sandbox.sweep_failed"}\n');
    });
  }, sweepIntervalMs);
  sweepTimer.unref();

  let shutdownPromise: Promise<void> | undefined;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 180_000;
  if (
    !Number.isInteger(shutdownTimeoutMs) ||
    shutdownTimeoutMs < 1000 ||
    shutdownTimeoutMs > 300_000
  ) {
    clearInterval(sweepTimer);
    throw new RangeError("Sandbox shutdown deadline is outside the supported bounds.");
  }

  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    clearInterval(sweepTimer);
    shutdownPromise = (async () => {
      const deadline = Date.now() + shutdownTimeoutMs;
      while (true) {
        const current = await sandboxes.list(ownerId);
        await Promise.all(
          current
            .filter((sandbox) => sandbox.state !== "destroyed")
            .map((sandbox) => sandboxes.destroy(ownerId, sandbox.sandbox_id)),
        );
        const remaining = await sandboxes.list(ownerId);
        if (remaining.every((sandbox) => sandbox.state === "destroyed")) {
          await audit?.close();
          return;
        }
        if (Date.now() >= deadline) {
          throw new Error("Bocal shutdown could not confirm that every worker stopped.");
        }
        await delay(25);
      }
    })();
    return shutdownPromise;
  };

  return {
    ownerId,
    clock,
    isolationMode: options.hostIsolation?.mode,
    audit,
    repo,
    ports,
    fork,
    ...(warm ? { warm } : {}),
    sandboxes,
    jobs,
    files,
    sandboxList,
    terminals,
    mutations,
    snapshots,
    network,
    tunnel,
    packages,
    capabilities,
    shutdown,
  };
}
