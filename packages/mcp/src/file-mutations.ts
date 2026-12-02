import { CoreError, type JobManager, type SandboxManager } from "@bocal/core";

export interface FileMutationService {
  mkdir(
    ownerId: string,
    input: { sandbox_id: string; path: string },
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
  if (!path.startsWith("/workspace/") || path.includes("'") || path.includes("\0")) {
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

  return {
    mkdir: (ownerId, input) =>
      run(ownerId, input.sandbox_id, `mkdir -p -- ${shellQuote(input.path)}`),
    delete: (ownerId, input) => {
      const flag = input.recursive === true ? "-rf" : "-f";
      return run(ownerId, input.sandbox_id, `rm ${flag} -- ${shellQuote(input.path)}`);
    },
    rename: (ownerId, input) =>
      run(
        ownerId,
        input.sandbox_id,
        `mv -- ${shellQuote(input.path)} ${shellQuote(input.new_path)}`,
      ),
    chmod: (ownerId, input) => {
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
