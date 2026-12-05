import { isAbsolute } from "node:path";
import { UuidSchema } from "@bocal/protocol";

export type LogLevel = "silent" | "error" | "info" | "debug";
export type ShellProfile = "bash" | "sh" | "ash";
export type NetworkMethod = "GET" | "HEAD";
export type SetupComponent = "mcp" | "skill";
export type SetupScope = "user" | "project";
const shellProfiles = new Set<ShellProfile>(["bash", "sh", "ash"]);

export type CliCommand =
  | { command: "help" }
  | { command: "version" }
  | { command: "update"; check: boolean }
  | { command: "setup" }
  | { command: "doctor" }
  | { command: "image-list" }
  | { command: "image-fetch" | "image-verify"; imageId: string }
  | { command: "serve-stdio" }
  | { command: "serve-http"; port: number }
  | { command: "daemon"; action: "start" | "status" | "stop" }
  | { command: "sandbox"; action: string }
  | { command: "audit"; action: "list" | "verify" | "export" };

export interface CliArguments {
  command: CliCommand["command"];
  helpTopic?: string;
  clients?: string[];
  components?: SetupComponent[];
  scope?: SetupScope;
  scopeExplicit?: boolean;
  imageId?: string;
  from?: string;
  configPath?: string;
  dataDirectory?: string;
  logLevel: LogLevel;
  json: boolean;
  check: boolean;
  yes: boolean;
  shell: ShellProfile;
  wait: boolean;
  root: boolean;
  tunnel: boolean;
  method: NetworkMethod;
  timeoutMs: number;
  port: number;
  action?: string;
  requestId?: string;
  tool?: string;
  rest: string[];
}

const logLevels = new Set<LogLevel>(["silent", "error", "info", "debug"]);

