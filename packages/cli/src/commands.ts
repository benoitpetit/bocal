import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { CoreError } from "@bocal/core";
import { LocalControlClient } from "@bocal/mcp";
import { UuidSchema } from "@bocal/protocol";
import type { CliArguments } from "./args.js";
import { inspectOperatorDaemon, startOperatorDaemon, stopOperatorDaemon } from "./server.js";
import { type ResizeSignal, relayTerminal, type TerminalStreams } from "./terminal.js";

export const CLI_HELP = [
  "Usage: bocal [--json] <command> [options]",
  "",
  "Commands:",
  "  doctor                         Check the local installation",
  "  image list                     List cached guest images",
  "  image fetch <id>               Fetch a pinned image",
  "  image verify <id>              Verify a cached image",
  "  daemon start|status|stop       Manage the local sandbox daemon",
  "  sandbox create                 Create a sandbox",
  "  sandbox list                   List sandboxes",
  "  sandbox status <id>            Inspect one sandbox",
  "  sandbox destroy <id>           Destroy one sandbox",
  "  sandbox exec <id> <command>    Run a non-interactive command",
  "                                 --wait [--timeout <ms>] waits for the job result",
  "  sandbox shell <id> [--shell bash|sh|ash]",
  "  sandbox job <id> status|cancel <job-id>",
  "  sandbox file <id> read|write|list <path> [text]",
  "  serve --stdio                  Serve MCP over stdio through the daemon",
  "",
  "Options: --config <path> --data-dir <path> --log-level <level>",
  "         --json --yes --shell <bash|sh|ash>",
].join("\n");

export interface CommandContext {
  args: CliArguments;
  dataDirectory: string;
  write: (line: string) => void;
  writeError: (line: string) => void;
  stdin: TerminalStreams;
  resizeSignal?: ResizeSignal;
}

function requiredId(value: string | undefined): string {
  if (value === undefined || !UuidSchema.safeParse(value).success) {
    throw new CoreError("INVALID_ARGUMENT", "A sandbox UUID is required.");
  }
  return value;
}

function emit(context: CommandContext, value: unknown): void {
  context.write(context.args.json ? JSON.stringify(value) : JSON.stringify(value, null, 2));
}

async function daemonClient(context: CommandContext, start: boolean): Promise<LocalControlClient> {
  const status = await inspectOperatorDaemon(context.dataDirectory);
  if (!status.active) {
    if (!start) {
      throw new CoreError(
        "NOT_READY",
        "The Bocal daemon is not running; run `bocal daemon start`.",
      );
    }
    await startOperatorDaemon(context.dataDirectory).catch((error: unknown) => {
      if (error instanceof CoreError && error.code === "CONFLICT") return undefined;
      throw error;
    });
  }
  return new LocalControlClient({ dataDirectory: context.dataDirectory });
}

export async function waitForSandboxReady(
  callTool: (name: "sandbox_status", input: Record<string, unknown>) => Promise<unknown>,
  sandboxId: string,
  timeoutMs = 90_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let state = "creating";
  while (Date.now() < deadline) {
    const output = (await callTool("sandbox_status", { sandbox_id: sandboxId })) as {
      sandbox?: { state?: string };
    };
    state = output.sandbox?.state ?? "unknown";
    if (state !== "creating") return state;
    await delay(50);
  }
  throw new CoreError("TIMEOUT", "The sandbox did not become ready before the boot deadline.");
}

export async function waitForJob(
  callTool: (name: "sandbox_job_status", input: Record<string, unknown>) => Promise<unknown>,
  sandboxId: string,
  jobId: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const output = (await callTool("sandbox_job_status", {
      sandbox_id: sandboxId,
      job_id: jobId,
    })) as Record<string, unknown>;
    if (output.state !== "running" && output.state !== "queued") return output;
    await delay(25);
  }
  throw new CoreError("TIMEOUT", "The job did not finish before the wait deadline.");
}

async function runDaemonCommand(context: CommandContext): Promise<number> {
  const action = context.args.action;
  if (action === "start") {
    const status = await startOperatorDaemon(context.dataDirectory).catch((error: unknown) => {
      if (error instanceof CoreError && error.code === "CONFLICT")
        return inspectOperatorDaemon(context.dataDirectory);
      throw error;
    });
    emit(context, status);
    return 0;
  }
  if (action === "status") {
    emit(context, await inspectOperatorDaemon(context.dataDirectory));
    return 0;
  }
  if (action === "stop") {
    if (!context.args.yes && !context.args.json) {
      throw new CoreError("INVALID_ARGUMENT", "Pass --yes to confirm daemon shutdown.");
    }
    emit(context, await stopOperatorDaemon(context.dataDirectory));
    return 0;
  }
  throw new CoreError("INVALID_ARGUMENT", "Unknown daemon action.");
}

