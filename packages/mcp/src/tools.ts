import { Buffer } from "node:buffer";
import { CoreError } from "@bocal/core";
import type { ErrorInfo, ToolInput, ToolName, ToolOutput } from "@bocal/protocol";
import {
  ErrorInfoSchema,
  PRODUCT_VERSION,
  ProtocolValidationError,
  TOOL_CAPABILITIES,
  ToolSchemas,
  validateInput,
  validateOutput,
} from "@bocal/protocol";
import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { AuditPayload, AuditService } from "./audit.js";
import type { ToolCallBackend } from "./local-control.js";
import type { BocalServices } from "./services.js";
import type { AgentTerminalService } from "./terminal-service.js";

const descriptions: Record<ToolName, string> = {
  sandbox_capabilities:
    "Show operator-enabled runtimes, images, resource limits, capabilities, and host isolation.",
  sandbox_create:
    "Create an ephemeral Linux sandbox from an operator-allowlisted image. Returns while the sandbox is creating; boot completes asynchronously.",
  sandbox_list:
    "List sandboxes owned by this local Bocal server process, with cursor-based pagination.",
  sandbox_status:
    "Read the lifecycle state, active job ID, and most recent error for one owned sandbox.",
  sandbox_destroy: "Stop and destroy one owned sandbox, cancelling its active job when present.",
  sandbox_exec:
    "Start a bounded non-interactive `/bin/sh -c` command inside the guest; returns a job ID before the result is ready.",
  sandbox_job_status:
    "Read a guest command's state and bounded result; poll until it leaves queued or running.",
  sandbox_job_cancel: "Request cancellation of a guest command and report its stop state.",
  sandbox_file_read:
    "Read one regular file under /workspace and return its bytes as base64 with size and SHA-256.",
  sandbox_file_write:
    "Atomically write base64-decoded bytes under /workspace; overwrite defaults to false.",
  sandbox_file_list: "List one /workspace directory page with an opaque pagination cursor.",
  sandbox_terminal_open:
    "Open an interactive guest terminal for an agent; requires the operator's allow_agent_terminal opt-in.",
  sandbox_terminal_write: "Write up to 4 KiB of base64-encoded input to an open agent terminal.",
  sandbox_terminal_read:
    "Read bounded base64-encoded output and the end state from an open agent terminal.",
  sandbox_terminal_resize:
    "Resize an open agent terminal within the supported 1–1000 row and column limits.",
  sandbox_terminal_close: "Close an open agent terminal and release its terminal lease.",
  sandbox_file_mkdir: "Create a directory under /workspace, including missing parent directories.",
  sandbox_file_delete: "Delete a file under /workspace; recursive deletion is opt-in.",
  sandbox_file_rename: "Rename a regular file under /workspace without following symlinks.",
  sandbox_file_append: "Append base64-decoded bytes to a file under /workspace.",
  sandbox_snapshot_create:
    "Create a bounded snapshot of /workspace only; it does not include VM state or kernel memory.",
  sandbox_snapshot_restore:
    "Restore a snapshot of /workspace only into a sandbox; VM state and kernel memory are not restored.",
  sandbox_network_request:
    "Perform an operator-allowlisted HTTPS request from the host proxy. tunnel: true needs network.tunnel and uses the tunnel allowlist and request budget.",
  sandbox_package_install:
    "Download a pinned APK from an operator source and extract verified files into /workspace/.pkgs. Requires package.install; does not grant guest root or guest network.",
  sandbox_fork:
    "Fork one sandbox into a ready child with an identical workspace, carrying forked_from and any open repository index. Requires snapshots to be enabled.",
  sandbox_port_publish:
    "Publish a guest loopback port at a bounded host 127.0.0.1 port. Requires allow_ports and port.publish.",
  sandbox_port_list: "List the loopback ports published in a sandbox.",
  sandbox_port_close: "Close one published port. Requires port.publish.",
  sandbox_repo_open:
    "Stream an operator-configured repository (by source label) into an empty guest workspace and record the open-time index. Host paths are never exposed; the ignore subset drops .git, node_modules, target, .venv, .cache and .bocal-control.",
  sandbox_repo_diff:
    "Compare /workspace against its open-time repository index and return changed paths with bounded unified diffs.",
  sandbox_repo_apply:
    "Write the workspace diff back to the host repository. Requires repo.apply; refuses when any host file changed since open (CONFLICT) and never touches ignore-matched paths.",
};

