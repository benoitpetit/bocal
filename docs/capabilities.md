# Capabilities and MCP tools

This page describes what Bocal can do, what the MCP server exposes and what the
operator authorizes. For CLI syntax, see [cli.md](cli.md).

## Capability profiles

| Profile | State | Content |
| --- | --- | --- |
| **Core Shell 0.1** | current implementation target | Identifiable Linux environment, lifecycle, non-interactive commands, bounded cancellation, files, state, limits and verified absence of guest network. Formal conformance to the profile is not claimed. |
| **Snapshots 0.1** | implemented, workspace only | Consistent save and restore of `/workspace` only, without VM state or kernel memory. |
| **Interactive 0.1** | local extension implemented | Operator PTY on the pinned runtime, on a channel separate from RPC. An agent-controlled PTY depends on `allow_agent_terminal`, disabled by default. |
| **Network 0.1** | implemented, host proxy | Optional egress HTTPS through a host proxy with an allowlist, DNS/IP protections against SSRF, forbidden redirects and bounded responses. The guest remains networkless. |
| **Packages 0.1** | local extension, opt-in | Pinned APK installation into `/workspace/.pkgs` by the host, with digest verification and safe extraction. Requires `allow_packages` and `package.install`. |
| **Guest root 0.1** | local extension, opt-in | A single command may run as guest UID 0. The host process is never root and the job keeps its cgroup and output limits. Requires `allow_guest_root` and `shell.root`. |
| **Tunnel 0.1** | local extension, opt-in | Bounded HTTPS requests through a dedicated host proxy with its own origin allowlist and request budget, either from MCP or from a guest command via `bocal-net`. Requires `allow_tunnel` and `network.tunnel`; the guest stays networkless. |
| **WASI execution** | future | Separate profile, without pretending to provide a full Linux kernel. |

An agent can only request capabilities authorized by the operator. There is no
tool to modify that policy.

## Runtime and image

The reference runtime is `unkernel`. The pinned image is
`bocal-unkernel-aarch64-v1` (Alpine Linux AArch64). The manifest, the rootfs
image and the CLI trust root are compared by SHA-256 before every boot. No
arbitrary image or URL provided by an agent is accepted.

The server contains no model and runs no agent loop. Each sandbox runs in a
separate Node worker process, isolated by strict IPC but not by host identity.

## MCP tools

The contract is versioned `0.2.0`. The 31 tools are announced by `tools/list`
with their `inputSchema` and `outputSchema`. A success returns an object in
`structuredContent` and a compact JSON version in `content`. Annotations
(`readOnlyHint`, `destructiveHint`, etc.) are indicative and do not replace
authorization. Each tool's `description` summarizes its purpose and important
policy gates; the published schemas are authoritative for accepted fields,
defaults, and bounds. The `sandbox_capabilities` MCP tool reports the effective
operator-enabled runtime features.

Resource identifiers are server-generated UUIDs; `request_id` is a caller-
generated UUID. Parameters are required unless marked optional. `request_id`
supports idempotent retries on `sandbox_create`, `sandbox_destroy`,
`sandbox_exec`, `sandbox_job_cancel`, `sandbox_file_write`,
`sandbox_package_install`, `sandbox_repo_open`, `sandbox_fork`,
`sandbox_repo_apply`, `sandbox_port_publish` and `sandbox_port_close`. The same
key with the same input replays the logical result; the same key with different
input returns `CONFLICT`. Retryable refusals (`BUSY`, `NOT_READY`,
`QUOTA_EXCEEDED`) are never cached, so a retry with the same key can succeed.
Keys are kept for at most 60 minutes.

### Lifecycle and information

