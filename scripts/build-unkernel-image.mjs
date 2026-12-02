import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkUnkernelImageManifest } from "./check-unkernel-image-manifest.mjs";
import { computeUnkernelImageDigest, UNKERNEL_SOURCE_COMMIT } from "./unkernel-image-identity.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pinsPath = resolve(repoRoot, "images/unkernel-aarch64-v1/distro/pins.sh");
const upstreamSource = resolve(repoRoot, ".build/unkernel-source");
const outputRoot = resolve(repoRoot, ".build/unkernel-image");
const toolchainRoot = resolve(repoRoot, ".build/unkernel-toolchains");
const manifestPath = resolve(repoRoot, "images/unkernel-aarch64-v1/manifest.json");

function run(program, args, options = {}) {
  const result = spawnSync(program, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.inherit ? "" : `${result.stdout ?? ""}${result.stderr ?? ""}`;
    throw new Error(
      `${program} ${args.join(" ")} failed with exit code ${result.status}: ${detail}`,
    );
  }
  return result.stdout ?? "";
}

function pin(name) {
  const contents = readFileSync(pinsPath, "utf8");
  const match = contents.match(new RegExp(`^${name}=(?:"([^"]*)"|([^\\n]*))$`, "m"));
  if (!match) throw new Error(`missing ${name} in pinned Unkernel image inputs`);
  return match[1] ?? match[2];
}

async function digestFile(path) {
  const hash = createHash("sha256");
  const bytes = await readFile(path);
  hash.update(bytes);
  return hash.digest("hex");
}

async function prepareUpstreamSource() {
  const sourceGit = resolve(upstreamSource, ".git");
  try {
    await stat(sourceGit);
  } catch {
    await mkdir(upstreamSource, { recursive: true });
    run("git", ["init", "-q"], { cwd: upstreamSource });
    run("git", ["remote", "add", "origin", pin("UNKERNEL_SOURCE_URL")], {
      cwd: upstreamSource,
    });
    run("git", ["fetch", "--depth=1", "origin", UNKERNEL_SOURCE_COMMIT], {
      cwd: upstreamSource,
      inherit: true,
    });
    run("git", ["checkout", "-q", "--detach", "FETCH_HEAD"], { cwd: upstreamSource });
  }

  const head = run("git", ["rev-parse", "HEAD"], { cwd: upstreamSource }).trim();
  assert.equal(
    head,
    UNKERNEL_SOURCE_COMMIT,
    "Unkernel source checkout is not at the pinned commit",
  );
  assert.equal(
    pin("UNKERNEL_SOURCE_COMMIT"),
    head,
    "image pins disagree with the required source commit",
  );
  await rm(resolve(upstreamSource, "guest/distro/bocal"), { recursive: true, force: true });
  const changes = run("git", ["status", "--porcelain"], { cwd: upstreamSource }).trim();
  assert.equal(
    changes,
    "",
    "Unkernel checkout contains local changes outside generated vendor files",
  );

  const recipeSource = resolve(repoRoot, "images/unkernel-aarch64-v1/distro");
  const recipeTarget = resolve(upstreamSource, "guest/distro/bocal");
  await cp(recipeSource, recipeTarget, { recursive: true });
  await chmod(resolve(recipeTarget, "build.sh"), 0o755);
  await chmod(resolve(recipeTarget, "rootfs/sbin/init"), 0o755);
  return head;
}

async function addGuestBinary() {
  const recipeTarget = resolve(upstreamSource, "guest/distro/bocal");
  await mkdir(resolve(recipeTarget, "rootfs/usr/bin"), { recursive: true });
  const agentBinary = resolve(outputRoot, "bocal-guestd");
  const netBinary = resolve(outputRoot, "bocal-net");
  await copyFile(agentBinary, resolve(recipeTarget, "rootfs/usr/bin/bocal-guestd"));
  await chmod(resolve(recipeTarget, "rootfs/usr/bin/bocal-guestd"), 0o755);
  await copyFile(netBinary, resolve(recipeTarget, "rootfs/usr/bin/bocal-net"));
  await chmod(resolve(recipeTarget, "rootfs/usr/bin/bocal-net"), 0o755);
}

