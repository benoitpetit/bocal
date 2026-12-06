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
  "Bocal — disposable local Linux sandboxes for CLI and MCP workflows",
  "",
  "Usage: bocal [global options] <command> [arguments] [options]",
  "",
  "Commands:",
  "  version                        Show Bocal, runtime, image and contract versions",
  "  update [--check] [--yes]       Check for or install an update",
  "  setup [options]                Configure supported agent clients",
  "  doctor                         Check the local installation and guest boot",
  "  image list|fetch|verify        Manage trusted guest images",
  "  daemon start|status|stop       Manage the local sandbox daemon",
  "  sandbox <command>              Create, inspect, run or manage sandboxes",
  "  audit list|verify|export       Read or verify the local audit log",
  "  serve --stdio|--http           Serve the MCP endpoint",
  "",
  "Global options:",
  "  --help, -h                     Show help for the current command",
  "  --config <path>                Use an operator configuration file",
  "  --data-dir <absolute-path>     Override the private data directory",
  "  --log-level <level>            Set silent, error, info or debug logging",
  "  --json                         Print machine-readable JSON",
  "",
  "Examples:",
  "  bocal doctor",
  "  bocal sandbox create",
  "  bocal sandbox exec <sandbox-id> 'echo hello' --wait",
  "  bocal sandbox repo --help",
  "  bocal serve --stdio",
  "",
  "Run `bocal <command> --help` for command details. Full guide: docs/cli.md",
  "Bocal is experimental and single-user; do not treat it as a boundary for hostile workloads.",
].join("\n");

