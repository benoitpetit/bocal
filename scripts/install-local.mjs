import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const IMAGE_ID = "bocal-unkernel-aarch64-v1";
const IMAGE_FILE = "bocal.erofs";
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const PNPM_VERSION = "11.29.0";
const ROOT_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function resolveInstallOptions(argv, rootDirectory) {
  let selectedDirectory;
  const options = argv[0] === "--" ? argv.slice(1) : argv;

  for (let index = 0; index < options.length; index += 1) {
    if (options[index] !== "--data-dir") {
      throw new Error(`Unknown installer option: ${options[index]}`);
    }
    if (selectedDirectory !== undefined) {
      throw new Error("--data-dir may be provided only once.");
    }

    const value = options[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error("--data-dir requires an absolute path.");
    }
    if (!isAbsolute(value)) {
      throw new Error("--data-dir requires an absolute path.");
    }
    selectedDirectory = value;
    index += 1;
  }

  const dataDirectory =
    selectedDirectory ?? join(resolve(rootDirectory), ".build", "local", "data");
  if (!isAbsolute(dataDirectory)) {
    throw new Error("The Bocal data directory must be an absolute path.");
  }
  return { dataDirectory: resolve(dataDirectory) };
}

export function assertSupportedHost(platform, arch) {
  const linuxX64 = platform === "linux" && arch === "x64";
  const darwinArm64 = platform === "darwin" && arch === "arm64";
  if (!linuxX64 && !darwinArm64) {
    throw new Error(
      "Bocal setup supports Linux x86_64 and macOS arm64; this platform is not supported.",
    );
  }
}

export function assertNonRootHostUser(effectiveUid) {
  if (effectiveUid === 0) {
    throw new Error("Bocal setup must run as an unprivileged user; do not run it as root.");
  }
}

export function assertPnpmVersion(version) {
  if (version !== PNPM_VERSION) {
    throw new Error(`Bocal requires pnpm ${PNPM_VERSION}; found ${version}.`);
  }
}

export function pnpmVersionFromUserAgent(userAgent) {
  const match = /^pnpm\/([0-9]+\.[0-9]+\.[0-9]+)(?:\s|$)/.exec(userAgent ?? "");
  if (!match?.[1]) {
    throw new Error("Run Bocal setup through the repository's pinned pnpm command.");
  }
  return match[1];
}

export function assertNodeVersion(version) {
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  if (!Number.isSafeInteger(major) || major < 24) {
    throw new Error(`Bocal local setup requires Node.js 24 or newer; found ${version}.`);
  }
}

export function verifyImageBytes(imageBytes, manifest) {
  if (!(Buffer.isBuffer(imageBytes) || imageBytes instanceof Uint8Array)) {
    throw new Error("The local guest image must be a byte buffer.");
  }
  if (manifest?.id !== IMAGE_ID || manifest.rootfs?.file !== IMAGE_FILE) {
    throw new Error("The local guest image identity does not match the pinned Bocal image.");
  }

  const { size_bytes: expectedSize, sha256: expectedDigest } = manifest.rootfs;
  if (
    !Number.isSafeInteger(expectedSize) ||
    expectedSize < 1 ||
    expectedSize > MAX_IMAGE_BYTES ||
    !/^[a-f0-9]{64}$/.test(expectedDigest ?? "")
  ) {
    throw new Error("The pinned image manifest has an invalid rootfs declaration.");
  }
  if (imageBytes.byteLength !== expectedSize) {
    throw new Error("The local guest image size differs from the pinned manifest.");
  }

  const actualDigest = createHash("sha256").update(imageBytes).digest("hex");
  if (actualDigest !== expectedDigest) {
    throw new Error("The local guest image digest differs from the pinned manifest.");
  }

  return { asset: manifest.rootfs, bytes: imageBytes };
}

function isMissing(error) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function assertProtectedCacheParent(
  metadata,
  directoryPath,
  {
    currentUid = typeof process.getuid === "function" ? process.getuid() : undefined,
    systemRootUid = 0,
  } = {},
) {
  const isSticky = (metadata.mode & 0o1000) !== 0;
  const isWritableByOthers = (metadata.mode & 0o022) !== 0;
  const isWritableByOwner = (metadata.mode & 0o200) !== 0;
  const isTrustedOwner =
    metadata.uid === systemRootUid || (currentUid !== undefined && metadata.uid === currentUid);
  const isSystemTempDirectory =
    isSticky && directoryPath !== undefined && resolve(directoryPath) === resolve(tmpdir());
  if (
    (!isSticky && (isWritableByOthers || (isWritableByOwner && !isTrustedOwner))) ||
    (isSticky && !isTrustedOwner && !isSystemTempDirectory)
  ) {
    throw new Error("The Bocal cache path has a parent another account can change.");
  }
}

