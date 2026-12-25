# Changelog

All notable changes to Bocal are recorded here. The format follows Keep a
Changelog conventions. **A public release is available**; see
[CONTRIBUTING.md](CONTRIBUTING.md) for the publication procedure.

## [Unreleased]

## [0.3.6] — 2026-12-25

### Fixed

- Repository open now creates parent directories in the guest before streaming
  files, so repositories with subdirectories open correctly (previously failed
  with `FILE_NOT_FOUND` on any nested path). The creations are batched into as
  few guest jobs as possible.
- Repository apply skips ignore-matched paths and applies the remaining changes
  instead of refusing the whole diff when one path matches the ignore rules.
- Repository apply now creates missing host parent directories (without
  following symlinks) when the guest adds a file in a new subdirectory, which
  previously failed with `ENOENT`.
- File mutation commands validate guest paths with the full protocol rules
  (no `..`, `.`, empty segments, backslashes) before shell interpolation, and
  refuse them by promise rejection rather than a synchronous throw.
- Snapshot eviction is a true LRU: a restored snapshot is marked recently used
  and survives eviction ahead of older untouched entries.
- The warm pool destroys a claimed sandbox that never became ready instead of
  leaking it until the TTL sweep.

### Changed

- The mock runtime gains an opt-in `strictParents` mode simulating the real
  guest agent's directory semantics (writes require existing parents), which
  makes the repository streaming regression testable.
- Added fuzz/robustness suites for the APK/tar extractor, the GSP/0.2 frame
  decoder and the gitignore-subset matcher.
- Documentation clarifies that `sandbox exec --timeout` sets the job execution
  timeout even without `--wait` (10000 ms by default, `max_exec_ms` ceiling),
  that repository apply skips ignored paths while applying the rest, and that
  the bounded worker stderr tail (which may hold guest data) is never returned
  over MCP or written to the audit log.

## [0.3.5] — 2026-12-06

### Fixed

- Keep the seccomp filter reachable inside the masked-home worker sandbox so supported Linux hosts
  can activate hardened host isolation.
- Preserve `PATH_DENIED` through the local-control socket and handle daemon shutdown signals during
  startup.
- Check repository ownership before using an open repository index.
- Describe package-install isolation effects only when installation is allowed.

### Changed

- Remove stale lint findings and unused test helpers.

## [0.3.4] — 2026-12-06

### Added

- Add `bocal setup` to configure supported agent clients with Bocal MCP and skill components.
- Package the Bocal agent skill and document setup for multi-agent workflows.

### Changed

- Improve CLI help and MCP setup guidance.
- Require an explicit scope for scripted setup.

## [0.3.3] — 2026-12-05

### Fixed

- Send the required `Accept` header when the MCP HTTP handler is invoked.
- Keep temporary files from the standard test commands inside the workspace.

### Changed

- Remove the retired browser-worker package and its CLI, MCP, protocol, and documentation integrations.

## [0.3.2] — 2026-12-05

### Added

- `bocal sandbox port publish` and `port close` accept `--request-id` so callers can safely retry mutations.

### Fixed

- Bound local-control frames, HTTP request bodies, and guest port data buffered during relay publication; overflow is rejected.
- Clean up owned services when HTTP binding fails and propagate HTTP and daemon shutdown failures to callers.
- Finish terminal-open requests reliably when browser-worker destruction races a pending open, including rejected opens.

### Changed

- Clarified CLI help and documentation for supported hosts, local transport limits, and port mutation retries.

## [0.3.1] — 2026-12-05

### Added

- Persistent guest PTY support in the private `@bocal/browser-worker` package. That package is not included in the npm tarball.

### Fixed

- `sandbox_port_publish` and `sandbox_port_close` now honor `request_id`: retries with the same input replay the result, while reusing the key with different input returns `CONFLICT`.

### Changed

- Removed references to the retired browser demo.
- Clarified the supported hosts and local HTTP restrictions: bearer-token authentication, loopback `Host`, and a same-port localhost `Origin`. `allowed_origins` does not authorize remote HTTP origins.

## [0.3.0] — 2026-12-04

### Added