async function runSandboxCommand(context: CommandContext): Promise<number> {
  const [first, second, third, ...rest] = context.args.rest;
  const action = context.args.action;
  const client = await daemonClient(context, action === "create" || action === "exec");
  try {
    if (action === "create") {
      emit(context, await client.callTool("sandbox_create", {}));
      return 0;
    }
    if (action === "list") {
      emit(context, await client.callTool("sandbox_list", {}));
      return 0;
    }
    if (action === "status") {
      emit(context, await client.callTool("sandbox_status", { sandbox_id: requiredId(first) }));
      return 0;
    }
    if (action === "destroy") {
      emit(context, await client.callTool("sandbox_destroy", { sandbox_id: requiredId(first) }));
      return 0;
    }
    if (action === "exec") {
      const id = requiredId(first);
      const command = [second, ...rest].filter((part) => part !== undefined).join(" ");
      if (command.length === 0) throw new CoreError("INVALID_ARGUMENT", "A command is required.");
      const started = (await client.callTool("sandbox_exec", {
        sandbox_id: id,
        command,
      })) as { job_id?: string };
      if (context.args.wait) {
        if (!started.job_id) throw new CoreError("INTERNAL", "Worker did not return a job id.");
        emit(
          context,
          await waitForJob(
            (name, input) => client.callTool(name, input),
            id,
            started.job_id,
            context.args.timeoutMs,
          ),
        );
      } else {
        emit(context, started);
      }
      return 0;
    }
    if (action === "shell") {
      const id = requiredId(first);
      const state = await waitForSandboxReady((name, input) => client.callTool(name, input), id);
      if (state !== "ready") {
        throw new CoreError("NOT_READY", `The sandbox is ${state}; a shell needs a ready sandbox.`);
      }
      const terminal = await client.openTerminal(id, { shell: context.args.shell });
      try {
        return await relayTerminal(terminal, context.stdin, context.resizeSignal ?? process);
      } finally {
        await terminal.close().catch(() => undefined);
      }
    }
    if (action === "job") {
      const id = requiredId(first);
      const jobId = requiredId(third);
      if (second === "status") {
        emit(
          context,
          await client.callTool("sandbox_job_status", { sandbox_id: id, job_id: jobId }),
        );
        return 0;
      }
      if (second === "cancel") {
        emit(
          context,
          await client.callTool("sandbox_job_cancel", { sandbox_id: id, job_id: jobId }),
        );
        return 0;
      }
      throw new CoreError("INVALID_ARGUMENT", "Use job <id> status|cancel <job-id>.");
    }
    if (action === "file") {
      const id = requiredId(first);
      const path = third;
      if (path === undefined) throw new CoreError("INVALID_ARGUMENT", "A guest path is required.");
      if (second === "read") {
        emit(context, await client.callTool("sandbox_file_read", { sandbox_id: id, path }));
        return 0;
      }
      if (second === "write") {
        const text = rest[0] ?? "";
        emit(
          context,
          await client.callTool("sandbox_file_write", {
            sandbox_id: id,
            path,
            data_b64: Buffer.from(text, "utf8").toString("base64"),
          }),
        );
        return 0;
      }
      if (second === "list") {
        emit(context, await client.callTool("sandbox_file_list", { sandbox_id: id, path }));
        return 0;
      }
      throw new CoreError("INVALID_ARGUMENT", "Use file <id> read|write|list <path>.");
    }
    throw new CoreError("INVALID_ARGUMENT", "Unknown sandbox action.");
  } finally {
    client.close();
  }
}

export async function runOperatorCommand(context: CommandContext): Promise<number> {
  if (context.args.command === "help") {
    context.write(CLI_HELP);
    return 0;
  }
  if (context.args.command === "daemon") return runDaemonCommand(context);
  if (context.args.command === "sandbox") return runSandboxCommand(context);
  throw new CoreError("INVALID_ARGUMENT", "This command is handled by the CLI entry point.");
}
