import { constants } from "node:fs";
import { access, lstat, open } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AUDIT_FILE_NAME } from "@bocal/mcp";
import type { HostIsolation } from "@bocal/protocol";
import { UnkernelRuntimeAdapter } from "@bocal/runtime-unkernel";
import type { OperatorConfig } from "./config.js";
import { listImages } from "./images.js";
import { readSecurityContext, type SecurityContext } from "./security-profile.js";
import { createOperatorServices, describeOperatorHostIsolation } from "./server.js";
import { decodeTrustKeys, parseImageIdEntry } from "./third-party-images.js";

export type DoctorStatus =
  | "ok"
  | "warning"
  | "missing"
  | "invalid"
  | "not_run"
  | "failed"
  | "unsupported";

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorReport {
  ready: boolean;
  checks: DoctorCheck[];
}

function privilegedModeCheck(
  name: string,
  enabled: boolean,
  disabledDetail: string,
  enabledDetail: string,
): DoctorCheck {
  return {
    name,
    status: enabled ? "warning" : "ok",
    detail: enabled ? enabledDetail : disabledDetail,
  };
}

function runtimeChecks(config: OperatorConfig) {
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  const memoryBytes = freemem();
  const requestedMemoryBytes = config.memory_mib_max * 1024 * 1024;
  const descriptor = new UnkernelRuntimeAdapter().describe();
  const networkConfigured =
    (config.network === "none" && descriptor.capabilities.includes("network.none")) ||
    (config.network === "allowlist" && config.network_allowlist.length > 0);
  const secureFsAvailable =
    typeof constants.O_NOFOLLOW === "number" &&
    typeof constants.O_DIRECTORY === "number" &&
    typeof constants.O_NONBLOCK === "number";

  return [
    {
      name: "runtime",
      status: "ok",
      detail: `${descriptor.id} ${descriptor.version}; guest architecture ${descriptor.architectures.join(", ")}.`,
    },
    {
      name: "node",
      status: nodeMajor >= 24 ? "ok" : "unsupported",
      detail:
        nodeMajor >= 24 ? `Node.js ${process.versions.node}` : "Node.js 24 or newer is required.",
    },
    {
      name: "memory",
      status: memoryBytes >= requestedMemoryBytes ? "ok" : "warning",
      detail: `Available memory is ${memoryBytes} bytes; the configured guest maximum is ${requestedMemoryBytes} bytes. This is indicative only.`,
    },
    {
      name: "network",
      status: networkConfigured ? "ok" : "failed",
      detail:
        config.network === "allowlist"
          ? `HTTPS allowlist with ${config.network_allowlist.length} origin(s) is configured.`
          : networkConfigured
            ? "The Unkernel guest profile exposes network:none."
            : "The runtime network policy could not be confirmed.",
    },
    {
      name: "filesystem_protections",
      status: secureFsAvailable ? "ok" : "unsupported",
      detail: secureFsAvailable
        ? "O_NOFOLLOW, O_DIRECTORY, and O_NONBLOCK are available."
        : "The host lacks filesystem flags required for private cache handling.",
    },
    privilegedModeCheck(
      "package_install",
      config.allow_packages,
      "Verified package installation is disabled; packages cannot be installed in the guest.",
      `Privileged package installation is enabled with ${config.package_sources.length} source(s) and ${config.package_pins.length} pin(s); guest isolation is weakened.`,
    ),
    privilegedModeCheck(
      "guest_root",
      config.allow_guest_root,
      "Guest root execution is disabled; commands run as the unprivileged guest user.",
      "Guest root execution is enabled; a single command may run as guest UID 0. Host root remains refused.",
    ),
    privilegedModeCheck(
      "repo_apply",
      config.allow_repo_apply,
      "Repository apply-back is disabled; guest changes never reach the host.",
      "Repository apply-back is enabled; a workspace diff can write back to the operator-named repositories.",
    ),
    privilegedModeCheck(
      "port_publish",
      config.allow_ports,
      "Loopback port publishing is disabled; guest servers are not reachable from the host.",
      `Loopback port publishing is enabled with a budget of ${config.port_byte_budget} bytes per relay and at most ${config.max_published_ports} port(s) per sandbox.`,
    ),
    privilegedModeCheck(
      "network_tunnel",
      config.allow_tunnel,
      "The network tunnel is disabled; the guest has no network stack.",
      `The gated request tunnel is enabled with ${config.tunnel_allowlist.length} origin(s) and a budget of ${config.tunnel_max_requests} request(s).`,
    ),
  ] satisfies DoctorCheck[];
}

