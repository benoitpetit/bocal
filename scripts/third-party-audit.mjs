import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { RELEASE_STATUS } from "../packages/protocol/dist/index.js";
import { checkUnkernelImageManifest } from "./check-unkernel-image-manifest.mjs";
import { createImageSourceLock } from "./record-image-source-lock.mjs";
import { UNKERNEL_IMAGE_ID, UNKERNEL_SOURCE_COMMIT } from "./unkernel-image-identity.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_VERSION = "0.2.0-261128-df6d726";
const EXPECTED_GO_MODULES = new Set([
  "github.com/mdlayher/vsock",
  "github.com/mdlayher/socket",
  "golang.org/x/sys",
  "golang.org/x/net",
  "golang.org/x/sync",
]);
const PACKAGE_NOTICE_FILES = ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readOptional(path) {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

function parsePins(source) {
  return Object.fromEntries(
    [...source.matchAll(/^([A-Z0-9_]+)=(?:"([^"]*)"|([^\n]*))$/gm)].map((match) => [
      match[1],
      match[2] ?? match[3],
    ]),
  );
}

function parseGoRequirements(source) {
  const modules = new Map();
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*([a-zA-Z0-9._/-]+)\s+(v[^\s]+)(?:\s|$)/);
    if (match) modules.set(match[1], match[2]);
  }
  return modules;
}

function parseGoSums(source) {
  const checksums = new Set();
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^([^\s]+)\s+(v[^\s]+)\s+h1:[A-Za-z0-9+/=]+$/);
    if (match) checksums.add(`${match[1]} ${match[2]}`);
  }
  return checksums;
}

