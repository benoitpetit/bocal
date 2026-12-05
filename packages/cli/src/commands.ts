import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CoreError, SystemClock } from "@bocal/core";
import { AUDIT_FILE_NAME, type AuditRecord, AuditService, LocalControlClient } from "@bocal/mcp";
import { PRODUCT_VERSION, type ToolOutput, UuidSchema } from "@bocal/protocol";
import type { CliArguments } from "./args.js";
import { type CliOutput, writeCliDiagnostic, writeCliOutput } from "./output.js";

import { inspectOperatorDaemon, startOperatorDaemon, stopOperatorDaemon } from "./server.js";
import { type ResizeSignal, relayTerminal, type TerminalStreams } from "./terminal.js";
import { createUpdateCommand, defaultUpdateDependencies } from "./update.js";
import { getVersionInfo } from "./version.js";

export const CLI_HELP = [
  "Usage: bocal [--json] <command> [options]",
  "",
  "Commands:",
  "  version                        Print product, runtime and image versions",
  "  update [--check] [--yes]       Update npm package, image and doctor",
  "  doctor                         Check the local installation",
  "  image list                     List cached guest images",
  "  image fetch <id>               Fetch a pinned image",
  "  image verify <id>              Verify a cached image",
  "  daemon start|status|stop       Manage the local sandbox daemon",
  "  audit list [--tool <tool>]     Read the audit log without the daemon",
  "  audit verify                   Check the audit chain integrity",
  "  audit export <path>            Export audit records as JSONL",
  "  sandbox create                 Create a sandbox",
  "  sandbox list                   List sandboxes",
  "  sandbox status <id>            Inspect one sandbox",
  "  sandbox destroy <id>           Destroy one sandbox",
  "  sandbox exec <id> <command>    Run a non-interactive command",
  "                                 --wait [--timeout <ms>] waits for the job result",
  "                                 --root --yes runs as guest UID 0 (weakened isolation)",
  "  sandbox shell <id> [--shell bash|sh|ash]",
  "  sandbox job <id> status|cancel <job-id>",
  "  sandbox file <id> read|write|list <path> [text]",
  "  sandbox repo open <id> <source> Stream a configured repository into an empty sandbox",
  "  sandbox repo diff <id>          Diff the workspace against the open-time index",
  "  sandbox repo apply <id>         Apply the diff back to the host repository (repo.apply)",
  "  sandbox fork <id>               Fork a sandbox into a ready identical child",
  "  sandbox port publish <id> <guest-port> [--request-id <uuid>]",
  "  sandbox port list <id>           List loopback ports published from the guest",
  "  sandbox port close <id> <relay-id> [--request-id <uuid>]",
  "  sandbox package install <id> <name> [version]",
  "  sandbox network request <id> <url> [--tunnel] [--method GET|HEAD]",
  "  serve --stdio                  Serve MCP over stdio through the daemon",
  "  serve --http [--port <port>]   Serve MCP on loopback HTTP",
  "  help                           Show this help",
  "",
  "Options: --config <path> --data-dir <path> --log-level <level>",
  "         --json --yes --check --shell <bash|sh|ash>",
  "         --wait --root --tunnel --method <GET|HEAD> --timeout <ms>",
  "         --port <port> --stdio --http --request-id <uuid>",
  "",
  "Results are readable by default; --json prints compact JSON.",
].join("\n");

export interface CommandContext {
  args: CliArguments;
  dataDirectory: string;
  configFingerprint?: string;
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

function emit(context: CommandContext, output: CliOutput): void {
  writeCliOutput(context.write, context.args.json, output);
}

async function daemonClient(context: CommandContext, start: boolean): Promise<LocalControlClient> {
  const status = await inspectOperatorDaemon(context.dataDirectory);
  const stale =
    status.active &&
    (status.version !== PRODUCT_VERSION || status.configFingerprint !== context.configFingerprint);
  if (!status.active || stale) {
    if (!start && !status.active) {
      throw new CoreError(
        "NOT_READY",
        "The Bocal daemon is not running; run `bocal daemon start`.",
      );
    }
    if (stale) await stopOperatorDaemon(context.dataDirectory);
    await startOperatorDaemon(context.dataDirectory, context.configFingerprint).catch(
      (error: unknown) => {
        if (error instanceof CoreError && error.code === "CONFLICT") return undefined;
        throw error;
      },
    );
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
): Promise<ToolOutput<"sandbox_job_status">> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const output = (await callTool("sandbox_job_status", {
      sandbox_id: sandboxId,
      job_id: jobId,
    })) as ToolOutput<"sandbox_job_status">;
    if (output.state !== "running" && output.state !== "queued") return output;
    await delay(25);
  }
  throw new CoreError("TIMEOUT", "The job did not finish before the wait deadline.");
}