function hostIsolationCheck(report: HostIsolation): DoctorCheck {
  const status: DoctorStatus =
    report.status === "active"
      ? "ok"
      : report.status === "best-effort"
        ? "warning"
        : report.status === "unavailable" && report.mode === "required"
          ? "failed"
          : "warning";
  return {
    name: "host_isolation",
    status,
    detail: report.detail,
  };
}

function mandatoryAccessControlCheck(context: SecurityContext): DoctorCheck {
  return {
    name: "mandatory_access_control",
    status: context.confined ? "ok" : "warning",
    detail: context.detail,
  };
}

async function checkGuestBoot(options: {
  config: OperatorConfig;
  dataDirectory: string;
  hostIsolation: HostIsolation;
}): Promise<DoctorCheck> {
  const services = await createOperatorServices({
    config: options.config,
    dataDirectory: options.dataDirectory,
    logLevel: "silent",
    hostIsolation: options.hostIsolation,
  });
  let sandboxId: string | undefined;
  let bootStatus: DoctorCheck = {
    name: "guest_boot",
    status: "failed",
    detail: "The guest did not become ready.",
  };
  try {
    const sandbox = await services.sandboxes.create(services.ownerId, {});
    sandboxId = sandbox.sandbox_id;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const current = await services.sandboxes.status(services.ownerId, sandbox.sandbox_id);
      if (current.sandbox.state === "ready") {
        bootStatus = {
          name: "guest_boot",
          status: "ok",
          detail: "The verified AArch64 Linux guest booted and completed GSP/0.2 over vsock.",
        };
        break;
      }
      if (current.sandbox.state === "failed" || current.sandbox.state === "destroyed") {
        bootStatus = {
          name: "guest_boot",
          status: "failed",
          detail: `The verified Unkernel guest failed to reach the ready state.${current.last_error ? ` ${current.last_error.code}: ${current.last_error.message}` : ""}`,
        };
        break;
      }
      await delay(100);
    }
  } catch {
    bootStatus = {
      name: "guest_boot",
      status: "failed",
      detail: "The verified Unkernel guest could not start or its vsock handshake failed.",
    };
  } finally {
    try {
      if (sandboxId) await services.sandboxes.destroy(services.ownerId, sandboxId);
      await services.shutdown();
    } catch {
      bootStatus = {
        name: "guest_boot",
        status: "failed",
        detail: "The guest diagnostic could not confirm worker shutdown.",
      };
    }
  }
  return bootStatus;
}

export async function auditWritableCheck(
  config: OperatorConfig,
  dataDirectory: string,
): Promise<DoctorCheck> {
  if (config.audit.enabled === false) {
    return {
      name: "audit_writable",
      status: "warning",
      detail:
        "Audit disabled by operator; agent actions are not being audited. Enable the audit block to restore the record.",
    };
  }
  const auditPath = join(dataDirectory, AUDIT_FILE_NAME);
  try {
    const info = await lstat(auditPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isSymbolicLink()) {
      return {
        name: "audit_writable",
        status: "failed",
        detail: "The audit log path is a symbolic link; Bocal refuses to append through it.",
      };
    }
    if (info !== undefined) {
      const handle = await open(
        auditPath,
        constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
      );
      await handle.close();
    } else {
      await access(dataDirectory, constants.W_OK);
    }
    return {
      name: "audit_writable",
      status: "ok",
      detail: "The audit log accepts appends; chain integrity is checked by 'bocal audit verify'.",
    };
  } catch (error) {
    return {
      name: "audit_writable",
      status: "failed",
      detail: `The audit log could not be written: ${error instanceof Error ? error.message : "unknown error"}.`,
    };
  }
}

