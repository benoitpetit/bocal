---
name: bocal
description: Install and use Bocal, a local disposable Linux sandbox exposed over MCP. Use when you need an ephemeral Linux workspace to run commands, edit files, compile code, or reproduce a bug without Docker, KVM, a cloud account, or an LLM API key.
---

# Bocal

Bocal gives MCP clients disposable Alpine Linux AArch64 workspaces running locally through Unkernel. A local daemon owns sandbox lifetimes, so a client disconnect does not destroy them.

## When to use

- Run a Linux command or build a small program in a throwaway environment.
- Create, read, or modify files under a guest `/workspace` without touching the host.
- Reproduce a bug in a clean, bounded environment.
- Give an MCP client a sandboxed execution capability over stdio.

Do not use Bocal as a security boundary for hostile workloads or multi-tenant use. It is experimental and single-user.

## Prerequisites

- Linux x86_64 with Node.js 24 or newer (the verified host platform), or
  macOS arm64 (verified by CI; host isolation is degraded and
  `host_isolation: "required"` fails closed). Windows is not supported.
- pnpm 11.29.0 only when building from a checkout.
- Never run Bocal as `root`: the CLI refuses to start.

## Install

Published package:

```sh
npm install --global bocal
bocal image fetch bocal-unkernel-aarch64-v1
bocal doctor
```

From a local checkout:

```sh
pnpm setup:local
```

This builds or verifies the pinned image, installs `~/.local/bin/bocal` idempotently, and runs `bocal doctor` without changing the shell profiles or `PATH`.

`bocal image fetch` is explicit: Bocal never downloads or builds an image implicitly. Only `bocal-unkernel-aarch64-v1` is allowlisted. Verify a cached image with `bocal image verify bocal-unkernel-aarch64-v1`.

## Verify

```sh
bocal doctor
bocal version          # product, runtime pin, image, contract and release status
bocal update --check   # report available updates without changing anything
```

`bocal update --check` reports available updates without changing anything,
but only for global npm installs; a local checkout refuses both check and
update with a `pnpm setup:local` hint. Use `bocal update --yes` to apply the
update (npm package, pinned image, then `doctor`); without `--yes`, a
non-interactive update is refused. Both commands are available from `bocal@0.1.5`; `0.1.6` fixed shim detection and `0.1.7` replaced an invalid cached image and `0.1.8` fixed guest boot on quota-limited `/tmp` hosts and `0.1.9` auto-restarts an outdated daemon.

Exit code `0` means every check is `ok` or `warning`. The report checks Node.js, filesystem protections, network policy, host isolation, mandatory access control, image integrity, and an actual guest boot with the GSP/0.2 handshake. If the image is missing or invalid, `guest_boot` is reported as `not_run`.

## Connect an MCP client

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

Or with TOML:

```toml
[mcp_servers.bocal]
command = "bocal"
args = ["serve", "--stdio"]
```

## Basic CLI workflow

```sh
bocal daemon start
bocal sandbox create                       # returns a UUID
bocal sandbox status <sandbox-id>          # wait until state is ready
bocal sandbox exec <sandbox-id> 'echo hello' --wait
bocal sandbox file <sandbox-id> write /workspace/notes.txt 'hello'
bocal sandbox file <sandbox-id> read /workspace/notes.txt
bocal sandbox shell <sandbox-id>           # interactive PTY (default bash)
bocal sandbox destroy <sandbox-id>
```

`bocal daemon start` records the running version in the data directory. If a
daemon from an older build is still listening on the socket, the command stops
it and starts a fresh one automatically; `bocal daemon status` shows the version.

Use `--json` for compact machine-readable output. `sandbox create` returns immediately in `creating` state; boot is asynchronous, so poll `sandbox status` until `ready`. `sandbox exec` returns a `job_id` unless `--wait` is used; poll with `bocal sandbox job <id> status <job-id>`. Use `--timeout <ms>` to bound the wait (1–60000, default 10000).

`max_concurrent_jobs` defaults to 1 and may be raised to 2 by the operator; a request beyond that bound receives `BUSY`. While an operator shell is open, jobs and file writes are refused; file reads and status remain available. Quitting the shell frees only the PTY: the sandbox stays `ready`.

## MCP tools

All 31 tools are listed by `tools/list` with input and output schemas. Use `sandbox_capabilities` first to discover the effective runtimes, images, capabilities, and limits.

| Group | Tools |
| --- | --- |
| Lifecycle | `sandbox_capabilities`, `sandbox_create`, `sandbox_list`, `sandbox_status`, `sandbox_destroy` |
| Jobs | `sandbox_exec`, `sandbox_job_status`, `sandbox_job_cancel` |
| Files | `sandbox_file_read`, `sandbox_file_write`, `sandbox_file_list`, `sandbox_file_mkdir`, `sandbox_file_delete`, `sandbox_file_rename`, `sandbox_file_append` |
| Terminal | `sandbox_terminal_open`, `sandbox_terminal_write`, `sandbox_terminal_read`, `sandbox_terminal_resize`, `sandbox_terminal_close` |
| Fork | `sandbox_fork` (ready child with `forked_from`) |
| Repository | `sandbox_repo_open`, `sandbox_repo_diff`, `sandbox_repo_apply` |
| Ports | `sandbox_port_publish`, `sandbox_port_list`, `sandbox_port_close` |
| Other | `sandbox_snapshot_create`, `sandbox_snapshot_restore`, `sandbox_network_request`, `sandbox_package_install` |

Rules to follow:

