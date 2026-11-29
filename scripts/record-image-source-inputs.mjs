import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, rename, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAlpineRecipeSources } from "./parse-alpine-recipe-sources.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_LOCK_PATH = resolve(ROOT, "images/unkernel-aarch64-v1/alpine-packages.lock.json");
const SOURCE_LOCK_PATH = resolve(ROOT, "images/unkernel-aarch64-v1/alpine-source-inputs.lock.json");
const RECIPE_ROOT = resolve(ROOT, ".build/legal/alpine-aports");
export const APORTS_REPOSITORY = "https://gitlab.alpinelinux.org/alpine/aports";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function walkRecipeFiles(directory, base = directory) {
  const results = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    compareText(a.name, b.name),
  )) {
    const absolute = resolve(directory, entry.name);
    const relative = absolute
      .slice(base.length + 1)
      .split(sep)
      .join("/");
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      const target = await readlink(absolute);
      const resolvedTarget = resolve(dirname(absolute), target);
      if (
        target.startsWith("/") ||
        (resolvedTarget !== resolve(base) && !resolvedTarget.startsWith(`${resolve(base)}${sep}`))
      ) {
        throw new Error(`Alpine recipe symlink escapes its directory: ${relative}`);
      }
      results.push({ path: relative, type: "symlink", target });
      continue;
    }
    if (info.isDirectory()) {
      results.push(...(await walkRecipeFiles(absolute, base)));
      continue;
    }
    if (!info.isFile()) throw new Error(`Alpine recipe contains a special file: ${relative}`);
    const bytes = await readFile(absolute);
    results.push({
      path: relative,
      type: "file",
      size_bytes: bytes.byteLength,
      sha256: sha256(bytes),
    });
  }
  return results;
}

export async function createImageSourceInputs({ packageLock, manifest, recipeRoot }) {
  assert.equal(
    packageLock.image_id,
    manifest.id,
    "Alpine package lock image ID differs from manifest",
  );
  assert.equal(
    packageLock.image_digest,
    manifest.image_digest,
    "Alpine package lock image digest differs from manifest",
  );
  assert.equal(
    packageLock.rootfs_sha256,
    manifest.rootfs?.sha256,
    "Alpine package lock rootfs hash differs from manifest",
  );
  assert.ok(
    Array.isArray(packageLock.sources) && packageLock.sources.length > 0,
    "Alpine package source lock is empty",
  );

  const recipes = [];
  for (const source of packageLock.sources) {
    const recipeDirectory = resolve(recipeRoot, `${source.origin}-${source.commit}`);
    const recipePath = resolve(recipeDirectory, "APKBUILD");
    const recipeText = await readFile(recipePath, "utf8");
    const parsed = parseAlpineRecipeSources(recipeText);
    const packages = packageLock.packages
      .filter((pkg) => pkg.origin === source.origin && pkg.source_commit === source.commit)
      .map(({ name, version, license }) => ({ name, version, license }))
      .sort((a, b) => compareText(a.name, b.name));
    if (
      packages.length === 0 ||
      JSON.stringify(packages.map((pkg) => pkg.name)) !== JSON.stringify(source.packages)
    ) {
      throw new Error(
        `Alpine package source group does not match ${source.origin}@${source.commit}.`,
      );
    }
    if (packages.some((pkg) => pkg.version !== parsed.package_version)) {
      throw new Error(`Alpine recipe version does not match installed package ${source.origin}.`);
    }
    if (parsed.package_name !== source.origin) {
      throw new Error(`Alpine recipe package name does not match source origin ${source.origin}.`);
    }
    recipes.push({
      origin: source.origin,
      commit: source.commit,
      packages,
      package_version: parsed.package_version,
      recipe_files: await walkRecipeFiles(recipeDirectory),
      upstream_sources: parsed.sources.sort((a, b) => compareText(a.file, b.file)),
    });
  }

  return {
    schema_version: 1,
    image_id: manifest.id,
    image_digest: manifest.image_digest,
    rootfs_sha256: manifest.rootfs.sha256,
    aports_repository: APORTS_REPOSITORY,
    recipes: recipes.sort(
      (a, b) => compareText(a.origin, b.origin) || compareText(a.commit, b.commit),
    ),
  };
}

export async function verifyImageSourceInputs({
  packageLockPath = PACKAGE_LOCK_PATH,
  manifestPath = resolve(ROOT, "images/unkernel-aarch64-v1/manifest.json"),
  sourceLockPath = SOURCE_LOCK_PATH,
  recipeRoot = RECIPE_ROOT,
} = {}) {
  const [packageLock, manifest, recorded] = await Promise.all([
    readFile(packageLockPath, "utf8").then(JSON.parse),
    readFile(manifestPath, "utf8").then(JSON.parse),
    readFile(sourceLockPath, "utf8").then(JSON.parse),
  ]);
  const measured = await createImageSourceInputs({ packageLock, manifest, recipeRoot });
  assert.deepEqual(
    recorded,
    measured,
    "Alpine source recipe evidence differs from the checked-in source lock",
  );
  return measured;
}

export async function recordImageSourceInputs({
  packageLockPath = PACKAGE_LOCK_PATH,
  manifestPath = resolve(ROOT, "images/unkernel-aarch64-v1/manifest.json"),
  sourceLockPath = SOURCE_LOCK_PATH,
  recipeRoot = RECIPE_ROOT,
} = {}) {
  const [packageLock, manifest] = await Promise.all([
    readFile(packageLockPath, "utf8").then(JSON.parse),
    readFile(manifestPath, "utf8").then(JSON.parse),
  ]);
  const inputs = await createImageSourceInputs({ packageLock, manifest, recipeRoot });
  const temporaryPath = `${sourceLockPath}.tmp-${process.pid}`;
  await writeFile(temporaryPath, `${JSON.stringify(inputs, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, sourceLockPath);
  return inputs;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const mode = process.argv[2];
  const args = process.argv.slice(3);
  if (!["--write", "--check"].includes(mode) || args.length > 0) {
    process.stderr.write("Usage: node scripts/record-image-source-inputs.mjs --write|--check\n");
    process.exitCode = 2;
  } else {
    const operation = mode === "--write" ? recordImageSourceInputs() : verifyImageSourceInputs();
    operation
      .then((inputs) =>
        process.stdout.write(
          `${JSON.stringify({ image_id: inputs.image_id, recipe_count: inputs.recipes.length, upstream_source_count: inputs.recipes.reduce((count, recipe) => count + recipe.upstream_sources.length, 0) })}\n`,
        ),
      )
      .catch((error) => {
        process.stderr.write(`${error.stack ?? error}\n`);
        process.exitCode = 1;
      });
  }
}