| Tool | Input | Result |
| --- | --- | --- |
| `sandbox_capabilities` | `{}` | `{spec_version, runtimes, default_runtime, host_isolation?}`: effective runtimes, images, capabilities, limits and isolation. |
| `sandbox_create` | `runtime?`, `image?`, `memory_mib?`, `ttl_ms?`, `request_id?` | `{sandbox}` in state `creating`. Asynchronous boot. Defaults: `unkernel`, pinned image, 128 MiB, 900000 ms. |
| `sandbox_list` | `cursor?`, `limit?` (1-50, default 20) | `{sandboxes, next_cursor}`. |
| `sandbox_status` | `sandbox_id` | `{sandbox, active_job_id, last_error}`. |
| `sandbox_destroy` | `sandbox_id`, `request_id?` | `{sandbox_id, state}` with `stopping` or `destroyed`. Cancels the active job; repeatable. |

Sandbox states are `creating`, `ready`, `stopping`, `destroyed` and `failed`.
`ready` requires the GSP/0.2 handshake and a guest identity matching the
verified manifest.

### Commands and jobs

| Tool | Input | Result |
| --- | --- | --- |
| `sandbox_exec` | `sandbox_id`, `command`, `cwd?`, `env?`, `timeout_ms?`, `run_as_root?`, `request_id?` | `{job_id, state}` with `queued` or `running`. |
| `sandbox_job_status` | `sandbox_id`, `job_id` | `{job_id, state, result, error}`. Recommended polling: 0.5 to 2 s. |
| `sandbox_job_cancel` | `sandbox_id`, `job_id`, `request_id?` | `{job_id, state, cancel_requested}`. Idempotent and bounded. |

`command` is executed with `/bin/sh -c` **in the guest only**, without
interpolation by the host shell, with stdin closed and no TTY. It is limited to
16 KiB UTF-8. `cwd` defaults to `/workspace` and must stay under that root.
`env` accepts at most 32 variables, with names `[A-Za-z_][A-Za-z0-9_]{0,63}`
and a total of 16 KiB; it does not inherit server secrets. A `timeout_ms`
above `limits.max_exec_ms` is refused with `QUOTA_EXCEEDED`, never reduced.

A job result contains `exit_code`, `signal`, `duration_ms`, `stdout_b64`,
`stderr_b64`, `stdout_bytes`, `stderr_bytes`, truncation flags and the
termination mode. stdout and stderr are drained simultaneously; only the first
bytes are kept, the rest are counted. Encoding is canonical base64 RFC 4648
with padding.

Job states are `queued`, `running`, `succeeded`, `failed`, `cancelled` and
`timed_out`. At most `max_concurrent_jobs` jobs per sandbox (1 by default, 2 at
most): a new request beyond the bound receives `BUSY` instead of an unlimited
queue. File writes and mutating file operations are refused
while a job is active.

### Files

| Tool | Input | Result |
| --- | --- | --- |
| `sandbox_file_read` | `sandbox_id`, `path` | `{path, data_b64, size_bytes, sha256}`. Whole regular file. |
| `sandbox_file_write` | `sandbox_id`, `path`, `data_b64`, `overwrite?`, `request_id?` | `{path, size_bytes, sha256}`. Atomic creation; `overwrite` defaults to `false`. |
| `sandbox_file_list` | `sandbox_id`, `path?`, `cursor?`, `limit?` (1-100, default 20) | `{entries, next_cursor}` with `name`, `type` (`file`, `dir`, `other`) and `size_bytes`. |
| `sandbox_file_mkdir` | `sandbox_id`, `path` | `{exit_code}`. Equivalent of `mkdir -p` in the guest. |
| `sandbox_file_delete` | `sandbox_id`, `path`, `recursive?` | `{exit_code}`. Equivalent of `rm -f` or `rm -rf`. |
| `sandbox_file_rename` | `sandbox_id`, `path`, `new_path` | `{exit_code}`. Equivalent of `mv`. |
| `sandbox_file_append` | `sandbox_id`, `path`, `data_b64` | `{exit_code}`. Appends decoded bytes to a file. |

Paths are at most 1024 UTF-8 bytes, absolute and canonical, confined to
`/workspace`. Empty components, `..`, NUL characters and Windows paths are
refused. Symlinks are refused; hardlinks are forbidden for writes and external
reads. Devices, sockets and FIFOs are not followed. Pagination is sorted by
UTF-8 bytes, with an opaque cursor tied to the principal, the sandbox, the path
and the generation; modifying the directory returns `CONFLICT`.

