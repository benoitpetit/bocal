import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeTrustKeys, parseImageIdEntry } from "./third-party-images.js";
import { fileURLToPath } from "node:url";
import { CoreError, type SandboxStateSink } from "@bocal/core";
import {
  type BocalLogLevel,
  createBocalServices,
  createFileRecoveryStore,
  createNetworkService,
  createRemoteToolBackend,
  daemonStatus,
  LocalControlClient,
  serveBocalStdio,
  startDaemon,
  stopDaemon,
} from "@bocal/mcp";
import { type HostIsolation, PRODUCT_VERSION, type Sandbox } from "@bocal/protocol";
import {
  describeHostIsolation,
  systemdManagerEnvironment,
  UnkernelRuntimeAdapter,
} from "@bocal/runtime-unkernel";
import { configFingerprint, ensureWorkerTempDirectory, type OperatorConfig } from "./config.js";
import { verifyImage } from "./images.js";
import {
  IMAGE_ID,
  PINNED_IMAGE_MANIFEST_PATH,
  PINNED_IMAGE_MANIFEST_SHA256,
} from "./trusted-manifest.js";

export function daemonEntryPath(): string {
  return fileURLToPath(new URL("./daemon.js", import.meta.url));
}

export function operatorDaemonOptions(dataDirectory: string) {
  return { dataDirectory, entryPath: daemonEntryPath() };
}

export function inspectOperatorDaemon(dataDirectory: string) {
  return daemonStatus(operatorDaemonOptions(dataDirectory));
}

export function startOperatorDaemon(dataDirectory: string, fingerprint?: string) {
  return startDaemon({
    ...operatorDaemonOptions(dataDirectory),
    ...(fingerprint === undefined ? {} : { configFingerprint: fingerprint }),
  });
}

export function stopOperatorDaemon(dataDirectory: string) {
  return stopDaemon(operatorDaemonOptions(dataDirectory));
}

export async function describeOperatorHostIsolation(
  config: OperatorConfig,
  dataDirectory: string,
): Promise<HostIsolation> {
  // The isolation probe writes a bounded seccomp filter to tmpdir before any
  // service is created, so the worker scratch directory must exist first.
  const workerTempDirectory = await ensureWorkerTempDirectory(dataDirectory);
  return describeHostIsolation(config.host_isolation, {
    resourceMode: "auto",
    managerEnvironment: systemdManagerEnvironment(process.env),
    trustedManifestPath: PINNED_IMAGE_MANIFEST_PATH,
    tempDirectory: workerTempDirectory,
  });
}

/** M5: one adapter profile per signed third-party image, built from the
 * provenance record written at fetch time. Unreadable provenance skips the
 * profile; the startup verify refuses the image anyway. */
function buildImageProfiles(config: OperatorConfig, dataDirectory: string) {
  const profiles: Array<{
    id: string;
    directory: string;
    expectedManifestSha256: string;
    trustedManifestPath: string;
    trustKeysJson: string;
  }> = [];
  for (const entry of config.allowed_images) {
    const parsed = parseImageIdEntry(entry);
    if (parsed.name === "bocal-unkernel-aarch64-v1") continue;
    try {
      const provenancePath = join(dataDirectory, "images", parsed.name, "provenance.json");
      const bytes = readFileSync(provenancePath, { encoding: "utf8" });
      const provenance = JSON.parse(bytes) as { manifest_sha256?: string };
      if (typeof provenance.manifest_sha256 !== "string") continue;
      if (parsed.digestPin !== undefined && parsed.digestPin !== provenance.manifest_sha256) continue;
      profiles.push({
        id: parsed.name,
        directory: join(dataDirectory, "images", parsed.name),
        expectedManifestSha256: provenance.manifest_sha256,
        trustedManifestPath: join(dataDirectory, "images", parsed.name, "manifest.json"),
        trustKeysJson: JSON.stringify(config.image_trust_keys),
      });
    } catch {
      continue;
    }
  }
  return profiles;
}

