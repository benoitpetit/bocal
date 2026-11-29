import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATABASE_PATH = resolve(ROOT, ".build/unkernel-image/distro/bocal-root/lib/apk/db/installed");
const MANIFEST_PATH = resolve(ROOT, "images/unkernel-aarch64-v1/manifest.json");
const LOCK_PATH = resolve(ROOT, "images/unkernel-aarch64-v1/alpine-packages.lock.json");

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function requireValue(fields, field, packageName) {
  const value = fields.get(`${field}:`);
  const label = field === "c" ? "source commit (c:)" : `${field}:`;
  if (!value) throw new Error(`Alpine package ${packageName} is missing ${label} metadata.`);
  return value;
}

function parseInstalledDatabase(database) {
  const records = [];
  for (const record of database.split(/\n\s*\n/)) {
    const fields = new Map();
    for (const line of record.split(/\r?\n/)) {
      if (line.length < 2 || line[1] !== ":") continue;
      fields.set(line.slice(0, 2), line.slice(2));
    }
    if (!fields.has("P:")) continue;

    const name = requireValue(fields, "P", "<unknown>");
    const version = requireValue(fields, "V", name);
    const license = requireValue(fields, "L", name);
    const sourceUrl = requireValue(fields, "U", name);
    const origin = requireValue(fields, "o", name);
    const buildTimestamp = Number(requireValue(fields, "t", name));
    const sourceCommit = requireValue(fields, "c", name);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9+_.-]{0,127}$/.test(name)) {
      throw new Error(`Alpine package name is malformed: ${name}`);
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9+_.-]{0,127}$/.test(origin)) {
      throw new Error(`Alpine source origin is malformed for ${name}.`);
    }
    if (!Number.isSafeInteger(buildTimestamp) || buildTimestamp < 1) {
      throw new Error(`Alpine package build timestamp is malformed for ${name}.`);
    }
    if (!/^[a-f0-9]{40}$/.test(sourceCommit)) {
      throw new Error(`Alpine package source commit is malformed for ${name}.`);
    }
    if (!license.trim() || !sourceUrl.trim()) {
      throw new Error(`Alpine package ${name} is missing license or source metadata.`);
    }

    records.push({
      name,
      version,
      license,
      source_url: sourceUrl,
      origin,
      build_timestamp: buildTimestamp,
      source_commit: sourceCommit,
    });
  }
  if (records.length === 0) throw new Error("Alpine APK database contains no installed packages.");
  records.sort((a, b) => compareText(a.name, b.name));
  for (let index = 1; index < records.length; index += 1) {
    if (records[index - 1]?.name === records[index]?.name) {
      throw new Error(`Alpine APK database contains duplicate package ${records[index]?.name}.`);
    }
  }
  return records;
}

export function createImageSourceLock(database, manifest) {
  assert.ok(manifest && typeof manifest === "object", "image manifest is missing");
  assert.match(manifest.id ?? "", /^[a-z0-9][a-z0-9-]{0,127}$/, "image ID is malformed");
  assert.match(manifest.image_digest ?? "", /^[a-f0-9]{64}$/, "image digest is malformed");
  assert.match(manifest.rootfs?.sha256 ?? "", /^[a-f0-9]{64}$/, "rootfs SHA-256 is malformed");

  const packages = parseInstalledDatabase(database);
  const grouped = new Map();
  for (const pkg of packages) {
    const key = `${pkg.origin}\0${pkg.source_commit}`;
    const group = grouped.get(key) ?? {
      origin: pkg.origin,
      commit: pkg.source_commit,
      packages: [],
    };
    group.packages.push(pkg.name);
    grouped.set(key, group);
  }
  const sources = [...grouped.values()]
    .map((source) => ({ ...source, packages: [...source.packages].sort(compareText) }))
    .sort((a, b) => compareText(a.origin, b.origin) || compareText(a.commit, b.commit));

  return {
    schema_version: 1,
    image_id: manifest.id,
    image_digest: manifest.image_digest,
    rootfs_sha256: manifest.rootfs.sha256,
    packages,
    sources,
  };
}

export async function verifyImageSourceLock({ database, manifest, lockPath = LOCK_PATH }) {
  const recorded = JSON.parse(await readFile(lockPath, "utf8"));
  const measured = createImageSourceLock(database, manifest);
  assert.deepEqual(
    recorded,
    measured,
    "built Alpine package provenance differs from the checked-in source lock",
  );
  return measured;
}

export async function recordImageSourceLock({
  databasePath = DATABASE_PATH,
  manifestPath = MANIFEST_PATH,
  lockPath = LOCK_PATH,
} = {}) {
  const [database, manifestSource] = await Promise.all([
    readFile(databasePath, "utf8"),
    readFile(manifestPath, "utf8"),
  ]);
  const lock = createImageSourceLock(database, JSON.parse(manifestSource));
  const temporaryPath = `${lockPath}.tmp-${process.pid}`;
  await writeFile(temporaryPath, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, lockPath);
  return lock;
}

async function main(argv) {
  if (argv.length !== 1 || !["--write", "--check"].includes(argv[0])) {
    throw new Error("Usage: node scripts/record-image-source-lock.mjs --write|--check");
  }
  const [database, manifestSource] = await Promise.all([
    readFile(DATABASE_PATH, "utf8"),
    readFile(MANIFEST_PATH, "utf8"),
  ]);
  const manifest = JSON.parse(manifestSource);
  const lock =
    argv[0] === "--write"
      ? await recordImageSourceLock()
      : await verifyImageSourceLock({ database, manifest });
  process.stdout.write(
    `${JSON.stringify({ image_id: lock.image_id, package_count: lock.packages.length, source_count: lock.sources.length })}\n`,
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
