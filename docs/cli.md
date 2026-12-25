# `bocal` CLI reference

## Synopsis

```sh
bocal [global options] <command> [arguments] [options]
```

With no command, `-h` or `--help` prints help for the current command level.
For example, use `bocal --help`, `bocal sandbox --help`, or
`bocal sandbox repo --help`; `bocal help sandbox repo` is equivalent. Help is
printed without starting the daemon. Every command
writes a human-readable result on `stdout` by default (tables, statuses and
decoded contents); `--json` emits a compact machine-readable payload. Errors
and logs go to `stderr`.

The CLI refuses to run as the `root` user.

`bocal version` prints the product version, runtime pin, pinned image, contract
version and release status (readable or `--json`). `bocal update` checks npm for
a newer release: `--check` only reports, `--yes` applies the update (npm global
package, pinned image fetch, then `doctor`). A Bocal installed from a local
checkout refuses both check and update with a `pnpm setup:local` hint. Without
`--yes`, a non-interactive update is refused with `PERMISSION_DENIED`.

## Global options

| Option | Value | Detail |
| --- | --- | --- |
| `--json` | — | Compact JSON output, suited to scripts. |
| `--config <path>` | path | Operator configuration JSON file. |
| `--data-dir <path>` | absolute path | Private data directory; overrides configuration. |
| `--log-level <level>` | `silent`, `error`, `info`, `debug` | `info` by default. `debug` warns that logs may contain operational metadata. |
| `--yes` | — | Confirms destructive actions (`daemon stop`), `bocal update` and guest root execution. |
| `--check` | — | With `update`, reports available updates without installing. |
| `--shell <name>` | `bash`, `sh`, `ash` | PTY shell for `sandbox shell`. `bash` by default. |
| `--wait` | — | With `sandbox exec`, wait for the job result instead of returning only the `job_id`. |
| `--root` | — | With `sandbox exec`, run as guest UID 0; requires `--yes` and the operator opt-in. |
| `--timeout <ms>` | 1 to 60000 | Job execution timeout for `sandbox exec` (`timeout_ms`, 10000 ms by default); with `--wait` it also bounds the polling window. The operator's `max_exec_ms` is the ceiling. |
| `--port <port>` | 1 to 65535 | Local HTTP server port. 3000 by default. |
| `--stdio` | — | Stdio mode for `serve`. |
| `--http` | — | Local HTTP mode for `serve`. |
| `--request-id <uuid>` | UUID | Idempotency key for `sandbox port publish` or `sandbox port close`. |
| `--client <id>` | client ID | Repeatable; selects a client for `setup`. |
| `--component <mcp|skill>` | component | Repeatable; selects setup components. |
| `--scope <user|project>` | scope | Setup destination; `user` by default. |

`--data-dir` must be an absolute path. `serve` requires an explicit mode:
`--stdio` or `--http`.

## Commands

### `bocal setup`

Guides agent-client configuration and Bocal skill installation. Run without
options for interactive client, component, scope, and confirmation prompts:

```sh
bocal setup
```

For non-interactive use, provide client and component choices explicitly:

```sh
bocal setup --client cursor --component mcp --component skill --scope user --yes
```

Repeat `--client` to select multiple clients. Automatic MCP registration is
available for Claude Code, Gemini CLI, VS Code Copilot, and Cursor. Codex and
OpenCode MCP setup displays official manual instructions. The Agent Skill can
be installed for all six clients where its documented skill directory is
available. See [agent-setup.md](agent-setup.md) for what is written, verification,
troubleshooting, and undo instructions.

### `bocal help`

Prints the overview, including global options and common workflows. Add a
command path to see its help, for example:

```sh
bocal --help
bocal image --help
bocal sandbox --help
bocal sandbox exec --help
bocal sandbox repo --help
bocal sandbox repo apply --help
bocal audit --help
```

An unrecognized command or syntax error detected by the CLI parser prints an
error with the nearest useful `bocal ... --help` hint. Global options such as
`--json` and `--config` can
appear before or after the command.

