# Security policy

## Project status

Bocal is an experimental local, single-user prototype. It is not a hosted or
multi-tenant service and does not claim conformance to Core Shell. A Linux
guest runs as an AArch64 Alpine userland on the Unkernel Linux WebAssembly
runtime in a child Node.js process. Security tests demonstrate behavior for
the tested image and host; they do not prove that hostile guest code cannot
escape the runtime.

The guest has no network stack and receives no host filesystem mount. The
worker still runs as the Bocal server's host user, with that user's filesystem
and network permissions. There is no separate host UID, filesystem or network
namespace, or seccomp filter. An escape from the worker can use permissions
available to the server account. Use a low-privilege host account for
untrusted workloads.

Linux per-worker systemd resource limits are applied only when a real manager
probe succeeds. The active profile is `MemoryMax=1024M`, `MemorySwapMax=0`,
`CPUQuota=100%`, and `TasksMax=128`; auto mode warns and continues without
those host quotas if the manager is unavailable. A separate local systemd
test observed those controls. The MCP benchmark process did not receive them;
its report marks host quotas unavailable. These cgroups are resource controls,
not a host security boundary.

## Supported versions

There is not yet a public Bocal release. The first image release must match
the pinned manifest and include its corresponding-source materials. The
current runtime version is pinned in
[`packages/runtime-unkernel/package.json`](packages/runtime-unkernel/package.json)
and the image manifest. Other host architectures and operating systems are not
verified.

## Reporting a vulnerability

GitHub private vulnerability reporting is the intended channel. It must be
enabled on the public GitHub repository before a public release. No alternate
security email has been designated. Please do not put sensitive vulnerability
details in a public issue.

## Current limits

- Bocal is not hardened for multi-tenant or hostile-code workloads.
- Resource quotas are host-dependent. They are reported as active only after
  systemd confirms the worker scope; other host platforms are untested.
- The worker has no separate host identity, namespaces or syscall filter.
- Guest egress denial, bounded workspace behavior, cancellation and cleanup
  have real-guest tests, but tests cannot rule out runtime escapes.
- The first image release must include its corresponding-source archive,
  notices, SBOM, and checksums. Their integrity checks are engineering
  evidence, not a legal opinion. The separate Unkernel npm runtime scope is
  not covered by this image package; see
  [`docs/licenses/unkernel/THIRD-PARTY.md`](docs/licenses/unkernel/THIRD-PARTY.md).
