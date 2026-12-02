import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { computeUnkernelImageDigest, UNKERNEL_IMAGE_ID } from "./unkernel-image-identity.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = resolve(repoRoot, process.argv[2] ?? ".build/unkernel-image/bocal-guestd");
const netBinaryPath = resolve(dirname(outputPath), "bocal-net");
const buildRoot = resolve(repoRoot, ".build");
if (!isAbsolute(outputPath) || !outputPath.startsWith(`${buildRoot}${sep}`)) {
  throw new Error(
    "the AArch64 guest binary must be written under the repository's .build directory",
  );
}

const imageDigest = await computeUnkernelImageDigest();
const goBinary = process.env.GO_BIN ?? "go";
const goVersion = spawnSync(goBinary, ["version"], { encoding: "utf8" });
if (goVersion.error) throw goVersion.error;
assert.equal(goVersion.status, 0, "could not identify the Go toolchain");
assert.match(goVersion.stdout, /^go version go1\.27\.4 linux\/amd64\s*$/);
const goCache = resolve(repoRoot, ".build/guest-go-cache");
const goModuleCache = resolve(repoRoot, ".build/guest-go-mod-cache");
const goTemp = resolve(repoRoot, ".build/guest-go-tmp");
await mkdir(dirname(outputPath), { recursive: true });
await mkdir(goCache, { recursive: true });
await mkdir(goModuleCache, { recursive: true });
await mkdir(goTemp, { recursive: true });
const goEnvironment = {
  ...process.env,
  GO_BIN: goBinary,
  GOCACHE: goCache,
  GOMODCACHE: goModuleCache,
  GOTMPDIR: goTemp,
  GOTOOLCHAIN: "local",
  GOWORK: "off",
  CGO_ENABLED: "0",
  GOOS: "linux",
  GOARCH: "arm64",
};

for (const args of [
  ["mod", "download", "all"],
  ["mod", "verify"],
]) {
  const result = spawnSync(goBinary, args, {
    cwd: resolve(repoRoot, "guest/agent"),
    env: goEnvironment,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `go ${args.join(" ")} failed`);
}

const command = spawnSync(
  goBinary,
  [
    "build",
    "-mod=readonly",
    "-buildvcs=false",
    "-trimpath",
    "-ldflags",
    `-X main.imageID=${UNKERNEL_IMAGE_ID} -X main.imageDigest=${imageDigest}`,
    "-o",
    outputPath,
    "./cmd/bocal-guestd",
  ],
  {
    cwd: resolve(repoRoot, "guest/agent"),
    env: goEnvironment,
    stdio: "inherit",
  },
);
if (command.error) throw command.error;
assert.equal(command.status, 0, "AArch64 guest daemon build failed");

const netCommand = spawnSync(
  goBinary,
  [
    "build",
    "-mod=readonly",
    "-buildvcs=false",
    "-trimpath",
    "-o",
    netBinaryPath,
    "./cmd/bocal-net",
  ],
  {
    cwd: resolve(repoRoot, "guest/agent"),
    env: goEnvironment,
    stdio: "inherit",
  },
);
if (netCommand.error) throw netCommand.error;
assert.equal(netCommand.status, 0, "AArch64 guest network helper build failed");

const fileInfo = spawnSync("file", [outputPath], { encoding: "utf8" });
if (fileInfo.error) throw fileInfo.error;
assert.equal(fileInfo.status, 0, "could not identify the AArch64 guest daemon binary");
assert.match(fileInfo.stdout, /ELF 64-bit LSB executable, ARM aarch64/);
assert.match(fileInfo.stdout, /statically linked/);
process.stdout.write(
  `${JSON.stringify({ output: outputPath, image_id: UNKERNEL_IMAGE_ID, image_digest: imageDigest })}\n`,
);
