import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const allowedDependencies = new Map([
  ["@bocal/protocol", new Set()],
  ["@bocal/core", new Set(["@bocal/protocol"])],
  ["@bocal/runtime-mock", new Set(["@bocal/core", "@bocal/protocol"])],
  ["@bocal/runtime-unkernel", new Set(["@bocal/core", "@bocal/protocol"])],
  ["@bocal/conformance", new Set(["@bocal/core", "@bocal/protocol"])],
  ["@bocal/mcp", new Set(["@bocal/core", "@bocal/protocol"])],
  [
    "@bocal/cli",
    new Set(["@bocal/core", "@bocal/mcp", "@bocal/protocol", "@bocal/runtime-unkernel"]),
  ],
  ["@bocal/browser-worker", new Set(["@bocal/protocol"])],
]);

const allowedDevDependencies = new Map([["@bocal/mcp", new Set(["@bocal/runtime-mock"])]]);

export function checkPackageEdges(packages) {
  const violations = [];

  for (const item of packages) {
    const allowed = allowedDependencies.get(item.name) ?? new Set();
    for (const dependency of item.dependencies ?? []) {
      if (dependency.startsWith("@bocal/") && !allowed.has(dependency)) {
        violations.push({ from: item.name, to: dependency });
      }
    }
    const allowedDev = allowedDevDependencies.get(item.name) ?? new Set();
    for (const dependency of item.devDependencies ?? []) {
      if (dependency.startsWith("@bocal/") && !allowedDev.has(dependency)) {
        violations.push({ from: item.name, to: dependency });
      }
    }
  }

  return violations;
}

export async function checkWorkspaceEdges(root = process.cwd()) {
  const packageRoot = resolve(root, "packages");
  const directories = await readdir(packageRoot, { withFileTypes: true });
  const packages = [];

  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const manifestPath = resolve(packageRoot, directory.name, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies };
    packages.push({
      name: manifest.name,
      dependencies: Object.keys(dependencies),
      devDependencies: Object.keys(manifest.devDependencies ?? {}),
    });
  }

  return checkPackageEdges(packages);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const violations = await checkWorkspaceEdges();
  if (violations.length > 0) {
    for (const violation of violations) {
      process.stderr.write(`Forbidden package edge: ${violation.from} -> ${violation.to}\n`);
    }
    process.exitCode = 1;
  } else {
    process.stdout.write("Package dependency boundaries are valid.\n");
  }
}