function optionValue(argv: readonly string[], index: number, option: string) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value.`);
  return value;
}

export function parseArgs(argv: readonly string[]): CliArguments {
  let configPath: string | undefined;
  let dataDirectory: string | undefined;
  let logLevel: LogLevel = "info";
  let json = false;
  let yes = false;
  let check = false;
  let shell: ShellProfile = "bash";
  let wait = false;
  let root = false;
  let tunnel = false;
  let method: NetworkMethod = "GET";
  let timeoutMs = 10_000;
  let requestId: string | undefined;
  let tool: string | undefined;
  let from: string | undefined;
  let port = 3_000;
  const setupClients: string[] = [];
  const setupComponents: SetupComponent[] = [];
  let setupScope: SetupScope = "user";
  let setupScopeExplicit = false;
  let setupOptionsUsed = false;
  let helpRequested = false;
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === "--config") {
      configPath = optionValue(argv, index, argument);
      index += 1;
    } else if (argument === "--data-dir") {
      dataDirectory = optionValue(argv, index, argument);
      index += 1;
    } else if (argument === "--log-level") {
      const value = optionValue(argv, index, argument);
      if (!logLevels.has(value as LogLevel))
        throw new Error("--log-level must be silent, error, info, or debug.");
      logLevel = value as LogLevel;
      index += 1;
    } else if (argument === "--shell") {
      const value = optionValue(argv, index, argument);
      if (!shellProfiles.has(value as ShellProfile))
        throw new Error("--shell must be bash, sh, or ash.");
      shell = value as ShellProfile;
      index += 1;
    } else if (argument === "--json") {
      json = true;
    } else if (argument === "--yes") {
      yes = true;
    } else if (argument === "--check") {
      check = true;
    } else if (argument === "--stdio") {
      positionals.push(argument);
    } else if (argument === "--http") {
      positionals.push("--http");
    } else if (argument === "--port") {
      port = Number(optionValue(argv, index, argument));
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error("--port must be between 1 and 65535.");
      }
      index += 1;
    } else if (argument === "--wait") {
      wait = true;
    } else if (argument === "--root") {
      root = true;
    } else if (argument === "--tunnel") {
      tunnel = true;
    } else if (argument === "--method") {
      const value = optionValue(argv, index, argument);
      if (value !== "GET" && value !== "HEAD") {
        throw new Error("--method must be GET or HEAD.");
      }
      method = value;
      index += 1;
    } else if (argument === "--from") {
      from = optionValue(argv, index, argument);
      index += 1;
    } else if (argument === "--client") {
      const value = optionValue(argv, index, argument);
      if (value.trim().length === 0) throw new Error("--client requires a non-empty client id.");
      setupClients.push(value);
      setupOptionsUsed = true;
      index += 1;
    } else if (argument === "--component") {
      const value = optionValue(argv, index, argument);
      if (value !== "mcp" && value !== "skill") {
        throw new Error("--component must be mcp or skill.");
      }
      setupComponents.push(value);
      setupOptionsUsed = true;
      index += 1;
    } else if (argument === "--scope") {
      const value = optionValue(argv, index, argument);
      if (value !== "user" && value !== "project") {
        throw new Error("--scope must be user or project.");
      }
      setupScope = value;
      setupScopeExplicit = true;
      setupOptionsUsed = true;
      index += 1;
    } else if (argument === "--tool") {
      tool = optionValue(argv, index, argument);
      index += 1;
    } else if (argument === "--request-id") {
      requestId = optionValue(argv, index, argument);
      if (!UuidSchema.safeParse(requestId).success) {
        throw new Error("--request-id must be a UUID.");
      }
      index += 1;
    } else if (argument === "--timeout") {
      const value = optionValue(argv, index, argument);
      timeoutMs = Number(value);
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
        throw new Error("--timeout must be between 1 and 60000 milliseconds.");
      }
      index += 1;
    } else if (argument === "-h" || argument === "--help") {
      helpRequested = true;
    } else if (argument.startsWith("--")) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      positionals.push(argument);
    }
  }

  if (dataDirectory !== undefined && !isAbsolute(dataDirectory)) {
    throw new Error("--data-dir must be an absolute path.");
  }

  const base = {
    ...(configPath ? { configPath } : {}),
    ...(dataDirectory ? { dataDirectory } : {}),
    logLevel,
    json,
    check,
    yes,
    shell,
    wait,
    root,
    tunnel,
    method,
    timeoutMs,
    port,
    rest: [] as string[],
    ...(tool !== undefined ? { tool } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  };
  const [first, second, third, ...extra] = positionals;
  if (setupOptionsUsed && first !== "setup") {
    throw new Error("--client, --component, and --scope are only valid with setup.");
  }
  if (
    requestId !== undefined &&
    !(first === "sandbox" && second === "port" && (third === "publish" || third === "close"))
  ) {
    throw new Error("--request-id is only valid for sandbox port publish or close.");
  }
  if (helpRequested) {
    const topic = helpTopic(positionals);
    return { command: "help", ...(topic ? { helpTopic: topic } : {}), ...base };
  }
  if (first === "help") {
    const topic = helpTopic(positionals.slice(1));
    return { command: "help", ...(topic ? { helpTopic: topic } : {}), ...base };
  }
  if (first === undefined || first === "help") return { command: "help", ...base };
  if (first === "version" && second === undefined) return { command: "version", ...base };
  if (first === "update" && second === undefined) return { command: "update", ...base };
  if (first === "setup" && second === undefined && extra.length === 0) {
    return {
      command: "setup",
      clients: setupClients,
      components: setupComponents,
      scope: setupScope,
      scopeExplicit: setupScopeExplicit,
      ...base,
    };
  }
  if (first === "doctor" && second === undefined) return { command: "doctor", ...base };
  if (first === "image" && second === "list" && third === undefined)
    return { command: "image-list", ...base };
  if (
    first === "image" &&
    (second === "fetch" || second === "verify") &&
    third !== undefined &&
    (extra.length === 0 || (second === "fetch" && extra.length === 0))
  ) {
    return {
      command: second === "fetch" ? "image-fetch" : "image-verify",
      imageId: third,
      ...base,
    };
  }
  if (first === "image" && second && !["list", "fetch", "verify"].includes(second)) {
    throw new Error(`Unknown image action: ${second}. Use list, fetch <id>, or verify <id>.`);
  }
  if (first === "serve" && second === "--stdio" && third === undefined && extra.length === 0)
    return { command: "serve-stdio", ...base };
  if (first === "serve" && second === "--http" && third === undefined && extra.length === 0)
    return { command: "serve-http", ...base };
  if (
    first === "audit" &&
    ["list", "verify", "export"].includes(second ?? "") &&
    (second === "export" ? third !== undefined && extra.length === 0 : extra.length === 0)
  ) {
    if (second === "export" && third !== undefined && !isAbsolute(third)) {
      throw new Error("audit export requires an absolute target path.");
    }
    return {
      command: "audit",
      action: second as "list" | "verify" | "export",
      ...base,
      rest: [third].filter((item) => item !== undefined),
    };
  }
  if (first === "serve") throw new Error("serve requires an explicit --stdio or --http mode.");
  if (
    first === "daemon" &&
    ["start", "status", "stop"].includes(second ?? "") &&
    third === undefined
  )
    return { command: "daemon", action: second as string, ...base };
  if (first === "sandbox" && second !== undefined) {
    if (
      ![
        "create",
        "list",
        "status",
        "destroy",
        "exec",
        "shell",
        "job",
        "file",
        "package",
        "network",
        "repo",
        "fork",
        "port",
      ].includes(second)
    ) {
      throw new Error(`Unknown sandbox action: ${second}.`);
    }
    if (second === "package" && third && third !== "install") {
      throw new Error(`Unknown sandbox package action: ${third}. Use install.`);
    }
    if (second === "network" && third && third !== "request") {
      throw new Error(`Unknown sandbox network action: ${third}. Use request.`);
    }
    if (second === "job" && extra[0] && !["status", "cancel"].includes(extra[0])) {
      throw new Error(`Unknown sandbox job action: ${extra[0]}. Use status or cancel.`);
    }
    if (second === "file" && extra[0] && !["read", "write", "list"].includes(extra[0])) {
      throw new Error(`Unknown sandbox file action: ${extra[0]}. Use read, write, or list.`);
    }
    if (second === "port") {
      if (!["publish", "list", "close"].includes(third ?? "")) {
        throw new Error(`Unknown sandbox port action: ${third}. Use publish, list, or close.`);
      }
      if (third === "publish" && extra.length < 1) {
        throw new Error("sandbox port publish requires a sandbox id and a guest port.");
      }
    }
    if (second === "fork" && third === undefined) {
      throw new Error("sandbox fork requires a sandbox id.");
    }
    if (second === "repo") {
      if (!["open", "diff", "apply"].includes(third ?? "")) {
        throw new Error(`Unknown sandbox repo action: ${third}. Use open, diff, or apply.`);
      }
      if (third === "open" && extra.length < 2) {
        throw new Error("sandbox repo open requires a sandbox id and a source label.");
      }
      if (third !== "open" && extra.length < 1) {
        throw new Error(`sandbox repo ${third} requires a sandbox id.`);
      }
    }
    return {
      command: "sandbox",
      action: second,
      ...base,
      rest: [third, ...extra].filter((item) => item !== undefined),
    };
  }
  if (extra.length > 0 || (first === "image" && second === "verify" && third === undefined)) {
    throw new Error("Unexpected argument.");
  }
  throw new Error(
    "Usage: bocal [--json] help | version | update [--check] [--yes] | doctor | image list | image fetch <id> | image verify <id> | daemon start|status|stop | sandbox <action> ... | audit list|verify|export | serve --stdio | serve --http [--port <port>]",
  );
}

export function cliHelpHint(argv: readonly string[]): string {
  const valueOptions = new Set([
    "--config",
    "--data-dir",
    "--log-level",
    "--shell",
    "--method",
    "--timeout",
    "--port",
    "--from",
    "--tool",
    "--request-id",
    "--client",
    "--component",
    "--scope",
  ]);
  let commandIndex = -1;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (valueOptions.has(value ?? "")) {
      index += 1;
      continue;
    }
    if (
      [
        "version",
        "update",
        "setup",
        "doctor",
        "image",
        "daemon",
        "sandbox",
        "audit",
        "serve",
        "help",
      ].includes(value ?? "")
    ) {
      commandIndex = index;
      break;
    }
  }
  if (commandIndex < 0) return "bocal --help";
  let topic = helpTopic(argv.slice(commandIndex));
  if (topic?.startsWith("sandbox ")) {
    const parts = topic.split(" ");
    const actions = new Set([
      "create",
      "list",
      "status",
      "destroy",
      "exec",
      "shell",
      "job",
      "file",
      "package",
      "network",
      "repo",
      "fork",
      "port",
    ]);
    const nestedActions: Record<string, Set<string>> = {
      file: new Set(["read", "write", "list"]),
      job: new Set(["status", "cancel"]),
      network: new Set(["request"]),
      package: new Set(["install"]),
      port: new Set(["publish", "list", "close"]),
      repo: new Set(["open", "diff", "apply"]),
    };
    if (!actions.has(parts[1] ?? "")) topic = "sandbox";
    else if (nestedActions[parts[1] ?? ""] && !nestedActions[parts[1] ?? ""]?.has(parts[2] ?? "")) {
      topic = `sandbox ${parts[1]}`;
    }
  }
  return topic ? `bocal ${topic} --help` : "bocal --help";
}

function helpTopic(positionals: readonly string[]): string | undefined {
  const [first, second, third] = positionals;
  if (first === undefined) return undefined;
  if (first === "sandbox") {
    const nested = new Set(["file", "job", "network", "package", "port", "repo"]);
    return [first, second, nested.has(second ?? "") ? third : undefined]
      .filter((part): part is string => part !== undefined)
      .join(" ");
  }
  if (["image", "audit"].includes(first) && second !== undefined) {
    return `${first} ${second}`;
  }
  if (["daemon", "serve"].includes(first) && second !== undefined) {
    return first;
  }
  return first;
}
