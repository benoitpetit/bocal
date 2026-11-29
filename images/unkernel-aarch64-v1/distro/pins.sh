# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Bocal contributors
# Build inputs for the pinned AArch64 guest image.
RUNTIME_VERSION=0.2.0-261128-df6d726
UNKERNEL_PACKAGE_SHA256=0ebeec77c56961336cf2714de33e24566aaf940d55ea3b19fa4b08f642c16dfd
UNKERNEL_SOURCE_URL=https://github.com/pithings/unkernel.git
UNKERNEL_SOURCE_COMMIT=df6d726178d9f37b141a8f3af5f355cc36590f67
UNKERNEL_BASE_BUNDLE_SHA256=820bc1d4e6d38f09b4e258de42278f5e02d3bb4ab694961163f8dffc9e4e9f12

ALPINE_VERSION=3.24.4
ALPINE_TARBALL_NAME="alpine-minirootfs-$ALPINE_VERSION-aarch64.tar.gz"
ALPINE_URL="https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/$ALPINE_TARBALL_NAME"
ALPINE_SHA256=4b14c18f7e90a063b61462ea1462a5732c154bf6adad594974fe6487cd98a8de
ALPINE_APKS_URL="https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64"
ALPINE_APKS="
bash-5.3.9-r1.apk 95f4f976bdf2f4ca18ff41c32916eb6d7b12a0dae12504d55d04427460d6542f
readline-8.3.3-r1.apk 9f0ae0923c02b0d6aba62e9173542b65396ba3f0efefcbf087ea32f1120e7b34
libncursesw-6.6_p20260516-r0.apk 51a7aa4b3ec40b144d0801c0544e0a9f62e2a41d04b6067bb5e95786040741c6
ncurses-terminfo-base-6.6_p20260516-r0.apk e0c546b9461bdce206a90bc720cb69aa4628b5a5b8d908c3e5084e00f28f6a9d
"

# Upstream guest/build.sh and guest/tools/erofs-utils.sh require Zig 0.16.
# Pin the official Linux x86_64 archive and its published SHA-256.
ZIG_VERSION=0.16.0
ZIG_ARCHIVE=zig-x86_64-linux-0.16.0.tar.xz
ZIG_URL=https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz
ZIG_SHA256=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00

GO_VERSION=1.27.4
GO_ARCHIVE=go1.27.4.linux-amd64.tar.gz
GO_URL=https://go.dev/dl/go1.27.4.linux-amd64.tar.gz
GO_SHA256=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840