async function ensurePrivateDirectory(directoryPath) {
  const absolutePath = resolve(directoryPath);
  if (
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_DIRECTORY !== "number" ||
    typeof constants.O_NONBLOCK !== "number"
  ) {
    throw new Error("This host cannot safely create the private Bocal image cache.");
  }
  const { root } = parse(absolutePath);
  if (absolutePath === root) {
    throw new Error("The Bocal cache directory cannot be the filesystem root.");
  }

  const openDirectoryFlags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const segments = absolutePath.slice(root.length).split(sep).filter(Boolean);
  let currentPath = root;
  let handle = await open(root, openDirectoryFlags);
  try {
    const systemRootUid = (await handle.stat()).uid;
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    for (const segment of segments) {
      assertProtectedCacheParent(await handle.stat(), currentPath, { currentUid, systemRootUid });
      currentPath = join(currentPath, segment);
      try {
        await mkdir(currentPath, { mode: 0o700 });
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "EEXIST"
        ) {
          throw error;
        }
      }

      const childHandle = await open(currentPath, openDirectoryFlags);
      if (!(await childHandle.stat()).isDirectory()) {
        await childHandle.close();
        throw new Error("The Bocal cache path must contain only real directories.");
      }
      await handle.close();
      handle = childHandle;
    }

    const metadata = await handle.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!metadata.isDirectory() || (uid !== undefined && metadata.uid !== uid)) {
      throw new Error("The Bocal cache directory must be a real directory owned by this user.");
    }
    await handle.chmod(0o700);
    const verified = await handle.stat();
    if ((verified.mode & 0o777) !== 0o700) {
      throw new Error("The Bocal cache directory could not be restricted to mode 0700.");
    }
  } finally {
    await handle.close();
  }
  return absolutePath;
}

export async function readImageSource(sourcePath, manifest) {
  if (
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_NONBLOCK !== "number" ||
    typeof constants.O_RDONLY !== "number"
  ) {
    throw new Error("This host cannot safely open the local guest image.");
  }

  const handle = await open(
    sourcePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (uid !== undefined && metadata.uid !== uid) ||
      metadata.size < 1 ||
      metadata.size > MAX_IMAGE_BYTES
    ) {
      throw new Error("The local guest image must be one bounded regular file owned by this user.");
    }
    return verifyImageBytes(await handle.readFile(), manifest);
  } finally {
    await handle.close();
  }
}

export async function installImageCache({ dataDirectory, imageBytes, manifestBytes, manifest }) {
  const verified = verifyImageBytes(imageBytes, manifest);
  const parsedManifest = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes),
  );
  if (
    parsedManifest.id !== manifest.id ||
    parsedManifest.rootfs?.file !== manifest.rootfs.file ||
    parsedManifest.rootfs?.size_bytes !== manifest.rootfs.size_bytes ||
    parsedManifest.rootfs?.sha256 !== manifest.rootfs.sha256
  ) {
    throw new Error("The copied image manifest differs from the verified image identity.");
  }

  const privateDataDirectory = await ensurePrivateDirectory(dataDirectory);
  const imagesDirectory = await ensurePrivateDirectory(join(privateDataDirectory, "images"));
  const imageDirectory = join(imagesDirectory, manifest.id);
  try {
    await lstat(imageDirectory);
    throw new Error("An image cache already exists; verify it before replacing any files.");
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  const stagingDirectory = await mkdtemp(join(imagesDirectory, ".bocal-image-install-"));
  try {
    await chmod(stagingDirectory, 0o700);
    const imagePath = join(stagingDirectory, verified.asset.file);
    const manifestPath = join(stagingDirectory, "manifest.json");
    await writeFile(imagePath, verified.bytes, { flag: "wx", mode: 0o600 });
    await writeFile(manifestPath, manifestBytes, { flag: "wx", mode: 0o600 });
    await chmod(imagePath, 0o600);
    await chmod(manifestPath, 0o600);
    await rename(stagingDirectory, imageDirectory);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }

  return { imageDirectory };
}

