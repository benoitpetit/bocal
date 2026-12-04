# Benchmarks

Indicative timings from this repository's mock-runtime test harness, not
promises. The mock runtime removes the guest boot cost, so the numbers below
bound the host-side overhead only; on the real pinned image add the guest
boot (bounded by the 90 s boot ceiling).

| Scenario | Host-side overhead |
| --- | --- |
| `sandbox_fork` of a 2-file workspace (snapshot + create + restore) | < 50 ms |
| Warm pool handout (`sandbox_create` over a pre-booted sandbox) | < 5 ms |

The ceilings that make the parallel-fixes pattern usable — `max_sandboxes`
default 2, ceiling 8 — were chosen against the 256 MiB host guest-memory
budget: eight 32 MiB sandboxes fit; eight 128 MiB defaults do not. Operators
running wide should lower `memory_mib_max` per sandbox or raise the host
budget (bounded by `PolicyEngine` at 256 MiB in this release).
