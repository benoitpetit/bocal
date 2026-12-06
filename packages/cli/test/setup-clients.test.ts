import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setupClients } from "../src/setup/clients.js";
import { mergeJsonConfig, writeConfigAtomically } from "../src/setup/files.js";

const directories: string[] = [];

async function tempDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "bocal-setup-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("safe config files", () => {
  it("creates and merges JSON while preserving unrelated entries", () => {
    const result = mergeJsonConfig('{"unrelated":{"enabled":true}}', "mcpServers", "bocal", {
      command: "bocal",
      args: ["serve", "--stdio"],
    });
    expect(JSON.parse(result)).toMatchObject({
      unrelated: { enabled: true },
      mcpServers: { bocal: { command: "bocal" } },
    });
  });

  it("updates Bocal's existing entry without duplicating it", () => {
    const result = mergeJsonConfig(
      '{"mcpServers":{"bocal":{"command":"old"},"other":{"command":"other"}}}',
      "mcpServers",
      "bocal",
      { command: "bocal", args: ["serve", "--stdio"] },
    );
    expect(JSON.parse(result).mcpServers.bocal.command).toBe("bocal");
    expect(Object.keys(JSON.parse(result).mcpServers)).toEqual(["bocal", "other"]);
  });

  it("rejects malformed configuration", () => {
    expect(() => mergeJsonConfig("{broken", "mcpServers", "bocal", { command: "bocal" })).toThrow();
  });

  it("refuses symlink destinations without changing their targets", async () => {
    const directory = await tempDirectory();
    const target = join(directory, "target.json");
    const destination = join(directory, "config.json");
    await writeFile(target, "untouched");
    await symlink(target, destination);
    await expect(writeConfigAtomically(destination, "{}")).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe("untouched");
  });

  it("leaves the original intact when atomic replacement cannot be completed", async () => {
    const directory = await tempDirectory();
    const destination = join(directory, "config.json");
    await writeFile(destination, "original");
    await expect(
      writeConfigAtomically(destination, "updated", {
        rename: async () => {
          throw new Error("failed");
        },
      }),
    ).rejects.toThrow("failed");
    expect(await readFile(destination, "utf8")).toBe("original");
  });
});

describe("client adapter locations", () => {
  it("detects VS Code only when its CLI is on PATH", () => {
    const previousPath = process.env.PATH;
    process.env.PATH = "";
    try {
      expect(setupClients.find((client) => client.id === "vscode")?.detect("/home/test")).toBe(
        false,
      );
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it("uses documented user and project MCP and skill locations", () => {
    const expected = {
      claude: [
        "/home/test/.claude.json",
        "/project/.mcp.json",
        "/home/test/.claude/skills/bocal/SKILL.md",
      ],
      codex: [
        "/home/test/.codex/config.toml",
        "/project/.codex/config.toml",
        "/home/test/.agents/skills/bocal/SKILL.md",
      ],
      gemini: [
        "/home/test/.gemini/settings.json",
        "/project/.gemini/settings.json",
        "/home/test/.gemini/skills/bocal/SKILL.md",
      ],
      vscode: [
        "/home/test/.copilot/mcp-config.json",
        "/project/.mcp.json",
        "/home/test/.copilot/skills/bocal/SKILL.md",
      ],
      opencode: [
        "/home/test/.config/opencode/opencode.json",
        "/project/opencode.json",
        "/home/test/.config/opencode/skills/bocal/SKILL.md",
      ],
      cursor: [
        "/home/test/.cursor/mcp.json",
        "/project/.cursor/mcp.json",
        "/home/test/.agents/skills/bocal/SKILL.md",
      ],
    };
    for (const client of setupClients) {
      expect([
        client.configPath("user", "/home/test", "/project"),
        client.configPath("project", "/home/test", "/project"),
        client.skillsPath("user", "/home/test", "/project"),
      ]).toEqual(expected[client.id]);
    }
  });
});
