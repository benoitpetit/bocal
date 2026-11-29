import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE_DIR = resolve(ROOT, "images/unkernel-aarch64-v1");
const LEGAL_ROOT = resolve(ROOT, ".build/legal");
const RECIPE_ROOT = resolve(LEGAL_ROOT, "alpine-aports");
const UPSTREAM_ROOT = resolve(LEGAL_ROOT, "upstream");
const SOURCE_ROOT = resolve(LEGAL_ROOT, "image-source");
const SOURCE_ARCHIVE = resolve(LEGAL_ROOT, "bocal-image-source.tar.zst");
const SOURCE_REPORT = resolve(LEGAL_ROOT, "bocal-image-source.json");
const APORTS_API = "https://gitlab.alpinelinux.org/api/v4/projects/alpine%2Faports";
const SPDX_LICENSE_ROOT = resolve(ROOT, "docs/licenses/unkernel/spdx-3.29.0");

function run(program, args, options = {}) {
  const result = spawnSync(program, args, {
    cwd: options.cwd ?? ROOT,
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: options.inherit ? "inherit" : "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${program} ${args.join(" ")} failed: ${result.stderr ?? ""}`);
  }
  return result.stdout ?? "";
}

function digest(bytes, algorithm = "sha256") {
  return createHash(algorithm).update(bytes).digest("hex");
}

export function alpineSourceFallbackUrls(source, alpineBranch) {
  if (
    !source ||
    typeof source.file !== "string" ||
    source.file !== basename(source.file) ||
    !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/.test(source.file)
  ) {
    return [];
  }

  let sourceUrl;
  try {
    sourceUrl = new URL(source.url);
  } catch {
    return [];
  }
  if (
    sourceUrl.protocol !== "https:" ||
    sourceUrl.port ||
    sourceUrl.username ||
    sourceUrl.password
  ) {
    return [];
  }

  const branch =
    typeof alpineBranch === "string" && /^\d+\.\d+$/.test(alpineBranch) ? alpineBranch : undefined;
  const isAlpineGitLabArchive =
    sourceUrl.hostname === "gitlab.alpinelinux.org" && sourceUrl.pathname.includes("/-/archive/");
  if (!isAlpineGitLabArchive && !branch) return [];

  const mirrors = [
    ...(branch ? [`https://distfiles.alpinelinux.org/distfiles/v${branch}`] : []),
    "https://distfiles.alpinelinux.org/distfiles/edge",
  ];
  return mirrors.map((mirror) => `${mirror}/${encodeURIComponent(source.file)}`);
}

async function digestFile(path, algorithm = "sha256") {
  return digest(await readFile(path), algorithm);
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateSafeRelativePath(path) {
  if (
    typeof path !== "string" ||
    path.length < 1 ||
    path.length > 1024 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((part) => part === ".." || part === "." || part === "")
  ) {
    throw new Error(`Source bundle contains an unsafe relative path: ${String(path)}`);
  }
  return path;
}

function validateImageSourceInputs({ packageLock, sourceInputs, manifest }) {
  assert.equal(sourceInputs.schema_version, 1, "unsupported Alpine source-input schema");
  assert.equal(
    packageLock.image_id,
    manifest.id,
    "Alpine package lock image ID differs from manifest",
  );
  assert.equal(
    sourceInputs.image_id,
    manifest.id,
    "Alpine source lock image ID differs from manifest",
  );
  assert.equal(
    packageLock.image_digest,
    manifest.image_digest,
    "Alpine package lock image digest differs from manifest",
  );
  assert.equal(
    sourceInputs.image_digest,
    manifest.image_digest,
    "Alpine source lock image digest differs from manifest",
  );
  assert.equal(
    packageLock.rootfs_sha256,
    manifest.rootfs?.sha256,
    "Alpine package lock rootfs hash differs from manifest",
  );
  assert.equal(
    sourceInputs.rootfs_sha256,
    manifest.rootfs?.sha256,
    "Alpine source lock rootfs hash differs from manifest",
  );
  assert.equal(sourceInputs.aports_repository, "https://gitlab.alpinelinux.org/alpine/aports");
  assert.ok(
    Array.isArray(packageLock.packages) && packageLock.packages.length > 0,
    "Alpine package lock is empty",
  );
  assert.ok(Array.isArray(sourceInputs.recipes), "Alpine source lock has no recipes");

  const recipeByKey = new Map();
  for (const recipe of sourceInputs.recipes) {
    const key = `${recipe.origin}\0${recipe.commit}`;
    if (recipeByKey.has(key))
      throw new Error(`Alpine source lock duplicates recipe ${recipe.origin}@${recipe.commit}.`);
    if (
      !/^[a-z0-9][a-z0-9+_.-]{0,127}$/.test(recipe.origin) ||
      !/^[a-f0-9]{40}$/.test(recipe.commit)
    ) {
      throw new Error("Alpine source lock has a malformed recipe identity.");
    }
    if (!recipe.recipe_files.some((file) => file.path === "APKBUILD" && file.type === "file")) {
      throw new Error(`Alpine source recipe is missing APKBUILD: ${recipe.origin}.`);
    }
    for (const file of recipe.recipe_files) validateSafeRelativePath(file.path);
    for (const source of recipe.upstream_sources) {
      validateSafeRelativePath(source.file);
      let url;
      try {
        url = new URL(source.url);
      } catch {
        throw new Error(`Alpine source URL is invalid for ${recipe.origin}/${source.file}.`);
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        !/^[a-f0-9]{128}$/.test(source.sha512)
      ) {
        throw new Error(
          `Alpine source ${recipe.origin}/${source.file} is not pinned to HTTPS and SHA-512.`,
        );
      }
    }
    recipeByKey.set(key, recipe);
  }

  const packageKeys = new Set();
  const gplPackages = [];
  for (const pkg of packageLock.packages) {
    const key = `${pkg.origin}\0${pkg.source_commit}`;
    const recipe = recipeByKey.get(key);
    if (
      !recipe?.packages.some(
        (item) =>
          item.name === pkg.name && item.version === pkg.version && item.license === pkg.license,
      )
    ) {
      throw new Error(
        `Alpine package source is missing or mismatched: ${pkg.name}@${pkg.version}.`,
      );
    }
    packageKeys.add(`${pkg.name}\0${pkg.version}`);
    if (/\bGPL-/i.test(pkg.license)) {
      if (recipe.upstream_sources.length === 0) {
        throw new Error(`GPL package source is missing upstream source files: ${pkg.name}.`);
      }
      gplPackages.push(pkg);
    }
  }
  const recipePackageKeys = new Set(
    sourceInputs.recipes.flatMap((recipe) =>
      recipe.packages.map((pkg) => `${pkg.name}\0${pkg.version}`),
    ),
  );
  if (
    packageKeys.size !== recipePackageKeys.size ||
    [...packageKeys].some((key) => !recipePackageKeys.has(key))
  ) {
    throw new Error(
      "Alpine source lock package coverage differs from the installed package inventory.",
    );
  }
  return {
    recipe_count: recipeByKey.size,
    gpl_package_count: gplPackages.length,
    upstream_source_count: sourceInputs.recipes.reduce(
      (count, recipe) => count + recipe.upstream_sources.length,
      0,
    ),
  };
}

async function verifySpdxLicenseTexts({ packageLock, manifest, licenseRoot = SPDX_LICENSE_ROOT }) {
  const readme = await readFile(resolve(licenseRoot, "README.md"), "utf8");
  const declared = new Map(
    [...readme.matchAll(/^\| `([^`]+)` \| `([a-f0-9]{64})` \|\s*$/gm)].map((match) => [
      match[1],
      match[2],
    ]),
  );
  const expressions = [
    ...packageLock.packages.map((pkg) => pkg.license),
    ...(manifest.dependencies ?? []).map((dependency) => dependency.license),
  ];
  const required = new Set();
  for (const expression of expressions) {
    if (typeof expression !== "string" || expression.startsWith("Mixed;")) continue;
    for (const id of expression.match(/[A-Za-z0-9][A-Za-z0-9.-]*/g) ?? []) {
      if (!["AND", "OR", "WITH"].includes(id)) required.add(id);
    }
  }
  for (const id of [...required].sort(compareText)) {
    const expected = declared.get(id);
    if (!expected) throw new Error(`SPDX license text is not recorded for ${id}.`);
    const bytes = await readFile(resolve(licenseRoot, `${id}.txt`));
    if (digest(bytes) !== expected) throw new Error(`SPDX license text hash differs for ${id}.`);
  }
  return [...required].sort(compareText);
}

async function inventoryFiles(directory, base = directory) {
  const output = [];
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    compareText(a.name, b.name),
  );
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    const name = validateSafeRelativePath(relative(base, path).split(sep).join("/"));
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      output.push({ path: name, type: "symlink", target: await readlink(path) });
    } else if (info.isDirectory()) {
      output.push(...(await inventoryFiles(path, base)));
    } else if (info.isFile()) {
      const bytes = await readFile(path);
      output.push({
        path: name,
        type: "file",
        size_bytes: bytes.byteLength,
        sha256: digest(bytes),
      });
    } else {
      throw new Error(`Source bundle contains a special file: ${name}`);
    }
  }
  return output;
}

async function assertRecipeDirectory(directory, recipe) {
  try {
    const rootInfo = await lstat(directory);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return false;
    const measured = await inventoryFiles(directory);
    assert.deepEqual(
      measured,
      recipe.recipe_files,
      `Alpine recipe contents differ from the pinned source lock: ${recipe.origin}`,
    );
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    if (error instanceof assert.AssertionError) return false;
    throw error;
  }
}

function validateArchiveEntries(archivePath, recipe) {
  const { commit, origin } = recipe;
  const entries = run("tar", ["-tzf", archivePath]).split(/\r?\n/).filter(Boolean);
  if (entries.length === 0) throw new Error(`Alpine recipe archive is empty: ${origin}@${commit}.`);
  const expected = new Map(recipe.recipe_files.map((file) => [file.path, file]));
  const seen = new Set();
  for (const entry of entries) {
    const clean = entry.replace(/\/$/, "");
    if (clean.startsWith("/") || clean.split("/").includes("..")) {
      throw new Error(`Alpine recipe archive contains an unsafe path: ${entry}`);
    }
    const parts = clean.split("/");
    if (!parts[0]?.startsWith(`aports-${commit}`)) {
      throw new Error(`Alpine recipe archive does not match commit ${commit}.`);
    }
    if (parts.length > 1 && parts[1] !== "main") {
      throw new Error(`Alpine recipe archive contains an unexpected path: ${entry}`);
    }
    if (parts.length > 2 && parts[2] !== origin) {
      throw new Error(`Alpine recipe archive contains another package: ${entry}`);
    }
    if (parts.length > 3 && !entry.endsWith("/")) {
      const path = parts.slice(3).join("/");
      const item = expected.get(path);
      if (!item) throw new Error(`Alpine recipe archive contains an unpinned file: ${entry}`);
      seen.add(path);
    }
  }
  const verboseEntries = run("tar", ["-tvzf", archivePath]).split(/\r?\n/).filter(Boolean);
  for (const entry of verboseEntries) {
    if (!entry.startsWith("l")) continue;
    const fields = entry.trim().split(/\s+/);
    const arrow = fields.indexOf("->");
    if (arrow < 2 || arrow + 1 >= fields.length)
      throw new Error("Alpine recipe archive has a malformed symlink entry.");
    const archivePathname = fields[arrow - 1] ?? "";
    const parts = archivePathname.split("/");
    const path = parts.slice(3).join("/");
    const target = fields[arrow + 1] ?? "";
    const expectedLink = expected.get(path);
    if (expectedLink?.type !== "symlink" || expectedLink.target !== target) {
      throw new Error(`Alpine recipe archive symlink differs from the pinned source lock: ${path}`);
    }
    const resolvedTarget = resolve(dirname(resolve("/recipe", path)), target);
    if (
      target.startsWith("/") ||
      (resolvedTarget !== "/recipe" && !resolvedTarget.startsWith("/recipe/")) ||
      [...expected.keys()].some((candidate) => candidate.startsWith(`${path}/`))
    ) {
      throw new Error(`Alpine recipe archive contains an unsafe symlink: ${path}`);
    }
  }
  if ([...expected.keys()].some((path) => !seen.has(path))) {
    throw new Error(`Alpine recipe archive is missing pinned files for ${origin}@${commit}.`);
  }
}

async function fetchRecipeArchive(recipe) {
  const destination = resolve(RECIPE_ROOT, `${recipe.origin}-${recipe.commit}`);
  if (await assertRecipeDirectory(destination, recipe)) return destination;

  const temporaryRoot = resolve(LEGAL_ROOT, "download-tmp");
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const archivePath = resolve(temporaryRoot, `aports-${recipe.origin}-${recipe.commit}.tar.gz`);
  const commitInfoPath = resolve(temporaryRoot, `aports-${recipe.commit}.json`);
  const commitInfoUrl = `${APORTS_API}/repository/commits/${recipe.commit}`;
  const archiveUrl = `${APORTS_API}/repository/archive.tar.gz?sha=${recipe.commit}&path=main%2F${encodeURIComponent(recipe.origin)}`;
  const curlArgs = [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--proto",
    "=https",
    "--proto-redir",
    "=https",
    "--max-redirs",
    "3",
    "--connect-timeout",
    "10",
    "--max-time",
    "60",
    "--retry",
    "2",
  ];
  run("curl", [...curlArgs, "--output", commitInfoPath, commitInfoUrl]);
  const commitInfo = JSON.parse(await readFile(commitInfoPath, "utf8"));
  if (commitInfo.id !== recipe.commit)
    throw new Error(`Alpine API returned another commit for ${recipe.origin}.`);
  run("curl", [...curlArgs, "--output", archivePath, archiveUrl]);
  validateArchiveEntries(archivePath, recipe);

  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true, mode: 0o700 });
  run("tar", [
    "--no-same-owner",
    "--no-same-permissions",
    "--strip-components=3",
    "-xzf",
    archivePath,
    "-C",
    destination,
  ]);
  if (!(await assertRecipeDirectory(destination, recipe))) {
    throw new Error(
      `Alpine recipe archive does not match recorded files for ${recipe.origin}@${recipe.commit}.`,
    );
  }
  return destination;
}

export async function fetchVerifiedSourceArchive({
  urls,
  expectedSha512,
  destination,
  temporary,
  download,
}) {
  const failures = [];
  for (const url of urls) {
    await rm(temporary, { force: true });
    try {
      await download(url, temporary);
      const measured = await digestFile(temporary, "sha512");
      if (measured !== expectedSha512) {
        throw new Error(`SHA-512 mismatch (expected ${expectedSha512}, got ${measured}).`);
      }
    } catch (error) {
      failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    await rename(temporary, destination);
    return url;
  }

  await rm(temporary, { force: true });
  throw new Error(`No source URL returned the pinned archive: ${failures.join("; ")}`);
}

function alpineReleaseBranch(manifest) {
  const source = manifest?.rootfs?.source;
  const match = typeof source === "string" ? /\/alpine\/v(\d+\.\d+)\//.exec(source) : null;
  if (!match) throw new Error("Image manifest does not pin an Alpine release branch.");
  return match[1];
}

async function fetchUpstreamSource(source, alpineBranch) {
  const destination = resolve(UPSTREAM_ROOT, source.file);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  if (
    await lstat(destination)
      .then((info) => info.isFile() && info.nlink === 1)
      .catch(() => false)
  ) {
    if ((await digestFile(destination, "sha512")) === source.sha512) return destination;
  }
  const temporary = `${destination}.part-${process.pid}`;
  const curlArgs = [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--proto",
    "=https",
    "--proto-redir",
    "=https",
    "--max-redirs",
    "3",
    "--connect-timeout",
    "10",
    "--max-time",
    "120",
    "--retry",
    "2",
  ];
  const urls = [source.url, ...alpineSourceFallbackUrls(source, alpineBranch)];
  let downloadedFrom;
  try {
    downloadedFrom = await fetchVerifiedSourceArchive({
      urls,
      expectedSha512: source.sha512,
      destination,
      temporary,
      download: (url, path) => run("curl", [...curlArgs, "--output", path, url]),
    });
  } catch (error) {
    throw new Error(
      `Could not fetch Alpine source archive ${source.file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (downloadedFrom !== source.url) {
    process.stderr.write(
      `bocal: ${source.file} was fetched from the official Alpine distfiles mirror after its pinned URL failed.\n`,
    );
  }
  return destination;
}

async function copyRequiredFile(source, destination) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await cp(source, destination, { recursive: true, force: true, verbatimSymlinks: true });
}

async function writeText(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, value, { mode: 0o600 });
}

function sourceArchiveNote({ manifest, provenance, sourceInputs }) {
  return (
    `# Bocal image corresponding source\n\n` +
    `This source bundle corresponds to image \`${manifest.id}\` (image digest \`${manifest.image_digest}\`, rootfs SHA-256 \`${manifest.rootfs.sha256}\`). It contains the Alpine package source recipes and original source archives identified by the exact package build commits recorded in the rootfs APK database.\n\n` +
    `The package-specific source inputs are under \`alpine/aports/\` and \`alpine/upstream/\`. Canonical SPDX license texts and Bocal's third-party inventory are under \`notices/\`. Source archives were SHA-512 checked against their exact Alpine APKBUILD files before packaging.\n\n` +
    `The complete Bocal source snapshot is \`bocal-source.tar\`. The Unkernel source snapshot at commit \`${provenance.unkernel_source_commit}\` is \`unkernel-source.tar\`; Bocal's guest-specific image recipe is in the Bocal snapshot. The pinned Alpine minirootfs input is \`alpine/alpine-minirootfs-3.24.4-aarch64.tar.gz\`.\n\n` +
    `To reproduce the guest image, extract \`bocal-source.tar\`, install the documented local build prerequisites, and run \`pnpm install --frozen-lockfile && pnpm build:image:unkernel\` on Linux x86_64. The build checks all pinned downloads. The package source archive is provided for source access; rebuilding every Alpine package from source is not required to rebuild the image from Alpine's pinned minirootfs.\n\n` +
    `The npm package \`unkernel\` is a separately distributed runtime dependency and is not embedded in \`bocal.erofs\`; this image bundle does not claim to clear a future Bocal CLI binary package release.\n\n` +
    `Package recipe groups: ${sourceInputs.recipes.length}. GPL-covered installed packages: ${provenance.gpl_packages.length}.\n`
  );
}

async function ensureDirectoryIsPrivate(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`Legal build directory is not a real directory: ${path}`);
  }
  await chmod(path, 0o700);
  const secured = await lstat(path);
  if ((secured.mode & 0o077) !== 0) {
    throw new Error(`Legal build directory is not private: ${path}`);
  }
}

