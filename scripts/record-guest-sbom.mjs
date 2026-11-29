import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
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
    if (name) {
      packages.push({
        name,
        version: fields.get("V:") ?? "",
        license: fields.get("L:") ?? "",
        source: fields.get("U:") ?? "",
      });
    }
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}

function parseDocumentedApks(source) {
  const packages = [];
  const row = /^\| `([^`]+)` \| `([^`]+)` \| ([^|]+) \| <([^>]+)> \|\s*$/gm;
  for (const match of source.matchAll(row)) {
    packages.push({
      name: match[1],
      version: match[2],
      license: match[3].trim(),
      source: match[4],
    });
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}

function parseGoRequirements(source) {
  return new Map(
    [...source.matchAll(/^\s*([a-zA-Z0-9._/-]+)\s+(v[^\s]+)(?:\s|$)/gm)].map((match) => [
      match[1],
      match[2],
    ]),
  );
}

function packageUrl(type, name, version) {
  return `pkg:${type}/${name}@${version}`;
}

function component({ name, version, purl, license, source, hash, scope }) {
  const result = {
    type: "library",
    name,
    version,
    "bom-ref": purl,
    purl,
    properties: [{ name: "bocal:scope", value: scope }],
  };
  if (license && !license.startsWith("Mixed;")) {
    result.licenses = [{ license: { expression: license } }];
  } else if (license) {
    result.properties.push({ name: "bocal:license-note", value: license });
  }
  if (source) result.externalReferences = [{ type: "website", url: source }];
  if (hash) result.hashes = [{ alg: "SHA-256", content: hash }];
  return result;
}

export async function buildGuestSbom({ repoRoot = ROOT } = {}) {
  const root = resolve(repoRoot);
  const manifestPath = resolve(root, "images/unkernel-aarch64-v1/manifest.json");
  const cliManifestPath = resolve(
    root,
    "packages/cli/resources/bocal-unkernel-aarch64-v1/manifest.json",
  );
  const trustPath = resolve(root, "packages/cli/src/trusted-manifest.ts");
  const licensePath = resolve(root, "docs/licenses/unkernel/THIRD-PARTY.md");
  const alpineSourceLockPath = resolve(
    root,
    "images/unkernel-aarch64-v1/alpine-packages.lock.json",
  );
  const alpineSourceInputsPath = resolve(
    root,
    "images/unkernel-aarch64-v1/alpine-source-inputs.lock.json",
  );
  const installedPath = resolve(
    root,
    ".build/unkernel-image/distro/bocal-root/lib/apk/db/installed",
  );
  const rootfsPath = resolve(root, ".build/unkernel-image/distro/bocal.erofs");
  const guestAgentPath = resolve(
    root,
    ".build/unkernel-image/distro/bocal-root/usr/bin/bocal-guestd",
  );
  const goModPath = resolve(root, "guest/agent/go.mod");

  const [
    manifestBytes,
    cliManifestBytes,
    trustSource,
    licenseText,
    alpineSourceLockBytes,
    alpineSourceInputsBytes,
    installedText,
    rootfs,
    guestAgent,
    goMod,
  ] = await Promise.all([
    readFile(manifestPath),
    readFile(cliManifestPath),
    readFile(trustPath, "utf8"),
    readFile(licensePath, "utf8"),
    readFile(alpineSourceLockPath),
    readFile(alpineSourceInputsPath),
    readFile(installedPath, "utf8"),
    readFile(rootfsPath),
    readFile(guestAgentPath),
    readFile(goModPath, "utf8"),
  ]);
  assert.ok(manifestBytes.equals(cliManifestBytes), "CLI and image manifests differ");
  const manifestSha = sha256(manifestBytes);
  assert.equal(
    trustSource.match(/PINNED_IMAGE_MANIFEST_SHA256\s*=\s*"([a-f0-9]{64})"/)?.[1],
    manifestSha,
    "CLI trust root does not match the image manifest",
  );

  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const alpinePackageLock = JSON.parse(alpineSourceLockBytes.toString("utf8"));
  const alpineSourceInputs = JSON.parse(alpineSourceInputsBytes.toString("utf8"));
  assert.equal(manifest.id, "bocal-unkernel-aarch64-v1");
  assert.equal(manifest.runtime, "unkernel");
  assert.equal(manifest.guest_protocol, "GSP/0.2");
  assert.equal(rootfs.byteLength, manifest.rootfs.size_bytes);
  assert.equal(sha256(rootfs), manifest.rootfs.sha256);

  const apkPackages = parseAlpineDatabase(installedText);
  assert.equal(alpinePackageLock.image_digest, manifest.image_digest);
  assert.equal(alpineSourceInputs.image_digest, manifest.image_digest);
  assert.equal(alpinePackageLock.rootfs_sha256, manifest.rootfs.sha256);
  assert.equal(alpineSourceInputs.rootfs_sha256, manifest.rootfs.sha256);
  assert.deepEqual(
    alpinePackageLock.packages.map(({ name, version, license }) => ({ name, version, license })),
    apkPackages.map(({ name, version, license }) => ({ name, version, license })),
    "Alpine package provenance lock differs from the built APK database",
  );
  const documentedApks = parseDocumentedApks(licenseText);
  assert.deepEqual(
    apkPackages,
    documentedApks,
    "Alpine SBOM inputs differ from the audited APK inventory",
  );

  const goRequirements = parseGoRequirements(goMod);
  const goDependencies = manifest.dependencies.filter((dependency) =>
    goRequirements.has(dependency.name),
  );
  assert.deepEqual(
    new Map(goDependencies.map(({ name, version }) => [name, version])),
    goRequirements,
    "Go module graph differs from the pinned image manifest",
  );

  const imageRef = `urn:bocal:image:${manifest.image_digest}`;
  const rootfsRef = packageUrl("generic", "alpine-minirootfs", "3.24.4-aarch64");
  const agentRef = packageUrl("generic", "bocal-guest-agent", "0.1.0");
  const runtimeRef = packageUrl("npm", "unkernel", manifest.runtime_version);
  const dependencies = manifest.dependencies.map((dependency) => {
    const isGo = goRequirements.has(dependency.name);
    const isRuntime = dependency.name === "unkernel";
    const isRootfs = dependency.name === "Alpine minirootfs";
    const purlType = isGo ? "golang" : isRuntime ? "npm" : "generic";
    const purlName = isGo
      ? dependency.name
      : isRuntime
        ? "unkernel"
        : dependency.name.toLowerCase().replaceAll(/[^a-z0-9.+_-]+/g, "-");
    return component({
      name: dependency.name,
      version: dependency.version,
      purl: packageUrl(purlType, purlName, dependency.version),
      license: dependency.license,
      hash: dependency.sha256,
      scope: isGo
        ? "guest-agent"
        : isRuntime
          ? "runtime"
          : isRootfs
            ? "guest-rootfs"
            : "image-build",
    });
  });

  const apkSourceByPackage = new Map(
    alpinePackageLock.packages.map((pkg) => [`${pkg.name}\0${pkg.version}`, pkg]),
  );
  const apkComponents = apkPackages.map((apk) => {
    const provenance = apkSourceByPackage.get(`${apk.name}\0${apk.version}`);
    assert.ok(provenance, `Alpine source provenance is missing for ${apk.name}@${apk.version}`);
    const recipe = alpineSourceInputs.recipes.find(
      (item) => item.origin === provenance.origin && item.commit === provenance.source_commit,
    );
    assert.ok(recipe, `Alpine recipe commit is missing for ${apk.name}@${apk.version}`);
    const result = component({
      name: `Alpine ${apk.name}`,
      version: apk.version,
      purl: packageUrl("alpine", apk.name, apk.version),
      license: apk.license.replaceAll(" AND ", " AND ").replaceAll(" OR ", " OR "),
      source: apk.source,
      scope: "guest-rootfs",
    });
    result.properties.push(
      { name: "bocal:alpine-origin", value: provenance.origin },
      { name: "bocal:alpine-build-commit", value: provenance.source_commit },
      { name: "bocal:alpine-build-timestamp", value: String(provenance.build_timestamp) },
    );
    result.externalReferences ??= [];
    result.externalReferences.push({
      type: "vcs",
      url: `${alpineSourceInputs.aports_repository}/-/tree/${provenance.source_commit}/main/${provenance.origin}`,
    });
    for (const source of recipe.upstream_sources) {
      result.properties.push({
        name: `bocal:upstream-source-sha512:${source.file}`,
        value: source.sha512,
      });
    }
    return result;
  });

  const bom = {
    $schema: "http://cyclonedx.org/schema/bom-1.7.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.7",
    serialNumber: `urn:uuid:${manifest.image_digest.slice(0, 8)}-${manifest.image_digest.slice(8, 12)}-4${manifest.image_digest.slice(13, 16)}-8${manifest.image_digest.slice(17, 20)}-${manifest.image_digest.slice(20, 32)}`,
    version: 1,
    metadata: {
      lifecycles: [{ phase: "build" }],
      component: {
        type: "operating-system",
        name: manifest.id,
        version: manifest.runtime_version,
        "bom-ref": imageRef,
        hashes: [{ alg: "SHA-256", content: manifest.image_digest }],
        properties: [
          { name: "bocal:architecture", value: manifest.arch },
          { name: "bocal:guest-protocol", value: manifest.guest_protocol },
          { name: "bocal:manifest-sha256", value: manifestSha },
          { name: "bocal:rootfs-sha256", value: manifest.rootfs.sha256 },
          { name: "bocal:alpine-package-lock-sha256", value: sha256(alpineSourceLockBytes) },
          {
            name: "bocal:alpine-source-inputs-lock-sha256",
            value: sha256(alpineSourceInputsBytes),
          },
          { name: "bocal:guest-agent-sha256", value: sha256(guestAgent) },
        ],
      },
    },
    components: [
      component({
        name: "Alpine Linux minirootfs",
        version: "3.24.4-aarch64",
        purl: rootfsRef,
        license: undefined,
        source: manifest.rootfs.source,
        hash: manifest.rootfs.sha256,
        scope: "guest-rootfs",
      }),
      component({
        name: "Bocal guest agent",
        version: "0.1.0",
        purl: agentRef,
        license: "MIT",
        hash: sha256(guestAgent),
        scope: "guest-agent",
      }),
      ...dependencies,
      ...apkComponents,
    ].sort((a, b) => a["bom-ref"].localeCompare(b["bom-ref"])),
    dependencies: [
      {
        ref: imageRef,
        dependsOn: [rootfsRef, agentRef, runtimeRef].sort(),
      },
      {
        ref: rootfsRef,
        dependsOn: apkComponents.map((apk) => apk.purl).sort(),
      },
      {
        ref: agentRef,
        dependsOn: goDependencies
          .map((dependency) => packageUrl("golang", dependency.name, dependency.version))
          .sort(),
      },
    ],
  };
  return bom;
}

export async function recordGuestSbom({ repoRoot = ROOT } = {}) {
  const outputPath = resolve(repoRoot, "docs/sbom/bocal-guest.cdx.json");
  const bom = await buildGuestSbom({ repoRoot });
  await mkdir(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.tmp-${process.pid}`;
  await writeFile(temporaryPath, `${JSON.stringify(bom, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, outputPath);
  return { path: "docs/sbom/bocal-guest.cdx.json", component_count: bom.components.length };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  recordGuestSbom()
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => {
      process.stderr.write(`${error.stack ?? error}\n`);
      process.exitCode = 1;
    });
}
