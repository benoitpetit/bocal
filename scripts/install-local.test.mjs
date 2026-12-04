import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  assertNodeVersion,
  assertNonRootHostUser,
  assertPnpmVersion,
  assertProtectedCacheParent,
  assertSupportedHost,
  installGlobalLink,
  installImageCache,
  installLocal,
  pnpmVersionFromUserAgent,
  readImageSource,
  resolveImageSourceOrBuild,
  resolveInstallOptions,
  verifyImageBytes,
  writeLauncher,
} from "./install-local.mjs";

const execFileAsync = promisify(execFile);

const imageBytes = Buffer.from("pinned-image");
const manifest = {
  id: "bocal-unkernel-aarch64-v1",
  rootfs: {
    file: "bocal.erofs",
    size_bytes: 12,
    sha256: "19ec02ceb834399e41ae379dcd6d0beb9e1ce8ad00cfb8cd9b86447874a76f66",
  },
};

test("defaults local data to the ignored checkout build directory", () => {
  assert.deepEqual(resolveInstallOptions([], "/srv/source/bocal"), {
    dataDirectory: "/srv/source/bocal/.build/local/data",
  });
});

test("accepts one explicit absolute data directory", () => {
  assert.deepEqual(resolveInstallOptions(["--data-dir", "/tmp/bocal-data"], "/srv/source/bocal"), {
    dataDirectory: "/tmp/bocal-data",
  });
});

test("accepts pnpm's argument separator before an explicit data directory", () => {
  assert.deepEqual(
    resolveInstallOptions(["--", "--data-dir", "/tmp/bocal-data"], "/srv/source/bocal"),
    { dataDirectory: "/tmp/bocal-data" },
  );
});

test("rejects missing, relative, repeated, and unknown installer options", () => {
  for (const argv of [
    ["--data-dir"],
    ["--data-dir", "relative/path"],
    ["--data-dir", "/tmp/a", "--data-dir", "/tmp/b"],
    ["--image", "/tmp/bocal.erofs"],
  ]) {
    assert.throws(() => resolveInstallOptions(argv, "/srv/source/bocal"));
  }
});

test("allows the verified Linux x86_64 host and macOS arm64", () => {
  assert.doesNotThrow(() => assertSupportedHost("linux", "x64"));
  assert.doesNotThrow(() => assertSupportedHost("darwin", "arm64"));
  assert.throws(() => assertSupportedHost("darwin", "x64"));
  assert.throws(() => assertSupportedHost("linux", "arm64"));
  assert.throws(() => assertSupportedHost("win32", "x64"));
});

test("refuses to run setup as root before installing dependencies or images", () => {
  assert.doesNotThrow(() => assertNonRootHostUser(1000));
  assert.doesNotThrow(() => assertNonRootHostUser(undefined));
  assert.throws(() => assertNonRootHostUser(0), /root/i);
});

test("installLocal rejects root before invoking package or build commands", async () => {
  const previousDescriptor = Object.getOwnPropertyDescriptor(process, "geteuid");
  const calls = [];
  Object.defineProperty(process, "geteuid", { configurable: true, value: () => 0 });
  try {
    await assert.rejects(
      installLocal({
        rootDirectory: "/does/not/exist",
        runner: async (...args) => calls.push(args),
      }),
      /root/i,
    );
    assert.deepEqual(calls, []);
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(process, "geteuid", previousDescriptor);
    } else {
      delete process.geteuid;
    }
  }
});

test("requires the repository-pinned pnpm release", () => {
  assert.doesNotThrow(() => assertPnpmVersion("11.29.0"));
  assert.throws(() => assertPnpmVersion("11.28.0"));
  assert.throws(() => assertPnpmVersion("10.0.0"));
});

test("requires Node.js 24 or newer before setup", () => {
  assert.doesNotThrow(() => assertNodeVersion("24.0.0"));
  assert.doesNotThrow(() => assertNodeVersion("26.13.1"));
  assert.throws(() => assertNodeVersion("22.14.0"));
});