export async function inspectDoctor(options: {
  config?: OperatorConfig;
  dataDirectory: string;
  hostIsolationReport?: HostIsolation;
  mandatoryAccessControl?: SecurityContext;
}): Promise<DoctorReport> {
  const config = options.config ?? (await import("./config.js")).defaultOperatorConfig();
  const [hostIsolation, mandatoryAccessControl] = await Promise.all([
    options.hostIsolationReport ?? describeOperatorHostIsolation(config, options.dataDirectory),
    options.mandatoryAccessControl ?? readSecurityContext(),
  ]);
  const runtime = [
    ...runtimeChecks(config),
    hostIsolationCheck(hostIsolation),
    mandatoryAccessControlCheck(mandatoryAccessControl),
    await auditWritableCheck(config, options.dataDirectory),
  ];
  const trustKeys = decodeTrustKeys(options.config?.image_trust_keys ?? []);
  const digestPins = new Map<string, string>();
  for (const entry of options.config?.allowed_images ?? []) {
    const parsed = parseImageIdEntry(entry);
    if (parsed.digestPin !== undefined) digestPins.set(parsed.name, parsed.digestPin);
  }
  const images = await listImages({
    dataDirectory: options.dataDirectory,
    thirdParty: { trustKeys, digestPins },
  });
  const officialImage = images.find((entry) => entry.id === "bocal-unkernel-aarch64-v1");
  const thirdPartyVerified = images.filter(
    (entry) => entry.id !== "bocal-unkernel-aarch64-v1" && entry.status === "verified",
  );
  const thirdPartyInvalid = images.filter(
    (entry) => entry.id !== "bocal-unkernel-aarch64-v1" && entry.status === "invalid",
  );
  const signerByName = new Map<string, string>();
  for (const entry of thirdPartyVerified) {
    try {
      const provenanceBytes = await (await import("node:fs/promises")).readFile(
        join(options.dataDirectory, "images", entry.id, "provenance.json"),
        "utf8",
      );
      signerByName.set(
        entry.id,
        (JSON.parse(provenanceBytes) as { signer?: string }).signer ?? "unknown",
      );
    } catch {
      signerByName.set(entry.id, "unknown");
    }
  }
  const thirdPartyDetail = [
    ...thirdPartyVerified.map(
      (entry) =>
        `Signed third-party image ${entry.id} (signer ${signerByName.get(entry.id)}) passed integrity checks.`,
    ),
    ...thirdPartyInvalid.map(
      (entry) => `Signed third-party image ${entry.id} failed its signature or integrity checks.`,
    ),
  ];
  const image = officialImage;
  const defaultName = parseImageIdEntry(
    options.config?.allowed_images[0] ?? "bocal-unkernel-aarch64-v1",
  ).name;
  const defaultStatus = images.find((entry) => entry.id === defaultName)?.status ?? "missing";
  const imageStatus: DoctorStatus =
    thirdPartyInvalid.length > 0 || images.some((entry) => entry.status === "invalid")
      ? "invalid"
      : defaultStatus === "verified"
        ? "ok"
        : defaultStatus;
  const officialDetail =
    image?.status === "verified"
      ? `The pinned ${image.id} image (${image.arch}, ${image.runtime}) and local asset passed integrity checks.`
      : image?.status === "invalid"
        ? `The cached ${image?.id} image failed its pinned integrity checks.`
        : `The pinned ${image?.id} (${image?.arch}) image is not installed. Run 'bocal image fetch ${image?.id}' when the official release is available, or build it locally; doctor never downloads or builds implicitly.`;
  const imageCheck: DoctorCheck = {
    name: "image",
    status: imageStatus,
    detail: [
      officialDetail,
      ...thirdPartyDetail,
      ...(thirdPartyVerified.length > 0 || thirdPartyInvalid.length > 0 ? [] : []),
    ].join(" "),
  };
  const guestBoot =
    image?.status === "verified"
      ? await checkGuestBoot({ config, dataDirectory: options.dataDirectory, hostIsolation })
      : {
          name: "guest_boot",
          status: "not_run" as const,
          detail: `Install ${image?.id} with 'bocal image fetch ${image?.id}' or build it locally; doctor never downloads or builds implicitly.`,
        };
  const checks = [...runtime, imageCheck, guestBoot];
  return {
    ready: checks.every((check) => check.status === "ok" || check.status === "warning"),
    checks,
  };
}