async function buildImageSourceBundle() {
  const [manifest, packageLock, sourceInputs] = await Promise.all([
    readFile(resolve(IMAGE_DIR, "manifest.json"), "utf8").then(JSON.parse),
    readFile(resolve(IMAGE_DIR, "alpine-packages.lock.json"), "utf8").then(JSON.parse),
    readFile(resolve(IMAGE_DIR, "alpine-source-inputs.lock.json"), "utf8").then(JSON.parse),
  ]);
  const evidence = validateImageSourceInputs({ packageLock, sourceInputs, manifest });
  const spdxLicenseIds = await verifySpdxLicenseTexts({ packageLock, manifest });
  const alpineBranch = alpineReleaseBranch(manifest);
  await ensureDirectoryIsPrivate(LEGAL_ROOT);
  await ensureDirectoryIsPrivate(RECIPE_ROOT);
  await ensureDirectoryIsPrivate(UPSTREAM_ROOT);

  for (const recipe of sourceInputs.recipes) {
    await fetchRecipeArchive(recipe);
    for (const source of recipe.upstream_sources) {
      await fetchUpstreamSource(source, alpineBranch);
    }
  }

  const alpineTarballInput = manifest.dependencies.find(
    (dependency) => dependency.name === "Alpine minirootfs",
  );
  if (!alpineTarballInput || !/^[a-f0-9]{64}$/.test(alpineTarballInput.sha256)) {
    throw new Error("Image manifest does not pin the Alpine minirootfs source archive.");
  }
  const alpineTarballName = "alpine-minirootfs-3.24.4-aarch64.tar.gz";
  const alpineTarball = resolve(ROOT, ".build/unkernel-source/vendor/downloads", alpineTarballName);
  if ((await digestFile(alpineTarball)) !== alpineTarballInput.sha256) {
    throw new Error(
      "Pinned Alpine minirootfs source archive is missing or has a SHA-256 mismatch.",
    );
  }

  const unkernelSourceRoot = resolve(ROOT, ".build/unkernel-source");
  const unkernelCommit = run("git", ["-C", unkernelSourceRoot, "rev-parse", "HEAD"]).trim();
  assert.equal(
    unkernelCommit,
    manifest.source_commits?.[0],
    "Unkernel checkout differs from the image source commit",
  );
  const bocalStatus = run("git", [
    "-C",
    ROOT,
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]).trim();
  if (bocalStatus)
    throw new Error(
      "A clean committed Bocal source tree is required to create the image source bundle.",
    );

  const sourceTemp = `${SOURCE_ARCHIVE}.tmp-${process.pid}`;
  const sourceTar = resolve(LEGAL_ROOT, `image-source-${process.pid}.tar`);
  const bocalTar = resolve(LEGAL_ROOT, `bocal-source-${process.pid}.tar`);
  const unkernelTar = resolve(LEGAL_ROOT, `unkernel-source-${process.pid}.tar`);
  await rm(SOURCE_ROOT, { recursive: true, force: true });
  await mkdir(SOURCE_ROOT, { recursive: true, mode: 0o700 });
  const stageAlpine = resolve(SOURCE_ROOT, "alpine");
  const stageNotices = resolve(SOURCE_ROOT, "notices");
  const stageRecipes = resolve(stageAlpine, "aports");
  const stageUpstream = resolve(stageAlpine, "upstream");
  await mkdir(stageRecipes, { recursive: true });
  await mkdir(stageUpstream, { recursive: true });

  run("git", ["-C", ROOT, "archive", "--format=tar", "--output", bocalTar, "HEAD"]);
  run("git", [
    "-C",
    unkernelSourceRoot,
    "archive",
    "--format=tar",
    "--output",
    unkernelTar,
    "HEAD",
  ]);
  await copyRequiredFile(bocalTar, resolve(SOURCE_ROOT, "bocal-source.tar"));
  await copyRequiredFile(unkernelTar, resolve(SOURCE_ROOT, "unkernel-source.tar"));
  await copyRequiredFile(alpineTarball, resolve(stageAlpine, alpineTarballName));
  await copyRequiredFile(
    resolve(IMAGE_DIR, "manifest.json"),
    resolve(SOURCE_ROOT, "image-manifest.json"),
  );
  await copyRequiredFile(
    resolve(IMAGE_DIR, "alpine-packages.lock.json"),
    resolve(stageAlpine, "installed-packages.lock.json"),
  );
  await copyRequiredFile(
    resolve(IMAGE_DIR, "alpine-source-inputs.lock.json"),
    resolve(stageAlpine, "source-inputs.lock.json"),
  );
  await copyRequiredFile(resolve(ROOT, "LICENSE"), resolve(stageNotices, "Bocal-MIT.txt"));
  await copyRequiredFile(
    resolve(ROOT, "docs/licenses/unkernel/THIRD-PARTY.md"),
    resolve(stageNotices, "THIRD-PARTY.md"),
  );
  await copyRequiredFile(
    resolve(ROOT, "docs/licenses/unkernel/spdx-3.29.0"),
    resolve(stageNotices, "spdx-3.29.0"),
  );
  await copyRequiredFile(
    resolve(ROOT, "docs/sbom/bocal-guest.cdx.json"),
    resolve(SOURCE_ROOT, "bocal-guest.cdx.json"),
  );

  for (const recipe of sourceInputs.recipes) {
    const name = `${recipe.origin}@${recipe.commit}`;
    await copyRequiredFile(
      resolve(RECIPE_ROOT, `${recipe.origin}-${recipe.commit}`),
      resolve(stageRecipes, name),
    );
    for (const source of recipe.upstream_sources) {
      const cachePath = resolve(UPSTREAM_ROOT, source.file);
      await copyRequiredFile(cachePath, resolve(stageUpstream, name, source.file));
    }
  }

  const gplPackages = packageLock.packages.filter((pkg) => /\bGPL-/i.test(pkg.license));
  const provenance = {
    schema_version: 1,
    image_id: manifest.id,
    image_digest: manifest.image_digest,
    rootfs_sha256: manifest.rootfs.sha256,
    bocal_source_commit: run("git", ["-C", ROOT, "rev-parse", "HEAD"]).trim(),
    unkernel_source_commit: unkernelCommit,
    alpine_minirootfs_sha256: alpineTarballInput.sha256,
    alpine_package_count: packageLock.packages.length,
    gpl_packages: gplPackages,
    recipe_count: evidence.recipe_count,
    upstream_source_count: evidence.upstream_source_count,
    spdx_license_ids: spdxLicenseIds,
  };
  await writeText(
    resolve(SOURCE_ROOT, "README.md"),
    sourceArchiveNote({ manifest, provenance, sourceInputs }),
  );
  await writeText(
    resolve(SOURCE_ROOT, "provenance.json"),
    `${JSON.stringify(provenance, null, 2)}\n`,
  );

  const files = await inventoryFiles(SOURCE_ROOT);
  const bundleManifest = {
    schema_version: 1,
    image_id: manifest.id,
    image_digest: manifest.image_digest,
    rootfs_sha256: manifest.rootfs.sha256,
    files,
  };
  await writeText(
    resolve(SOURCE_ROOT, "bundle-manifest.json"),
    `${JSON.stringify(bundleManifest, null, 2)}\n`,
  );

  run("tar", [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "--format=posix",
    "--zstd",
    "-cf",
    sourceTar,
    "-C",
    SOURCE_ROOT,
    ".",
  ]);
  const archiveEntries = run("tar", ["--zstd", "-tf", sourceTar]).split(/\r?\n/).filter(Boolean);
  if (archiveEntries.some((entry) => entry.startsWith("/") || entry.split("/").includes(".."))) {
    throw new Error("Generated source archive contains an unsafe path.");
  }
  const verificationRoot = resolve(LEGAL_ROOT, `image-source-verify-${process.pid}`);
  await rm(verificationRoot, { recursive: true, force: true });
  await mkdir(verificationRoot, { recursive: true, mode: 0o700 });
  run("tar", [
    "--zstd",
    "-xf",
    sourceTar,
    "-C",
    verificationRoot,
    "--no-same-owner",
    "--no-same-permissions",
  ]);
  const extractedInventory = (await inventoryFiles(verificationRoot)).filter(
    (entry) => entry.path !== "bundle-manifest.json",
  );
  const expectedInventory = bundleManifest.files;
  assert.deepEqual(
    extractedInventory,
    expectedInventory,
    "Source archive extraction differs from its recorded file inventory",
  );
  const includedManifest = JSON.parse(
    await readFile(resolve(verificationRoot, "bundle-manifest.json"), "utf8"),
  );
  assert.deepEqual(
    includedManifest,
    bundleManifest,
    "Source archive manifest changed during packing",
  );

  await rename(sourceTar, sourceTemp);
  await rename(sourceTemp, SOURCE_ARCHIVE);
  const result = {
    ...provenance,
    source_archive: {
      file: basename(SOURCE_ARCHIVE),
      size_bytes: (await lstat(SOURCE_ARCHIVE)).size,
      sha256: await digestFile(SOURCE_ARCHIVE),
    },
    file_count: files.length + 1,
  };
  await writeText(SOURCE_REPORT, `${JSON.stringify(result, null, 2)}\n`);
  await rm(verificationRoot, { recursive: true, force: true });
  await rm(sourceTar, { force: true });
  await rm(bocalTar, { force: true });
  await rm(unkernelTar, { force: true });
  return result;
}

export { validateImageSourceInputs, verifySpdxLicenseTexts };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) {
    process.stderr.write("Usage: node scripts/prepare-image-source-bundle.mjs\n");
    process.exitCode = 2;
  } else {
    buildImageSourceBundle()
      .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
      .catch((error) => {
        process.stderr.write(`${error.stack ?? error}\n`);
        process.exitCode = 1;
      });
  }
}
