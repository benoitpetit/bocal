import { CoreError } from "@bocal/core";
import type { ErrorInfo, ToolInput, ToolName, ToolOutput } from "@bocal/protocol";
import {
  ErrorInfoSchema,
  ProtocolValidationError,
  ToolSchemas,
  validateInput,
  validateOutput,
} from "@bocal/protocol";
import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { ToolCallBackend } from "./local-control.js";
import type { BocalServices } from "./services.js";

const descriptions: Record<ToolName, string> = {
  sandbox_capabilities:
    "Show the runtimes, images, limits, and capabilities enabled by the operator.",
  sandbox_create: "Create an ephemeral Linux sandbox using an operator-allowlisted image.",
  sandbox_list: "List sandboxes owned by this local Bocal server process.",
  sandbox_status: "Read the state and last error for one owned sandbox.",
  sandbox_destroy: "Stop and destroy one owned sandbox and its active job.",
  sandbox_exec: "Start a non-interactive shell command inside the Linux guest.",
  sandbox_job_status: "Read the state and bounded result of a guest command.",
  sandbox_job_cancel: "Cancel a guest command and confirm its stop state.",
  sandbox_file_read: "Read one regular file under the guest workspace.",
  sandbox_file_write: "Atomically write one file under the guest workspace.",
  sandbox_file_list: "List one guest workspace directory page.",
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

export function createServiceToolBackend(services: BocalServices): ToolCallBackend {
  const handlers: ToolHandlers = {
    sandbox_capabilities: async () => services.capabilities(),
    sandbox_create: async (input) => ({
      sandbox: await services.sandboxes.create(services.ownerId, input),
    }),
    sandbox_list: async (input) => services.sandboxList.list(services.ownerId, input),
    sandbox_status: async (input) => services.sandboxes.status(services.ownerId, input.sandbox_id),
    sandbox_destroy: async (input) =>
      services.sandboxes.destroy(services.ownerId, input.sandbox_id, input.request_id),
    sandbox_exec: async (input) => services.jobs.start(services.ownerId, input),
    sandbox_job_status: async (input) =>
      services.jobs.status(services.ownerId, input.sandbox_id, input.job_id),
    sandbox_job_cancel: async (input) => services.jobs.cancel(services.ownerId, input),
    sandbox_file_read: async (input) => services.files.read(services.ownerId, input),
    sandbox_file_write: async (input) => services.files.write(services.ownerId, input),
    sandbox_file_list: async (input) => services.files.list(services.ownerId, input),
  };

  return {
    callTool: (name, input) => {
      const handler = handlers[name] as (value: unknown) => Promise<unknown>;
      return handler(validateInput(name, input));
    },
  };
}

export function createBocalMcpServer(backend: ToolCallBackend) {
  const server = new McpServer({ name: "bocal", version: "0.1.0" });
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
