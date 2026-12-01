import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

const checker = await import("./check-package-edges.mjs").catch(() => ({}));
const rootPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const root = resolve(new URL("..", import.meta.url).pathname);

test("workspace typecheck builds package declarations before checking dependents", () => {
  assert.match(
    rootPackage.scripts.typecheck,
    /^pnpm -r --if-present build && pnpm -r --if-present typecheck$/,
  );
});

test("package edge checker is exported for workspace validation", async () => {
  assert.equal(typeof checker.checkPackageEdges, "function");
});

test("the real workspace has no forbidden package edges", async () => {
  assert.equal(typeof checker.checkWorkspaceEdges, "function");
  if (typeof checker.checkWorkspaceEdges !== "function") return;
  assert.deepEqual(await checker.checkWorkspaceEdges(root), []);
});

test("package edge checker rejects core depending on runtime-mock", () => {
  assert.equal(typeof checker.checkPackageEdges, "function");
  if (typeof checker.checkPackageEdges !== "function") return;

  const violations = checker.checkPackageEdges([
    { name: "@bocal/protocol", dependencies: [] },
    { name: "@bocal/core", dependencies: ["@bocal/protocol", "@bocal/runtime-mock"] },
    { name: "@bocal/runtime-mock", dependencies: ["@bocal/core", "@bocal/protocol"] },
  ]);

  assert.deepEqual(violations, [{ from: "@bocal/core", to: "@bocal/runtime-mock" }]);
});

test("package edge checker permits runtime-mock only as MCP test tooling", () => {
  assert.equal(typeof checker.checkPackageEdges, "function");
  if (typeof checker.checkPackageEdges !== "function") return;

  assert.deepEqual(
    checker.checkPackageEdges([
      {
        name: "@bocal/mcp",
        dependencies: ["@bocal/core", "@bocal/protocol"],
        devDependencies: ["@bocal/runtime-mock"],
      },
    ]),
    [],
  );
  assert.deepEqual(
    checker.checkPackageEdges([
      {
        name: "@bocal/mcp",
        dependencies: ["@bocal/core", "@bocal/protocol", "@bocal/runtime-mock"],
      },
    ]),
    [{ from: "@bocal/mcp", to: "@bocal/runtime-mock" }],
  );
});

test("root and workspace lock no longer contain the retired v86 runtime", async () => {
  const packageDirectories = await readdir(resolve(root, "packages"), { withFileTypes: true });
  const manifestContents = await Promise.all(
    packageDirectories
      .filter((entry) => entry.isDirectory())
      .map((entry) =>
        readFile(resolve(root, "packages", entry.name, "package.json"), "utf8").catch(() => null),
      ),
  );
  const manifests = manifestContents
    .filter((contents) => contents !== null)
    .map((contents) => JSON.parse(contents));
  const lockfile = await readFile(resolve(root, "pnpm-lock.yaml"), "utf8");
  const rootDependencies = {
    ...rootPackage.dependencies,
    ...rootPackage.devDependencies,
    ...rootPackage.optionalDependencies,
  };
  const workspaceDependencies = manifests.flatMap((manifest) => [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);

  assert.equal(
    manifests.some((manifest) => manifest.name === "@bocal/runtime-v86"),
    false,
  );
  assert.equal(
    Object.keys(rootDependencies).some((name) => /v86/i.test(name)),
    false,
  );
  assert.equal(
    workspaceDependencies.some((name) => /v86/i.test(name)),
    false,
  );
  assert.doesNotMatch(lockfile, /(?:^|\s)(?:v86|@bocal\/runtime-v86)(?:@|:)/m);
  assert.doesNotMatch(JSON.stringify(rootPackage.scripts), /v86|buildroot/i);
});

test("CLI trust resources contain only the pinned image and security profiles", async () => {
  const cliSource = await readFile(resolve(root, "packages/cli/src/trusted-manifest.ts"), "utf8");
  const configSource = await readFile(resolve(root, "packages/cli/src/config.ts"), "utf8");
  const resourceDirectories = await readdir(resolve(root, "packages/cli/resources"));

  assert.match(cliSource, /bocal-unkernel-aarch64-v1/);
  assert.match(configSource, /default_runtime: z\.literal\("unkernel"\)/);
  assert.doesNotMatch(`${cliSource}\n${configSource}`, /v86|i686|BIOS|buildroot/i);
  assert.deepEqual(resourceDirectories, ["apparmor", "bocal-unkernel-aarch64-v1"]);
});
