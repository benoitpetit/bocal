# Bocal — user guide

Bocal gives an MCP client disposable Linux workspaces that run locally on your
machine. You can drive them with the `bocal` CLI or connect an MCP client to the
local server.

The runtime uses an Unkernel kernel with an Alpine Linux AArch64 guest, running
in a separate Node worker. **Linux x86_64 with Node.js 24 or newer** is the
verified reference platform; macOS arm64 is also supported with degraded host
isolation. No Docker, KVM, cloud account or LLM API key is required.

> **Experimental and single-user.** Bocal is not designed as a boundary for
> hostile workloads or multi-tenant use. Read [SECURITY.md](../SECURITY.md)
> before using it with untrusted content.

## Contents

- [Platforms](#platforms)
- [Prerequisites](#prerequisites)
- [Install Bocal](#install-bocal)
- [Verify the installation](#verify-the-installation)
- [Create a first sandbox](#create-a-first-sandbox)
- [Connect an MCP client](#connect-an-mcp-client)
- [Set up an agent](#set-up-an-agent)
- [Commands and capabilities](#commands-and-capabilities)
- [Configuration](#configuration)
- [Fork and warm sandboxes](#fork-and-warm-sandboxes)
- [Repository workspaces](#repository-workspaces)
- [Loopback ports](#loopback-ports)
- [Signed third-party images](#signed-third-party-images)
- [Audit trail](#audit-trail)
- [Lifetime and data](#lifetime-and-data)
- [Further reading](#further-reading)

## Platforms

Bocal runs on **Linux x86_64** (verified reference: namespaces, cgroups,
seccomp, systemd scope) and **macOS arm64** (verified by CI; host isolation is
degraded — the supervisor warns and `host_isolation: "required"` fails closed
by design). Windows is refused before any side effect. On macOS, `pnpm
setup:local` fetches the official release image instead of building it (the
image builder is Linux-x64-only).

## Prerequisites

| Requirement | Detail |
| --- | --- |
| System | Linux x86_64 (reference) or macOS arm64 (degraded isolation) |
| Node.js | 24 or newer |
| pnpm | 11.29.0, only when building from source |
| Rights | do not run the CLI as `root`: it refuses to start |
| Network | no external service needed to run a sandbox |

Other host architectures, Windows and Android are not supported. The refusal
to run as root also applies to the daemon and the MCP server.

## Install Bocal

### Published package

```sh
npm install --global bocal
bocal image fetch bocal-unkernel-aarch64-v1
bocal doctor
```

The image `bocal-unkernel-aarch64-v1` is distributed separately through a
[GitHub release](https://github.com/benoitpetit/bocal/releases/latest). It is
never downloaded implicitly: you decide when to fetch it with
`bocal image fetch <id>`.

### From a local checkout

```sh
pnpm setup:local
```

This builds or verifies the pinned image, installs the `~/.local/bin/bocal` link
to the checkout launcher idempotently, then runs `bocal doctor`. It does not
modify `PATH` or shell profile files. See [CONTRIBUTING.md](../CONTRIBUTING.md)
for development commands.

The private data directory is created in mode `0700`. By default it is under
`$XDG_DATA_HOME/bocal` (or `~/.local/share/bocal`) on Linux. You can move it
with `--data-dir <absolute path>` or with the `data_directory` key of the
configuration file. With `pnpm setup:local`, the generated launcher pins the
data directory to `<checkout>/.build/local/data`; the XDG default applies only
to the npm-installed CLI and to direct invocations without `--data-dir`.

## Verify the installation

```sh
bocal doctor
bocal version
bocal update --check
```

`doctor` prints a readable report by default; `--json` emits the compact
`{ "ready": boolean, "checks": [...] }` payload. It returns exit code `0` only
if every check is `ok` or `warning`. It verifies Node.js, filesystem protections
(`O_NOFOLLOW`, `O_DIRECTORY`, `O_NONBLOCK`), network policy, host isolation,
mandatory access control, the pinned image and the actual boot of a guest with
the GSP/0.2 handshake. It never downloads or builds an image. A missing or
invalid image is reported, and the boot test is then marked `not_run`.

## Create a first sandbox

The local daemon owns sandboxes in memory. The CLI and the MCP server are its
clients: disconnecting an MCP client does not destroy sandboxes.

```sh
bocal daemon start
bocal sandbox create
bocal sandbox list
bocal sandbox status <sandbox-id>
bocal sandbox exec <sandbox-id> 'echo hello' --wait
bocal sandbox shell <sandbox-id>
bocal sandbox destroy <sandbox-id>
```

- `sandbox create` returns quickly with a sandbox in state `creating`; boot is
  asynchronous.
- `sandbox exec` runs a non-interactive command in the guest. Without `--wait`
  you receive a `job_id` to poll with `sandbox job <id> status <job-id>`.
- `sandbox shell` opens an interactive PTY. One shell per sandbox at a time;
  while it is open, jobs and file writes are refused but file reads and status
  remain available. The default shell is `bash` (`--shell bash|sh|ash`).
- `sandbox destroy` cancels the active job, stops the worker and releases
  resources.

The complete reference, with all options, is in [cli.md](cli.md).
Copyable workflows are collected in [examples/README.md](../examples/README.md).

## Connect an MCP client

### Set up an agent

For guided setup, run `bocal setup` or follow the
[agent setup guide](agent-setup.md). The CLI can configure supported MCP
clients and install the Bocal Agent Skill at user or project scope.

### Configure an MCP client manually

Configure your client to launch Bocal over stdio:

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

For a client expecting TOML:

```toml
[mcp_servers.bocal]
command = "bocal"
args = ["serve", "--stdio"]
```

`stdout` is reserved for JSON-RPC; logs go to `stderr`. Compatibility with a
given client is not guaranteed: only programmatic SDK tests are documented.

An optional local HTTP transport is available with
`bocal serve --http --port 3000`. It requires the environment variable
`BOCAL_HTTP_TOKEN` (at least 16 characters), a loopback `Host` header and JSON
POST bodies. `Origin` must be absent or match the same-port loopback origin
(`127.0.0.1` or `localhost`); `allowed_origins` does not authorize remote HTTP
origins. Do not expose it to the Internet.

## Commands and capabilities

- [CLI reference](cli.md) — all commands, options and examples.
- [Capabilities and MCP tools](capabilities.md) — profiles, `sandbox_*` tools,
  configuration, limits and security.
- [Examples](../examples/README.md) — CLI help discovery, sandbox lifecycle,
  configuration, and MCP client setup.

In short, top-level commands are `version`, `update`, `doctor`, `image`,
`daemon`, `sandbox`, `serve` and `help`. The `--json` flag makes output compact
for scripting. `examples/bocal.config.json` is a template: replace
`https://images.example.invalid` with a real, operator-trusted HTTPS origin
before using `bocal image fetch` with `--config`.

## Configuration

A JSON configuration file can be passed with `--config <path>`. It is opened
without following symlinks, limited to 64 KiB and cannot be modified through
MCP. The most useful settings:

| Key | Default | Role |
| --- | --- | --- |
| `default_runtime` | `"unkernel"` | runtime used by default |
| `allowed_images` | `["bocal-unkernel-aarch64-v1"]` | only accepted images |
| `network` | `"none"` | no network in the guest; `"allowlist"` enables an HTTPS proxy |
| `network_allowlist` | `[]` | HTTPS origins allowed, required when `network` is `allowlist` |
| `host_isolation` | `"best-effort"` | `"required"` fails the start if hardening is unavailable |
| `audit` | `{ enabled: true, record_commands: false, max_bytes: 8388608 }` | hash-chained audit log of every mutating call; `record_commands` adds command strings and guest paths (never URLs) |
| `max_sandboxes` | `2` | maximum number of sandboxes (cap 8) |
| `warm_sandboxes` | `0` | pre-booted sandboxes handed out ready (cap 2) |
| `image_trust_keys` | `[]` | Ed25519 keys allowed to sign third-party images (cap 8) |
| `max_concurrent_jobs` | `1` | maximum number of concurrent jobs (cap 2) |
| `memory_mib_max` | `256` | maximum guest memory |
| `ttl_ms_max` | `900000` | maximum sandbox lifetime (15 min) |
| `max_exec_ms` | `10000` | maximum command duration |
| `max_output_bytes` | `65536` | maximum captured output size |
| `max_file_bytes` | `1048576` | maximum transferred file size |
| `allow_agent_terminal` | `false` | enables the `sandbox_terminal_*` tools for agents |
| `allow_snapshots` | `false` | enables `sandbox_snapshot_create` and `sandbox_snapshot_restore` |
| `allow_packages` | `false` | enables `sandbox_package_install` and `bocal sandbox package install` |
| `package_sources` | `[]` | HTTPS directory URLs used to download pinned APKs (max 32) |
| `package_pins` | `[]` | `{name, version, sha256}` entries; a package is installable only when pinned |
| `allow_guest_root` | `false` | allows `run_as_root: true` on `sandbox_exec` / `bocal sandbox exec --root --yes` |
| `allow_tunnel` | `false` | allows `tunnel: true` on `sandbox_network_request` |
| `tunnel_allowlist` | `[]` | HTTPS origins for the tunnel proxy (max 32) |
| `tunnel_max_requests` | `60` | request budget per daemon (1..600) |
| `allow_repo_apply` | `false` | enables `sandbox_repo_apply` / `bocal sandbox repo apply` |
| `repo_sources` | `[]` | operator-named host repositories (max 8) opened by label |
| `allow_ports` | `false` | enables guest loopback port publishing |
| `max_published_ports` | `1` | published ports per sandbox (cap 4) |
| `port_byte_budget` | `1048576` | bytes per port relay before it is closed |
| `port_idle_ms` | `30000` | idle timeout for an unpublished port relay |

When the tunnel is enabled, guest commands can call `bocal-net GET|HEAD <https-url>`; the guest agent relays the request to the host proxy, so the guest still has no network stack and the allowlist remains host-side.

The five privileged flags are independent and all default to `false`. An agent
must also hold the matching capability in `allowed_capabilities`; a flag alone
does not expose it:

| Operator flag | Capability | Unlocks |
| --- | --- | --- |
| `allow_packages` | `package.install` | verified package installation |
| `allow_guest_root` | `shell.root` | `run_as_root: true` in the guest |
| `allow_tunnel` | `network.tunnel` | bounded HTTPS tunnel from the guest |
| `allow_repo_apply` | `repo.apply` | writing reviewed changes back to the host |
| `allow_ports` | `port.publish` | publishing a guest loopback port on the host |

The daemon records a fingerprint of this config and restarts when it changes.

There is no MCP `set_policy` tool: policy is defined by the human operator,
never by the agent. A request that exceeds a limit is refused with
`QUOTA_EXCEEDED`, never silently downgraded.

## Fork and warm sandboxes

```sh
bocal sandbox fork <sandbox-id>     # ready child with an identical workspace
```

Operators who want instant sandboxes set `"warm_sandboxes": 1` (or 2): the
daemon pre-boots them and hands them out ready, with the TTL starting at
handout.

## Repository workspaces

Open an operator-named repository into a fresh sandbox, let the agent work,
diff, and apply the reviewed result back:

```sh
bocal sandbox create
bocal sandbox repo open <sandbox-id> demo     # 'demo' comes from repo_sources
bocal sandbox exec <sandbox-id> 'make test' --wait
bocal sandbox repo diff <sandbox-id>
bocal sandbox repo apply <sandbox-id>         # needs allow_repo_apply + repo.apply
```

The agent never sees a host path; the apply is refused when the host moved
since open. See `docs/capabilities.md` for the bounds and the ignore subset.

## Loopback ports

A server started in the guest can be exposed on the host with
`bocal sandbox port publish <id> <guest-port>` (operator flag
`allow_ports` + capability `port.publish`). Loopback only, bounded, and
removed when the sandbox dies. Use `bocal sandbox port list <id>` and
`bocal sandbox port close <id> <relay-id>` to manage mappings. MCP callers can
pass `request_id` to publish or close: retrying with the same key and input
replays the result; reusing the key with different input returns `CONFLICT`.

## Signed third-party images

An operator can add images signed with Ed25519: list the public key in
`image_trust_keys`, add the name (optionally `name@sha256`) to `allowed_images`,
then `bocal image fetch <name> --from <local-directory>`. Verification covers
the signature, rootfs digest and runtime ABI pin; unsigned or untrusted images
are refused. The official pinned image keeps its bundled trust root.

## Audit trail

Every mutating call an agent makes — create, exec, cancel, file mutations,
terminal, snapshots, network, packages — is recorded in a hash-chained
`audit.jsonl` under the data directory. The audit is on by default and
records metadata only; turn on `record_commands` to also keep command
strings and guest paths.

Read it without a running daemon:

```sh
bocal audit list [--tool sandbox_exec]
bocal audit verify       # exits 1 and names the first gap if the chain is edited
bocal audit export /tmp/audit-export.jsonl
```

## Lifetime and data

- Sandboxes are ephemeral. Their active state lives in memory in the daemon.
- The TTL is absolute and cannot be extended in the current version.
- After a daemon restart or crash, non-destroyed sandboxes are restored as
  `failed` tombstones, without a runtime.
- To keep data, read the file with `sandbox file read` (or `sandbox_file_read`)
  **before** destroying the sandbox.
- The guest workspace is `/workspace`. API paths are absolute, canonical and
  confined to that root.

## Further reading

- [CLI reference](cli.md)
- [Capabilities and MCP tools](capabilities.md)
- [Security policy](../SECURITY.md)
- [Third-party licenses](licenses/npm/THIRD-PARTY.md) and
  [image licenses](licenses/unkernel/THIRD-PARTY.md)
- [Contributing](../CONTRIBUTING.md)
- [Changelog](../CHANGELOG.md)