test("reads the exact pnpm version from the package manager's user-agent value", () => {
  assert.equal(pnpmVersionFromUserAgent("pnpm/11.29.0 npm/? node/v26.13.1 linux x64"), "11.29.0");
  assert.throws(() => pnpmVersionFromUserAgent("npm/10.8.2 node/v26.13.1 linux x64"));
  assert.throws(() => pnpmVersionFromUserAgent(undefined));
});

test("accepts image bytes only when size and SHA-256 match the pinned manifest", () => {
  assert.deepEqual(verifyImageBytes(imageBytes, manifest), {
    asset: manifest.rootfs,
    bytes: imageBytes,
  });
  assert.throws(() => verifyImageBytes(Buffer.from("different-size"), manifest));
  assert.throws(() => verifyImageBytes(Buffer.from("pinned-imagf"), manifest));
});

test("rejects a different image identity or unsafe rootfs filename", () => {
  assert.throws(() => verifyImageBytes(imageBytes, { ...manifest, id: "other-image" }));
  assert.throws(() =>
    verifyImageBytes(imageBytes, {
      ...manifest,
      rootfs: { ...manifest.rootfs, file: "../bocal.erofs" },
    }),
  );
});

test("reads only a private regular image file and rejects symlinks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-source-"));
  const source = join(directory, "bocal.erofs");
  const linked = join(directory, "linked.erofs");
  try {
    await writeFile(source, imageBytes, { mode: 0o600 });
    assert.deepEqual(await readImageSource(source, manifest), {
      asset: manifest.rootfs,
      bytes: imageBytes,
    });
    await symlink(source, linked);
    await assert.rejects(readImageSource(linked, manifest));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("builds a missing local image and verifies the resulting pinned bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-build-fallback-"));
  let calls = 0;
  try {
    const result = await resolveImageSourceOrBuild({
      rootDirectory: directory,
      manifest,
      runner: async (command, args, options) => {
        calls += 1;
        assert.equal(command, "pnpm");
        assert.deepEqual(args, ["build:image:unkernel"]);
        assert.equal(options.cwd, directory);
        const imagePath = join(directory, ".build", "unkernel-image", "distro", "bocal.erofs");
        await mkdir(join(directory, ".build", "unkernel-image", "distro"), { recursive: true });
        await writeFile(imagePath, imageBytes, { mode: 0o600 });
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, { asset: manifest.rootfs, bytes: imageBytes });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refuses an invalid existing image without building over it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-invalid-image-"));
  const imagePath = join(directory, ".build", "unkernel-image", "distro", "bocal.erofs");
  let buildCalled = false;
  try {
    await mkdir(join(directory, ".build", "unkernel-image", "distro"), { recursive: true });
    await writeFile(imagePath, Buffer.from("untrusted image"), { mode: 0o600 });
    await assert.rejects(
      resolveImageSourceOrBuild({
        rootDirectory: directory,
        manifest,
        runner: async () => {
          buildCalled = true;
        },
      }),
    );
    assert.equal(buildCalled, false);
    assert.deepEqual(await readFile(imagePath), Buffer.from("untrusted image"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("installs a verified image atomically with private directory and file modes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-cache-"));
  const dataDirectory = join(directory, "data");
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  try {
    const result = await installImageCache({
      dataDirectory,
      imageBytes,
      manifestBytes,
      manifest,
    });
    assert.equal(result.imageDirectory, join(dataDirectory, "images", manifest.id));
    const directoryStat = await lstat(result.imageDirectory);
    const imageStat = await lstat(join(result.imageDirectory, "bocal.erofs"));
    const manifestStat = await lstat(join(result.imageDirectory, "manifest.json"));
    assert.equal(directoryStat.mode & 0o777, 0o700);
    assert.equal(imageStat.mode & 0o777, 0o600);
    assert.equal(manifestStat.mode & 0o777, 0o600);
    assert.deepEqual(await readFile(join(result.imageDirectory, "bocal.erofs")), imageBytes);
    assert.deepEqual(await readFile(join(result.imageDirectory, "manifest.json")), manifestBytes);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refuses to install an image through a symbolic-link data-directory ancestor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-cache-link-"));
  const outsideDirectory = join(directory, "outside");
  const linkedDirectory = join(directory, "data-link");
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  try {
    await mkdir(outsideDirectory);
    await symlink(outsideDirectory, linkedDirectory);
    await assert.rejects(
      installImageCache({
        dataDirectory: join(linkedDirectory, "data"),
        imageBytes,
        manifestBytes,
        manifest,
      }),
    );
    await assert.rejects(lstat(join(outsideDirectory, "data")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refuses to create a cache below an unprotected shared-writable parent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-cache-writable-"));
  const writableParent = join(directory, "shared");
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  try {
    await mkdir(writableParent, { mode: 0o700 });
    await chmod(writableParent, 0o777);
    await assert.rejects(
      installImageCache({
        dataDirectory: join(writableParent, "data"),
        imageBytes,
        manifestBytes,
        manifest,
      }),
      /change|writable|protected/i,
    );
    await assert.rejects(lstat(join(writableParent, "data")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("accepts only stable, non-shared-writable parent ownership or sticky protection", () => {
  assert.doesNotThrow(() =>
    assertProtectedCacheParent({ uid: 0, mode: 0o040755 }, "/", {
      currentUid: 1000,
      systemRootUid: 0,
    }),
  );
  assert.doesNotThrow(() =>
    assertProtectedCacheParent({ uid: 1000, mode: 0o040700 }, "/home/user", {
      currentUid: 1000,
      systemRootUid: 0,
    }),
  );
  assert.doesNotThrow(() =>
    assertProtectedCacheParent({ uid: 65534, mode: 0o040755 }, "/home", {
      currentUid: 1000,
      systemRootUid: 65534,
    }),
  );
  assert.doesNotThrow(() =>
    assertProtectedCacheParent({ uid: 65534, mode: 0o041777 }, tmpdir(), {
      currentUid: 1000,
      systemRootUid: 0,
    }),
  );
  assert.doesNotThrow(() =>
    assertProtectedCacheParent({ uid: 65534, mode: 0o040555 }, "/opt/readonly", {
      currentUid: 1000,
      systemRootUid: 0,
    }),
  );
  assert.throws(
    () =>
      assertProtectedCacheParent({ uid: 65534, mode: 0o040755 }, "/home/other", {
        currentUid: 1000,
        systemRootUid: 0,
      }),
    /another account can change/,
  );
  assert.throws(
    () =>
      assertProtectedCacheParent({ uid: 65534, mode: 0o041777 }, "/tmp/attacker", {
        currentUid: 1000,
        systemRootUid: 0,
      }),
    /another account can change/,
  );
  assert.throws(
    () =>
      assertProtectedCacheParent({ uid: 1000, mode: 0o040777 }, "/home/user/shared", {
        currentUid: 1000,
        systemRootUid: 0,
      }),
    /another account can change/,
  );
});

test("refuses to overwrite an existing image cache", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-existing-"));
  const dataDirectory = join(directory, "data");
  const existingImageDirectory = join(dataDirectory, "images", manifest.id);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  try {
    await mkdir(existingImageDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(existingImageDirectory, "keep.txt"), "operator data", { mode: 0o600 });
    await assert.rejects(
      installImageCache({ dataDirectory, imageBytes, manifestBytes, manifest }),
      /An image cache already exists/,
    );
    assert.equal(await readFile(join(existingImageDirectory, "keep.txt"), "utf8"), "operator data");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reuses a verified installed image cache without rebuilding the guest image", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "bocal-installer-reuse-"));
  const dataDirectory = join(rootDirectory, "data");
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
  const imageDirectory = join(dataDirectory, "images", manifest.id);
  const priorUserAgent = process.env.npm_config_user_agent;
  const calls = [];
  process.env.npm_config_user_agent = "pnpm/11.29.0 npm/? node/v26.13.1 linux x64";
  try {
    await mkdir(join(rootDirectory, "images", "unkernel-aarch64-v1"), { recursive: true });
    await mkdir(join(rootDirectory, "packages", "cli", "resources", manifest.id), {
      recursive: true,
    });
    await mkdir(imageDirectory, { recursive: true, mode: 0o700 });
    await writeFile(
      join(rootDirectory, "images", "unkernel-aarch64-v1", "manifest.json"),
      manifestBytes,
      { mode: 0o600 },
    );
    await writeFile(
      join(rootDirectory, "packages", "cli", "resources", manifest.id, "manifest.json"),
      manifestBytes,
      { mode: 0o600 },
    );
    await writeFile(join(imageDirectory, manifest.rootfs.file), imageBytes, { mode: 0o600 });
    await writeFile(join(imageDirectory, "manifest.json"), manifestBytes, { mode: 0o600 });

    const result = await installLocal({
      rootDirectory,
      dataDirectory,
      runner: async (command, args, options) => {
        calls.push({ command, args, cwd: options.cwd });
      },
    });

    assert.equal(result.imageId, manifest.id);
    assert.ok(calls.some(({ args }) => args.includes("verify")));
    assert.equal(calls.filter(({ args }) => args.includes("verify")).length, 1);
    assert.ok(calls.some(({ args }) => args.includes("doctor")));
    assert.equal(
      calls.some(({ args }) => args.includes("build:image:unkernel")),
      false,
    );
  } finally {
    if (priorUserAgent === undefined) delete process.env.npm_config_user_agent;
    else process.env.npm_config_user_agent = priorUserAgent;
    await rm(rootDirectory, { recursive: true, force: true });
  }
});

test("installs an idempotent global link and warns when its bin is outside PATH", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-global-link-"));
  const home = join(directory, "home");
  const launcher = join(directory, "launcher");
  try {
    await mkdir(home, { recursive: true });
    await writeFile(launcher, "#!/bin/sh\n", { mode: 0o700 });
    const bin = join(home, ".local", "bin");
    const first = await installGlobalLink({
      homeDirectory: home,
      launcherPath: launcher,
      binDirectory: bin,
      environmentPath: "/usr/bin",
    });
    assert.equal(first.created, true);
    assert.equal(first.pathWarning, true);
    assert.equal(first.linkPath, join(bin, "bocal"));
    assert.equal((await lstat(first.linkPath)).isSymbolicLink(), true);

    const second = await installGlobalLink({
      homeDirectory: home,
      launcherPath: launcher,
      binDirectory: bin,
      environmentPath: `${bin}:/usr/bin`,
    });
    assert.equal(second.created, false);
    assert.equal(second.preserved, false);
    assert.equal(second.pathWarning, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves a conflicting global command instead of replacing it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-global-conflict-"));
  const home = join(directory, "home");
  const bin = join(home, ".local", "bin");
  try {
    await mkdir(bin, { recursive: true, mode: 0o700 });
    await writeFile(join(bin, "bocal"), "operator command", { mode: 0o700 });
    const result = await installGlobalLink({
      homeDirectory: home,
      launcherPath: join(directory, "launcher"),
      binDirectory: bin,
    });
    assert.equal(result.created, false);
    assert.equal(result.preserved, true);
    assert.match(result.warning ?? "", /preserved|existing/i);
    assert.equal(await readFile(join(bin, "bocal"), "utf8"), "operator command");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("generated launcher passes its data directory when called from another cwd", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-installer-launcher-"));
  const rootDirectory = join(directory, "checkout #?% with 'quotes'");
  const dataDirectory = join(directory, "private data");
  const cliEntry = join(rootDirectory, "packages", "cli", "dist", "index.js");
  const argsFile = join(directory, "observed-args.json");
  try {
    await mkdir(join(rootDirectory, "packages", "cli", "dist"), { recursive: true });
    await writeFile(
      cliEntry,
      'import { writeFileSync } from "node:fs";\nexport async function runCli(args) { writeFileSync(process.env.BOCAL_TEST_ARGS_PATH, JSON.stringify(args)); return 0; }\n',
    );
    const launcher = await writeLauncher({ rootDirectory, dataDirectory });
    assert.equal((await lstat(launcher)).mode & 0o777, 0o700);
    await execFileAsync(launcher, ["doctor"], {
      cwd: directory,
      env: { ...process.env, BOCAL_TEST_ARGS_PATH: argsFile },
    });
    assert.deepEqual(JSON.parse(await readFile(argsFile, "utf8")), [
      "doctor",
      "--data-dir",
      dataDirectory,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("on darwin, the release image is fetched into the private data directory and read back from the CLI's location", async () => {
  const previous = [
    Object.getOwnPropertyDescriptor(process, "platform"),
    Object.getOwnPropertyDescriptor(process, "arch"),
  ];
  const calls = [];
  const root = await mkdtemp(join(tmpdir(), "bocal-m6-darwin-"));
  const dataDirectory = await mkdtemp(join(tmpdir(), "bocal-m6-data-"));
  // fixture: repository manifest == embedded manifest
  await mkdir(join(root, "images", "unkernel-aarch64-v1"), { recursive: true });
  await writeFile(
    join(root, "images", "unkernel-aarch64-v1", "manifest.json"),
    JSON.stringify(manifest),
  );
  await mkdir(join(root, "packages", "cli", "resources", "bocal-unkernel-aarch64-v1"), {
    recursive: true,
  });
  await writeFile(
    join(root, "packages", "cli", "resources", "bocal-unkernel-aarch64-v1", "manifest.json"),
    JSON.stringify(manifest),
  );

  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  Object.defineProperty(process, "arch", { configurable: true, value: "arm64" });
  try {
    // simulate the real CLI: "image fetch <id> --data-dir <D>" writes
    // <D>/images/<id>/bocal.erofs
    const runner = async (command, args) => {
      calls.push([command, args]);
      const marker = args.indexOf("--data-dir");
      if (marker >= 0) {
        const dataDir = args[marker + 1];
        await mkdir(join(dataDir, "images", "bocal-unkernel-aarch64-v1"), { recursive: true });
        await writeFile(
          join(dataDir, "images", "bocal-unkernel-aarch64-v1", "bocal.erofs"),
          imageBytes,
        );
      }
    };
    const record = await resolveImageSourceOrBuild({
      rootDirectory: root,
      manifest,
      runner,
      dataDirectory,
    });
    assert.equal(record.bytes.toString(), "pinned-image");
    // the fetch went through the built CLI into the private data directory
    const fetchCall = calls.find(([, args]) => args[1] === "image");
    assert.ok(fetchCall, "the darwin flow must run the built CLI image fetch");
    assert.deepEqual(fetchCall[1].slice(1, 4), ["image", "fetch", "bocal-unkernel-aarch64-v1"]);
    assert.ok(fetchCall[1].includes("--data-dir"));
    assert.equal(fetchCall[1][fetchCall[1].indexOf("--data-dir") + 1], dataDirectory);
    // and never invoked the Linux-only image builder
    assert.ok(
      calls.every(
        ([command, args]) => !(command === "pnpm" && args.includes("build:image:unkernel")),
      ),
    );
  } finally {
    for (const [index, descriptor] of previous.entries()) {
      const key = index === 0 ? "platform" : "arch";
      if (descriptor) Object.defineProperty(process, key, descriptor);
      else delete process[key];
    }
  }
});