export async function writeLauncher({ rootDirectory, dataDirectory }) {
  const root = resolve(rootDirectory);
  const data = resolve(dataDirectory);
  const binDirectory = await ensurePrivateDirectory(join(root, ".build", "local", "bin"));
  const launcherPath = join(binDirectory, "bocal");
  const cliEntrypoint = join(root, "packages", "cli", "dist", "index.js");
  const source = [
    "#!/usr/bin/env node",
    `import { runCli } from ${JSON.stringify(pathToFileURL(cliEntrypoint).href)};`,
    `process.exitCode = await runCli([...process.argv.slice(2), "--data-dir", ${JSON.stringify(data)}]);`,
    "",
  ].join("\n");

  try {
    const existing = await lstat(launcherPath);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !existing.isFile() ||
      existing.isSymbolicLink() ||
      existing.nlink !== 1 ||
      (uid !== undefined && existing.uid !== uid)
    ) {
      throw new Error(
        "The existing Bocal launcher path is not one regular file owned by this user.",
      );
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  const temporaryPath = join(binDirectory, `.bocal-${process.pid}-${Date.now()}.tmp`);
  try {
    await writeFile(temporaryPath, source, { flag: "wx", mode: 0o700 });
    await chmod(temporaryPath, 0o700);
    await rename(temporaryPath, launcherPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return launcherPath;
}

export async function installGlobalLink({
  homeDirectory,
  launcherPath,
  binDirectory = join(homeDirectory, ".local", "bin"),
  environmentPath = process.env.PATH ?? "",
}) {
  const privateBin = await ensurePrivateDirectory(binDirectory);
  const linkPath = join(privateBin, "bocal");
  const target = resolve(launcherPath);
  let created = false;
  let preserved = false;

  try {
    const existing = await lstat(linkPath);
    if (existing.isSymbolicLink()) {
      const current = await realpath(linkPath).catch(() => undefined);
      if (current !== undefined && resolve(current) === target) {
        created = false;
      } else {
        preserved = true;
      }
    } else {
      preserved = true;
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
    await symlink(target, linkPath);
    created = true;
  }

  const entries = environmentPath
    .split(":")
    .filter(Boolean)
    .map((entry) => resolve(entry));
  const pathWarning = !entries.includes(resolve(privateBin));
  const warning = preserved
    ? `An existing ${linkPath} was preserved; it was not replaced.`
    : undefined;
  return { linkPath, created, preserved, pathWarning, ...(warning ? { warning } : {}) };
}

function runProcess(command, args, { cwd }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolvePromise(undefined);
      } else {
        reject(new Error(`${command} exited with ${signal ?? code ?? "unknown status"}.`));
      }
    });
  });
}

