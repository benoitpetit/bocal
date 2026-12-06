import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SetupScope } from "../args.js";

export type SetupClientId = "claude" | "codex" | "gemini" | "vscode" | "opencode" | "cursor";

export interface ClientAdapter {
  id: SetupClientId;
  label: string;
  configPath(scope: SetupScope, home: string, cwd: string): string;
  skillsPath(scope: SetupScope, home: string, cwd: string): string;
  section: string;
  manual: string;
  detect(home: string): boolean;
}

const specs: Omit<ClientAdapter, "configPath" | "skillsPath" | "detect">[] = [
  {
    id: "claude",
    label: "Claude Code",
    section: "mcpServers",
    manual: "https://code.claude.com/docs/en/mcp",
  },
  {
    id: "codex",
    label: "Codex",
    section: "mcp_servers",
    manual: "https://developers.openai.com/codex/mcp/",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    section: "mcpServers",
    manual: "https://geminicli.com/docs/tools/mcp-server",
  },
  {
    id: "vscode",
    label: "VS Code Copilot",
    section: "mcpServers",
    manual: "https://code.visualstudio.com/docs/agents/reference/mcp-configuration",
  },
  {
    id: "opencode",
    label: "OpenCode",
    section: "mcp.servers",
    manual: "https://opencode.ai/docs/mcp-servers",
  },
  { id: "cursor", label: "Cursor", section: "mcpServers", manual: "https://cursor.com/docs/mcp" },
];

export const setupClients: ClientAdapter[] = specs.map((spec) => ({
  ...spec,
  configPath: (scope, home, cwd) => {
    const user = scope === "user";
    switch (spec.id) {
      case "claude":
        return user ? join(home, ".claude.json") : join(cwd, ".mcp.json");
      case "codex":
        return user ? join(home, ".codex", "config.toml") : join(cwd, ".codex", "config.toml");
      case "gemini":
        return user
          ? join(home, ".gemini", "settings.json")
          : join(cwd, ".gemini", "settings.json");
      case "vscode":
        return user ? join(home, ".copilot", "mcp-config.json") : join(cwd, ".mcp.json");
      case "opencode":
        return user
          ? join(home, ".config", "opencode", "opencode.json")
          : join(cwd, "opencode.json");
      case "cursor":
        return user ? join(home, ".cursor", "mcp.json") : join(cwd, ".cursor", "mcp.json");
    }
  },
  skillsPath: (scope, home, cwd) => {
    const root = scope === "user" ? home : cwd;
    const base =
      spec.id === "claude"
        ? ".claude/skills"
        : spec.id === "codex" || spec.id === "cursor"
          ? ".agents/skills"
          : spec.id === "gemini"
            ? ".gemini/skills"
            : spec.id === "vscode"
              ? scope === "user"
                ? ".copilot/skills"
                : ".github/skills"
              : scope === "user"
                ? ".config/opencode/skills"
                : ".opencode/skills";
    return join(root, base, "bocal", "SKILL.md");
  },
  detect: (home) => {
    const binary = spec.id === "vscode" ? "code" : spec.id;
    return binary === "code" ||
      binary === "claude" ||
      binary === "codex" ||
      binary === "gemini" ||
      binary === "opencode" ||
      binary === "cursor"
      ? Boolean(
          process.env.PATH?.split(":").some((directory) => {
            try {
              accessSync(join(directory, binary), constants.X_OK);
              return true;
            } catch {
              return false;
            }
          }),
        )
      : Boolean(home);
  },
}));

export function getSetupClient(id: string): ClientAdapter | undefined {
  return setupClients.find((client) => client.id === id);
}

export const setupClientIds = setupClients.map(({ id }) => id);
export const defaultHome = homedir;
