import { CoreError, type JobManager, type SandboxManager } from "@bocal/core";
import { parseGuestPath } from "@bocal/protocol";

export interface FileMutationService {
  mkdir(
    ownerId: string,
    input: { sandbox_id: string; path: string },
  ): Promise<{ exit_code: number }>;
  /** Create several directories in as few jobs as possible (chunked to stay
   *  under the guest command-size limit). Used by repository open (F1). */
  mkdirAll(
    ownerId: string,
    input: { sandbox_id: string; paths: string[] },
  ): Promise<{ exit_code: number }>;
  delete(
    ownerId: string,
    input: { sandbox_id: string; path: string; recursive?: boolean | undefined },
  ): Promise<{ exit_code: number }>;
  rename(
    ownerId: string,
    input: { sandbox_id: string; path: string; new_path: string },
  ): Promise<{ exit_code: number }>;
  append(
    ownerId: string,
    input: { sandbox_id: string; path: string; data_b64: string },
  ): Promise<{ exit_code: number }>;
  chmod(
    ownerId: string,
    input: { sandbox_id: string; path: string; mode: number },
  ): Promise<{ exit_code: number }>;
}

function validateData(data_b64: string, maxBytes: number) {
  const bytes = Buffer.from(data_b64, "base64");
  if (bytes.toString("base64") !== data_b64 || bytes.byteLength > maxBytes) {
    throw new CoreError(
      "INVALID_ARGUMENT",
      "File data is not canonical base64 or exceeds the limit.",
    );
  }
  return bytes;
}

function shellQuote(path: string) {
  // A1, defense in depth: tool inputs are already schema-validated at the MCP
  // layer, but internal callers construct paths themselves. Enforce the full
  // guest path rules (workspace confinement, no "..", ".", empty segments,
  // backslash, NUL, <= 1024 UTF-8 bytes) before interpolating the path into
  // a shell command. The kind is "file" because the /workspace root itself is
  // refused below, as before.
  try {
    parseGuestPath(path, "file");
  } catch {
    throw new CoreError("PATH_DENIED", "Path must be an absolute guest workspace path.");
  }
  if (path.includes("'")) {
    throw new CoreError("PATH_DENIED", "Path must be an absolute guest workspace path.");
  }
  return `'${path}'`;
}

export function createFileMutationService(
  jobs: JobManager,
  sandboxes: SandboxManager,
): FileMutationService {
  async function run(ownerId: string, sandboxId: string, command: string) {
    const started = await jobs.start(ownerId, {
      sandbox_id: sandboxId,
      command,
      cwd: "/workspace",
      env: {},
      timeout_ms: 10_000,
    });
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const status = await jobs.status(ownerId, sandboxId, started.job_id);
      if (status.state !== "running" && status.state !== "queued") {
        if (status.state !== "succeeded") {
          throw new CoreError("INTERNAL", "Guest file operation did not succeed.");
        }
        return { exit_code: status.result?.exit_code ?? 1 };
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new CoreError("TIMEOUT", "Guest file operation timed out.");
  }

  // Async arrows: a path refused by shellQuote rejects the returned promise
  // instead of throwing synchronously, so callers can rely on the documented
  // Promise contract (and .catch chains keep working).
  return {
    mkdir: async (ownerId, input) =>
      run(ownerId, input.sandbox_id, `mkdir -p -- ${shellQuote(input.path)}`),
    mkdirAll: async (ownerId, input) => {
      // Validate every path up front so a bad path rejects before any job runs.
      const quoted = input.paths.map((path) => shellQuote(path));
      // Chunk so each generated command stays well under the 16 KiB guest
      // command limit (leave headroom for the prefix and separators).
      const PREFIX = "mkdir -p -- ";
      const MAX_COMMAND_BYTES = 8_000;
      let exitCode = 0;
      let batch: string[] = [];
      let batchBytes = PREFIX.length;
      const flush = async () => {
        if (batch.length === 0) return;
        const result = await run(ownerId, input.sandbox_id, `${PREFIX}${batch.join(" ")}`);
        exitCode = result.exit_code;
        batch = [];
        batchBytes = PREFIX.length;
      };
      for (const path of quoted) {
        const cost = path.length + 1; // + separating space
        if (batchBytes + cost > MAX_COMMAND_BYTES && batch.length > 0) {
          await flush();
        }
        batch.push(path);
        batchBytes += cost;
      }
      await flush();
      return { exit_code: exitCode };
    },
    delete: async (ownerId, input) => {
      const flag = input.recursive === true ? "-rf" : "-f";
      return run(ownerId, input.sandbox_id, `rm ${flag} -- ${shellQuote(input.path)}`);
    },
    rename: async (ownerId, input) =>
      run(
        ownerId,
        input.sandbox_id,
        `mv -- ${shellQuote(input.path)} ${shellQuote(input.new_path)}`,
      ),
    chmod: async (ownerId, input) => {
      if (!Number.isInteger(input.mode) || input.mode < 0 || input.mode > 0o777) {
        throw new CoreError("INVALID_ARGUMENT", "File mode is outside the supported range.");
      }
      return run(
        ownerId,
        input.sandbox_id,
        `chmod ${input.mode.toString(8)} -- ${shellQuote(input.path)}`,
      );
    },
    append: async (ownerId, input) => {
      const bytes = validateData(input.data_b64, 4_194_304);
      const lease = sandboxes.acquireFileOperation(ownerId, input.sandbox_id, true);
      try {
        if (!lease.runtime.appendFile) {
          throw new CoreError("UNSUPPORTED_CAPABILITY", "The runtime does not support appending.");
        }
        await lease.runtime.appendFile(input.path, bytes, lease.signal);
        return { exit_code: 0 };
      } finally {
        lease.release();
      }
    },
  };
}