export async function createOperatorServices(options: {
  config: OperatorConfig;
  dataDirectory: string;
  logLevel?: BocalLogLevel;
  hostIsolation?: HostIsolation;
  recoveryRecords?: Array<{ ownerId: string; sandbox: Sandbox }>;
  stateSink?: SandboxStateSink;
  /** Test-only boot deadline forwarded to the unkernel adapter. */
  bootTimeoutMsForTests?: number;
}) {
  const workerTempDirectory = await ensureWorkerTempDirectory(options.dataDirectory);
  const tunnel = createNetworkService(
    options.config.tunnel_allowlist,
    options.config.tunnel_max_requests,
  );
  const guestNetworkEnabled =
    options.config.allow_tunnel && options.config.allowed_capabilities.includes("network.tunnel");
  const adapter = new UnkernelRuntimeAdapter({
    imageDirectory: join(options.dataDirectory, "images", "bocal-unkernel-aarch64-v1"),
    workerTempDirectory,
    expectedManifestSha256: PINNED_IMAGE_MANIFEST_SHA256,
    trustedManifestPath: PINNED_IMAGE_MANIFEST_PATH,
    imageProfiles: buildImageProfiles(options.config, options.dataDirectory),
    hostIsolation: options.config.host_isolation,
    ...(options.bootTimeoutMsForTests !== undefined
      ? { bootTimeoutMsForTests: options.bootTimeoutMsForTests }
      : {}),
    ...(guestNetworkEnabled
      ? {
          netRequest: async (input) => {
            try {
              const response = await tunnel.request(input.url, input.method, input.timeout_ms);
              const bytes = Buffer.from(response.body_b64, "base64");
              if (bytes.byteLength > 32_768) {
                return {
                  ok: false as const,
                  error: {
                    code: "OUTPUT_TOO_LARGE",
                    message: "Guest network response exceeds the tunnel limit.",
                    retryable: false,
                  },
                };
              }
              return { ok: true as const, response };
            } catch (error) {
              return {
                ok: false as const,
                error: {
                  code: error instanceof CoreError ? error.code : "RUNTIME_UNAVAILABLE",
                  message: error instanceof Error ? error.message : "Guest network request failed.",
                  retryable: false,
                },
              };
            }
          },
        }
      : {}),
  });
  const services = createBocalServices({
    adapter,
    ...(options.logLevel === undefined ? {} : { logLevel: options.logLevel }),
    ...(options.hostIsolation ? { hostIsolation: options.hostIsolation } : {}),
    ...(options.recoveryRecords ? { recoveryRecords: options.recoveryRecords } : {}),
    ...(options.stateSink ? { stateSink: options.stateSink } : {}),
    allowAgentTerminal: options.config.allow_agent_terminal,
    allowSnapshots: options.config.allow_snapshots,
    allowBrowserWorkers: options.config.allow_browser_workers,
    allowPackages: options.config.allow_packages,
    packageSources: options.config.package_sources,
    packagePins: options.config.package_pins,
    allowGuestRoot: options.config.allow_guest_root,
    allowTunnel: options.config.allow_tunnel,
    audit: {
      enabled: options.config.audit.enabled,
      recordCommands: options.config.audit.record_commands,
      maxBytes: options.config.audit.max_bytes,
    },
    auditDataDirectory: options.dataDirectory,
    repoSources: options.config.repo_sources,
    allowRepoApply: options.config.allow_repo_apply,
    repoMaxFiles: options.config.repo_max_files,
    repoMaxBytes: options.config.repo_max_bytes,
    repoDiffMaxBytes: options.config.repo_diff_max_bytes,
    repoApplyMaxBytes: options.config.repo_apply_max_bytes,
    warmSandboxes: options.config.warm_sandboxes,
    allowPorts: options.config.allow_ports,
    maxPublishedPorts: options.config.max_published_ports,
    portByteBudget: options.config.port_byte_budget,
    portIdleMs: options.config.port_idle_ms,
    networkAllowlist: options.config.network_allowlist,
    tunnelAllowlist: options.config.tunnel_allowlist,
    tunnelMaxRequests: options.config.tunnel_max_requests,
    tunnelService: tunnel,
    policy: {
      defaultRuntime: options.config.default_runtime,
      defaultImage: parseImageIdEntry(options.config.allowed_images[0] ?? IMAGE_ID).name,
      allowedRuntimes: [options.config.default_runtime],
      // Policy matches on the image NAME; digest pins are enforced at verify.
      allowedImages: options.config.allowed_images.map((entry) => parseImageIdEntry(entry).name),
      allowedCapabilities: options.config.allowed_capabilities,
      maxSandboxes: options.config.max_sandboxes,
      maxConcurrentJobs: options.config.max_concurrent_jobs,
      maxMemoryMiB: options.config.memory_mib_max,
      maxTtlMs: options.config.ttl_ms_max,
      maxExecMs: options.config.max_exec_ms,
      maxOutputBytes: options.config.max_output_bytes,
      maxFileBytes: options.config.max_file_bytes,
    },
  });
  return services;
}

export async function createRecoveredOperatorServices(options: {
  config: OperatorConfig;
  dataDirectory: string;
  logLevel?: BocalLogLevel;
}): Promise<Awaited<ReturnType<typeof createOperatorServices>>> {
  const store = createFileRecoveryStore(options.dataDirectory);
  const recoveryRecords = await store.load();
  const hostIsolation = await describeOperatorHostIsolation(options.config, options.dataDirectory);
  return await createOperatorServices({
    ...options,
    hostIsolation,
    recoveryRecords,
    stateSink: {
      save: (sandbox, ownerId) => store.save({ ownerId, sandbox }),
      delete: (sandboxId) => store.delete(sandboxId),
    },
  });
}

export async function serveOperatorStdioThroughDaemon(
  dataDirectory: string,
  configPath?: string,
): Promise<void> {
  const fingerprint = await configFingerprint(configPath);
  const status = await inspectOperatorDaemon(dataDirectory);
  if (
    !status.active ||
    status.version !== PRODUCT_VERSION ||
    status.configFingerprint !== fingerprint
  ) {
    await startOperatorDaemon(dataDirectory, fingerprint);
  }
  const client = new LocalControlClient({ dataDirectory });
  try {
    await serveBocalStdio({
      backend: createRemoteToolBackend(client),
      shutdown: async () => {
        client.close();
      },
    });
  } finally {
    client.close();
  }
}

export async function runOperatorServer(options: {
  config: OperatorConfig;
  dataDirectory: string;
  logLevel?: BocalLogLevel;
}) {
  // Every allowlisted image must verify before the server starts (official
  // first, then signed third-party entries with their digest pins).
  for (const entry of options.config.allowed_images) {
    const parsed = parseImageIdEntry(entry);
    const thirdParty =
      parsed.name === "bocal-unkernel-aarch64-v1"
        ? undefined
        : {
            trustKeys: decodeTrustKeys(options.config.image_trust_keys),
            digestPins: new Map(
              options.config.allowed_images
                .map((candidate) => parseImageIdEntry(candidate))
                .filter((candidate) => candidate.digestPin !== undefined)
                .map((candidate) => [candidate.name, candidate.digestPin as string]),
            ),
          };
    await verifyImage({
      imageId: parsed.name,
      dataDirectory: options.dataDirectory,
      ...(thirdParty !== undefined ? { thirdParty } : {}),
    });
  }
  const services = await createRecoveredOperatorServices(options);
  try {
    await serveBocalStdio({ services });
  } finally {
    await services.shutdown();
  }
}
