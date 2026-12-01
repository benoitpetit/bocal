import { CoreError } from "@bocal/core";
import { BOCAL_IMAGE_ID, PRODUCT_VERSION } from "@bocal/protocol";

export const BOCAL_UPDATE_REGISTRY_URL = "https://registry.npmjs.org/bocal/latest";
const FETCH_TIMEOUT_MS = 5_000;

export interface UpdateDependencies {
  fetchJson(url: string): Promise<{ version?: unknown }>;
  exec(command: string): Promise<unknown>;
  confirm(): Promise<boolean>;
  isGlobalInstall(): boolean;
}

export interface UpdateOptions {
  check?: boolean;
  yes?: boolean;
}

export interface UpdateResult {
  current: string;
  latest: string;
  update_available: boolean;
  updated: boolean;
}

function compareVersions(left: string, right: string): number {
  const parts = (value: string) => value.split(/[.-]/).map((part) => Number(part) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Self-update is guarded: npm global only, explicit confirmation, check mode. */
export function createUpdateCommand(dependencies: UpdateDependencies) {
  return async function update(options: UpdateOptions = {}): Promise<UpdateResult> {
    if (!dependencies.isGlobalInstall()) {
      throw new CoreError(
        "INVALID_ARGUMENT",
        "This Bocal comes from a local checkout; run `pnpm setup:local` from the repository instead.",
      );
    }

    let latest: string;
    try {
      const response = await dependencies.fetchJson(BOCAL_UPDATE_REGISTRY_URL);
      if (typeof response.version !== "string" || response.version.length === 0) {
        throw new CoreError("RUNTIME_UNAVAILABLE", "The registry did not report a version.");
      }
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(response.version)) {
        throw new CoreError("RUNTIME_UNAVAILABLE", "The registry reported an invalid version.");
      }
      latest = response.version;
    } catch (error) {
      if (error instanceof CoreError) throw error;
      throw new CoreError("RUNTIME_UNAVAILABLE", "Could not query the npm registry for updates.");
    }

    const updateAvailable = compareVersions(latest, PRODUCT_VERSION) > 0;
    const result: UpdateResult = {
      current: PRODUCT_VERSION,
      latest,
      update_available: updateAvailable,
      updated: false,
    };
    if (options.check || !updateAvailable) return result;
    if (options.yes !== true && !(await dependencies.confirm())) {
      throw new CoreError("PERMISSION_DENIED", "Update was not confirmed; pass --yes.");
    }

    await dependencies.exec(`npm install --global bocal@${latest}`);
    await dependencies.exec(`bocal image fetch ${BOCAL_IMAGE_ID}`);
    await dependencies.exec("bocal doctor");
    return { ...result, updated: true };
  };
}

export function defaultUpdateDependencies(): UpdateDependencies {
  return {
    fetchJson: async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`registry responded ${response.status}`);
      return (await response.json()) as { version?: unknown };
    },
    exec: async (command) => {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const npmPrefix = "npm install --global bocal@";
      const imagePrefix = "bocal image fetch ";
      if (command.startsWith(npmPrefix)) {
        await promisify(execFile)("npm", [
          "install",
          "--global",
          `bocal@${command.slice(npmPrefix.length)}`,
        ]);
      } else if (command.startsWith(imagePrefix)) {
        await promisify(execFile)(process.execPath, [
          process.argv[1] ?? "",
          "image",
          "fetch",
          command.slice(imagePrefix.length),
        ]);
      } else if (command === "bocal doctor") {
        await promisify(execFile)(process.execPath, [process.argv[1] ?? "", "doctor"]);
      } else {
        throw new CoreError("INVALID_ARGUMENT", "Unknown update step.");
      }
    },
    confirm: async () => false,
    isGlobalInstall: () => {
      const entry = process.argv[1] ?? "";
      return (
        entry.includes(`${"node_modules"}/bocal/`) || /\/lib\/node_modules\/bocal\//.test(entry)
      );
    },
  };
}
