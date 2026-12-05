# Bocal

Bocal runs disposable Linux workspaces locally and exposes them through an
MCP server. Its current runtime is Unkernel with an Alpine AArch64 guest.

## Install

```sh
npm install --global bocal
bocal image fetch bocal-unkernel-aarch64-v1
bocal doctor
```

The verified host is Linux x86_64 with Node.js 24 or newer. The guest image is
downloaded separately from the [Bocal GitHub release](https://github.com/benoitpetit/bocal/releases/latest).

## Connect an agent

The guided setup configures supported MCP clients and can install the Bocal
Agent Skill:

```sh
bocal setup
```

See the [agent setup guide](../../docs/agent-setup.md) for supported clients,
project scope, verification, and manual fallback.

## Manual MCP configuration

Add Bocal to an MCP client as a stdio server:

```json
{
  "mcpServers": {
    "bocal": {
      "command": "bocal",
      "args": ["serve", "--stdio"]
    }
  }
}
```

The local daemon owns sandboxes so they remain available when an MCP client
disconnects. The operator can manage and attach to them with the CLI:

```sh
bocal daemon start
bocal sandbox create
bocal sandbox list
bocal sandbox shell <sandbox-id>
```

## CLI output

Commands display readable statuses, tables, and file or job contents by default.
Use `--json` for compact, machine-readable JSON with the original result fields.
Errors and debug notices are written to stderr in the selected format. Commands
that serve MCP over stdio keep stdout reserved for the MCP protocol.

For example, `bocal sandbox list` prints a table, while
`bocal --json sandbox list` prints the complete protocol result as JSON.

## Security and licensing

Bocal is experimental and single-user. It is not a boundary for hostile
multi-tenant workloads and does not claim Core Shell conformance. Read the
[security policy](https://github.com/benoitpetit/bocal/blob/main/SECURITY.md)
before running untrusted work. The npm package includes a
[third-party dependency inventory](https://github.com/benoitpetit/bocal/blob/main/docs/licenses/npm/THIRD-PARTY.md);
the separate guest image release includes its own corresponding sources and
notices.
