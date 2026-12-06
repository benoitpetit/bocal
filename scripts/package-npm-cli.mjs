import { spawnSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_ROOT = resolve(process.env.BOCAL_NPM_OUTPUT_ROOT || join(ROOT, ".build/npm"));
const PACKAGE_ROOT = resolve(OUTPUT_ROOT, "package");
const DEPLOY_ROOT = resolve(OUTPUT_ROOT, ".deploy");
const WORKSPACE_PACKAGES = ["cli", "core", "mcp", "protocol", "runtime-unkernel"];

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function copyReleaseFiles(source, destination) {
  await cp(source, destination, {
    recursive: true,
    filter: (path) => !path.endsWith(".map") && !path.endsWith(".tsbuildinfo"),
  });
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}.`);
  }
  return result;
}

function sortedObject(map) {
  return Object.fromEntries([...map].sort(([left], [right]) => left.localeCompare(right)));
}

async function listTopLevelPackages(nodeModules) {
  const packages = [];
  for (const entry of await readdir(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (entry.name.startsWith("@")) {
      for (const scoped of await readdir(join(nodeModules, entry.name), { withFileTypes: true })) {
        if (scoped.isDirectory()) packages.push(`${entry.name}/${scoped.name}`);
      }
    } else {
      packages.push(entry.name);
    }
  }
  return packages.sort();
}

const workspaceByName = new Map();
for (const directory of WORKSPACE_PACKAGES) {
  const packagePath = resolve(ROOT, `packages/${directory}/package.json`);
  const manifest = await readJson(packagePath);
  workspaceByName.set(manifest.name, { directory, manifest });
}

const cliDirectory = resolve(ROOT, "packages/cli");
const cliManifest = await readJson(resolve(cliDirectory, "package.json"));
const visited = new Set();
const workspaceDependencies = new Set();
const externalDependencies = new Set();
const dependencies = new Map();
const pending = [cliManifest.name];

while (pending.length > 0) {
  const name = pending.pop();
  if (visited.has(name)) continue;
  visited.add(name);
  const workspacePackage = workspaceByName.get(name);
  if (!workspacePackage) throw new Error(`Workspace package is missing: ${name}`);

  for (const [dependencyName, range] of Object.entries(
    workspacePackage.manifest.dependencies ?? {},
  )) {
    const dependencyPackage = workspaceByName.get(dependencyName);
    let publishedRange = range;
    if (dependencyPackage) {
      if (!range.startsWith("workspace:")) {
        throw new Error(`${name} must use a workspace range for ${dependencyName}.`);
      }
      publishedRange = dependencyPackage.manifest.version;
      workspaceDependencies.add(dependencyName);
      pending.push(dependencyName);
    } else {
      externalDependencies.add(dependencyName);
    }

    const previous = dependencies.get(dependencyName);
    if (previous !== undefined && previous !== publishedRange) {
      throw new Error(
        `Conflicting release versions for ${dependencyName}: ${previous} and ${publishedRange}.`,
      );
    }
    dependencies.set(dependencyName, publishedRange);
  }
}

await rm(OUTPUT_ROOT, { recursive: true, force: true });
await mkdir(PACKAGE_ROOT, { recursive: true });
await copyReleaseFiles(resolve(cliDirectory, "dist"), resolve(PACKAGE_ROOT, "dist"));
await cp(resolve(cliDirectory, "resources"), resolve(PACKAGE_ROOT, "resources"), {
  recursive: true,
});
await mkdir(resolve(PACKAGE_ROOT, "resources/skills/bocal"), { recursive: true });
await cp(
  resolve(ROOT, "skills/bocal/SKILL.md"),
  resolve(PACKAGE_ROOT, "resources/skills/bocal/SKILL.md"),
);
await cp(resolve(cliDirectory, "README.md"), resolve(PACKAGE_ROOT, "README.md"));
await cp(resolve(ROOT, "LICENSE"), resolve(PACKAGE_ROOT, "LICENSE"));
await cp(
  resolve(ROOT, "docs/licenses/npm/THIRD-PARTY.md"),
  resolve(PACKAGE_ROOT, "THIRD-PARTY.md"),
);

for (const [name, { directory, manifest }] of workspaceByName) {
  if (!workspaceDependencies.has(name)) continue;
  const target = resolve(PACKAGE_ROOT, `node_modules/${name}`);
  await mkdir(dirname(target), { recursive: true });
  await mkdir(target, { recursive: true });
  await copyReleaseFiles(resolve(ROOT, `packages/${directory}/dist`), resolve(target, "dist"));

  const packageDependencies = {};
  for (const [dependencyName, range] of Object.entries(manifest.dependencies ?? {})) {
    const dependencyPackage = workspaceByName.get(dependencyName);
    packageDependencies[dependencyName] = dependencyPackage
      ? dependencyPackage.manifest.version
      : range;
  }
  const bundledManifest = {
    ...manifest,
    license: "MIT",
    files: ["dist"],
    dependencies: sortedObject(new Map(Object.entries(packageDependencies))),
  };
  delete bundledManifest.private;
  delete bundledManifest.scripts;
  delete bundledManifest.devDependencies;
  await writeFile(resolve(target, "package.json"), `${JSON.stringify(bundledManifest, null, 2)}\n`);
}

try {
  run("pnpm", [
    "--filter",
    "@bocal/cli",
    "deploy",
    "--prod",
    "--legacy",
    "--config.node-linker=hoisted",
    DEPLOY_ROOT,
  ]);

  const deployedNodeModules = resolve(DEPLOY_ROOT, "node_modules");
  const deployedPackages = await listTopLevelPackages(deployedNodeModules);
  const missing = [...externalDependencies].filter((name) => !deployedPackages.includes(name));
  if (missing.length > 0) {
    throw new Error(`pnpm deploy is missing runtime dependencies: ${missing.join(", ")}.`);
  }

  for (const name of deployedPackages) {
    if (workspaceByName.has(name)) continue;
    const target = resolve(PACKAGE_ROOT, "node_modules", name);
    await mkdir(dirname(target), { recursive: true });
    await cp(resolve(deployedNodeModules, name), target, {
      recursive: true,
      dereference: true,
    });
  }
} finally {
  await rm(DEPLOY_ROOT, { recursive: true, force: true });
}

const packageManifest = {
  name: "bocal",
  version: cliManifest.version,
  description: "A local MCP server for disposable Linux workspaces.",
  license: "MIT",
  type: "module",
  bin: cliManifest.bin,
  files: ["dist", "resources", "README.md", "LICENSE", "THIRD-PARTY.md"],
  engines: { node: ">=24" },
  os: ["linux", "darwin"],
  cpu: ["x64", "arm64"],
  repository: {
    type: "git",
    url: "https://github.com/benoitpetit/bocal.git",
  },
  homepage: "https://github.com/benoitpetit/bocal#readme",
  bugs: { url: "https://github.com/benoitpetit/bocal/issues" },
  keywords: ["mcp", "sandbox", "linux", "unkernel"],
  bundleDependencies: [...workspaceDependencies, ...externalDependencies].sort(),
  dependencies: sortedObject(dependencies),
};
await writeFile(
  resolve(PACKAGE_ROOT, "package.json"),
  `${JSON.stringify(packageManifest, null, 2)}\n`,
);

const packed = run(
  "npm",
  ["pack", "--json", "--ignore-scripts", "--pack-destination", OUTPUT_ROOT],
  {
    cwd: PACKAGE_ROOT,
  },
);
const [packResult] = JSON.parse(packed.stdout);
const tarball = resolve(OUTPUT_ROOT, packResult.filename);
process.stdout.write(
  `${JSON.stringify(
    {
      package: packageManifest.name,
      version: packageManifest.version,
      filename: relative(ROOT, tarball),
      tarball,
      size_bytes: packResult.size,
      unpacked_size_bytes: packResult.unpackedSize,
      bundled_dependencies: packageManifest.bundleDependencies,
      dependencies: packageManifest.dependencies,
    },
    null,
    2,
  )}\n`,
);
