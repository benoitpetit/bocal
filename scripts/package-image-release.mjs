import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`Release staging path is not a real directory: ${path}`);
  }
  await chmod(path, 0o700);
}

async function regularFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new Error(`Release input is not one regular file: ${path}`);
  }
  return info;
}

async function copyTree(source, destination) {
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error(`Release notice tree contains a symlink: ${source}`);
  if (info.isFile()) {
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await regularFile(source);
    await copyFile(source, destination);
    await chmod(destination, 0o600);
    return;
  }
  if (!info.isDirectory())
    throw new Error(`Release notice tree contains a special file: ${source}`);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(source)) {
    await copyTree(resolve(source, entry), resolve(destination, entry));
  }
}

async function inventory(directory, base = directory) {
  const output = [];
  for (const name of (await readdir(directory)).sort()) {
    const path = resolve(directory, name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`Release package contains a symlink: ${path}`);
    if (info.isDirectory()) output.push(...(await inventory(path, base)));
    else if (info.isFile()) {
      const relativePath = relative(base, path).split(sep).join("/");
      output.push({
        path: relativePath,
        size_bytes: info.size,
        sha256: sha256(await readFile(path)),
      });
    } else throw new Error(`Release package contains a special file: ${path}`);
  }
  return output;
}

function releaseReadme(manifest, sourceReport) {
  return (
    `# Bocal guest image\n\n` +
    `Image: \`${manifest.id}\` (${manifest.arch}, ${manifest.runtime})\n\n` +
    `Image digest: \`${manifest.image_digest}\`\n\n` +
    `Root filesystem: \`${manifest.rootfs.sha256}\` (SHA-256)\n\n` +
    `The corresponding source archive is \`${sourceReport.source_archive.file}\`. It contains the exact GPL-covered Alpine package sources, source recipes, patches, Bocal source snapshot, Unkernel source snapshot, license texts, and notices tied to this image. See \`THIRD-PARTY.md\` for the component inventory.\n\n` +
    `The Unkernel npm runtime package is fetched separately by package managers and is not included in this image-only package. This package may be staged locally or attached to a Bocal release; the release page states its visibility and access requirements.\n`
  );
}

export async function packageImageRelease({ repoRoot = ROOT, releaseDirectory } = {}) {
  const root = resolve(repoRoot);
  const manifestPath = resolve(root, "images/unkernel-aarch64-v1/manifest.json");
  const imageDirectory = resolve(root, ".build/unkernel-image/distro");
  const imageSourceArchive = resolve(root, ".build/legal/bocal-image-source.tar.zst");
  const sourceReportPath = resolve(root, ".build/legal/bocal-image-source.json");
  const sbomPath = resolve(root, "docs/sbom/bocal-guest.cdx.json");
  const thirdPartyPath = resolve(root, "docs/licenses/unkernel/THIRD-PARTY.md");
  const spdxPath = resolve(root, "docs/licenses/unkernel/spdx-3.29.0");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const sourceReport = JSON.parse(await readFile(sourceReportPath, "utf8"));
  const sbom = JSON.parse(await readFile(sbomPath, "utf8"));
  const imagePath = resolve(imageDirectory, manifest.rootfs.file);
  const imageInfo = await regularFile(imagePath);
  const imageDigest = sha256(await readFile(imagePath));
  assert.equal(
    imageInfo.size,
    manifest.rootfs.size_bytes,
    "built image size differs from manifest",
  );
  assert.equal(imageDigest, manifest.rootfs.sha256, "built image SHA-256 differs from manifest");

  const sourceInfo = await regularFile(imageSourceArchive);
  const sourceDigest = sha256(await readFile(imageSourceArchive));
  assert.equal(sourceReport.image_id, manifest.id);
  assert.equal(sourceReport.image_digest, manifest.image_digest);
  assert.equal(sourceReport.rootfs_sha256, manifest.rootfs.sha256);
  assert.equal(sourceReport.source_archive.file, basename(imageSourceArchive));
  assert.equal(
    sourceReport.source_archive.size_bytes,
    sourceInfo.size,
    "source archive size differs",
  );
  assert.equal(sourceReport.source_archive.sha256, sourceDigest, "source archive SHA-256 differs");

  assert.equal(sbom.metadata?.component?.name, manifest.id);
  assert.equal(sbom.metadata?.component?.hashes?.[0]?.content, manifest.image_digest);
  assert.ok(
    sbom.metadata.component.properties.some(
      ({ name, value }) => name === "bocal:rootfs-sha256" && value === manifest.rootfs.sha256,
    ),
    "guest SBOM is not bound to the pinned rootfs",
  );

  const destination = resolve(releaseDirectory ?? resolve(root, `.build/release/${manifest.id}`));
  const parent = dirname(destination);
  await privateDirectory(parent);
  const staging = `${destination}.tmp-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await privateDirectory(staging);

  try {
    const copyInputs = [
      [imagePath, "bocal.erofs"],
      [manifestPath, "manifest.json"],
      [sbomPath, "bocal-guest.cdx.json"],
      [imageSourceArchive, basename(imageSourceArchive)],
      [resolve(root, "LICENSE"), "LICENSE"],
      [thirdPartyPath, "THIRD-PARTY.md"],
    ];
    for (const [source, name] of copyInputs) {
      await regularFile(source);
      await copyFile(source, resolve(staging, name));
      await chmod(resolve(staging, name), 0o600);
    }
    await copyTree(spdxPath, resolve(staging, "SPDX-LICENSES"));
    await writeFile(resolve(staging, "RELEASE-README.md"), releaseReadme(manifest, sourceReport), {
      mode: 0o600,
    });

    const files = await inventory(staging);
    const checksums = files.map((file) => `${file.sha256}  ${file.path}`).join("\n");
    await writeFile(resolve(staging, "SHA256SUMS"), `${checksums}\n`, { mode: 0o600 });
    const measured = await inventory(staging);
    assert.equal(
      measured.length,
      files.length + 1,
      "release package has an unexpected file inventory",
    );
    for (const file of files) {
      const matching = measured.find((item) => item.path === file.path);
      assert.deepEqual(matching, file, `release package changed while staging ${file.path}`);
    }

    try {
      const existing = await lstat(destination);
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error("Existing release staging path is not a real directory.");
      }
      await rm(destination, { recursive: true });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await rename(staging, destination);
    return {
      image_id: manifest.id,
      image_digest: manifest.image_digest,
      source_archive_sha256: sourceDigest,
      file_count: measured.length,
      release_directory: destination,
      published: false,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) {
    process.stderr.write("Usage: node scripts/package-image-release.mjs\n");
    process.exitCode = 2;
  } else {
    packageImageRelease()
      .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
      .catch((error) => {
        process.stderr.write(`${error.stack ?? error}\n`);
        process.exitCode = 1;
      });
  }
}