### Interactive terminal

| Tool | Input | Result |
| --- | --- | --- |
| `sandbox_terminal_open` | `sandbox_id`, `shell?` (`bash`, `sh`, `ash`) | `{terminal_id, shell, cols, rows}`. Requires `allow_agent_terminal: true`. |
| `sandbox_terminal_write` | `terminal_id`, `data_b64` (<= 4 KiB) | `{}`. |
| `sandbox_terminal_read` | `terminal_id` | `{data_b64, ended}` with an `exit`, `signal`, `closed` or `lost` event. |
| `sandbox_terminal_resize` | `terminal_id`, `cols`, `rows` (1-1000) | `{}`. |
| `sandbox_terminal_close` | `terminal_id` | `{}`. Releases the lease. |

Agent PTY access is an operator option, disabled by default. The local
operator shell of the CLI remains available independently of this option.
Console data is untrusted data.

### Snapshots and network

| Tool | Input | Result |
| --- | --- | --- |
| `sandbox_snapshot_create` | `sandbox_id` | `{snapshot_id, file_count, total_bytes, sha256}`. |
| `sandbox_snapshot_restore` | `snapshot_id`, `sandbox_id` | `{file_count, total_bytes}`. |
| `sandbox_network_request` | `sandbox_id`, `url`, `method?` (`GET`, `HEAD`), `timeout_ms?` (<= 30000), `tunnel?` | `{status, content_type, body_b64}` (<= 1 MiB). |
| `sandbox_package_install` | `sandbox_id`, `name`, `version?`, `request_id?` | `{sandbox_id, name, version, files, bin?}`. |

The five privileged operations are refused with `UNSUPPORTED_CAPABILITY` unless
both the operator flag and the capability are present. `sandbox_exec` accepts
`run_as_root: true` only with `shell.root`; `sandbox_package_install` requires
`package.install`; `tunnel: true` requires `network.tunnel`;
`sandbox_repo_apply` requires `repo.apply`; and the three port tools require
`port.publish`.

Snapshots cover only `/workspace`: no VM state, no kernel memory, no portability
across engines, versions or images. `allow_snapshots` is disabled by default;
the tools return `UNSUPPORTED_CAPABILITY` until the operator enables it, and the
`snapshot` capability does not appear in `sandbox_capabilities`.

The guest network remains disabled. `sandbox_network_request` is a **host**
proxy: only HTTPS origins from `network_allowlist` are accepted, without
credentials, without redirects, after DNS/IP checks that reject private,
loopback, link-local and multicast addresses. This capability requires
`network: "allowlist"`.

The optional tunnel uses a second, dedicated proxy instance with
`tunnel_allowlist` and `tunnel_max_requests` (default 60). It applies the same
HTTPS-only, no-redirect and DNS/IP checks, and the guest still has no network
stack. Inside the guest, `bocal-net GET|HEAD <https-url> [timeout_ms]` sends
one request at a time through the guest agent (GSP event `net.request`, IPC
relay, `net.respond`) and writes the response body to stdout. Package installation is performed by the host: it verifies the pinned
SHA-256, extracts safe regular files into `/workspace/.pkgs/<name>` and never
touches guest system directories or runs a setuid binary.

## Limits

Effective values are returned by `sandbox_capabilities` and by the sandbox. A
request exceeding policy is refused with `QUOTA_EXCEEDED`.

| Limit | Default | Cap |
| --- | --- | --- |
| Concurrent sandboxes | 1 | 2 |
| Concurrent jobs | 1 | 2 |
| Guest RAM | 128 MiB (target) | 256 MiB |
| Sandbox TTL | 15 min | 60 min |
| Guest boot | 90 s | 180 s |
| Command | 10 s | 60 s |
| stdout / stderr | 64 KiB each | 256 KiB each |
| Transferred file | 1 MiB | 4 MiB |
| Workspace | 32 MiB | 64 MiB |
| Guest processes | 32 | 64 |
| Retained jobs | 64 per sandbox | 128 per sandbox |
| Local MCP request | 2 MiB | 8 MiB |