const annotations: Record<
  ToolName,
  {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  }
> = {
  sandbox_capabilities: {
    title: "Sandbox capabilities",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_create: {
    title: "Create sandbox",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_list: {
    title: "List sandboxes",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_status: {
    title: "Sandbox status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_destroy: {
    title: "Destroy sandbox",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_exec: {
    title: "Run guest command",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_job_status: {
    title: "Guest job status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_job_cancel: {
    title: "Cancel guest job",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_file_read: {
    title: "Read guest file",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_file_write: {
    title: "Write guest file",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_file_list: {
    title: "List guest files",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_terminal_open: {
    title: "Open agent terminal",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_terminal_write: {
    title: "Write agent terminal",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_terminal_read: {
    title: "Read agent terminal",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_terminal_resize: {
    title: "Resize agent terminal",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_terminal_close: {
    title: "Close agent terminal",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_file_mkdir: {
    title: "Create guest directory",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_file_delete: {
    title: "Delete guest path",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_file_rename: {
    title: "Rename guest path",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_file_append: {
    title: "Append guest file",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_snapshot_create: {
    title: "Create workspace snapshot",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_snapshot_restore: {
    title: "Restore workspace snapshot",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_port_publish: {
    title: "Publish a guest loopback port",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  sandbox_port_list: {
    title: "List published ports",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_port_close: {
    title: "Close a published port",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  sandbox_fork: {
    title: "Fork a sandbox",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_repo_open: {
    title: "Open a repository workspace",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_repo_diff: {
    title: "Diff the workspace against the repository",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_repo_apply: {
    title: "Apply the workspace diff to the host repository",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  sandbox_network_request: {
    title: "Allowlisted HTTPS request",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  sandbox_package_install: {
    title: "Install a pinned package into the workspace",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

type ToolHandlers = { [Name in ToolName]: (input: ToolInput<Name>) => Promise<ToolOutput<Name>> };

function publicError(error: unknown): ErrorInfo {
  if (error instanceof CoreError || error instanceof ProtocolValidationError) {
    const parsed = ErrorInfoSchema.safeParse(
      error instanceof CoreError
        ? error.toInfo()
        : {
            code: error.code,
            message: error.message,
            retryable: false,
            ...(error.details === undefined ? {} : { details: error.details }),
          },
    );
    if (parsed.success) return parsed.data;
  }
  return {
    code: "INTERNAL",
    message: "Bocal could not complete this tool call.",
    retryable: false,
  };
}

// sandbox_network_request is read-only for the sandbox workspace but performs
// state-changing egress through the host proxy, so it is audited too.
export const AUDITED_TOOLS: readonly ToolName[] = [
  ...new Set<ToolName>([
    ...Object.entries(annotations)
      .filter(([, annotation]) => !annotation.readOnlyHint)
      .map(([name]) => name as ToolName),
    "sandbox_network_request",
  ]),
];

function resultBytes(result: unknown): number | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const size = (result as { size_bytes?: unknown }).size_bytes;
  if (typeof size === "number") return size;
  const body = (result as { body_b64?: unknown }).body_b64;
  if (typeof body === "string") return Buffer.from(body, "base64").byteLength;
  return undefined;
}

function auditPayload(
  name: ToolName,
  input: unknown,
  ok: boolean,
  errorCode: string | undefined,
  result: unknown,
  isolation: string | undefined,
  elapsedMs: number,
): AuditPayload {
  const payload: AuditPayload = {
    tool: name,
    ok,
    duration_ms: Math.max(0, Math.round(elapsedMs)),
    ...(isolation !== undefined ? { isolation } : {}),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
  };
  const args = (input ?? {}) as Record<string, unknown>;
  for (const key of ["sandbox_id", "job_id", "terminal_id", "snapshot_id"] as const) {
    if (typeof args[key] === "string") payload[key] = args[key];
  }
  // Created identifiers come back in the result, not the input (the create,
  // exec, terminal and snapshot tools); the audit record must name them so an
  // operator can correlate the line with the resource it produced.
  const resultRecord = (result ?? {}) as Record<string, unknown>;
  const nested = (resultRecord.sandbox as { sandbox_id?: unknown } | undefined)?.sandbox_id;
  if (payload.sandbox_id === undefined && typeof nested === "string") {
    payload.sandbox_id = nested;
  }
  if (payload.job_id === undefined && typeof resultRecord.job_id === "string") {
    payload.job_id = resultRecord.job_id;
  }
  if (payload.terminal_id === undefined && typeof resultRecord.terminal_id === "string") {
    payload.terminal_id = resultRecord.terminal_id;
  }
  if (payload.snapshot_id === undefined && typeof resultRecord.snapshot_id === "string") {
    payload.snapshot_id = resultRecord.snapshot_id;
  }
  if (typeof args.command === "string") payload.command = args.command;
  const paths = [args.path, args.new_path].filter(
    (value): value is string => typeof value === "string",
  );
  if (paths.length > 0) payload.paths = paths;
  const bytes = resultBytes(result);
  if (bytes !== undefined) payload.bytes = bytes;
  return payload;
}

export function createServiceToolBackend(
  services: BocalServices,
  terminals: AgentTerminalService = services.terminals,
): ToolCallBackend {
  const handlers: ToolHandlers = {
    sandbox_capabilities: async () => services.capabilities(),
    sandbox_create: async (input) => {
      // A warm handout never serves a retried create (the same request_id
      // must not consume a second pre-booted sandbox) and never serves a
      // create with explicit options: the caller would silently receive the
      // pool's create profile instead of its own.
      const hasExplicitOptions = Object.keys(input).some((key) => key !== "request_id");
      if (input.request_id === undefined && !hasExplicitOptions && services.warm) {
        const warm = await services.warm.take();
        if (warm) return { sandbox: warm };
      }
      void services.warm?.fill().catch(() => undefined);
      return {
        sandbox: await services.sandboxes.create(services.ownerId, input),
      };
    },
    sandbox_list: async (input) => services.sandboxList.list(services.ownerId, input),
    sandbox_status: async (input) => services.sandboxes.status(services.ownerId, input.sandbox_id),
    sandbox_destroy: async (input) => {
      const output = await services.sandboxes.destroy(
        services.ownerId,
        input.sandbox_id,
        input.request_id,
      );
      services.repo.forget(input.sandbox_id);
      services.ports.forget(input.sandbox_id);
      return output;
    },
    sandbox_exec: async (input) => services.jobs.start(services.ownerId, input),
    sandbox_job_status: async (input) =>
      services.jobs.status(services.ownerId, input.sandbox_id, input.job_id),
    sandbox_job_cancel: async (input) => services.jobs.cancel(services.ownerId, input),
    sandbox_file_read: async (input) => services.files.read(services.ownerId, input),
    sandbox_file_write: async (input) => services.files.write(services.ownerId, input),
    sandbox_file_list: async (input) => services.files.list(services.ownerId, input),
    sandbox_terminal_open: async (input) =>
      terminals.open(services.ownerId, {
        sandbox_id: input.sandbox_id,
        ...(input.shell ? { shell: input.shell } : {}),
      }),
    sandbox_terminal_write: async (input) => {
      await terminals.write(services.ownerId, input);
      return {};
    },
    sandbox_terminal_read: async (input) => terminals.read(services.ownerId, input),
    sandbox_terminal_resize: async (input) => {
      await terminals.resize(services.ownerId, input);
      return {};
    },
    sandbox_terminal_close: async (input) => {
      await terminals.close(services.ownerId, input);
      return {};
    },
    sandbox_file_mkdir: async (input) => services.mutations.mkdir(services.ownerId, input),
    sandbox_file_delete: async (input) => services.mutations.delete(services.ownerId, input),
    sandbox_file_rename: async (input) => services.mutations.rename(services.ownerId, input),
    sandbox_file_append: async (input) => services.mutations.append(services.ownerId, input),
    sandbox_snapshot_create: async (input) =>
      services.snapshots.create(services.ownerId, input.sandbox_id),
    sandbox_snapshot_restore: async (input) => {
      const output = await services.snapshots.restore(
        services.ownerId,
        input.snapshot_id,
        input.sandbox_id,
      );
      services.repo.forget(input.sandbox_id);
      return output;
    },
    sandbox_network_request: async (input) => {
      services.sandboxes.assertReady(services.ownerId, input.sandbox_id);
      const service = input.tunnel === true ? services.tunnel : services.network;
      return service.request(input.url, input.method ?? "GET", input.timeout_ms ?? 10_000);
    },
    sandbox_package_install: async (input) =>
      services.packages.install(
        services.ownerId,
        input.sandbox_id,
        input.name,
        input.version,
        input.request_id,
      ),
    sandbox_fork: async (input) => services.fork.fork(services.ownerId, input),
    sandbox_port_publish: async (input) => ({
      sandbox_id: input.sandbox_id,
      ...(await services.ports.publish(
        services.ownerId,
        input.sandbox_id,
        input.guest_port,
        input.request_id,
      )),
    }),
    sandbox_port_list: async (input) => ({
      sandbox_id: input.sandbox_id,
      ...services.ports.list(services.ownerId, input.sandbox_id),
    }),
    sandbox_port_close: async (input) => ({
      sandbox_id: input.sandbox_id,
      relay_id: input.relay_id,
      ...(await services.ports.close(
        services.ownerId,
        input.sandbox_id,
        input.relay_id,
        input.request_id,
      )),
    }),
    sandbox_repo_open: async (input) => services.repo.open(services.ownerId, input),
    sandbox_repo_diff: async (input) => services.repo.diff(services.ownerId, input),
    sandbox_repo_apply: async (input) => services.repo.apply(services.ownerId, input),
  };

  const enabledCapabilities = new Set(
    services.capabilities().runtimes.flatMap((runtime) => runtime.capabilities),
  );

  const inner: (name: ToolName, input: unknown) => Promise<unknown> = (name, input) => {
    // Enforced here, not just in tools/list, so the local control socket
    // cannot bypass an operator-disabled capability.
    const required = TOOL_CAPABILITIES[name];
    if (required !== undefined && !enabledCapabilities.has(required)) {
      return Promise.reject(
        new CoreError("UNSUPPORTED_CAPABILITY", `Tool ${name} requires capability ${required}.`),
      );
    }
    if (
      name === "sandbox_exec" &&
      (input as { run_as_root?: unknown })?.run_as_root === true &&
      !enabledCapabilities.has("shell.root")
    ) {
      return Promise.reject(
        new CoreError("UNSUPPORTED_CAPABILITY", "Guest root requires capability shell.root."),
      );
    }
    if (name === "sandbox_network_request") {
      const tunneled = (input as { tunnel?: unknown })?.tunnel === true;
      const needed = tunneled ? "network.tunnel" : "network.allowlist";
      if (!enabledCapabilities.has(needed)) {
        return Promise.reject(
          new CoreError("UNSUPPORTED_CAPABILITY", `Network requests require capability ${needed}.`),
        );
      }
    }
    const handler = handlers[name] as (value: unknown) => Promise<unknown>;
    return handler(validateInput(name, input));
  };

  const callToolWithAudit = (name: ToolName, input: unknown): Promise<unknown> => {
    if (!services.audit || !AUDITED_TOOLS.includes(name)) return inner(name, input);
    return recordAndRun(name, input);
  };

  const recordAndRun = async (name: ToolName, input: unknown): Promise<unknown> => {
    const audit = services.audit;
    if (audit === null) return inner(name, input);
    const startedMs = services.clock.monotonicMs();
    try {
      const result = await inner(name, input);
      await audit.record(
        auditPayload(
          name,
          input,
          true,
          undefined,
          result,
          services.isolationMode,
          services.clock.monotonicMs() - startedMs,
        ),
      );
      return result;
    } catch (error) {
      const code =
        error instanceof CoreError || error instanceof ProtocolValidationError
          ? error.code
          : "INTERNAL";
      await audit.record(
        auditPayload(
          name,
          input,
          false,
          code,
          undefined,
          services.isolationMode,
          services.clock.monotonicMs() - startedMs,
        ),
      );
      throw error;
    }
  };

  return {
    callTool: callToolWithAudit,
  };
}

export function createBocalMcpServer(backend: ToolCallBackend) {
  const server = new McpServer({ name: "bocal", version: PRODUCT_VERSION });
  for (const name of Object.keys(ToolSchemas) as ToolName[]) {
    const schema = ToolSchemas[name];
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: schema.input as StandardSchemaWithJSON,
        outputSchema: schema.output as StandardSchemaWithJSON,
        annotations: annotations[name],
      },
      async (input: unknown) => {
        try {
          const output = await backend.callTool(name, input);
          const validatedOutput = validateOutput(name, output);
          return {
            structuredContent: validatedOutput,
            content: [{ type: "text", text: JSON.stringify(validatedOutput) }],
          };
        } catch (error) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: publicError(error) }) }],
          };
        }
      },
    );
  }
  return server;
}
