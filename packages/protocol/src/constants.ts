import type { Capability, CapabilitySet, PRIVILEGED_CAPABILITIES } from "./capabilities.js";
import { ALL_CAPABILITIES, BOCAL_CAPABILITIES } from "./capabilities.js";

export type { CapabilitySet } from "./capabilities.js";
export { ALL_CAPABILITIES, BOCAL_CAPABILITIES, PRIVILEGED_CAPABILITIES } from "./capabilities.js";

/** Contract version published in every generated schema. */
export const SPEC_VERSION = "0.2.0" as const;
export const PRODUCT_VERSION = "0.2.2" as const;
export const RELEASE_STATUS = "published" as const;

export const BOCAL_IMAGE_ID = "bocal-unkernel-aarch64-v1" as const;
export const IMAGE_MANIFEST_SHA256 =
  "cb84a2ebd3f27b58939c1e480f1dc556db0fd936ec9dec6974119eb231dd18da" as const;
export const UNKERNEL_RUNTIME_VERSION = "0.2.0-261128-df6d726" as const;
export const KERNEL_DEPENDENCY_PIN = "0.2.0-261128-df6d726" as const;

export const UNKERNEL_CAPABILITIES: CapabilitySet = [
  "shell.exec",
  "shell.cancel",
  "fs.read",
  "fs.write",
  "fs.list",
  "network.none",
];

export const BROWSER_WORKER_CAPABILITIES: CapabilitySet = ["shell.exec", "shell.cancel"];

/** Environment names no guest command may override, shared by protocol and core. */
export const RESERVED_ENV_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "SHELL",
  "TMPDIR",
  "PWD",
  "OLDPWD",
  "IFS",
  "ENV",
  "BASH_ENV",
  "BASHOPTS",
  "SHELLOPTS",
  "BASH_XTRACEFD",
  "CDPATH",
  "GLOBIGNORE",
  "PROMPT_COMMAND",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "LD_BIND_NOW",
  "LD_ORIGIN_PATH",
  "GCONV_PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONHOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
];

export interface CapabilityResolutionOptions {
  adapterCapabilities: CapabilitySet;
  operatorAllowlist?: CapabilitySet;
  flags?: {
    allowAgentTerminal: boolean | undefined;
    allowSnapshots: boolean | undefined;
    allowBrowserWorkers?: boolean | undefined;
    allowPackages?: boolean | undefined;
    allowGuestRoot?: boolean | undefined;
    allowTunnel?: boolean | undefined;
    allowRepoApply?: boolean | undefined;
    allowPorts?: boolean | undefined;
  };
  network?: "none" | "allowlist";
}

const PRIVILEGED_FLAG_KEYS = {
  "package.install": "allowPackages",
  "shell.root": "allowGuestRoot",
  "network.tunnel": "allowTunnel",
  "repo.apply": "allowRepoApply",
  "port.publish": "allowPorts",
} as const satisfies Record<(typeof PRIVILEGED_CAPABILITIES)[number], string>;

/**
 * Single capability gate: runtime descriptor ∩ operator allowlist ∩
 * operator flags ∩ effective network mode. Privileged capabilities also
 * require their dedicated flag. Returned in canonical order.
 */
export function resolveCapabilities(options: CapabilityResolutionOptions): Capability[] {
  const operatorAllowlist = new Set<Capability>(options.operatorAllowlist ?? BOCAL_CAPABILITIES);
  const networkAllowlist = options.network === "allowlist";
  const resolved: Capability[] = [];

  for (const capability of ALL_CAPABILITIES) {
    if (!options.adapterCapabilities.includes(capability)) continue;
    if (!operatorAllowlist.has(capability)) continue;
    if (capability === "terminal" && options.flags?.allowAgentTerminal !== true) continue;
    if (capability === "snapshot" && options.flags?.allowSnapshots !== true) continue;
    if (capability in PRIVILEGED_FLAG_KEYS) {
      const flag = PRIVILEGED_FLAG_KEYS[capability as keyof typeof PRIVILEGED_FLAG_KEYS];
      if (options.flags?.[flag] !== true) continue;
    }
    if (networkAllowlist && capability === "network.none") continue;
    if (!networkAllowlist && capability === "network.allowlist") continue;
    resolved.push(capability);
  }

  return resolved;
}