- Pass `sandbox_id` as a UUID. Guest paths must be absolute and canonical under `/workspace`.
- `sandbox_exec` runs `/bin/sh -c` inside the guest, not on the host. Commands are limited to 16 KiB.
- File contents are base64 (`data_b64`), with a 1 MiB transfer limit. Use `sandbox_file_mkdir` before writing into a new directory.
- Provide a UUID `request_id` for mutating calls you may need to retry. A repeated key with the same input is idempotent; with different input it returns `CONFLICT`.
- Poll `sandbox_job_status` every 0.5–2 s for long commands; use `sandbox_job_cancel` to stop them.
- An unsuccessful shell exit code is a normal result, not an MCP error. MCP errors use `isError: true` with a stable code such as `BUSY`, `NOT_READY`, `QUOTA_EXCEEDED`, `PATH_DENIED`, or `TIMEOUT`.
- Read any data you want to keep **before** `sandbox_destroy`: sandbox data is ephemeral and the TTL cannot be extended.

`allow_agent_terminal`, `allow_snapshots` and `allow_browser_workers` are all disabled by default. Snapshot tools return `UNSUPPORTED_CAPABILITY` until `allow_snapshots` is enabled. `allow_browser_workers` only advertises the experimental browser profile in `sandbox_capabilities`; it does not add an executable runtime to the local daemon. `network` defaults to `none`; `sandbox_network_request` requires an operator-configured HTTPS allowlist.

Five privileged modes are off by default: `allow_packages`, `allow_guest_root`, `allow_tunnel`, `allow_repo_apply` and `allow_ports`. Each requires **both** the operator flag and the matching capability (`package.install`, `shell.root`, `network.tunnel`, `repo.apply`, `port.publish`) in `allowed_capabilities`; otherwise the call returns `UNSUPPORTED_CAPABILITY`. Port publishing is loopback-only, bounded by `port_byte_budget`/`port_idle_ms`/`max_published_ports`, and all three port tools require `port.publish`. `sandbox_package_install` places verified files under `/workspace/.pkgs/<name>` and returns a suggested `bin` path. `sandbox_exec` accepts `run_as_root: true` only with `shell.root`; the host process is never run as root. `sandbox_network_request` accepts `tunnel: true` only with `network.tunnel`, using `tunnel_allowlist` and a bounded request budget. The guest can also issue bounded HTTPS GET/HEAD requests itself with `bocal-net GET <https-url>`: the guest agent relays them through GSP/IPC to the same host proxy, so the guest still has no network stack and the allowlist never enters the guest.

## Configuration

Pass `--config <path>` to load an operator JSON config. It is opened without following symlinks, bounded to 64 KiB, and cannot be changed through MCP. Common keys: `default_runtime`, `allowed_images`, `image_trust_keys`, `network`, `network_allowlist`, `host_isolation`, `max_sandboxes`, `warm_sandboxes`, `max_concurrent_jobs`, `memory_mib_max`, `ttl_ms_max`, `max_exec_ms`, `max_output_bytes`, `max_file_bytes`, `allow_agent_terminal`, `allow_snapshots`, `allow_packages`, `package_sources`, `package_pins`, `allow_guest_root`, `allow_tunnel`, `tunnel_allowlist`, `tunnel_max_requests`, `allow_repo_apply`, `repo_sources`, `allow_ports`, `max_published_ports`, `port_byte_budget`, `port_idle_ms`. The daemon restarts when this config changes.

Set `host_isolation` to `"required"` to fail closed when hardened worker namespaces and cgroup controls are unavailable. `bocal doctor` and `sandbox_capabilities` report the effective mode. There is no `set_policy` tool: policy belongs to the human operator.

## Optional HTTP transport

```sh
BOCAL_HTTP_TOKEN='a-secret-of-at-least-16-chars' bocal serve --http --port 3000
```

Requires a bearer token of at least 16 characters, a loopback `Host` header, JSON POST bodies and an absent or loopback `Origin` header. The `allowed_origins` config key applies to image sources only. Keep the token out of URLs and logs, and never expose this server on the public Internet.

## Safety notes

- Bocal is single-user and experimental, not a boundary for hostile code.
- Never run the Bocal host process as root. Guest root (`--root`) is a separate, opt-in mode that weakens guest isolation only.
- Never place the HTTP token in a URL or a log.
- Do not assume compatibility with every MCP client; only programmatic SDK tests are documented.
- Destroy sandboxes you created when finished.
- The audit log is on by default and records metadata only (tool, ids, outcome, duration); it contains commands and guest paths only if the operator sets `record_commands: true`.
- Loopback port publishing (`sandbox_port_publish`) needs the operator flag `allow_ports` and the `port.publish` capability; guest ports below 1024 are refused and the mapping dies with the sandbox.
- Third-party images: fetched with `bocal image fetch <name> --from <path>`, verified against the operator's `image_trust_keys`; the manifest signature is the trust anchor and the runtime version pin is the ABI check.
- Forking (`sandbox_fork`, snapshot capability) produces a ready identical child carrying `forked_from`; the optional warm pool (`warm_sandboxes`) hands out pre-booted sandboxes from `sandbox_create`.
- Repository workspaces: the agent names a repository by its configured label (`sandbox_repo_open`); applying changes back to the host needs the operator flag `allow_repo_apply` and the `repo.apply` capability, and is refused when host files moved since open.

## References

- `docs/README.md` — user guide.
- `docs/cli.md` — complete CLI reference.
- `docs/capabilities.md` — profiles, tools, limits, and security.
- `SECURITY.md` — security policy.