async function stagePinnedKernelBundle() {
  const workspaceRequire = createRequire(
    resolve(repoRoot, "packages/runtime-unkernel/package.json"),
  );
  const bundlePath = workspaceRequire.resolve("unkernel/unkernel.wasm");
  const expectedSha256 = pin("UNKERNEL_BASE_BUNDLE_SHA256");
  assert.match(expectedSha256, /^[a-f0-9]{64}$/);
  assert.equal(
    await digestFile(bundlePath),
    expectedSha256,
    "pinned Unkernel npm kernel bundle failed its SHA-256 check",
  );

  const target = resolve(outputRoot, "upstream/bundle/unkernel.wasm");
  await mkdir(dirname(target), { recursive: true });
  await copyFile(bundlePath, target);
}

async function ensureZig() {
  const version = pin("ZIG_VERSION");
  const archiveName = pin("ZIG_ARCHIVE");
  const url = pin("ZIG_URL");
  const expectedSha256 = pin("ZIG_SHA256");
  assert.equal(version, "0.16.0");
  assert.match(expectedSha256, /^[a-f0-9]{64}$/);
  assert.ok(url.startsWith("https://ziglang.org/download/0.16.0/"));
  await mkdir(toolchainRoot, { recursive: true });
  const archivePath = resolve(toolchainRoot, archiveName);
  if ((await stat(archivePath).catch(() => undefined)) === undefined) {
    run("curl", ["-fL", "--retry", "3", "-o", `${archivePath}.part`, url], { inherit: true });
    const downloadedSha256 = await digestFile(`${archivePath}.part`);
    if (downloadedSha256 !== expectedSha256) {
      await rm(`${archivePath}.part`, { force: true });
      throw new Error(
        `Zig archive SHA-256 mismatch: expected ${expectedSha256}, got ${downloadedSha256}`,
      );
    }
    await rename(`${archivePath}.part`, archivePath);
  }
  const archiveSha256 = await digestFile(archivePath);
  assert.equal(archiveSha256, expectedSha256, "cached Zig archive failed its pinned SHA-256 check");

  const directoryName = archiveName.slice(0, -".tar.xz".length);
  const zigDirectory = resolve(toolchainRoot, directoryName);
  await rm(zigDirectory, { recursive: true, force: true });
  await mkdir(zigDirectory, { recursive: true });
  run("tar", ["-xJf", archivePath, "-C", zigDirectory, "--strip-components=1"], {
    inherit: true,
  });
  const zig = resolve(zigDirectory, "zig");
  assert.equal(run(zig, ["version"]).trim(), version, "extracted Zig toolchain version mismatch");
  return zig;
}

async function ensureGo() {
  const version = pin("GO_VERSION");
  const archiveName = pin("GO_ARCHIVE");
  const url = pin("GO_URL");
  const expectedSha256 = pin("GO_SHA256");
  assert.equal(version, "1.27.4");
  assert.match(expectedSha256, /^[a-f0-9]{64}$/);
  assert.ok(url.startsWith("https://go.dev/dl/"));
  await mkdir(toolchainRoot, { recursive: true });
  const archivePath = resolve(toolchainRoot, archiveName);
  if ((await stat(archivePath).catch(() => undefined)) === undefined) {
    run("curl", ["-fL", "--retry", "3", "-o", `${archivePath}.part`, url], { inherit: true });
    const downloadedSha256 = await digestFile(`${archivePath}.part`);
    if (downloadedSha256 !== expectedSha256) {
      await rm(`${archivePath}.part`, { force: true });
      throw new Error(
        `Go archive SHA-256 mismatch: expected ${expectedSha256}, got ${downloadedSha256}`,
      );
    }
    await rename(`${archivePath}.part`, archivePath);
  }
  assert.equal(
    await digestFile(archivePath),
    expectedSha256,
    "cached Go archive failed its pinned SHA-256 check",
  );
  const goDirectory = resolve(toolchainRoot, `go${version}.linux-amd64`);
  await rm(goDirectory, { recursive: true, force: true });
  await mkdir(goDirectory, { recursive: true });
  run("tar", ["-xzf", archivePath, "-C", goDirectory, "--strip-components=1"], {
    inherit: true,
  });
  const goBinary = resolve(goDirectory, "bin/go");
  assert.match(run(goBinary, ["version"]).trim(), /^go version go1\.27\.4 linux\/amd64$/);
  return goBinary;
}

