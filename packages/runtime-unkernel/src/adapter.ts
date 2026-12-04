import { isAbsolute } from "node:path";
import { CoreError, type RuntimeAdapter, type RuntimeCreateOptions } from "@bocal/core";
import {
  LimitsSchema,
  type RuntimeDescriptor,
  RuntimeDescriptorSchema,
  UNKERNEL_CAPABILITIES,
  UuidSchema,
} from "@bocal/protocol";
import {
  DEFAULT_IMAGE_DIRECTORY,
  TRUSTED_IMAGE_MANIFEST_SHA256,
  UNKERNEL_IMAGE_ID,
  UNKERNEL_RUNTIME_VERSION,
} from "./assets.js";
import { type HostIsolationMode, normalizeHostIsolationMode } from "./host-isolation.js";
import { UnkernelRuntimeInstance } from "./instance.js";
import { WorkerSupervisor, type WorkerSupervisorOptions } from "./supervisor.js";

const MAX_WORKSPACE_BYTES = 67_108_864;
const MAX_PROCESSES = 32;

const descriptor = RuntimeDescriptorSchema.parse({
  id: "unkernel",
  kind: "linux-wasm",
  version: UNKERNEL_RUNTIME_VERSION,
  architectures: ["aarch64"],
  images: [UNKERNEL_IMAGE_ID],
  capabilities: [...UNKERNEL_CAPABILITIES],
  limits: {
    memory_mib: 256,
    ttl_ms: 3_600_000,
    max_exec_ms: 60_000,
    max_output_bytes: 262_144,
    max_file_bytes: 4_194_304,
    workspace_bytes: MAX_WORKSPACE_BYTES,
    max_processes: MAX_PROCESSES,
  },
  isolation: "wasm",
}) satisfies RuntimeDescriptor;

export interface UnkernelRuntimeAdapterOptions {
  /** Selects one fixed, checked-in worker fixture; arbitrary worker paths are rejected. */
  workerEntryForTests?: string;
  /** Operator-selected directory containing the pinned image and manifest. */
  imageDirectory?: string;
  /** Private scratch directory forwarded to the worker as TMPDIR. */
  workerTempDirectory?: string;
  /** Must match the manifest trust root compiled into this adapter. */
  expectedManifestSha256?: string;
  /** Path to the trusted image manifest; defaults to the source-tree location. */
  trustedManifestPath?: string;
  bootTimeoutMsForTests?: number;
  gracefulStopMsForTests?: number;
  sigtermWaitMsForTests?: number;
  sigkillWaitMsForTests?: number;
  hostResourceLimits?: "auto" | "required" | "disabled";
  /** Requires the hardened systemd worker scope when set to required. */
  hostIsolation?: HostIsolationMode;
  /** Host-side allowlisted proxy for guest-initiated requests. */
  netRequest?: WorkerSupervisorOptions["netRequest"];
  /** M5 signed third-party images; the official profile stays pinned above. */
  imageProfiles?: ReadonlyArray<{
    id: string;
    directory: string;
    expectedManifestSha256: string;
    trustedManifestPath: string;
    /** JSON of the operator trust keys, forwarded to the worker verbatim. */
    trustKeysJson: string;
  }>;
}

export class UnkernelRuntimeAdapter implements RuntimeAdapter {
  private readonly imageDirectory: string;
  private readonly expectedManifestSha256: string;
  private readonly trustedManifestPath: string | undefined;
  private readonly hostIsolation: HostIsolationMode;

  constructor(private readonly options: UnkernelRuntimeAdapterOptions = {}) {
    const imageDirectory = options.imageDirectory ?? DEFAULT_IMAGE_DIRECTORY;
    if (!isAbsolute(imageDirectory)) {
      throw new TypeError("Runtime image directory must be an absolute path.");
    }
    const manifestDigest = options.expectedManifestSha256 ?? TRUSTED_IMAGE_MANIFEST_SHA256;
    if (manifestDigest !== TRUSTED_IMAGE_MANIFEST_SHA256) {
      throw new TypeError("Expected image manifest digest does not match the compiled trust root.");
    }
    this.imageDirectory = imageDirectory;
    this.expectedManifestSha256 = manifestDigest;
    this.trustedManifestPath = options.trustedManifestPath;
    this.hostIsolation = normalizeHostIsolationMode(options.hostIsolation);
  }

