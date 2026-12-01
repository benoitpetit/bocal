# Unkernel and guest third-party inventory

This inventory describes the pinned Bocal Unkernel build and the image-only
distribution scope. Bocal-authored source remains MIT-licensed under the
repository `LICENSE`; that license does not replace the terms of third-party
components. Every distributed guest image must be accompanied by the
corresponding source bundle, notices, SBOM, and checksums described below.

The optional prebuilt guest image makes first use faster. The npm package
bundles Bocal's internal modules but keeps the Unkernel runtime as a separate
npm dependency;
the dependency inventory is in
[`../npm/THIRD-PARTY.md`](../npm/THIRD-PARTY.md). This evidence records package
metadata and included notices, not a legal opinion.

`pnpm test:third-party` mechanically checks the local image, package inventory,
and corresponding source bundle before the image package can be staged. Its
`ready` result means the recorded files and hashes match this pinned image;
it is engineering evidence, not a legal opinion. A missing or mismatched source
bundle remains `pending`.

## Unkernel npm runtime

| Field | Pinned value |
| --- | --- |
| Package | `unkernel` |
| Version | `0.2.0-261128-df6d726` |
| Source commit | `df6d726178d9f37b141a8f3af5f355cc36590f67` |
| Source | <https://github.com/pithings/unkernel/tree/df6d726178d9f37b141a8f3af5f355cc36590f67> |
| npm package license expression | `MIT AND GPL-2.0-only` |
| Lockfile integrity | `sha512-nr1ci+83I3Fyfgkiem+Qyr3Eu8/ruk7Gw1IQJ+w+aU+ZVRiCIGG/1v5D1M4Keee3wmbTz9QqGNLZx1ZSHhlDOg==` |
| Image manifest package digest | `0ebeec77c56961336cf2714de33e24566aaf940d55ea3b19fa4b08f642c16dfd` |

The pinned npm package carries the GPL-2.0-only Linux WebAssembly kernel and
its own `LICENSE`, `LICENSE-MIT`, and `THIRD-PARTY.md`. Byte-for-byte copies of
those three package files are retained in [`upstream/`](upstream/). Path-like
references inside that retained copy are external Unkernel source paths, not
links into this repository. That
upstream inventory identifies BusyBox, virglrenderer/Emscripten, musl,
compiler-rt, Naga, Rust crates, Vulkan headers, and wland, including the
notices and license choices attached to the package outputs. The published
Bocal npm tarball bundles the pinned Unkernel runtime package together with
its `LICENSE`, `LICENSE-MIT` and `THIRD-PARTY.md`; it is not embedded in the
EROFS image. The corresponding-source image release remains a separate artifact.

## Guest root filesystem

The root filesystem is built from the official Alpine Linux 3.24.4 AArch64
minirootfs. Its archive SHA-256 is
`4b14c18f7e90a063b61462ea1462a5732c154bf6adad594974fe6487cd98a8de`; its
source URL and resulting EROFS size/hash are pinned in
[`images/unkernel-aarch64-v1/manifest.json`](../../../images/unkernel-aarch64-v1/manifest.json).
The following package names, versions, license identifiers, and upstream
project URLs were read from the built rootfs APK database:

| Alpine package | Version | License | Upstream |
| --- | --- | --- | --- |
| `alpine-baselayout` | `3.7.2-r1` | GPL-2.0-only | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/master/main/alpine-baselayout> |
| `alpine-baselayout-data` | `3.7.2-r1` | GPL-2.0-only | <https://gitlab.alpinelinux.org/alpine/aports/-/tree/master/main/alpine-baselayout> |
| `alpine-keys` | `2.6-r0` | MIT | <https://alpinelinux.org> |
| `alpine-release` | `3.24.4-r0` | MIT | <https://alpinelinux.org> |
| `apk-tools` | `3.0.9-r0` | GPL-2.0-only | <https://gitlab.alpinelinux.org/alpine/apk-tools> |
| `bash` | `5.3.9-r1` | GPL-3.0-or-later | <https://www.gnu.org/software/bash/bash.html> |
| `busybox` | `1.37.0-r31` | GPL-2.0-only | <https://busybox.net/> |
| `busybox-binsh` | `1.37.0-r31` | GPL-2.0-only | <https://busybox.net/> |
| `ca-certificates-bundle` | `20261020-r0` | MPL-2.0 AND MIT | <https://www.mozilla.org/en-US/about/governance/policies/security-group/certs/> |
| `libapk` | `3.0.9-r0` | GPL-2.0-only | <https://gitlab.alpinelinux.org/alpine/apk-tools> |
| `libcrypto3` | `3.5.9-r0` | Apache-2.0 | <https://www.openssl.org/> |
| `libncursesw` | `6.6_p20260516-r0` | X11 | <https://invisible-island.net/ncurses/> |
| `libssl3` | `3.5.9-r0` | Apache-2.0 | <https://www.openssl.org/> |
| `musl` | `1.2.6-r3` | MIT | <https://musl.libc.org/> |
| `musl-utils` | `1.2.6-r3` | MIT AND BSD-2-Clause AND GPL-2.0-or-later | <https://musl.libc.org/> |
| `ncurses-terminfo-base` | `6.6_p20260516-r0` | X11 | <https://invisible-island.net/ncurses/> |
| `readline` | `8.3.3-r1` | GPL-3.0-or-later | <https://tiswww.cwru.edu/php/chet/readline/rltop.html> |
| `scanelf` | `1.3.9-r1` | GPL-2.0-only | <https://wiki.gentoo.org/wiki/Hardened/PaX_Utilities> |
| `ssl_client` | `1.37.0-r31` | GPL-2.0-only | <https://busybox.net/> |
| `zlib` | `1.3.2-r1` | Zlib | <https://zlib.net/> |

The package inventory is evidence from the exact built rootfs. The audit
compares it with the APK database produced by the pinned image build when that
build output is present. The package license identifiers are not a substitute
for the license texts or notices required for a redistributed image.

Exact Alpine recipe commits, APK source URLs, and build timestamps are recorded
in [`alpine-packages.lock.json`](../../../images/unkernel-aarch64-v1/alpine-packages.lock.json).
Recipe file hashes and upstream archive SHA-512 values are pinned in
[`alpine-source-inputs.lock.json`](../../../images/unkernel-aarch64-v1/alpine-source-inputs.lock.json).
The source bundle builder includes the exact APKBUILD files, patches, scripts,
and pinned upstream archives. Canonical license texts for the image's SPDX
expressions are retained in [`spdx-3.29.0/`](spdx-3.29.0/); package-specific
notices remain with their original source archives.

## Build tools and Go modules

Image build inputs, versions, source URLs, SHA-256 values, and declared licenses are
machine-pinned in the image manifest and `images/unkernel-aarch64-v1/distro/pins.sh`.
They include Zig 0.16.0, Go 1.27.4, erofs-utils 1.9.4, LZ4 1.10.0, and Zstandard
1.5.7. These build tools run locally and are not included in `bocal.erofs`.
The guest daemon's exact module requirements and checksums are in
[`guest/agent/go.mod`](../../../guest/agent/go.mod) and
[`guest/agent/go.sum`](../../../guest/agent/go.sum). The runtime image manifest
records the direct and indirect Go modules and their licenses; CI runs
`go mod verify` during the pinned guest build.

## Image-only source delivery

After building a clean, committed checkout, run these commands in order. The
source bundle step fetches and validates the pinned Alpine recipes; check the
source-input lock only after that step has populated the local recipe cache.

```sh
pnpm build:image:unkernel
pnpm test:image:unkernel
pnpm licenses:check-image-source-lock
pnpm sbom:record-guest
pnpm licenses:prepare-image-source-bundle
pnpm licenses:check-image-source-inputs
pnpm test:third-party
pnpm licenses:prepare-image-release
```

The local release directory contains `bocal.erofs`, the pinned manifest,
CycloneDX SBOM, this notice, canonical SPDX texts, the full corresponding
source archive, and `SHA256SUMS`. The bundle includes the exact image and
rootfs identities and is rejected if any source, checksum, or package mapping
is missing. CI builds and checks this directory but does not upload it.

The real image and dependency inventory are checked by
`pnpm test:image:unkernel` and `pnpm test:third-party`. A `ready` audit means
the local image and source archive passed these mechanical identity, coverage,
and checksum checks. It is not legal advice or a decision about legal
characterization. The public release provides the pinned image assets and
their authenticated checksums. The CLI fetches only the allowlisted image from
the operator-configured HTTPS source (by default
`https://github.com/benoitpetit/bocal/releases/download/bocal-unkernel-aarch64-v1/`)
and verifies it against the compiled-in trust root. Every public image
attachment must include the matching corresponding-source bundle.