async function recordOrVerifyManifest(imagePath, sourceCommit) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const bytes = await readFile(imagePath);
  const imageDigest = await computeUnkernelImageDigest({ sourceCommit });
  const measured = {
    image_digest: imageDigest,
    rootfs: {
      ...manifest.rootfs,
      size_bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  const unrecorded =
    manifest.image_digest === "0".repeat(64) &&
    manifest.rootfs.size_bytes === 1 &&
    manifest.rootfs.sha256 === "0".repeat(64);
  if (unrecorded) {
    const updated = { ...manifest, ...measured };
    const temporary = `${manifestPath}.tmp`;
    await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, manifestPath);
    return updated;
  }
  assert.equal(manifest.image_digest, measured.image_digest, "image build identity changed");
  assert.equal(
    manifest.rootfs.size_bytes,
    measured.rootfs.size_bytes,
    "image rebuild size changed",
  );
  assert.equal(manifest.rootfs.sha256, measured.rootfs.sha256, "image rebuild SHA-256 changed");
  return manifest;
}

const sourceCommit = pin("UNKERNEL_SOURCE_COMMIT");
assert.equal(sourceCommit, UNKERNEL_SOURCE_COMMIT, "unexpected pinned Unkernel source commit");
if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("the pinned Bocal image builder currently supports Linux x86_64 hosts only");
}

const zig = await ensureZig();
const goBinary = await ensureGo();
await rm(outputRoot, { recursive: true, force: true });
await mkdir(resolve(outputRoot, "distro"), { recursive: true });
await mkdir(resolve(outputRoot, "upstream"), { recursive: true });
await stagePinnedKernelBundle();
const sourceHead = await prepareUpstreamSource();
run("node", ["scripts/build-guest-arm64.mjs", ".build/unkernel-image/bocal-guestd"], {
  cwd: repoRoot,
  env: { ...process.env, GO_BIN: goBinary },
  inherit: true,
});
await addGuestBinary();

const cleanEnvironment = { ...process.env };
for (const name of [
  "ALPINE_TARBALL",
  "KW_BASE_OUT",
  "KW_EROFS_OPTS",
  "KW_DISTRO_TRACE",
  "KW_RELEASE",
]) {
  delete cleanEnvironment[name];
}
Object.assign(cleanEnvironment, {
  JOBS: process.env.JOBS ?? "8",
  KW_BUILD: resolve(outputRoot, "upstream"),
  KW_DISTRO_OUT: resolve(outputRoot, "distro"),
  KW_DISTRO_FORMATS: "erofs",
  KW_EROFS_COMPRESS: "zstd,level=15",
  KW_DISTRO_HINT: "0",
  ZIG: zig,
});
run("bash", [resolve(upstreamSource, "guest/build.sh"), "distro", "bocal"], {
  cwd: upstreamSource,
  env: cleanEnvironment,
  inherit: true,
});

const imagePath = resolve(outputRoot, "distro/bocal.erofs");
await stat(imagePath);
await recordOrVerifyManifest(imagePath, sourceHead);
const verified = await checkUnkernelImageManifest({ manifestPath, imagePath });
process.stdout.write(
  `${JSON.stringify({ ...verified, source_commit: sourceHead, zig: pin("ZIG_VERSION") })}\n`,
);
