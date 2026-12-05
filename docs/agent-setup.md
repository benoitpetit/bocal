# Connect Bocal to an agent

This guide configures Bocal as an MCP server and optionally installs the Bocal
Agent Skill. It changes only the selected client configuration and/or skill
file. It does not install Bocal, download an image, start the daemon, or sign
you into an agent.

## Prerequisites

- Install Bocal and make `bocal` available on your `PATH`.
- Fetch the pinned guest image and verify the host installation:

  ```sh
  bocal image fetch bocal-unkernel-aarch64-v1
  bocal doctor
  ```

- Do not run Bocal as root. Bocal is experimental and single-user, not a
  security boundary for hostile workloads.

## Guided setup

Run:

```sh
bocal setup
```

Choose one or more clients, MCP configuration, the Bocal skill, or both, then
choose user scope (the default) or project scope. Setup previews planned paths
before applying changes. Declining the confirmation leaves files unchanged.

For scripts and agent-directed use, select every choice explicitly:

```sh
bocal setup --client cursor --component mcp --component skill --scope user --yes
```

Repeat `--client` to select several clients. `--component` accepts `mcp` and
`skill`; `--scope` accepts `user` or `project`. `--yes` skips confirmation but
does not guess clients or components.

## Supported clients and changes

Automatic MCP registration is available for Claude Code, Gemini CLI, VS Code
Copilot, and Cursor. MCP setup for Codex and OpenCode currently prints the
client's official manual instructions rather than rewriting TOML or JSONC
configuration.

When selected, the CLI writes a `bocal` stdio server entry that runs
`bocal serve --stdio`. The skill is installed at the client's documented
user- or project-level `skills/bocal/SKILL.md` location. Existing unrelated
configuration entries are retained. A conflicting, unrelated skill is never
overwritten; resolve it manually and rerun setup.

Project scope writes in the current directory. Review generated files before
committing them; your repository's ignore rules are not changed.

## Verify

Restart or reload the selected client if it does not refresh configuration
automatically. Confirm that Bocal appears in the client's MCP server list and
that its tools are available. Confirm that the `bocal` skill appears in the
client's skill list or can be invoked. Then run:

```sh
bocal doctor
```

The MCP server uses stdio for protocol messages; do not redirect or reuse its
stdout for other output.

## Troubleshooting

- If the client cannot find `bocal`, check that the install directory is on
  `PATH` in the environment from which that client starts.
- If the MCP connection fails, run `bocal doctor`, check the client's MCP logs,
  and confirm the pinned image is present with `bocal image verify
  bocal-unkernel-aarch64-v1`.
- For Codex or OpenCode MCP setup, follow the official instructions printed by
  `bocal setup` and use the same command and arguments shown above.
- See `bocal setup --help` and the official docs for
  [Claude Code](https://code.claude.com/docs/en/mcp),
  [Codex](https://developers.openai.com/codex/mcp/),
  [Gemini CLI](https://geminicli.com/docs/tools/mcp-server),
  [VS Code](https://code.visualstudio.com/docs/agents/reference/mcp-configuration),
  [OpenCode](https://opencode.ai/docs/mcp-servers), and
  [Cursor](https://cursor.com/docs/mcp).

## Undo or configure manually

Run setup again to preview and update Bocal's own registration. To undo, remove
only the `bocal` entry from the selected client's configuration and delete
`skills/bocal/SKILL.md` at the path setup reported. Do not remove the containing
configuration file if it also has other entries.

If automatic setup is unavailable, add a stdio server with command `bocal` and
arguments `serve`, `--stdio`, following that client's official documentation.
Keep credentials out of configuration and logs.