  describe(): RuntimeDescriptor {
    return {
      ...descriptor,
      architectures: [...descriptor.architectures],
      images: [
        ...descriptor.images,
        ...(this.options.imageProfiles ?? []).map((profile) => profile.id),
      ],
      capabilities: [...descriptor.capabilities],
      limits: { ...descriptor.limits },
    };
  }

  async create(
    options: RuntimeCreateOptions,
    signal: AbortSignal,
  ): Promise<UnkernelRuntimeInstance> {
    if (signal.aborted) {
      throw new CoreError("RUNTIME_LOST", "Runtime creation was aborted before worker startup.");
    }
    if (options.runtime !== descriptor.id) {
      throw new CoreError(
        "UNSUPPORTED_CAPABILITY",
        "Runtime is not supported by the Unkernel adapter.",
      );
    }
    const profile = (this.options.imageProfiles ?? []).find((entry) => entry.id === options.image);
    if (!descriptor.images.includes(options.image) && profile === undefined) {
      throw new CoreError("UNSUPPORTED_CAPABILITY", "Guest image is not allowlisted by Unkernel.");
    }
    if (!UuidSchema.safeParse(options.sandbox_id).success) {
      throw new CoreError("INVALID_ARGUMENT", "Sandbox ID must be a UUID.");
    }
    if (!Number.isSafeInteger(options.generation) || options.generation < 1) {
      throw new CoreError("INVALID_ARGUMENT", "Worker generation must be a positive integer.");
    }

    const limits = LimitsSchema.safeParse(options.limits);
    if (!limits.success) {
      throw new CoreError("INVALID_ARGUMENT", "Runtime limits do not match the Bocal contract.");
    }
    for (const key of Object.keys(descriptor.limits) as Array<keyof RuntimeDescriptor["limits"]>) {
      if (limits.data[key] > descriptor.limits[key]) {
        throw new CoreError(
          "QUOTA_EXCEEDED",
          "Requested runtime limits exceed the Unkernel profile.",
        );
      }
    }
    if (
      !Number.isInteger(options.memory_mib) ||
      options.memory_mib < 1 ||
      options.memory_mib > limits.data.memory_mib ||
      options.memory_mib > descriptor.limits.memory_mib
    ) {
      throw new CoreError("QUOTA_EXCEEDED", "Requested guest RAM exceeds the Unkernel profile.");
    }
    if (
      !Number.isInteger(options.ttl_ms) ||
      options.ttl_ms < 1 ||
      options.ttl_ms > limits.data.ttl_ms
    ) {
      throw new CoreError("QUOTA_EXCEEDED", "Requested sandbox TTL exceeds its effective limit.");
    }

    const supervisor = new WorkerSupervisor(options.generation, {
      ...(this.options.workerEntryForTests
        ? { workerEntryForTests: this.options.workerEntryForTests }
        : {}),
      imageDirectory: profile?.directory ?? this.imageDirectory,
      ...(this.options.workerTempDirectory
        ? { workerTempDirectory: this.options.workerTempDirectory }
        : {}),
      expectedManifestSha256: profile?.expectedManifestSha256 ?? this.expectedManifestSha256,
      ...(profile?.trustedManifestPath !== undefined
        ? { trustedManifestPath: profile.trustedManifestPath }
        : this.trustedManifestPath !== undefined
          ? { trustedManifestPath: this.trustedManifestPath }
          : {}),
      ...(profile !== undefined ? { imageTrustKeysJson: profile.trustKeysJson } : {}),
      ...(this.options.hostResourceLimits
        ? { hostResourceLimits: this.options.hostResourceLimits }
        : {}),
      hostIsolation: this.hostIsolation,
      ...(this.options.netRequest ? { netRequest: this.options.netRequest } : {}),
      ...(this.options.bootTimeoutMsForTests
        ? { bootTimeoutMsForTests: this.options.bootTimeoutMsForTests }
        : {}),
      ...(this.options.gracefulStopMsForTests
        ? { gracefulStopMsForTests: this.options.gracefulStopMsForTests }
        : {}),
      ...(this.options.sigtermWaitMsForTests
        ? { sigtermWaitMsForTests: this.options.sigtermWaitMsForTests }
        : {}),
      ...(this.options.sigkillWaitMsForTests
        ? { sigkillWaitMsForTests: this.options.sigkillWaitMsForTests }
        : {}),
    });
    return new UnkernelRuntimeInstance(supervisor, { ...options, limits: { ...limits.data } });
  }
}