const CLI_HELP_TOPICS: Record<string, string> = {
  version: [
    "Usage: bocal version [--json]",
    "",
    "Show the product version, runtime pin, pinned image, protocol contract, and release status.",
  ].join("\n"),
  update: [
    "Usage: bocal update [--check] [--yes] [--json]",
    "",
    "--check reports whether a newer release is available without installing it.",
    "--yes applies the update and fetches the pinned image. Local checkouts must use pnpm setup:local.",
  ].join("\n"),
  setup: [
    "Usage: bocal setup [--client <id>]... [--component <mcp|skill>]... [--scope user|project] [--yes]",
    "",
    "--client selects a supported client; repeat to select multiple clients.",
    "--component selects MCP configuration or the Bocal skill; repeat to select both.",
    "--scope is user (default) or project.",
    "--yes applies explicitly selected changes without prompting.",
    "Without selections, setup guides you interactively. See docs/agent-setup.md.",
  ].join("\n"),
  doctor: [
    "Usage: bocal doctor [--json]",
    "",
    "Check the local runtime, host protections, pinned image, and an actual guest boot.",
    "Doctor does not download or build the image.",
  ].join("\n"),
  image: [
    "Usage: bocal image <list|fetch|verify> [arguments]",
    "",
    "  image list",
    "  image fetch <id> [--from <path-or-https-directory>]",
    "  image verify <id>",
    "",
    "Official images are fetched from configured trusted HTTPS origins. Third-party",
    "images require a configured Ed25519 trust key and a signed manifest.",
    "See `bocal image fetch --help` or docs/cli.md.",
  ].join("\n"),
  "image list":
    "Usage: bocal image list [--json]\n\nList cached images and their verification status.",
  "image fetch": [
    "Usage: bocal image fetch <id> [--from <path-or-https-directory>]",
    "",
    "Fetch and verify an operator-trusted image. Third-party images require a signed",
    "manifest and a configured image_trust_keys entry; HTTPS supports official images only.",
  ].join("\n"),
  "image verify":
    "Usage: bocal image verify <id>\n\nRe-verify an image already in the local cache.",
  daemon: [
    "Usage: bocal daemon <start|status|stop> [options]",
    "",
    "  start       Start the local daemon",
    "  status      Show daemon status",
    "  stop        Stop the daemon (confirm with --yes unless using --json)",
    "",
    "The daemon owns sandboxes and listens on a private Unix socket.",
  ].join("\n"),
  audit: [
    "Usage: bocal audit <list|verify|export> [arguments]",
    "",
    "  list [--tool <tool>] [--json]   Read recent audit records",
    "  verify                           Verify the hash chain",
    "  export <absolute-path>           Export records as JSONL",
    "",
    "These commands do not require a running daemon. Export refuses to overwrite.",
  ].join("\n"),
  serve: [
    "Usage: bocal serve <--stdio|--http> [--port <port>]",
    "",
    "  --stdio      MCP transport for local clients",
    "  --http       Loopback HTTP transport; needs BOCAL_HTTP_TOKEN",
    "  --port       HTTP port (default: 3000)",
    "",
    "Never expose the HTTP transport publicly or put its token in a URL or log.",
  ].join("\n"),
  sandbox: [
    "Usage: bocal sandbox <command> [arguments] [options]",
    "",
    "  create | list | status <id> | destroy <id>",
    "  exec <id> <command> [--wait] [--timeout <ms>]",
    "  shell <id> [--shell bash|sh|ash]",
    "  job <id> <status|cancel> <job-id>",
    "  file <id> <read|write|list> <path> [text]",
    "  package install <id> <name> [version]",
    "  network request <id> <url> [--tunnel] [--method GET|HEAD]",
    "  repo <open|diff|apply> ...",
    "  port <publish|list|close> ...",
    "  fork <id>",
    "",
    "Run `bocal sandbox <command> --help` for details. Sandboxes boot asynchronously.",
  ].join("\n"),
  "sandbox create": [
    "Usage: bocal sandbox create [--json]",
    "",
    "Create a sandbox. The daemon starts automatically if needed; guest boot is asynchronous.",
    "Use `bocal sandbox status <id>` until the state is ready.",
  ].join("\n"),
  "sandbox list": "Usage: bocal sandbox list [--json]\n\nList sandboxes owned by the local daemon.",
  "sandbox status":
    "Usage: bocal sandbox status <sandbox-id> [--json]\n\nShow lifecycle state, active job, and last error.",
  "sandbox destroy":
    "Usage: bocal sandbox destroy <sandbox-id> [--json]\n\nCancel active work and destroy the sandbox.",
  "sandbox exec": [
    "Usage: bocal sandbox exec <sandbox-id> <command> [--wait] [--timeout <ms>]",
    "",
    "Runs `/bin/sh -c` in /workspace. Without --wait, returns a job ID.",
    "Use --root --yes only when guest root is explicitly enabled by the operator.",
  ].join("\n"),
  "sandbox shell":
    "Usage: bocal sandbox shell <sandbox-id> [--shell bash|sh|ash]\n\nOpen an interactive guest shell. The sandbox stays ready after exit.",
  "sandbox job":
    "Usage: bocal sandbox job <sandbox-id> <status|cancel> <job-id>\n\nInspect or cancel a non-interactive command.",
  "sandbox file": [
    "Usage: bocal sandbox file <sandbox-id> <read|write|list> <path> [text]",
    "",
    "Paths are absolute and confined to /workspace. For mkdir, rename, delete,",
    "append, or binary data, use the corresponding MCP tools.",
  ].join("\n"),
  "sandbox package":
    "Usage: bocal sandbox package install <sandbox-id> <name> [version]\n\nInstalls an operator-pinned APK; requires package.install and allow_packages.",
  "sandbox network":
    "Usage: bocal sandbox network request <sandbox-id> <https-url> [--tunnel] [--method GET|HEAD]\n\nUses the host HTTPS proxy and operator allowlists; the guest has no network stack.",
  "sandbox repo":
    "Usage: bocal sandbox repo <open|diff|apply> <sandbox-id> [source]\n\nOpen a configured repository into an empty workspace, inspect the diff, or apply it back. Apply requires operator authorization.",
  "sandbox port":
    "Usage: bocal sandbox port <publish|list|close> <sandbox-id> [guest-port|relay-id]\n\nPublishes a guest loopback listener on host loopback; requires allow_ports and port.publish.",
  "sandbox fork":
    "Usage: bocal sandbox fork <sandbox-id>\n\nForks the workspace into a ready child; requires snapshots to be enabled.",
  "sandbox repo open":
    "Usage: bocal sandbox repo open <sandbox-id> <source-label>\n\nStreams an operator-configured repository into an empty workspace.",
  "sandbox repo diff":
    "Usage: bocal sandbox repo diff <sandbox-id>\n\nCompare the workspace with its open-time index.",
  "sandbox repo apply":
    "Usage: bocal sandbox repo apply <sandbox-id>\n\nApply reviewed changes to the host; requires allow_repo_apply and repo.apply.",
  "sandbox port publish":
    "Usage: bocal sandbox port publish <sandbox-id> <guest-port> [--request-id <uuid>]\n\nPublish a guest loopback port on a host loopback port.",
  "sandbox port list":
    "Usage: bocal sandbox port list <sandbox-id>\n\nList guest loopback ports published on the host.",
  "sandbox port close":
    "Usage: bocal sandbox port close <sandbox-id> <relay-id> [--request-id <uuid>]\n\nClose a published loopback port.",
  "audit list":
    "Usage: bocal audit list [--tool <tool>] [--json]\n\nRead the latest audit records without starting the daemon.",
  "audit verify":
    "Usage: bocal audit verify\n\nVerify the audit hash chain and report its first gap.",
  "audit export":
    "Usage: bocal audit export <absolute-path>\n\nExport records as JSONL; the target must not already exist.",
};

function getCliHelp(topic?: string): string {
  if (!topic) return CLI_HELP;
  const parts = topic.split(" ");
  while (parts.length > 0) {
    const help = CLI_HELP_TOPICS[parts.join(" ")];
    if (help) return help;
    parts.pop();
  }
  return CLI_HELP;
}

export interface CommandContext {
  args: CliArguments;
  dataDirectory: string;
  configFingerprint?: string;
  write: (line: string) => void;
  writeError: (line: string) => void;
  stdin: TerminalStreams;
  resizeSignal?: ResizeSignal;
  setupRunner?: () => Promise<number>;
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
          "If allowed, package files are extracted into the guest workspace without root; guest isolation is weakened only by the added tools.",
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
    const bytes = Buffer.from(payload.length === 0 ? "" : `${payload}\n`, "utf8");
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
    context.write(getCliHelp(context.args.helpTopic));
    return 0;
  }
  if (context.args.command === "version") {
    emit(context, { kind: "version", data: getVersionInfo() });
    return 0;
  }
  if (context.args.command === "setup") {
    if (!context.setupRunner) {
      throw new CoreError("INVALID_ARGUMENT", "The setup command is unavailable in this context.");
    }
    return context.setupRunner();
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