### `bocal doctor`

Checks the local installation and prints a readable report by default. With
`--json` it emits the compact `{ "ready": boolean, "checks": [...] }` payload.
Exit code is `0` if every check is `ok` or `warning`, `1` otherwise.

```sh
bocal doctor
bocal doctor --json
```

`doctor` verifies the runtime, Node.js, available memory (indicative), network
mode, filesystem protections, host isolation, mandatory access control, the
pinned image and the actual boot of a guest. It never downloads or builds an
image.

### `bocal image list`

Lists the images present in the local cache with their status `missing`,
`invalid` or `verified`.

```sh
bocal image list
```

### `bocal image fetch <id>`

Fetches a pinned image from an allowed HTTPS source and verifies it before
caching. Only the image `bocal-unkernel-aarch64-v1` is allowed.

```sh
bocal image fetch bocal-unkernel-aarch64-v1
```

### `bocal image fetch <name> --from <path-or-https-directory>`

Fetches a **signed third-party** image from a local directory containing
`manifest.json` and the rootfs asset. The manifest must carry an Ed25519
signature by a key listed in `image_trust_keys`; the rootfs digest and the
size caps are enforced; a provenance record (signer, manifest digest, source)
is cached alongside. Untrusted or unsigned sources are refused
`PERMISSION_DENIED`. HTTPS sources for third-party images are not accepted
in this release (path only).

```sh
bocal image fetch demo --from /path/to/image-directory
```

### `bocal image verify <id>`

Re-verifies the integrity of an image already in the cache against the pinned
manifest (SHA-256).

```sh
bocal image verify bocal-unkernel-aarch64-v1
```

### `bocal daemon start|status|stop`

Manages the local daemon that owns sandboxes. It listens only on a private Unix
socket under the data directory.

```sh
bocal daemon start
bocal daemon status
bocal daemon stop --yes
```

`daemon stop` requires `--yes`, unless `--json` is given. `daemon start`
records the running version and automatically restarts a daemon left over from
an older build; `daemon status` reports that version.

### `bocal sandbox create`

Creates a sandbox and returns quickly with a `sandbox` object in state
`creating`. Boot continues asynchronously. This command starts the daemon if it
is not active.

```sh
bocal sandbox create
```

### `bocal sandbox list`

Lists the sandboxes owned by the daemon.

```sh
bocal sandbox list
```

### `bocal sandbox status <id>`

Shows the state of a sandbox, its `active_job_id` and any last error. `<id>`
is a UUID.

```sh
bocal sandbox status 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb
```

### `bocal sandbox destroy <id>`

Cancels the running job, stops the worker and destroys the sandbox. Repeatable.

```sh
bocal sandbox destroy 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb
```

### `bocal sandbox exec <id> <command>`

Runs a non-interactive command in the guest, via `/bin/sh -c`, without
interpolation by the host shell. Without `--wait`, the command returns a
`job_id` and a state `queued` or `running`.

```sh
bocal sandbox exec <id> 'printf hello; printf error >&2'
bocal sandbox exec <id> 'echo done' --wait
bocal sandbox exec <id> 'make test' --wait --timeout 60000
bocal sandbox exec <id> 'id -u' --root --yes --wait
```

`--root` runs the command as guest UID 0. It requires the operator flags
`allow_guest_root: true` and `shell.root` in `allowed_capabilities`; the CLI
prints a warning on stderr and host root remains refused.

With `--wait`, the CLI polls `sandbox_job_status` until the job finishes or the
`--timeout` expires, then prints a readable summary (exit code, duration,
termination and decoded stdout/stderr). With `--json`, the full payload includes
`exit_code`, `signal`, `duration_ms`, `stdout_b64`, `stderr_b64`, byte counts and
truncation flags.

