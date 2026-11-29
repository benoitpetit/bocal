import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function text(path) {
  return readFile(new URL(path, root), "utf8");
}

test("pins GNU Bash for Alpine AArch64 and installs it offline in the guest image", async () => {
  const pins = await text("images/unkernel-aarch64-v1/distro/pins.sh");
  const build = await text("images/unkernel-aarch64-v1/distro/build.sh");
  const init = await text("images/unkernel-aarch64-v1/distro/rootfs/sbin/init");
  const packages = JSON.parse(await text("images/unkernel-aarch64-v1/alpine-packages.lock.json"));

  for (const apk of [
    "bash-5.3.9-r1.apk",
    "readline-8.3.3-r1.apk",
    "libncursesw-6.6_p20260516-r0.apk",
    "ncurses-terminfo-base-6.6_p20260516-r0.apk",
  ]) {
    assert.match(pins, new RegExp(`${apk.replaceAll(".", "\\.")} [a-f0-9]{64}`));
  }
  assert.match(build, /apk add -q --no-network --no-cache \/bocal-apks\/\*\.apk/);
  assert.match(build, /bocal:x:1000:1000:[^\n]*:\/bin\/bash/);
  assert.match(init, /\/usr\/bin\/kwbox tty serve/);
  for (const name of ["bash", "readline", "libncursesw", "ncurses-terminfo-base"]) {
    assert.ok(
      packages.packages.some((pkg) => pkg.name === name),
      `${name} is installed`,
    );
  }
});

test("uses the pinned Unkernel npm kernel bundle to run the signed APK overlay", async () => {
  const pins = await text("images/unkernel-aarch64-v1/distro/pins.sh");
  const builder = await text("scripts/build-unkernel-image.mjs");
  const require = createRequire(
    new URL("../packages/runtime-unkernel/package.json", import.meta.url),
  );
  const bundlePath = require.resolve("unkernel/unkernel.wasm");
  const bundleBytes = await readFile(bundlePath);
  const bundleSha256 = createHash("sha256").update(bundleBytes).digest("hex");

  assert.match(pins, new RegExp(`^UNKERNEL_BASE_BUNDLE_SHA256=${bundleSha256}$`, "m"));
  assert.match(builder, /stagePinnedKernelBundle/);
  assert.match(builder, /UNKERNEL_BASE_BUNDLE_SHA256/);
  assert.match(builder, /bundle\/unkernel\.wasm/);
});

test("records Bash's exact GPL package source and APKBUILD commit", async () => {
  const packages = JSON.parse(await text("images/unkernel-aarch64-v1/alpine-packages.lock.json"));
  const sources = JSON.parse(
    await text("images/unkernel-aarch64-v1/alpine-source-inputs.lock.json"),
  );
  const bash = packages.packages.find(({ name }) => name === "bash");

  assert.ok(bash, "Bash must be installed in the verified guest rootfs");
  assert.equal(bash.version, "5.3.9-r1");
  assert.equal(bash.license, "GPL-3.0-or-later");
  assert.equal(bash.origin, "bash");
  assert.equal(bash.source_commit, "1522c3193610902d8493f9790a2755c11f21f26d");
  assert.equal(
    packages.packages.find(({ name }) => name === "readline")?.license,
    "GPL-3.0-or-later",
  );
  assert.ok(
    sources.recipes.some(
      ({ origin, commit }) => origin === "bash" && commit === bash.source_commit,
    ),
    "the exact Bash APKBUILD revision must be in the source-input lock",
  );
});
