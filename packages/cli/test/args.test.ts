import { describe, expect, it } from "vitest";
import { cliHelpHint, parseArgs } from "../src/args.js";

describe("CLI arguments", () => {
  it("parses setup with user-scope interactive defaults", () => {
    expect(parseArgs(["setup"])).toMatchObject({
      command: "setup",
      clients: [],
      components: [],
      scope: "user",
      yes: false,
    });
  });

  it("parses repeated setup clients and components with explicit scope and confirmation", () => {
    expect(
      parseArgs([
        "setup",
        "--client",
        "claude",
        "--client",
        "opencode",
        "--component",
        "mcp",
        "--component",
        "skill",
        "--scope",
        "project",
        "--yes",
      ]),
    ).toMatchObject({
      command: "setup",
      clients: ["claude", "opencode"],
      components: ["mcp", "skill"],
      scope: "project",
      yes: true,
    });
  });

  it("rejects invalid setup options", () => {
    expect(() => parseArgs(["setup", "--scope", "system"])).toThrow(/--scope/);
    expect(() => parseArgs(["setup", "--component", "everything"])).toThrow(/--component/);
    expect(() => parseArgs(["setup", "--unknown"])).toThrow(/unknown option/i);
  });

  it("preserves setup as the contextual help topic", () => {
    expect(parseArgs(["setup", "--help"])).toMatchObject({
      command: "help",
      helpTopic: "setup",
    });
    expect(cliHelpHint(["setup", "--unknown"])).toBe("bocal setup --help");
  });

  it("parses image commands and global operator options", () => {
    expect(
      parseArgs([
        "image",
        "fetch",
        "bocal-unkernel-aarch64-v1",
        "--config",
        "/home/operator/bocal.json",
        "--data-dir",
        "/tmp/bocal-data",
        "--log-level",
        "debug",
      ]),
    ).toEqual({
      command: "image-fetch",
      imageId: "bocal-unkernel-aarch64-v1",
      configPath: "/home/operator/bocal.json",
      dataDirectory: "/tmp/bocal-data",
      logLevel: "debug",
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
    });
  });

  it("parses help, daemon and sandbox shell options", () => {
    expect(parseArgs([]).command).toBe("help");
    expect(parseArgs(["--help"]).command).toBe("help");
    expect(parseArgs(["daemon", "stop", "--yes"])).toMatchObject({
      command: "daemon",
      action: "stop",
      yes: true,
    });
    expect(
      parseArgs([
        "sandbox",
        "shell",
        "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        "--shell",
        "ash",
        "--json",
      ]),
    ).toMatchObject({
      command: "sandbox",
      action: "shell",
      rest: ["6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"],
      shell: "ash",
      json: true,
    });
    expect(() => parseArgs(["sandbox", "shell", "id", "--shell", "zsh"])).toThrow(/--shell/);
  });

  it("preserves the command path for contextual help", () => {
    expect(parseArgs(["sandbox", "--help"])).toMatchObject({
      command: "help",
      helpTopic: "sandbox",
    });
    expect(parseArgs(["--json", "sandbox", "repo", "--help"])).toMatchObject({
      command: "help",
      helpTopic: "sandbox repo",
      json: true,
    });
    expect(parseArgs(["audit", "--help"])).toMatchObject({
      command: "help",
      helpTopic: "audit",
    });
    expect(parseArgs(["sandbox", "exec", "sandbox-id", "--help"])).toMatchObject({
      command: "help",
      helpTopic: "sandbox exec",
    });
    expect(parseArgs(["help", "sandbox", "repo"])).toMatchObject({
      command: "help",
      helpTopic: "sandbox repo",
    });
  });

  it("suggests the relevant help page for invalid commands", () => {
    expect(cliHelpHint(["--config", "/tmp/bocal.json", "sandbox", "repo", "bad"])).toBe(
      "bocal sandbox repo --help",
    );
    expect(cliHelpHint(["doctor", "--unknown"])).toBe("bocal doctor --help");
    expect(cliHelpHint(["--unknown"])).toBe("bocal --help");
  });

  it("parses the network request command with tunnel options", () => {
    expect(
      parseArgs([
        "sandbox",
        "network",
        "request",
        "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        "https://example.com",
        "--tunnel",
        "--method",
        "HEAD",
      ]),
    ).toMatchObject({
      command: "sandbox",
      action: "network",
      rest: ["request", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb", "https://example.com"],
      tunnel: true,
      method: "HEAD",
    });
    expect(() => parseArgs(["sandbox", "network", "ping", "id", "https://example.com"])).toThrow(
      /network action/,
    );
    expect(() =>
      parseArgs(["sandbox", "network", "request", "id", "https://example.com", "--method", "POST"]),
    ).toThrow(/--method/);
  });

  it("parses the guest root flag for sandbox exec", () => {
    expect(
      parseArgs([
        "sandbox",
        "exec",
        "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        "id",
        "-u",
        "--root",
        "--yes",
        "--json",
      ]),
    ).toMatchObject({
      action: "exec",
      root: true,
      yes: true,
      rest: ["6bf622f0-a9c1-4b38-81b0-9b5c124a43cb", "id", "-u"],
      json: true,
    });
    expect(parseArgs(["sandbox", "exec", "id", "id", "--root"]).root).toBe(true);
  });

  it("parses the privileged package install command", () => {
    expect(
      parseArgs([
        "sandbox",
        "package",
        "install",
        "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        "htop",
        "3.5.3-r0",
        "--json",
      ]),
    ).toMatchObject({
      command: "sandbox",
      action: "package",
      rest: ["install", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb", "htop", "3.5.3-r0"],
      json: true,
    });
    expect(() => parseArgs(["sandbox", "package", "remove", "id", "htop"])).toThrow(
      /package action/,
    );
  });

  it("accepts wait and timeout options for sandbox exec", () => {
    const args = parseArgs([
      "sandbox",
      "exec",
      "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      "echo",
      "hi",
      "--wait",
      "--timeout",
      "1500",
    ]);
    expect(args).toMatchObject({ action: "exec", wait: true, timeoutMs: 1500 });
  });

  it("accepts stdio and loopback HTTP serve modes", () => {
    expect(parseArgs(["serve", "--stdio"]).command).toBe("serve-stdio");
    expect(parseArgs(["serve", "--http", "--port", "3001"])).toMatchObject({
      command: "serve-http",
      port: 3001,
    });
    expect(() => parseArgs(["serve"])).toThrow(/--stdio|--http/);
  });

  it("rejects unknown options, extra positionals, and relative data directories", () => {
    expect(() => parseArgs(["doctor", "--unknown"])).toThrow(/unknown option/i);
    expect(() => parseArgs(["image", "verify", "bocal-unkernel-aarch64-v1", "extra"])).toThrow(
      /unexpected argument/i,
    );
    expect(() => parseArgs(["doctor", "--data-dir", "relative/path"])).toThrow(/absolute/i);
    expect(() => parseArgs(["image", "doctor"])).toThrow(/unknown image action/i);
    expect(() => parseArgs(["sandbox", "doctor"])).toThrow(/unknown sandbox action/i);
    expect(() => parseArgs(["sandbox", "job", "id", "inspect", "job-id"])).toThrow(
      /unknown sandbox job action/i,
    );
  });
});

describe("audit arguments", () => {
  it("parses audit list with a tool filter", () => {
    const parsed = parseArgs(["audit", "list", "--tool", "sandbox_exec"]);
    expect(parsed.command).toBe("audit");
    expect(parsed.action).toBe("list");
    expect(parsed.tool).toBe("sandbox_exec");
  });

  it("parses audit verify and export with a target path", () => {
    expect(parseArgs(["audit", "verify"]).action).toBe("verify");
    const exportCommand = parseArgs(["audit", "export", "/tmp/opencode/out.jsonl"]);
    expect(exportCommand.action).toBe("export");
    expect(exportCommand.rest).toEqual(["/tmp/opencode/out.jsonl"]);
  });

  it("rejects a bare audit command and unknown actions", () => {
    expect(() => parseArgs(["audit"])).toThrow();
    expect(() => parseArgs(["audit", "frobnicate"])).toThrow();
  });
});

describe("sandbox repo arguments", () => {
  it("parses the three repo subactions", () => {
    const open = parseArgs([
      "sandbox",
      "repo",
      "open",
      "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      "demo",
    ]);
    expect(open.command).toBe("sandbox");
    expect(open.action).toBe("repo");
    expect(open.rest).toEqual(["open", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb", "demo"]);
    expect(
      parseArgs(["sandbox", "repo", "diff", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"]).rest,
    ).toEqual(["diff", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"]);
    expect(
      parseArgs(["sandbox", "repo", "apply", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"]).rest,
    ).toEqual(["apply", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"]);
  });

  it("rejects unknown subactions and missing arguments", () => {
    expect(() => parseArgs(["sandbox", "repo", "frobnicate"])).toThrow();
    expect(() =>
      parseArgs(["sandbox", "repo", "open", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"]),
    ).toThrow();
    expect(() => parseArgs(["sandbox", "repo", "open"])).toThrow();
  });
});

describe("sandbox fork arguments", () => {
  it("parses sandbox fork <id>", () => {
    const parsed = parseArgs(["sandbox", "fork", "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"]);
    expect(parsed.action).toBe("fork");
    expect(parsed.rest).toEqual(["6bf622f0-a9c1-4b38-81b0-9b5c124a43cb"]);
  });

  it("rejects a bare fork command", () => {
    expect(() => parseArgs(["sandbox", "fork"])).toThrow();
  });
});

describe("sandbox port request identifiers", () => {
  it("accepts a caller-supplied request id for retryable port mutations", () => {
    const parsed = parseArgs([
      "sandbox",
      "port",
      "publish",
      "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
      "3000",
      "--request-id",
      "22222222-2222-4222-8222-222222222222",
    ]);

    expect(parsed).toMatchObject({
      action: "port",
      requestId: "22222222-2222-4222-8222-222222222222",
    });
    expect(() =>
      parseArgs(["sandbox", "port", "close", "id", "relay", "--request-id", "invalid"]),
    ).toThrow(/request.id/i);
  });
});