Without `--wait`, `--timeout` still sets the job's execution timeout
(`timeout_ms`, 10000 ms by default): a command that runs longer is stopped and
the job ends `timed_out`. Raise it with `--timeout <ms>` when a command needs
more time; the operator's `max_exec_ms` configuration is the upper ceiling and a
request above it is refused with `QUOTA_EXCEEDED`, never reduced.

The working directory is `/workspace`. Shell state (`cd`, `export`) does not
persist between jobs, but files persist in the sandbox. `max_concurrent_jobs`
defaults to 1 and may be raised to 2 by the operator; a request beyond that
bound receives `BUSY` instead of being queued. An open terminal still blocks
all jobs.

### `bocal sandbox shell <id> [--shell bash|sh|ash]`

Opens an interactive shell on the guest PTY. Initial size is 80×24 with
`TERM=xterm-256color`, and the guest user is `bocal` (UID 1000).

```sh
bocal sandbox shell <id>
bocal sandbox shell <id> --shell ash
```

The CLI waits for the sandbox to be `ready` before opening the terminal. Only
one interactive shell may be open per sandbox. While the session is open, jobs
and file writes are refused; file reads and status remain available. Quitting
the shell frees only the PTY: the sandbox stays `ready`.

### `bocal sandbox job <id> status|cancel <job-id>`

Queries or cancels a job. Cancellation is idempotent and bounded.

```sh
bocal sandbox job <id> status <job-id>
bocal sandbox job <id> cancel <job-id>
```

Possible job states are `queued`, `running`, `succeeded`, `failed`,
`cancelled` and `timed_out`. For a long job, polling every 0.5 to 2 seconds is
recommended.

### `bocal sandbox file <id> read|write|list <path> [text]`

Manipulates files in the guest workspace. Paths are absolute and confined to
`/workspace`.

```sh
bocal sandbox file <id> list /workspace
bocal sandbox file <id> read /workspace/result.txt
bocal sandbox file <id> write /workspace/notes.txt 'a text'
```

- `read` returns the whole file encoded in base64 with its size and SHA-256
  digest.
- `write` base64-encodes the text given as argument and creates the file
  atomically. It does not overwrite an existing file through this CLI call.
- `list` returns a page of entries with their type (`file`, `dir`, `other`) and
  a pagination cursor.

Symlinks are refused for file operations. To create a directory, rename or
delete a path, use the MCP tools `sandbox_file_mkdir`, `sandbox_file_rename`
and `sandbox_file_delete`.

### `bocal sandbox package install <id> <name> [version]`

Downloads a pinned APK from the operator's `package_sources`, verifies its
SHA-256 against `package_pins`, and extracts safe regular files into
`/workspace/.pkgs/<name>`. It requires `allow_packages: true` and the
`package.install` capability. The guest keeps UID 1000 and its network stays
disabled.

```sh
bocal sandbox package install <id> htop 3.5.3-r0
```

The result includes the extracted file list and a suggested `bin` path. Use
that absolute path to run the tool through `sandbox exec`.

### `bocal sandbox network request <id> <url> [--tunnel] [--method GET|HEAD]`

Performs a host-side HTTPS request for a sandbox. Without `--tunnel`, the
operator `network_allowlist` applies. With `--tunnel`, the privileged
`network.tunnel` capability, `tunnel_allowlist` and the request budget apply;
a warning is printed on stderr.

```sh
bocal sandbox network request <id> https://example.com/
bocal sandbox network request <id> https://example.com/ --tunnel --method HEAD
```

### `bocal-net` (in the guest)

With `allow_tunnel` and `network.tunnel` enabled, a guest command can issue a
bounded HTTPS request:

```sh
bocal-net GET https://example.com/
bocal-net HEAD https://example.com/ 5000
```

Only `GET` and `HEAD` are accepted, one request may be in flight, and the body
is capped. The request is relayed by the guest agent to the host proxy; the
guest has no network stack and never receives the allowlist.

### `bocal serve --stdio`

Runs the MCP server over stdio through the daemon. This is the mode to
configure in most MCP clients.

