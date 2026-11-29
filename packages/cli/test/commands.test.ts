import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import { CLI_HELP, runOperatorCommand, waitForSandboxReady } from "../src/commands.js";

describe("CLI command dispatch", () => {
  it("prints help without starting a daemon", async () => {
    const lines: string[] = [];
    const code = await runOperatorCommand({
      args: parseArgs(["--help"]),
      dataDirectory: "/tmp/unused-bocal-data",
      write: (line) => lines.push(line),
      writeError: () => undefined,
      stdin: { isTTY: false } as never,
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toBe(CLI_HELP);
    expect(CLI_HELP).toContain("sandbox shell");
    expect(CLI_HELP).toContain("daemon start|status|stop");
  });

  it("waits for a creating sandbox before opening a shell", async () => {
    const states = ["creating", "creating", "ready"];
    const callTool = async () => ({
      sandbox: { state: states.shift() ?? "ready" },
    });
    const result = await waitForSandboxReady(
      callTool,
      "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      1_000,
    );
    expect(result).toBe("ready");
    expect(states).toEqual([]);
  });
});
