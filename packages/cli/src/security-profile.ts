import { readFile } from "node:fs/promises";

export type MandatoryAccessControlKind = "apparmor" | "selinux" | "none";

export interface SecurityContext {
  kind: MandatoryAccessControlKind;
  confined: boolean;
  detail: string;
}

const MAX_CONTEXT_BYTES = 4_096;

export function parseSecurityContext(raw: string): SecurityContext {
  const value = raw.trim().slice(0, MAX_CONTEXT_BYTES);
  if (value.length === 0) {
    return {
      kind: "none",
      confined: false,
      detail: "No mandatory access control label is active.",
    };
  }
  if (value.includes(":")) {
    const fields = value.split(":");
    const type = fields[2] ?? "";
    const confined = !/^unconfined_t$/.test(type);
    return {
      kind: "selinux",
      confined,
      detail: confined
        ? `SELinux context ${value} is confined.`
        : `SELinux context ${value} is unconfined.`,
    };
  }
  const confined = !/^unconfined(?:\s|$)/.test(value);
  return {
    kind: "apparmor",
    confined,
    detail: confined
      ? `AppArmor profile ${value} is active.`
      : "AppArmor is present but the process is unconfined.",
  };
}

export async function readSecurityContext(
  path = "/proc/self/attr/current",
): Promise<SecurityContext> {
  try {
    const bytes = await readFile(path);
    return parseSecurityContext(bytes.subarray(0, MAX_CONTEXT_BYTES).toString("utf8"));
  } catch {
    return {
      kind: "none",
      confined: false,
      detail: "Mandatory access control state is unavailable.",
    };
  }
}
