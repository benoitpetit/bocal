import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { CliArguments } from "../src/args.js";
import { parseArgs } from "../src/args.js";
import { runSetup, type SetupDependencies } from "../src/setup.js";

function argumentsFor(overrides: Partial<CliArguments> = {}): CliArguments {
  return {
    command: "setup",
    clients: [],
    components: [],
    scope: "user",
    logLevel: "info",
    json: false,
    check: false,
    yes: false,
    shell: "bash",
    wait: false,
    root: false,
    tunnel: false,
    method: "GET",
    timeoutMs: 10_000,
    port: 3_000,
    rest: [],
    ...overrides,
  };
}

function dependencies(answers: string[] = []) {
  const files = new Map<string, string>();
  const output: string[] = [];
  const deps: SetupDependencies = {
    home: "/home/test",
    cwd: "/project",
    read: async (path) => files.get(path),
    write: async (path, value) => {
      files.set(path, value);
    },
    prompt: async () => answers.shift() ?? "",
    output: (line) => output.push(line),
  };
  return { deps, files, output };
}

describe("runSetup", () => {
  it("ships the canonical Agent Skill with required Bocal frontmatter", async () => {
    const skill = await readFile(
      resolve(import.meta.dirname, "../../../skills/bocal/SKILL.md"),
      "utf8",
    );
    expect(skill).toMatch(/^---\nname: bocal\ndescription: \S.+\n---/);
    expect(skill).toContain("# Bocal");
  });

  it("documents guided setup, verification, troubleshooting, and recovery", async () => {
    const guide = await readFile(
      resolve(import.meta.dirname, "../../../docs/agent-setup.md"),
      "utf8",
    );
    for (const phrase of [
      "bocal setup",
      "Prerequisites",
      "Verify",
      "Troubleshooting",
      "Undo",
      "--client",
      "--component",
      "--scope",
    ]) {
      expect(guide).toContain(phrase);
    }
    const cliDocs = await readFile(resolve(import.meta.dirname, "../../../docs/cli.md"), "utf8");
    const example = parseArgs([
      "setup",
      "--client",
      "cursor",
      "--component",
      "mcp",
      "--component",
      "skill",
      "--scope",
      "user",
      "--yes",
    ]);
    expect(example).toMatchObject({
      command: "setup",
      clients: ["cursor"],
      components: ["mcp", "skill"],
      scope: "user",
      yes: true,
    });
    expect(cliDocs).toContain(
      "bocal setup --client cursor --component mcp --component skill --scope user --yes",
    );
  });

  it("requires explicit client and component selections with --yes", async () => {
    const { deps, files } = dependencies();
    expect(await runSetup(argumentsFor({ yes: true }), deps)).toBe(1);
    expect(files.size).toBe(0);
  });

  it("requires an explicit scope for --yes", async () => {
    const { deps, files } = dependencies();
    expect(
      await runSetup(
        argumentsFor({
          clients: ["cursor"],
          components: ["mcp"],
          yes: true,
        }),
        deps,
      ),
    ).toBe(1);
    expect(files.size).toBe(0);
  });

  it("previews then cancels without writing", async () => {
    const { deps, files, output } = dependencies(["n"]);
    const result = await runSetup(
      argumentsFor({
        clients: ["cursor"],
        components: ["mcp"],
      }),
      deps,
    );
    expect(result).toBe(0);
    expect(output.some((line) => line.includes("Planned changes"))).toBe(true);
    expect(files.size).toBe(0);
  });

  it("offers project scope in the guided flow", async () => {
    const { deps, files } = dependencies(["cursor", "mcp", "project", "y"]);
    expect(await runSetup(argumentsFor(), deps)).toBe(0);
    expect(files.has("/project/.cursor/mcp.json")).toBe(true);
  });

  it("applies explicit MCP selection and is idempotent", async () => {
    const { deps, files } = dependencies();
    const args = argumentsFor({
      clients: ["cursor"],
      components: ["mcp"],
      scopeExplicit: true,
      yes: true,
    });
    expect(await runSetup(args, deps)).toBe(0);
    const entry = [...files.entries()][0];
    expect(entry).toBeDefined();
    if (!entry) throw new Error("Expected one MCP config file.");
    const [path, content] = entry;
    expect(path).toBe("/home/test/.cursor/mcp.json");
    expect(JSON.parse(content).mcpServers.bocal.args).toEqual(["serve", "--stdio"]);
    expect(await runSetup(args, deps)).toBe(0);
    expect(files.size).toBe(1);
  });

  it("installs the packaged skill without replacing an unrelated skill", async () => {
    const { deps, files, output } = dependencies();
    const args = argumentsFor({
      clients: ["cursor"],
      components: ["skill"],
      scopeExplicit: true,
      yes: true,
    });
    expect(await runSetup(args, deps)).toBe(0);
    const skillPath = "/home/test/.agents/skills/bocal/SKILL.md";
    expect(files.get(skillPath)).toMatch(/^---\nname: bocal\n/);

    files.set(skillPath, "---\nname: other\ndescription: user content\n---\nKeep this.");
    expect(await runSetup(args, deps)).toBe(1);
    expect(files.get(skillPath)).toContain("Keep this.");
    expect(output.some((line) => line.includes("Conflict"))).toBe(true);
  });

  it("reports clients requiring manual MCP setup without editing files", async () => {
    const { deps, files, output } = dependencies();
    expect(
      await runSetup(
        argumentsFor({
          clients: ["codex"],
          components: ["mcp"],
          scopeExplicit: true,
          yes: true,
        }),
        deps,
      ),
    ).toBe(0);
    expect(output.some((line) => line.includes("manual MCP setup"))).toBe(true);
    expect(files.size).toBe(0);
  });
});