The right-hand column is the protocol/schema ceiling, not a configurable value
in this release. The effective values are the left-hand column: workspace
32 MiB, guest processes 32, local MCP body 2 MiB and guest boot 90 s are fixed.
These are targets, not benchmarks. A capability whose limit cannot be
guaranteed is refused or explicitly marked non-conforming to its profile.

## Audit log

The daemon appends one hash-chained JSONL record per mutating tool call to
`audit.jsonl` under the data directory: tool, identifiers, effective
isolation mode, outcome and error code, duration, and byte counts. Commands
and guest paths are recorded only when the operator sets
`audit.record_commands`; URLs are never recorded. The chain detects an
edited record (`bocal audit verify` reports the first gap) but is not a
signature: see SECURITY.md for the exact guarantee. Audit write failures
never change a tool outcome; they surface through the `audit.write_failed`
log event, `bocal audit verify` and the `audit_writable` doctor check.
Read `bocal audit list` (optionally `--tool <tool>`), verify the chain and
export JSONL with `bocal audit export <path>`; none of these require a
running daemon.

## Loopback port publishing

`sandbox_port_publish` makes a guest process listening on
`127.0.0.1:<guestPort>` reachable at a host loopback port through the GSP
relay. It is a fifth privileged mode: operator flag `allow_ports` **and**
capability `port.publish`. Bounds: guest port ≥ 1024, `max_published_ports`
default 1 (cap 4), `port_byte_budget` default 1 MiB, `port_idle_ms` default
30 s. The mapping dies with the sandbox and is audited.

| Tool | Input | Result |
| --- | --- | --- |
| `sandbox_port_publish` | `sandbox_id`, `guest_port`, `request_id?` | `{sandbox_id, relay_id, guest_port, host_port}`. |
| `sandbox_port_list` | `sandbox_id` | `{sandbox_id, ports}` with relay IDs, ports and byte counts. |
| `sandbox_port_close` | `sandbox_id`, `relay_id`, `request_id?` | `{sandbox_id, relay_id, closed}`. |

## Signed third-party images

Operators can install guest images from a local directory, signed with Ed25519 by a configured trust
key (`image_trust_keys`): `bocal image fetch <name> --from <local-path>`
verifies the manifest signature, the rootfs digest and the size caps, then
caches the image with a provenance record. `allowed_images` accepts third-party
names, optionally pinned as `name@sha256`. The manifest's `runtime_version`
is pinned to the compiled unkernel runtime — that pin is the guest-agent ABI
check — and limits hints in a manifest are advisory metadata only: they are
recorded in the provenance and never applied. The official image keeps its
compiled-in trust root; trust keys never leave the operator config, and no
MCP tool can add one.

## Fork and warm sandboxes

`sandbox_fork` copies a sandbox in one atomic call: the child carries
`forked_from`, boots, inherits any open repository index and ends `ready`
with an identical workspace. It requires the snapshot capability
(`allow_snapshots`), refuses with `BUSY` while the parent runs a job, and
destroys the child if the restore fails. The documented loop: open a repo,
try a fix, fork two candidates, diff each, apply the winner.

The optional warm pool (`warm_sandboxes`, 0–2, default 0) pre-boots
sandboxes at daemon start and hands them out from `sandbox_create` (only
for creates without `request_id`); the handed-out sandbox is `ready` and
its TTL starts at handout. Warm sandboxes count against `max_sandboxes`
(default 2, ceiling 8).

## Repository workspaces

Three tools implement the coding-agent loop with no host path ever exposed to
the agent: `sandbox_repo_open` streams an **operator-configured** repository
(config key `repo_sources: [{ name, path }]`, resolved by label only) into an
empty sandbox workspace; `sandbox_repo_diff` compares the workspace against
the open-time index; `sandbox_repo_apply` writes the diff back to the host
and requires **both** the operator flag `allow_repo_apply` and the
`repo.apply` capability — the fourth privileged mode.

