#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Bocal contributors
# Build Bocal's pinned Alpine AArch64 root filesystem as an Unkernel EROFS image.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
. "$here/../../lib/env.sh"
. "$guest/lib/stage.sh"
. "$guest/lib/image.sh"
. "$here/pins.sh"

umask 022

distro_unpack bocal ALPINE

# Alpine's /sbin/init normally points at BusyBox. Remove that link before
# installing Bocal's init script so the extraction cannot overwrite BusyBox.
rm -f "$stage/sbin/init"
install_tree "$here/rootfs" "$stage"

if awk -F: '$3 == 1000 { found = 1 } END { exit !found }' "$stage/etc/passwd" "$stage/etc/group"; then
	echo "Bocal guest account UID/GID 1000 is already in use" >&2
	exit 1
fi
lastchg=$(awk -F: '$1 == "root" { print $3 }' "$stage/etc/shadow")
echo 'bocal:x:1000:1000:Bocal sandbox:/home/bocal:/bin/bash' >> "$stage/etc/passwd"
echo 'bocal:x:1000:' >> "$stage/etc/group"
echo "bocal:!:$lastchg:0:99999:7:::" >> "$stage/etc/shadow"
mkdir -p "$stage/home/bocal"
chmod 700 "$stage/home/bocal"

# Install a small, offline-pinned Bash overlay through apk in the guest. This
# keeps the package database and the reproducible rootfs in sync; apk verifies
# Alpine's package signatures and fetch_verified pins each downloaded APK.
apk_gen=bocal-apkgen
mkdir "$stage/bocal-apks"
while read -r apk_file apk_sha256; do
	[ -n "$apk_file" ] || continue
	fetch_verified "$ALPINE_APKS_URL/$apk_file" "$dl/alpine-apks/$apk_file" "$apk_sha256"
	cp "$dl/alpine-apks/$apk_file" "$stage/bocal-apks/"
done <<< "$ALPINE_APKS"
(KW_DISTRO_FORMATS=erofs KW_EROFS_COMPRESS=none KW_DISTRO_HINT=0 \
	distro_images "$apk_gen" "$stage" "$ALPINE_TARBALL" "alpine-$ALPINE_VERSION") >/dev/null
u=/run/kw-lower/kw/tmp/upper
node "$guest/tools/vm-run.ts" "$base_bundle" "$distro_out/$apk_gen.erofs" --timeout 300 \
	--get /tmp/kw-pkgs.tar="$distro_out/$apk_gen.pkgs.tar" --get /tmp/kw-gone="$distro_out/$apk_gen.gone" "
	set -e
	[ -d $u ]
	t=\$(date +%s)
	sleep 1
	apk add -q --no-network --no-cache /bocal-apks/*.apk
	sed -i 's/><.*//' /etc/apk/world
	cd $u
	: > /tmp/kw-list
	: > /tmp/kw-gone
	find . -mindepth 1 ! -path './bocal-apks*' | sort | while IFS= read -r p; do
		[ \$(stat -c %Z \"\$p\") -ge \$t ] || continue
		if [ -c \"\$p\" ]; then echo \"\$p\" >> /tmp/kw-gone; else echo \"\$p\" >> /tmp/kw-list; fi
	done
	tar -cf /tmp/kw-pkgs.tar --no-recursion --numeric-owner -T /tmp/kw-list" || {
	echo "Bocal Bash package overlay failed" >&2
	exit 1
}
rm -rf "$stage/bocal-apks"
while read -r path; do rm -rf "${stage:?}/${path#./}"; done < "$distro_out/$apk_gen.gone"
tar -xpf "$distro_out/$apk_gen.pkgs.tar" -C "$stage" --no-same-owner
rm -f "$distro_out/$apk_gen".{erofs,tar,id,pkgs.tar,gone}
# apk writes the wall-clock install time into this build log. It is not needed
# at runtime and would make the pinned EROFS bytes change on every rebuild.
rm -f "$stage/var/log/apk.log"

if [ ! -x "$stage/usr/bin/bocal-guestd" ] || [ ! -x "$stage/usr/bin/bocal-net" ]; then
	echo "the pinned guest binaries are missing from the staged rootfs" >&2
	exit 1
fi

KW_DISTRO_FORMATS=erofs distro_images bocal "$stage" "$ALPINE_TARBALL" \
	"bocal-unkernel-aarch64-v1" --owner home/bocal=1000:1000