```sh
bocal serve --stdio
```

### `bocal serve --http --port <port>`

Runs the local HTTP transport on `127.0.0.1`. This mode requires
`BOCAL_HTTP_TOKEN` (at least 16 characters), a loopback `Host` header, JSON POST
bodies and an absent or loopback `Origin` header. The `allowed_origins` config
key applies to image sources only; non-loopback browser origins are not
accepted.

```sh
BOCAL_HTTP_TOKEN='a-secret-of-at-least-16-characters' bocal serve --http --port 3000
```

Never put this token in a URL or a log, and never expose this server on the
public Internet.

### `bocal audit list [--tool <tool>]`

Reads the hash-chained audit log without a running daemon. Metadata only
unless the operator set `audit.record_commands`. `--tool` filters by tool
name; the 1000 newest records print, older ones are counted as truncated.

```sh
bocal audit list
bocal audit list --tool sandbox_exec
bocal audit list --json
```

### `bocal audit verify`

Walks the chain over `audit.jsonl` and `audit.jsonl.1` and reports the first
gap. Exit `0` when the chain is intact, `1` with the gap details otherwise.

```sh
bocal audit verify
```

### `bocal audit export <path>`

Copies every record as JSONL to an absolute target path. Refuses to overwrite
(`FILE_EXISTS`). The target is never opened through a symlink.

```sh
bocal audit export /tmp/audit-export.jsonl
```

### `bocal sandbox port publish <id> <guest-port>`

Publishes a guest loopback listener on a host `127.0.0.1` port. Needs
`allow_ports` + `port.publish`; guest ports below 1024 are refused.
`sandbox port list <id>` and `sandbox port close <id> <relay-id>` manage
the mappings.

```sh
bocal sandbox port publish 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb 3000
```

### `bocal sandbox fork <id>`

Forks the sandbox into a ready child with an identical workspace. The child
carries `forked_from` and inherits any open repository index. Requires the
snapshot capability. `BUSY` while the parent runs a job.

```sh
bocal sandbox fork 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb
```

### `bocal sandbox repo open <id> <source>`

Streams the operator-configured repository named `source` (see
`repo_sources`) into the **empty** workspace of the sandbox `id` and records
the open-time index. The ignore subset always drops `.git`, `node_modules`,
`target`, `.venv`, `.cache` and `.bocal-control`; files larger than the
per-file limit are skipped and reported. Non-empty workspace or re-open:
`CONFLICT`.

```sh
bocal sandbox repo open 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb demo
```

### `bocal sandbox repo diff <id>`

Compares the current workspace against the open-time index and prints
modified, added and deleted paths (with bounded unified diffs for text
files). Read-only.

```sh
bocal sandbox repo diff 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb
```

### `bocal sandbox repo apply <id>`

Writes the workspace diff back to the host repository. Requires the
`allow_repo_apply` flag and the `repo.apply` capability; refuses with
`CONFLICT` when a host file changed since open and never touches
ignore-matched paths.

```sh
bocal sandbox repo apply 6bf622f0-a9c1-4b38-81b0-9b5c124a43cb
```

## Error codes

Tool errors are returned with `isError: true` on the MCP side. Stable codes are
`INVALID_ARGUMENT`, `NOT_FOUND`, `PERMISSION_DENIED`, `UNSUPPORTED_CAPABILITY`,
`QUOTA_EXCEEDED`, `NOT_READY`, `BUSY`, `CONFLICT`, `FILE_NOT_FOUND`,
`FILE_EXISTS`, `PATH_DENIED`, `OUTPUT_TOO_LARGE`, `TIMEOUT`,
`RUNTIME_UNAVAILABLE`, `RUNTIME_LOST` and `INTERNAL`.

A non-zero shell exit code is a normal execution result, not an MCP error. On
command failure, the CLI writes an object
`{ "event": "cli.error", "code": "COMMAND_FAILED", "detail": ... }` to
`stderr` and returns `1`.