async function runDaemonCommand(context: CommandContext): Promise<number> {
  const action = context.args.action;
  if (action === "start") {
    const status = await startOperatorDaemon(
      context.dataDirectory,
      context.configFingerprint,
    ).catch((error: unknown) => {
      if (error instanceof CoreError && error.code === "CONFLICT")
        return inspectOperatorDaemon(context.dataDirectory);
      throw error;
    });
    emit(context, { kind: "daemon", data: status });
    return 0;
  }
  if (action === "status") {
    emit(context, {
      kind: "daemon",
      data: await inspectOperatorDaemon(context.dataDirectory),
    });
    return 0;
  }
  if (action === "stop") {
    if (!context.args.yes && !context.args.json) {
      throw new CoreError("INVALID_ARGUMENT", "Pass --yes to confirm daemon shutdown.");
    }
    emit(context, {
      kind: "daemon",
      data: await stopOperatorDaemon(context.dataDirectory),
    });
    return 0;
  }
  throw new CoreError("INVALID_ARGUMENT", "Unknown daemon action.");
}

async function runSandboxCommand(context: CommandContext): Promise<number> {
  const [first, second, third, ...rest] = context.args.rest;
  const action = context.args.action;
  const client = await daemonClient(
    context,
    action === "create" || action === "exec" || action === "package",
  );
  try {
    if (action === "create") {
      emit(context, {
        kind: "sandbox-create",
        data: (await client.callTool("sandbox_create", {})) as ToolOutput<"sandbox_create">,
      });
      return 0;
    }
    if (action === "list") {
      emit(context, {
        kind: "sandbox-list",
        data: (await client.callTool("sandbox_list", {})) as ToolOutput<"sandbox_list">,
      });
      return 0;
    }
    if (action === "status") {
      emit(context, {
        kind: "sandbox-status",
        data: (await client.callTool("sandbox_status", {
          sandbox_id: requiredId(first),
        })) as ToolOutput<"sandbox_status">,
      });
      return 0;
    }
    if (action === "destroy") {
      emit(context, {
        kind: "sandbox-destroy",
        data: (await client.callTool("sandbox_destroy", {
          sandbox_id: requiredId(first),
        })) as ToolOutput<"sandbox_destroy">,
      });
      return 0;
    }
    if (action === "exec") {
      const id = requiredId(first);
      const command = [second, ...rest].filter((part) => part !== undefined).join(" ");
      if (command.length === 0) throw new CoreError("INVALID_ARGUMENT", "A command is required.");
      if (context.args.root && !context.args.yes) {
        throw new CoreError("INVALID_ARGUMENT", "Pass --yes to confirm guest root execution.");
      }
      if (context.args.root) {
        writeCliDiagnostic(context.writeError, context.args.json, {
          event: "cli.warning",
          command: "sandbox exec --root",
          detail:
            "Running as guest UID 0 weakens guest isolation; host root remains refused and the job stays in its cgroup.",
        });
      }
      const started = (await client.callTool("sandbox_exec", {
        sandbox_id: id,
        command,
        timeout_ms: context.args.timeoutMs,
        ...(context.args.root ? { run_as_root: true } : {}),
      })) as { job_id?: string };
      if (context.args.wait) {
        if (!started.job_id) throw new CoreError("INTERNAL", "Worker did not return a job id.");
        emit(context, {
          kind: "sandbox-job-status",
          data: await waitForJob(
            (name, input) => client.callTool(name, input),
            id,
            started.job_id,
            context.args.timeoutMs,
          ),
        });
      } else {
        emit(context, {
          kind: "sandbox-exec",
          data: started as ToolOutput<"sandbox_exec">,
        });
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
    if (action === "package") {
      if (first !== "install") {
        throw new CoreError("INVALID_ARGUMENT", "Use package install <id> <name> [version].");
      }
      const id = requiredId(second);
      if (!third) throw new CoreError("INVALID_ARGUMENT", "A package name is required.");
      const version = rest[0];
      writeCliDiagnostic(context.writeError, context.args.json, {
        event: "cli.warning",
        command: "sandbox package install",
        detail:
          "Package files are extracted into the guest workspace without root; guest isolation is weakened only by the added tools.",
      });
      emit(context, {
        kind: "sandbox-package-install",
        data: (await client.callTool("sandbox_package_install", {
          sandbox_id: id,
          name: third,
          ...(version === undefined ? {} : { version }),
        })) as ToolOutput<"sandbox_package_install">,
      });
      return 0;
    }
    if (action === "network") {
      if (first !== "request") {
        throw new CoreError("INVALID_ARGUMENT", "Use network request <id> <url>.");
      }
      const id = requiredId(second);
      if (!third) throw new CoreError("INVALID_ARGUMENT", "A URL is required.");
      if (context.args.tunnel) {
        writeCliDiagnostic(context.writeError, context.args.json, {
          event: "cli.warning",
          command: "sandbox network request --tunnel",
          detail: "Using the privileged network.tunnel capability and its bounded request budget.",
        });
      }
      emit(context, {
        kind: "sandbox-network-request",
        data: (await client.callTool("sandbox_network_request", {
          sandbox_id: id,
          url: third,
          method: context.args.method,
          ...(context.args.tunnel ? { tunnel: true } : {}),
        })) as ToolOutput<"sandbox_network_request">,
      });
      return 0;
    }
    if (action === "job") {
      const id = requiredId(first);
      const jobId = requiredId(third);
      if (second === "status") {
        emit(context, {
          kind: "sandbox-job-status",
          data: (await client.callTool("sandbox_job_status", {
            sandbox_id: id,
            job_id: jobId,
          })) as ToolOutput<"sandbox_job_status">,
        });
        return 0;
      }
      if (second === "cancel") {
        emit(context, {
          kind: "sandbox-job-cancel",
          data: (await client.callTool("sandbox_job_cancel", {
            sandbox_id: id,
            job_id: jobId,
          })) as ToolOutput<"sandbox_job_cancel">,
        });
        return 0;
      }
      throw new CoreError("INVALID_ARGUMENT", "Use job <id> status|cancel <job-id>.");
    }
    if (action === "file") {
      const id = requiredId(first);
      const path = third;
      if (path === undefined) throw new CoreError("INVALID_ARGUMENT", "A guest path is required.");
      if (second === "read") {
        emit(context, {
          kind: "sandbox-file-read",
          data: (await client.callTool("sandbox_file_read", {
            sandbox_id: id,
            path,
          })) as ToolOutput<"sandbox_file_read">,
        });
        return 0;
      }
      if (second === "write") {
        const text = rest[0] ?? "";
        emit(context, {
          kind: "sandbox-file-write",
          data: (await client.callTool("sandbox_file_write", {
            sandbox_id: id,
            path,
            data_b64: Buffer.from(text, "utf8").toString("base64"),
          })) as ToolOutput<"sandbox_file_write">,
        });
        return 0;
      }
      if (second === "list") {
        emit(context, {
          kind: "sandbox-file-list",
          data: (await client.callTool("sandbox_file_list", {
            sandbox_id: id,
            path,
          })) as ToolOutput<"sandbox_file_list">,
        });
        return 0;
      }
      throw new CoreError("INVALID_ARGUMENT", "Use file <id> read|write|list <path>.");
    }
    if (action === "port") {
      const verb = first;
      const id = requiredId(second);
      if (verb === "publish") {
        const guestPort = Number(third);
        emit(context, {
          kind: "sandbox-port-publish",
          data: (await client.callTool("sandbox_port_publish", {
            sandbox_id: id,
            guest_port: guestPort,
            ...(context.args.requestId ? { request_id: context.args.requestId } : {}),
          })) as ToolOutput<"sandbox_port_publish">,
        });
        return 0;
      }
      if (verb === "list") {
        emit(context, {
          kind: "sandbox-port-list",
          data: (await client.callTool("sandbox_port_list", {
            sandbox_id: id,
          })) as ToolOutput<"sandbox_port_list">,
        });
        return 0;
      }
      if (verb === "close") {
        emit(context, {
          kind: "sandbox-port-close",
          data: (await client.callTool("sandbox_port_close", {
            sandbox_id: id,
            relay_id: requiredId(third),
            ...(context.args.requestId ? { request_id: context.args.requestId } : {}),
          })) as ToolOutput<"sandbox_port_close">,
        });
        return 0;
      }
      throw new CoreError("INVALID_ARGUMENT", "Use port publish|list|close.");
    }
    if (action === "fork") {
      const id = requiredId(first);
      emit(context, {
        kind: "sandbox-fork",
        data: (await client.callTool("sandbox_fork", {
          sandbox_id: id,
        })) as ToolOutput<"sandbox_fork">,
      });
      return 0;
    }
    if (action === "repo") {
      // rest = [verb, sandboxId, source?]
      const verb = first;
      const id = requiredId(second);
      if (verb === "open") {
        const source = third;
        if (source === undefined) {
          throw new CoreError("INVALID_ARGUMENT", "A repository source label is required.");
        }
        emit(context, {
          kind: "sandbox-repo-open",
          data: (await client.callTool("sandbox_repo_open", {
            sandbox_id: id,
            source,
          })) as ToolOutput<"sandbox_repo_open">,
        });
        return 0;
      }
      if (verb === "diff") {
        emit(context, {
          kind: "sandbox-repo-diff",
          data: (await client.callTool("sandbox_repo_diff", {
            sandbox_id: id,
          })) as ToolOutput<"sandbox_repo_diff">,
        });
        return 0;
      }
      if (verb === "apply") {
        emit(context, {
          kind: "sandbox-repo-apply",
          data: (await client.callTool("sandbox_repo_apply", {
            sandbox_id: id,
          })) as ToolOutput<"sandbox_repo_apply">,
        });
        return 0;
      }
      throw new CoreError(
        "INVALID_ARGUMENT",
        "Use repo open <id> <source> | diff <id> | apply <id>.",
      );
    }
    throw new CoreError("INVALID_ARGUMENT", "Unknown sandbox action.");
  } finally {
    client.close();
  }
}

async function runAuditCommand(context: CommandContext): Promise<number> {
  const action = context.args.action;
  const auditPath = join(context.dataDirectory, AUDIT_FILE_NAME);
  const clock = new SystemClock();
  if (action === "list") {
    const audit = await AuditService.open({ auditPath, clock, create: false });
    try {
      const all = await audit.readAll();
      const filtered = context.args.tool
        ? all.filter((record) => record.tool === context.args.tool)
        : all;
      const kept = filtered.slice(-1000);
      emit(context, {
        kind: "audit-list",
        data: { records: kept, truncated: filtered.length - kept.length },
      });
    } finally {
      await audit.close();
    }
    return 0;
  }
  if (action === "verify") {
    const audit = await AuditService.open({ auditPath, clock, create: false });
    try {
      const report = await audit.verify();
      emit(context, { kind: "audit-verify", data: report });
      return report.ok ? 0 : 1;
    } finally {
      await audit.close();
    }
  }
  if (action === "export") {
    const target = context.args.rest[0];
    if (target === undefined || !target.startsWith("/")) {
      throw new CoreError("INVALID_ARGUMENT", "audit export requires an absolute target path.");
    }
    const audit = await AuditService.open({ auditPath, clock, create: false });
    let records: AuditRecord[];
    try {
      records = await audit.readAll();
    } finally {
      await audit.close();
    }
    const payload = records.map((record) => JSON.stringify(record)).join("\n");
    const bytes = Buffer.from(payload.length === 0 ? "" : payload + "\n", "utf8");
    let handle: Awaited<ReturnType<typeof openFile>> | undefined;
    try {
      handle = await openFile(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new CoreError("FILE_EXISTS", "The export target already exists.");
      }
      throw error;
    } finally {
      await handle?.close();
    }
    emit(context, { kind: "audit-export", data: { path: target, records: records.length } });
    return 0;
  }
  throw new CoreError("INVALID_ARGUMENT", "Unknown audit action.");
}

export async function runOperatorCommand(context: CommandContext): Promise<number> {
  if (context.args.command === "help") {
    context.write(CLI_HELP);
    return 0;
  }
  if (context.args.command === "version") {
    emit(context, { kind: "version", data: getVersionInfo() });
    return 0;
  }
  if (context.args.command === "update") {
    const update = createUpdateCommand(defaultUpdateDependencies());
    emit(context, {
      kind: "update",
      data: await update({ check: context.args.check, yes: context.args.yes }),
    });
    return 0;
  }
  if (context.args.command === "daemon") return runDaemonCommand(context);
  if (context.args.command === "sandbox") return runSandboxCommand(context);
  if (context.args.command === "audit") return runAuditCommand(context);
  throw new CoreError("INVALID_ARGUMENT", "This command is handled by the CLI entry point.");
}