export async function resolveImageSourceOrBuild({
  rootDirectory,
  manifest,
  runner = runProcess,
  dataDirectory,
}) {
  const root = resolve(rootDirectory);
  const candidates = [
    join(root, ".build", "unkernel-image", "distro", IMAGE_FILE),
    join(root, ".build", "release", IMAGE_ID, IMAGE_FILE),
  ];
  for (const candidate of candidates) {
    try {
      await lstat(candidate);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    return readImageSource(candidate, manifest);
  }

  if (process.platform === "linux" && process.arch === "x64") {
    await runner("pnpm", ["build:image:unkernel"], { cwd: root });
    return readImageSource(candidates[0], manifest);
  }
  // macOS arm64 cannot run the pinned image builder: fetch the official
  // release through the built CLI into the private data directory — the CLI
  // writes images/<id>/<asset> there — and read it back from that location.
  if (dataDirectory === undefined) {
    throw new Error("The darwin setup requires a data directory for the image fetch.");
  }
  const cliEntrypoint = resolve(root, "packages", "cli", "dist", "index.js");
  await runner(
    process.execPath,
    [cliEntrypoint, "image", "fetch", IMAGE_ID, "--data-dir", dataDirectory],
    { cwd: root },
  );
  return readImageSource(join(dataDirectory, "images", IMAGE_ID, IMAGE_FILE), manifest);
}

async function runCliCommand(runner, rootDirectory, cliEntrypoint, dataDirectory, args) {
  await runner(process.execPath, [cliEntrypoint, "--data-dir", dataDirectory, ...args], {
    cwd: rootDirectory,
  });
}

export async function installLocal({
  rootDirectory = ROOT_DIRECTORY,
  dataDirectory,
  runner = runProcess,
} = {}) {
  assertNonRootHostUser(typeof process.geteuid === "function" ? process.geteuid() : undefined);
  assertNodeVersion(process.versions.node);
  assertSupportedHost(process.platform, process.arch);

  const root = resolve(rootDirectory);
  const selected = resolveInstallOptions(
    dataDirectory === undefined ? [] : ["--data-dir", dataDirectory],
    root,
  ).dataDirectory;
  assertPnpmVersion(pnpmVersionFromUserAgent(process.env.npm_config_user_agent));
  await runner("pnpm", ["install", "--frozen-lockfile"], { cwd: root });
  await runner("pnpm", ["--filter", "@bocal/cli...", "build"], { cwd: root });

  const repositoryManifestPath = join(root, "images", "unkernel-aarch64-v1", "manifest.json");
  const embeddedManifestPath = join(
    root,
    "packages",
    "cli",
    "resources",
    IMAGE_ID,
    "manifest.json",
  );
  const [manifestBytes, embeddedManifestBytes] = await Promise.all([
    readFile(repositoryManifestPath),
    readFile(embeddedManifestPath),
  ]);
  if (!manifestBytes.equals(embeddedManifestBytes)) {
    throw new Error("The CLI image trust root differs from the repository image manifest.");
  }
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  const privateDataDirectory = await ensurePrivateDirectory(selected);
  await ensurePrivateDirectory(join(privateDataDirectory, "images"));
  const imageDirectory = join(privateDataDirectory, "images", manifest.id);

  let cacheAlreadyExisted = false;
  try {
    const cacheInfo = await lstat(imageDirectory);
    if (!cacheInfo.isDirectory() || cacheInfo.isSymbolicLink()) {
      throw new Error("The existing image cache path is not a real directory.");
    }
    cacheAlreadyExisted = true;
  } catch (error) {
    if (!isMissing(error)) throw error;
    const { bytes: imageBytes } = await resolveImageSourceOrBuild({
      rootDirectory: root,
      manifest,
      runner,
      dataDirectory: privateDataDirectory,
    });
    await installImageCache({
      dataDirectory: privateDataDirectory,
      imageBytes,
      manifestBytes,
      manifest,
    });
  }

  const cliEntrypoint = join(root, "packages", "cli", "dist", "index.js");
  try {
    await runCliCommand(runner, root, cliEntrypoint, privateDataDirectory, [
      "image",
      "verify",
      manifest.id,
    ]);
  } catch (error) {
    if (cacheAlreadyExisted) {
      throw new Error("The existing image cache is invalid; refusing to overwrite it.", {
        cause: error,
      });
    }
    throw error;
  }
  await runCliCommand(runner, root, cliEntrypoint, privateDataDirectory, ["doctor"]);
  const launcherPath = await writeLauncher({
    rootDirectory: root,
    dataDirectory: privateDataDirectory,
  });
  return { dataDirectory: privateDataDirectory, imageId: manifest.id, launcherPath };
}

async function main(argv) {
  try {
    const { dataDirectory } = resolveInstallOptions(argv, ROOT_DIRECTORY);
    const result = await installLocal({ rootDirectory: ROOT_DIRECTORY, dataDirectory });
    const globalLink = await installGlobalLink({
      homeDirectory: homedir(),
      launcherPath: result.launcherPath,
    });
    const config = {
      mcpServers: {
        bocal: { command: result.launcherPath, args: ["serve", "--stdio"] },
      },
    };
    process.stdout.write(
      `\nBocal local setup ready (${result.imageId}).\nCLI: ${globalLink.linkPath}\nMCP stdio configuration:\n${JSON.stringify(config, null, 2)}\n${globalLink.warning ? `Warning: ${globalLink.warning}\n` : ""}${globalLink.pathWarning ? `Warning: add ${join(homedir(), ".local", "bin")} to PATH to use \`bocal\` directly.\n` : ""}`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown setup failure";
    process.stderr.write(`Bocal local setup failed: ${message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