| Config key | Default | Role |
| --- | --- | --- |
| `repo_sources` | `[]` | up to 8 named host repositories the agent may open |
| `repo_max_files` | `4000` (cap 8192) | streamed file budget |
| `repo_max_bytes` | `33554432` (cap 67108864) | streamed byte budget |
| `repo_diff_max_bytes` | `262144` (cap 1048576) | diff text budget |
| `repo_apply_max_bytes` | `8388608` (cap 33554432) | apply-back byte budget |

Ignore rules are a gitignore subset (no negation) and always drop `.git`,
`node_modules`, `target`, `.venv`, `.cache` and `.bocal-control`;
ignore-matched paths never reach the host on apply: they are skipped and the
remaining changes are applied (an ignored path never aborts the whole apply).
Open refuses a non-empty workspace and a re-open (`CONFLICT`), and streams
files into their parent directories (created in the guest as needed). Apply
recomputes the diff, refuses when any modified or deleted host file changed
since open (`CONFLICT`), refuses symlink targets and honors `request_id`
idempotence. A workspace mutation is audited; `sandbox_repo_diff` is read-only
and not audited.

## Security and isolation

Bocal is experimental and single-user. It is not designed as a boundary for
hostile workloads or multi-tenant use.

- `host_isolation` may be `best-effort` (default), `required` or `disabled`.
  With `required`, startup fails if hardened worker namespaces and cgroup
  controls are unavailable.
- Platform matrix: on Linux x86_64, namespaces, cgroup quotas and the seccomp
  denylist are active (when systemd confirms the scope). On macOS arm64, none
  of those exist: the supervisor warns, isolation is `unavailable`/`best-effort`
  (doctor reports a warning), and `required` fails closed.
- `bocal doctor` and `sandbox_capabilities` report the effective mode, without
  certifying absolute security.
- Mandatory access control (AppArmor or SELinux) is reported indicatively by
  `doctor`.
- Private directories are mode `0700` and files `0600`. There is no telemetry by
  default.
- Structured logs on `stderr` contain IDs, durations, error codes, actions and
  counters; no commands, file contents or environment by default.
- The local HTTP transport listens only on `127.0.0.1`, requires a bearer
  token and validates `Host`. `Origin` must be absent or match the same-port
  loopback origin (`127.0.0.1` or `localhost`); `allowed_origins` does not
  authorize remote HTTP origins. Do not expose it to the Internet.

See [SECURITY.md](../SECURITY.md) for the full policy.

## Errors

A tool error uses `isError: true` with an envelope
`{error: {code, message, retryable, details?}}`. Details are bounded and contain
no stack trace or host path.

Stable codes: `INVALID_ARGUMENT`, `NOT_FOUND` (including a resource owned by
another principal), `PERMISSION_DENIED`, `UNSUPPORTED_CAPABILITY`,
`QUOTA_EXCEEDED`, `NOT_READY`, `BUSY`, `CONFLICT`, `FILE_NOT_FOUND`,
`FILE_EXISTS`, `PATH_DENIED`, `OUTPUT_TOO_LARGE`, `TIMEOUT`,
`RUNTIME_UNAVAILABLE`, `RUNTIME_LOST`, `INTERNAL`.

`NOT_READY` and `BUSY` may be retryable. `QUOTA_EXCEEDED` is retryable when a
slot or memory reservation is temporarily exhausted, and terminal otherwise;
`PERMISSION_DENIED`, `UNSUPPORTED_CAPABILITY`, `FILE_*`, `PATH_DENIED` and
`CONFLICT` are not retryable. Retryable refusals leave no cached idempotence
result, so a retry with the same `request_id` can succeed. A non-idempotent
mutation with an uncertain outcome must not be retried automatically. For asynchronous boot or execution errors, consult the
sandbox's `last_error` or the job's `error`. IDs are not access secrets:
authorization is checked on every call.