- A hash-chained, single-writer audit log: every mutating MCP tool call appends one JSONL record (tool, identifiers, effective isolation mode, outcome, error code, duration, byte counts) to `audit.jsonl` under the data directory, rotated once to `audit.jsonl.1`. `audit.record_commands: true` additionally records command strings and guest paths; URLs are never recorded.
- `bocal audit list [--tool <tool>]`, `bocal audit verify` and `bocal audit export <path>`, available without a running daemon; `verify` reports the first gap of an edited chain and exits 1.
- The `audit` operator config block (`enabled`, `record_commands`, `max_bytes`) and the `audit_writable` doctor check; audit write failures never change a tool outcome and surface as `audit.write_failed` log events.
- Loopback port publishing: `sandbox_port_publish/list/close`, a fifth privileged mode (`allow_ports` + `port.publish`), a bounded GSP byte relay, loopback-only host sockets and a doctor report entry.
- Introduced a browser try-it demo backed by the pinned image over GSP/0.2; the demo has since been retired.
- macOS arm64 host support, verified by a CI job running the portable unit
  suite: platform gate (Windows refused before any side effect), the
  104-byte darwin socket-path limit, `pnpm setup:local` on darwin fetching
  the official release image (the builder stays Linux-x64-only), and the
  npm package matrix widened to `linux/darwin` × `x64/arm64`. Host
  isolation on macOS is degraded by design: `required` fails closed.
- Signed third-party images: a v1 manifest format with an Ed25519 signature over the canonical manifest, verified against operator `image_trust_keys` at fetch time and re-verified in the worker at boot; `allowed_images` accepts third-party names with optional `name@sha256` pins; advisory limits hints are recorded and never applied; the official image keeps its compiled-in trust root.
- `sandbox_fork`: one atomic call forks a sandbox into a ready child with an identical workspace, carrying `forked_from` and inheriting any open repository index; `BUSY` while the parent runs a job, the child destroyed if the restore fails.
- An optional warm pool (`warm_sandboxes`, 0–2): the daemon pre-boots sandboxes and `sandbox_create` hands them out ready, with the TTL re-armed at handout and background refill. `max_sandboxes` default is now 2 with a ceiling of 8.
- Repository workspaces: `sandbox_repo_open`, `sandbox_repo_diff` and `sandbox_repo_apply` stream an operator-named repository into an empty workspace (ignore-subset filtered, bounded by `repo_max_files`/`repo_max_bytes`), diff the workspace against the open-time index and write the reviewed diff back to the host. Apply-back is the fourth privileged mode (`allow_repo_apply` + `repo.apply`), refuses on host changes since open (`CONFLICT`), and no tool input or output ever carries a host path.

## [0.2.2] — 2026-12-02

### Added

- Three independent, disabled-by-default privileged modes: `allow_packages`, `allow_guest_root` and `allow_tunnel`. Each needs both the operator flag and the matching capability (`package.install`, `shell.root`, `network.tunnel`).
- `sandbox_package_install` and `bocal sandbox package install <id> <name> [version]` install pinned, verified packages into `/workspace/.pkgs` without guest root or guest network.
- `sandbox_exec` accepts `run_as_root: true` and the CLI accepts `sandbox exec --root --yes`; the command runs as guest UID 0 with the host process still non-root and all job limits intact.
- `sandbox_network_request` accepts `tunnel: true`, using a dedicated HTTPS allowlist and a bounded request budget through the host proxy; the guest remains networkless.
- Guest commands can issue bounded HTTPS GET/HEAD requests with `bocal-net`, relayed through GSP/IPC to the same host proxy; the allowlist stays host-side.
- CLI `sandbox network request <id> <url> [--tunnel] [--method GET|HEAD]` and clearer help for all privileged modes.
- Privileged capabilities are gated in the MCP tool backend as well as in core, the daemon restarts when the operator config changes, and `bocal doctor` reports each mode as a warning when enabled.
- Re-pinned guest image with optional guest root support; manifest, trust roots, locks, SBOM and notices updated together.

### Fixed

- DNS pinning in host proxies now returns an address array when Node passes `all: true`, restoring HTTPS egress on current Node versions.
- `bocal daemon start` now reports the freshly written version and config fingerprint instead of the pre-restart status.
- `bocal daemon start` records the daemon version and restarts automatically when an older daemon is still listening, with the version shown by `bocal daemon status`.

## [0.1.8] — 2026-12-01

### Fixed

- Guest boot on hosts where `/tmp` is quota-limited: Bocal now creates a private worker scratch directory under its data directory and propagates a validated `TMPDIR` to the worker, including during the host-isolation probe.