function parseAlpineDatabase(source) {
  const packages = [];
  for (const record of source.split(/\n\s*\n/)) {
    const fields = new Map();
    for (const line of record.split(/\r?\n/)) {
      const key = line.slice(0, 2);
      if (["P:", "V:", "L:", "U:"].includes(key)) fields.set(key, line.slice(2));
    }
    const name = fields.get("P:");
    if (!name) continue;
    packages.push({
      name,
      version: fields.get("V:") ?? "",
      license: fields.get("L:") ?? "",
      source: fields.get("U:") ?? "",
    });
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}

function parseDocumentedAlpinePackages(source) {
  const packages = [];
  const pattern = /^\| `([^`]+)` \| `([^`]+)` \| ([^|]+) \| <([^>]+)> \|\s*$/gm;
  for (const match of source.matchAll(pattern)) {
    packages.push({
      name: match[1],
      version: match[2],
      license: match[3].trim(),
      source: match[4],
    });
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}

function packageDocsMatch(actual, documented) {
  return JSON.stringify(actual) === JSON.stringify(documented);
}

function readTarEntry(archive, entry) {
  const result = spawnSync("tar", ["--zstd", "-xOf", archive, entry], {
    encoding: null,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Source archive is missing ${entry}.`);
  return result.stdout;
}

function auditImageSourceArchive({
  archivePath,
  reportPath,
  manifest,
  alpinePackageLock,
  alpineSourceInputsLock,
}) {
  const archive = readFileSync(archivePath);
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const archiveDigest = sha256(archive);
  if (
    report.image_id !== manifest.id ||
    report.image_digest !== manifest.image_digest ||
    report.rootfs_sha256 !== manifest.rootfs.sha256 ||
    report.source_archive?.file !== "bocal-image-source.tar.zst" ||
    report.source_archive?.size_bytes !== archive.byteLength ||
    report.source_archive?.sha256 !== archiveDigest ||
    report.alpine_package_count !== alpinePackageLock.packages.length
  ) {
    throw new Error(
      "Image source archive report does not match the pinned image or archive bytes.",
    );
  }

  const bundleManifest = JSON.parse(
    readTarEntry(archivePath, "./bundle-manifest.json").toString("utf8"),
  );
  const sourceInputs = JSON.parse(
    readTarEntry(archivePath, "./alpine/source-inputs.lock.json").toString("utf8"),
  );
  const bundledPackageLock = JSON.parse(
    readTarEntry(archivePath, "./alpine/installed-packages.lock.json").toString("utf8"),
  );
  if (
    bundleManifest.schema_version !== 1 ||
    bundleManifest.image_id !== manifest.id ||
    bundleManifest.image_digest !== manifest.image_digest ||
    bundleManifest.rootfs_sha256 !== manifest.rootfs.sha256 ||
    sourceInputs.image_id !== manifest.id ||
    sourceInputs.image_digest !== manifest.image_digest ||
    sourceInputs.rootfs_sha256 !== manifest.rootfs.sha256
  ) {
    throw new Error("Image source archive contents are not bound to the pinned image.");
  }
  assert.deepEqual(
    bundledPackageLock,
    alpinePackageLock,
    "Bundled Alpine package lock differs from the checked-in lock",
  );
  assert.deepEqual(
    sourceInputs,
    alpineSourceInputsLock,
    "Bundled Alpine source lock differs from the checked-in lock",
  );
  const files = new Set(bundleManifest.files.map((item) => item.path));
  if (bundleManifest.files.length + 1 !== report.file_count) {
    throw new Error("Image source archive file count differs from its report.");
  }
  for (const required of [
    "README.md",
    "provenance.json",
    "image-manifest.json",
    "bocal-source.tar",
    "unkernel-source.tar",
    "alpine/installed-packages.lock.json",
    "alpine/source-inputs.lock.json",
    "notices/Bocal-MIT.txt",
    "notices/THIRD-PARTY.md",
    "notices/spdx-3.29.0/BSD-3-Clause.txt",
    "notices/spdx-3.29.0/GPL-2.0-only.txt",
  ]) {
    if (!files.has(required)) throw new Error(`Image source archive is missing ${required}.`);
  }
  const gplPackages = alpinePackageLock.packages.filter((pkg) => /\bGPL-/i.test(pkg.license));
  assert.deepEqual(
    report.gpl_packages,
    gplPackages,
    "Source report GPL inventory differs from the package lock",
  );
  if (
    report.recipe_count !== sourceInputs.recipes.length ||
    report.upstream_source_count !==
      sourceInputs.recipes.reduce((count, recipe) => count + recipe.upstream_sources.length, 0)
  ) {
    throw new Error("Image source archive recipe totals differ from its report.");
  }
  for (const pkg of alpinePackageLock.packages) {
    const recipe = sourceInputs.recipes.find(
      (item) =>
        item.origin === pkg.origin &&
        item.commit === pkg.source_commit &&
        item.packages.some(
          (entry) =>
            entry.name === pkg.name &&
            entry.version === pkg.version &&
            entry.license === pkg.license,
        ),
    );
    if (!recipe) throw new Error(`Pinned Alpine source recipe is missing for ${pkg.name}.`);
    if (/\bGPL-/i.test(pkg.license) && recipe.upstream_sources.length === 0) {
      throw new Error(`Corresponding GPL source is missing for Alpine package ${pkg.name}.`);
    }
    for (const file of recipe.recipe_files) {
      if (!files.has(`alpine/aports/${recipe.origin}@${recipe.commit}/${file.path}`)) {
        throw new Error(`Pinned Alpine recipe file is missing for ${pkg.name}: ${file.path}.`);
      }
    }
    for (const source of recipe.upstream_sources) {
      if (!files.has(`alpine/upstream/${recipe.origin}@${recipe.commit}/${source.file}`)) {
        throw new Error(`Pinned GPL upstream source is missing for ${pkg.name}: ${source.file}.`);
      }
    }
  }
  return {
    status: "ready",
    source_archive_sha256: archiveDigest,
    source_archive_size_bytes: archive.byteLength,
    recipe_count: sourceInputs.recipes.length,
    gpl_package_count: gplPackages.length,
  };
}

export async function auditThirdPartyDistribution(options = {}) {
  const root = resolve(options.repoRoot ?? ROOT);
  const blockers = [];
  const manifestPath = resolve(
    options.manifestPath ?? resolve(root, "images/unkernel-aarch64-v1/manifest.json"),
  );
  const cliManifestPath = resolve(
    options.cliManifestPath ??
      resolve(root, "packages/cli/resources/bocal-unkernel-aarch64-v1/manifest.json"),
  );
  const trustedSourcePath = resolve(
    options.trustedSourcePath ?? resolve(root, "packages/cli/src/trusted-manifest.ts"),
  );
  const pinsPath = resolve(
    options.pinsPath ?? resolve(root, "images/unkernel-aarch64-v1/distro/pins.sh"),
  );
  const thirdPartyPath = resolve(
    options.thirdPartyPath ?? resolve(root, "docs/licenses/unkernel/THIRD-PARTY.md"),
  );
  const runtimeProjectPath = resolve(
    options.runtimeProjectPath ?? resolve(root, "packages/runtime-unkernel/package.json"),
  );
  const runtimePackageRoot = resolve(
    options.runtimePackageRoot ?? resolve(root, "packages/runtime-unkernel/node_modules/unkernel"),
  );
  const runtimePackageManifestPath = resolve(
    options.runtimePackageManifestPath ?? resolve(runtimePackageRoot, "package.json"),
  );
  const goModPath = resolve(options.goModPath ?? resolve(root, "guest/agent/go.mod"));
  const goSumPath = resolve(options.goSumPath ?? resolve(root, "guest/agent/go.sum"));
  const alpineInstalledPath = resolve(
    options.alpineInstalledPath ??
      resolve(root, ".build/unkernel-image/distro/bocal-root/lib/apk/db/installed"),
  );
  const alpinePackageLockPath = resolve(
    options.alpinePackageLockPath ??
      resolve(root, "images/unkernel-aarch64-v1/alpine-packages.lock.json"),
  );
  const alpineSourceInputsLockPath = resolve(
    options.alpineSourceInputsLockPath ??
      resolve(root, "images/unkernel-aarch64-v1/alpine-source-inputs.lock.json"),
  );
  const imagePath = resolve(
    options.imagePath ?? resolve(root, ".build/unkernel-image/distro/bocal.erofs"),
  );
  const sourceArchivePath = resolve(
    options.sourceArchivePath ?? resolve(root, ".build/legal/bocal-image-source.tar.zst"),
  );
  const sourceReportPath = resolve(
    options.sourceReportPath ?? resolve(root, ".build/legal/bocal-image-source.json"),
  );

  let manifest = null;
  let manifestBytes = null;
  let cliManifestBytes = null;
  let trustedSource = "";
  let pinsSource = "";
  let thirdPartyText = "";
  let runtimeProject = {};
  let runtimePackage = {};
  const runtimePackageNotices = {};
  let goMod = "";
  let goSum = "";
  let documentedAlpinePackages = [];
  let alpinePackageLock = null;
  let alpineSourceInputsLock = null;

  try {
    manifestBytes = await readFile(manifestPath);
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    blockers.push(`Pinned Unkernel image manifest is absent or invalid: ${error.message}`);
  }
  try {
    cliManifestBytes = await readFile(cliManifestPath);
    trustedSource = await readFile(trustedSourcePath, "utf8");
    pinsSource = await readFile(pinsPath, "utf8");
    thirdPartyText = await readFile(thirdPartyPath, "utf8");
    runtimeProject = JSON.parse(await readFile(runtimeProjectPath, "utf8"));
    runtimePackage = JSON.parse(await readFile(runtimePackageManifestPath, "utf8"));
    alpinePackageLock = JSON.parse(await readFile(alpinePackageLockPath, "utf8"));
    alpineSourceInputsLock = JSON.parse(await readFile(alpineSourceInputsLockPath, "utf8"));
    goMod = await readFile(goModPath, "utf8");
    goSum = await readFile(goSumPath, "utf8");
    for (const filename of PACKAGE_NOTICE_FILES) {
      runtimePackageNotices[filename] = await readOptional(resolve(runtimePackageRoot, filename));
    }
  } catch (error) {
    blockers.push(`Pinned Unkernel dependency or license evidence is incomplete: ${error.message}`);
  }

  if (manifest) {
    if (
      manifest.id !== UNKERNEL_IMAGE_ID ||
      manifest.arch !== "aarch64" ||
      manifest.runtime !== "unkernel"
    ) {
      blockers.push("Image identity is not the pinned Unkernel AArch64 profile.");
    }
    if (
      !cliManifestBytes ||
      !manifestBytes?.equals(cliManifestBytes) ||
      createHash("sha256")
        .update(cliManifestBytes ?? Buffer.alloc(0))
        .digest("hex") !==
        trustedSource.match(/PINNED_IMAGE_MANIFEST_SHA256\s*=\s*"([a-f0-9]{64})"/)?.[1]
    ) {
      blockers.push("CLI trust root differs from the pinned repository image manifest.");
    }
    if (
      manifest.source_commits?.length !== 1 ||
      manifest.source_commits[0] !== UNKERNEL_SOURCE_COMMIT
    ) {
      blockers.push("Image source commit does not match the audited Unkernel source.");
    }
  }

  let lockfileIntegrity = "";
  try {
    const lockSource = await readFile(resolve(root, "pnpm-lock.yaml"), "utf8");
    const parsedLock = parseDocument(lockSource, { uniqueKeys: true }).toJS();
    const importerVersion =
      parsedLock.importers?.["packages/runtime-unkernel"]?.dependencies?.unkernel?.version;
    const lockEntry = parsedLock.packages?.[`unkernel@${RUNTIME_VERSION}`];
    lockfileIntegrity = lockEntry?.resolution?.integrity ?? "";
    if (
      importerVersion !== RUNTIME_VERSION ||
      typeof lockfileIntegrity !== "string" ||
      !lockfileIntegrity.startsWith("sha512-")
    ) {
      blockers.push("The pnpm lockfile does not pin the audited Unkernel npm artifact.");
    }
  } catch (error) {
    blockers.push(`Unable to parse the dependency lockfile: ${error.message}`);
  }

  const pins = parsePins(pinsSource);
  const unkernelDependency = manifest?.dependencies?.find(
    (dependency) => dependency.name === "unkernel",
  );
  if (
    runtimeProject.dependencies?.unkernel !== RUNTIME_VERSION ||
    runtimePackage.name !== "unkernel" ||
    runtimePackage.version !== RUNTIME_VERSION ||
    runtimePackage.license !== "MIT AND GPL-2.0-only" ||
    runtimePackage.repository?.url !== "git+https://github.com/pithings/unkernel.git" ||
    unkernelDependency?.version !== RUNTIME_VERSION ||
    unkernelDependency?.license !== runtimePackage.license ||
    unkernelDependency?.sha256 !== pins.UNKERNEL_PACKAGE_SHA256 ||
    pins.RUNTIME_VERSION !== RUNTIME_VERSION ||
    pins.UNKERNEL_SOURCE_COMMIT !== UNKERNEL_SOURCE_COMMIT ||
    manifest?.source_commits?.[0] !== pins.UNKERNEL_SOURCE_COMMIT
  ) {
    blockers.push(
      "The runtime package version/license, image manifest, or source pins disagree on Unkernel identity.",
    );
  }

  let noticesVerified = true;
  const noticeSha256 = {};
  for (const filename of PACKAGE_NOTICE_FILES) {
    const packaged = runtimePackageNotices[filename];
    const retained = await readOptional(resolve(root, "docs/licenses/unkernel/upstream", filename));
    if (!packaged || !retained || !packaged.equals(retained)) {
      noticesVerified = false;
      blockers.push(
        `The pinned Unkernel ${filename} notice is missing or differs from the npm package.`,
      );
      continue;
    }
    noticeSha256[filename] = sha256(packaged);
  }
  if (
    !thirdPartyText.includes(`\`${RUNTIME_VERSION}\``) ||
    !thirdPartyText.includes(`\`${lockfileIntegrity}\``) ||
    !runtimePackage.files?.includes("THIRD-PARTY.md") ||
    !runtimePackage.files?.includes("LICENSE") ||
    !runtimePackage.files?.includes("LICENSE-MIT")
  ) {
    noticesVerified = false;
    blockers.push(
      "Third-party documentation does not match the package version and included notices.",
    );
  }

  const goModules = parseGoRequirements(goMod);
  const goChecksums = parseGoSums(goSum);
  let goModulesVerified = goModules.size === EXPECTED_GO_MODULES.size;
  for (const dependency of manifest?.dependencies ?? []) {
    if (!EXPECTED_GO_MODULES.has(dependency.name)) continue;
    const version = dependency.version.replace(/^v/, "");
    const moduleVersion = `v${version}`;
    if (
      goModules.get(dependency.name) !== moduleVersion ||
      !goChecksums.has(`${dependency.name} ${moduleVersion}`)
    ) {
      goModulesVerified = false;
    }
  }
  if (
    [...EXPECTED_GO_MODULES].some((module) => !goModules.has(module)) ||
    goModules.size !== EXPECTED_GO_MODULES.size ||
    !goModulesVerified
  ) {
    blockers.push("The guest Go module graph/checksums differ from the pinned image manifest.");
  }

  const alpineDependency = manifest?.dependencies?.find(
    (dependency) => dependency.name === "Alpine minirootfs",
  );
  if (
    alpineDependency?.version !== "3.24.4-aarch64" ||
    alpineDependency?.sha256 !== pins.ALPINE_SHA256 ||
    pins.ALPINE_VERSION !== "3.24.4" ||
    manifest?.rootfs?.source !==
      "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/alpine-minirootfs-3.24.4-aarch64.tar.gz"
  ) {
    blockers.push("Alpine minirootfs source/version/hash does not match the pinned image inputs.");
  }

  documentedAlpinePackages = parseDocumentedAlpinePackages(thirdPartyText);
  const alpineBytes = await readOptional(alpineInstalledPath);
  const alpinePackages = alpineBytes ? parseAlpineDatabase(alpineBytes.toString("utf8")) : [];
  const alpinePackageInventoryMatches =
    alpinePackages.length > 0 && packageDocsMatch(alpinePackages, documentedAlpinePackages);
  let alpineSourceLockMatches = false;
  if (!alpinePackages.length) {
    blockers.push(
      "APK package inventory could not be checked because the built rootfs database is missing.",
    );
  } else if (!alpinePackageInventoryMatches) {
    blockers.push("APK package inventory differs from docs/licenses/unkernel/THIRD-PARTY.md.");
  }
  if (alpineBytes && manifest && alpinePackageLock) {
    try {
      const measuredLock = createImageSourceLock(alpineBytes.toString("utf8"), manifest);
      assert.deepEqual(alpinePackageLock, measuredLock);
      alpineSourceLockMatches = true;
    } catch {
      blockers.push("Alpine package source lock differs from the built APK provenance.");
    }
  } else {
    blockers.push("Alpine package source lock could not be compared with the built APK database.");
  }

  let rootfs = {
    verified: false,
    image_digest: manifest?.image_digest ?? null,
    bytes: null,
    sha256: null,
  };
  try {
    const checked = await checkUnkernelImageManifest({
      repoRoot: root,
      manifestPath,
      imagePath,
    });
    rootfs = {
      verified: true,
      image_digest: checked.image_digest,
      bytes: checked.rootfs_bytes,
      sha256: checked.rootfs_sha256,
    };
  } catch (error) {
    blockers.push(`Pinned Unkernel rootfs is not verified: ${error.message}`);
  }

  let imageDistribution = { status: "pending", source_archive_sha256: null };
  try {
    imageDistribution = auditImageSourceArchive({
      archivePath: sourceArchivePath,
      reportPath: sourceReportPath,
      manifest,
      alpinePackageLock,
      alpineSourceInputsLock,
    });
  } catch (error) {
    blockers.push(`Image corresponding-source bundle is not ready: ${error.message}`);
  }
  const manifestSha256 = manifestBytes ? sha256(manifestBytes) : null;
  return {
    image_id: manifest?.id ?? null,
    manifest_sha256: manifestSha256,
    status: blockers.length === 0 ? "ready" : "pending",
    blockers,
    runtime: {
      version: runtimePackage.version ?? null,
      source_commit: manifest?.source_commits?.[0] ?? null,
      license: runtimePackage.license ?? null,
      lockfile_integrity: lockfileIntegrity,
      notices_verified: noticesVerified,
      notice_sha256: noticeSha256,
    },
    runtime_package_distribution: {
      status: RELEASE_STATUS === "published" ? "ready" : "out_of_scope",
      note:
        RELEASE_STATUS === "published"
          ? "The Bocal CLI package is published; its runtime dependencies are bundled by the release script."
          : "The Unkernel npm runtime is not embedded in the EROFS image and no Bocal CLI package is published.",
    },
    image_distribution: imageDistribution,
    alpine: {
      source_version: alpineDependency?.version ?? null,
      source_sha256: alpineDependency?.sha256 ?? null,
      package_count: alpinePackages.length,
      package_inventory_matches: alpinePackageInventoryMatches,
      source_lock_matches: alpineSourceLockMatches,
    },
    go_modules: {
      verified: goModulesVerified,
      module_count: goModules.size,
    },
    rootfs,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await auditThirdPartyDistribution(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`third-party audit failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
