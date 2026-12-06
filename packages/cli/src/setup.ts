import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cwd } from "node:process";
import { createInterface } from "node:readline/promises";
import type { CliArguments, SetupComponent, SetupScope } from "./args.js";
import { getSetupClient, setupClients } from "./setup/clients.js";
import { mergeJsonConfig, writeConfigAtomically } from "./setup/files.js";

export interface SetupDependencies {
  home: string;
  cwd: string;
  read(path: string): Promise<string | undefined>;
  write(path: string, value: string): Promise<void>;
  prompt(question: string): Promise<string>;
  output(line: string): void;
}

export function defaultSetupDependencies(): SetupDependencies {
  return {
    home: homedir(),
    cwd: cwd(),
    read: async (path) => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    write: writeConfigAtomically,
    prompt: async (question) => {
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await terminal.question(`${question} `);
      } finally {
        terminal.close();
      }
    },
    output: (line) => process.stdout.write(`${line}\n`),
  };
}

function serverEntry(client: string) {
  return client === "vscode"
    ? { type: "stdio", command: "bocal", args: ["serve", "--stdio"] }
    : { command: "bocal", args: ["serve", "--stdio"] };
}

function nestedMerge(
  source: string | undefined,
  section: string,
  key: string,
  value: Record<string, unknown>,
) {
  if (!section.includes(".")) return mergeJsonConfig(source, section, key, value);
  const [parent, child] = section.split(".");
  if (!parent || !child) throw new Error(`Invalid configuration section: ${section}.`);
  const config: Record<string, unknown> = source === undefined ? {} : JSON.parse(source);
  const outer = config[parent];
  if (
    outer !== undefined &&
    (typeof outer !== "object" || outer === null || Array.isArray(outer))
  ) {
    throw new Error(`Invalid ${parent} configuration.`);
  }
  const outerRecord = outer as Record<string, unknown> | undefined;
  const inner = outerRecord?.[child];
  if (
    inner !== undefined &&
    (typeof inner !== "object" || inner === null || Array.isArray(inner))
  ) {
    throw new Error(`Invalid ${section} configuration.`);
  }
  const innerRecord = inner as Record<string, unknown> | undefined;
  config[parent] = { ...(outerRecord ?? {}), [child]: { ...(innerRecord ?? {}), [key]: value } };
  return `${JSON.stringify(config, null, 2)}\n`;
}

export async function runSetup(
  options: CliArguments,
  dependencies: SetupDependencies = defaultSetupDependencies(),
): Promise<number> {
  let clients = options.clients ?? [];
  let components = options.components ?? [];
  const guided = clients.length === 0 && components.length === 0;
  let scope: SetupScope = options.scope ?? "user";
  if (clients.length === 0) {
    if (options.yes) {
      dependencies.output("Pass at least one --client and --component with --yes.");
      return 1;
    }
    dependencies.output(
      `Available clients: ${setupClients.map(({ id, label }) => `${id} (${label}${getSetupClient(id)?.detect(dependencies.home) ? ", detected" : ""})`).join(", ")}`,
    );
    clients = (await dependencies.prompt("Clients (comma-separated):"))
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
  }
  if (components.length === 0) {
    if (options.yes) {
      dependencies.output("Pass at least one --component with --yes.");
      return 1;
    }
    components = (await dependencies.prompt("Components (mcp, skill, or both):"))
      .split(",")
      .map((item) => item.trim())
      .filter((item): item is SetupComponent => item === "mcp" || item === "skill");
  }
  if (guided && !options.scopeExplicit) {
    scope =
      (await dependencies.prompt("Scope (user or project, default user):")).trim() === "project"
        ? "project"
        : "user";
  }
  if (options.yes && !options.scopeExplicit) {
    dependencies.output("Pass --scope user or --scope project with --yes.");
    return 1;
  }
  if (clients.length === 0 || components.length === 0) {
    dependencies.output("Setup needs at least one supported client and component.");
    return 1;
  }

  const operations: Array<{
    client: NonNullable<ReturnType<typeof getSetupClient>>;
    component: SetupComponent;
    path: string;
    content?: string;
  }> = [];
  for (const id of clients) {
    const client = getSetupClient(id);
    if (!client) {
      dependencies.output(
        `Unknown client '${id}'; choose one of: ${setupClients.map(({ id: name }) => name).join(", ")}.`,
      );
      return 1;
    }
    for (const component of components) {
      if (component === "mcp" && (client.id === "codex" || client.id === "opencode")) {
        dependencies.output(`${client.label} requires manual MCP setup: ${client.manual}`);
        continue;
      }
      const path =
        component === "mcp"
          ? client.configPath(scope, dependencies.home, dependencies.cwd)
          : client.skillsPath(scope, dependencies.home, dependencies.cwd);
      if (component === "skill") {
        const packaged = join(import.meta.dirname, "../resources/skills/bocal/SKILL.md");
        try {
          await access(packaged);
          operations.push({ client, component, path, content: await readFile(packaged, "utf8") });
        } catch {
          try {
            const source = resolve(import.meta.dirname, "../../../skills/bocal/SKILL.md");
            operations.push({ client, component, path, content: await readFile(source, "utf8") });
          } catch {
            dependencies.output(
              "The packaged Bocal skill is unavailable; reinstall the CLI package.",
            );
            return 1;
          }
        }
      } else {
        const original = await dependencies.read(path);
        operations.push({
          client,
          component,
          path,
          content: nestedMerge(original, client.section, "bocal", serverEntry(client.id)),
        });
      }
    }
  }

  dependencies.output("Planned changes:");
  for (const operation of operations)
    dependencies.output(`  ${operation.component}: ${operation.path}`);
  if (operations.length === 0) return 0;
  if (
    !options.yes &&
    (await dependencies.prompt("Apply these changes? [y/N]")).toLowerCase() !== "y"
  ) {
    dependencies.output("Setup cancelled; no files changed.");
    return 0;
  }
  let failed = false;
  for (const operation of operations) {
    try {
      const existing = await dependencies.read(operation.path);
      if (existing === operation.content) {
        dependencies.output(`Already configured: ${operation.path}`);
        continue;
      }
      if (
        existing !== undefined &&
        operation.component === "skill" &&
        !existing.includes("name: bocal")
      ) {
        dependencies.output(`Conflict: ${operation.path} already exists; resolve it manually.`);
        failed = true;
        continue;
      }
      await dependencies.write(operation.path, operation.content ?? "");
      dependencies.output(`Configured: ${operation.path}`);
    } catch (error) {
      dependencies.output(
        `Failed ${operation.path}: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      failed = true;
    }
  }
  return failed ? 1 : 0;
}
