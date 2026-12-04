import { z } from "zod";

/**
 * Standard capabilities. This is the historical default allowlist and must
 * never gain a privileged capability: existing callers omitting an explicit
 * allowlist inherit this set.
 */
export const BOCAL_CAPABILITIES = [
  "shell.exec",
  "shell.cancel",
  "fs.read",
  "fs.write",
  "fs.list",
  "network.none",
  "snapshot",
  "terminal",
  "network.allowlist",
] as const;

/**
 * Privileged capabilities. Each one requires a dedicated operator flag in
 * addition to an explicit allowlist entry. Never included in the default.
 */
export const PRIVILEGED_CAPABILITIES = [
  "package.install",
  "shell.root",
  "network.tunnel",
  "repo.apply",
  "port.publish",
] as const;

/** Canonical union of every capability known to the protocol. */
export const ALL_CAPABILITIES = [...BOCAL_CAPABILITIES, ...PRIVILEGED_CAPABILITIES] as const;

export type CapabilitySet = readonly Capability[];

export const CapabilitySchema = z.enum(ALL_CAPABILITIES);
export type Capability = z.infer<typeof CapabilitySchema>;