## [0.1.7] — 2026-12-01

### Fixed

- `bocal image fetch` now replaces an invalid cached image instead of blocking an upgrade, so `bocal update --yes` works for installations that still hold the previous image.

## [0.1.6] — 2026-12-01

### Fixed

- `bocal update --check` no longer reports a global npm install as a local checkout when the binary is reached through a shell shim such as mise.

## [0.1.5] — 2026-12-01

### Added

- `bocal version` reports product, runtime pin, image, contract version and release status.
- `bocal update` checks npm for a newer release; `--check` reports only and `--yes` applies the npm, image and doctor steps. Local-checkout installs refuse self-update.
- Atomic `fs.append` with guest-side staging and a final-file digest.

### Changed

- Capabilities, image identity, versions, reserved environment names and release status now come from single constants in `@bocal/protocol`.
- `clone3` returns `ENOSYS` so glibc keeps using `clone` for threads while namespace creation stays blocked.
- The guest image was rebuilt and re-pinned together with its trust roots, SBOM, locks and release artifacts.

### Fixed

- Jobs are all notified on runtime stop; cancellation wins over a normal result; retryable errors are no longer cached.
- PTY output is split into bounded IPC chunks and stale reads no longer poison the worker.
- Operator configuration now reaches the daemon; stdio/HTTP shutdown and terminal disconnection are reliable.
- CI enforces package boundaries, schema drift and release-status coherence.

## [0.1.4] — 2026-12-01

### Fixed

- CLI results now show readable statuses, tables, and decoded file or job
  contents by default. `--json` retains the compact machine-readable payload.

## [0.1.3] — 2026-12-01

### Changed

- CLI command results use consistent JSON formatting: indented by default and
  compact with `--json`. Error diagnostics and debug notices use the same
  formatting on stderr.

## [0.1.2] — 2026-11-30

### Added

- User documentation: `docs/README.md` (guide), `docs/cli.md` (command
  reference), `docs/capabilities.md` (profiles, MCP tools, limits).
- `SKILL.md` allowing an agent to install and use Bocal.
- Operator flags `allow_snapshots` and `allow_browser_workers` are now
  configurable booleans, disabled by default.
- Effective `UNSUPPORTED_CAPABILITY` refusal of snapshot tools when
  `allow_snapshots` is disabled; the `snapshot` capability is advertised in
  `sandbox_capabilities` only when the flag is enabled.
- CI runs the real `test:unkernel:smoke`, `test:runtime-unkernel:real` and
  `test:terminal:unkernel:real` checks.

### Removed

- The `docs/adr/` directory and its references.
- The historical acceptance harness `packages/mcp/test/phase4.real.mjs`,
  replaced by `local-daemon.real.mjs`.

### Fixed

- Global npm installs now bundle every runtime dependency instead of leaving
  empty package directories, and the CLI entry point resolves the global bin
  symlink before deciding whether to run.
- The npm tarball name in `CONTRIBUTING.md` (from `bocal-0.1.0.tgz` to the versioned tarball; currently `bocal-0.2.2.tgz`).
- False positives `noTemplateCurlyInString` on Alpine shell literals in the
  license scripts.

## [0.1.1] — 2026-11-30

### Fixed

- Published package could not boot a guest: the runtime resolved its trusted
  image manifest from a source-tree path that does not exist in the published
  layout. The CLI now passes its bundled trust root, and host isolation loads
  the worker from the read-only package mount.
- Host isolation now masks the operator's home directory even when the npm
  package is installed outside it.

## [0.1.0] — 2026-11-30

### Added

- v0.2 profiles: workspace snapshots, allowlisted HTTPS egress, preview
  browser worker package, MCP contract `0.2.0` and publication gates.
- Advanced file operations (`mkdir`, `delete`, `rename`, `append`) and an
  authenticated loopback HTTP transport with `Host`/`Origin` validation.
- Agent terminal and bounded concurrency.

### Fixed

- seccomp checks gated on host capabilities.

### Changed

- Real MCP test inventories aligned with terminal tools.
- Hardened host isolation of workers (namespaces, cgroups, subordinate
  identity).

## [Initial] — 2026-11-29

- Initial implementation of the Unkernel AArch64 runtime, local daemon,
  stdio MCP server and CLI.
