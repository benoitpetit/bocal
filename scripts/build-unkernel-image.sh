#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Bocal contributors
# Reproducible pinned Unkernel AArch64 guest image build entry point.
set -euo pipefail
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
exec node "$repo_root/scripts/build-unkernel-image.mjs" "$@"
