import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

test("packed CLI installs globally with every runtime dependency", {
  timeout: 180_000,
}, async () => {
  const buildDirectory = join(root, ".build");
  await mkdir(buildDirectory, { recursive: true });
  const outputRoot = await mkdtemp(join(buildDirectory, "test-npm-package-"));
  const prefix = await mkdtemp(join(buildDirectory, "test-npm-global-"));
  const dataDirectory = await mkdtemp(join(buildDirectory, "test-npm-data-"));
  const npmCache = await mkdtemp(join(buildDirectory, "test-npm-cache-"));
  try {
    const packed = run(process.execPath, ["scripts/package-npm-cli.mjs"], {
      env: { ...process.env, BOCAL_NPM_OUTPUT_ROOT: outputRoot },
    });
    assert.equal(packed.status, 0, packed.stderr);

    const report = JSON.parse(packed.stdout);
    assert.equal(typeof report.tarball, "string");
    const tarball = report.tarball;
    const listing = run("tar", ["-tzf", tarball], {
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(listing.status, 0, listing.stderr);

    const files = new Set(listing.stdout.split("\n"));
    for (const required of [
      "package/dist/index.js",
      "package/node_modules/@bocal/core/dist/index.js",
      "package/node_modules/@bocal/mcp/dist/index.js",
      "package/node_modules/@bocal/protocol/dist/index.js",
      "package/node_modules/@bocal/runtime-unkernel/dist/index.js",
      "package/node_modules/@modelcontextprotocol/server/package.json",
      "package/node_modules/ajv/package.json",
      "package/node_modules/unkernel/package.json",
      "package/node_modules/zod/package.json",
    ]) {
      assert.ok(files.has(required), `tarball is missing ${required}`);
    }

    const manifest = JSON.parse(
      run("tar", ["-xzf", tarball, "-O", "package/package.json"], {
        maxBuffer: 1024 * 1024,
      }).stdout,
    );
    assert.deepEqual(manifest.os, ["linux", "darwin"]);
    assert.deepEqual(manifest.cpu, ["x64", "arm64"]);

    const installed = run(
      "npm",
      [
        "install",
        "--global",
        "--prefix",
        prefix,
        "--offline",
        "--cache",
        npmCache,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        tarball,
      ],
      { timeout: 120_000 },
    );
    assert.equal(installed.status, 0, installed.stderr);

    const bin = join(prefix, "bin", "bocal");
    const help = run(bin, ["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: bocal/);

    const images = run(bin, ["image", "list", "--data-dir", dataDirectory]);
    assert.equal(images.status, 0, images.stderr);
    assert.match(images.stdout, /^ID\s+ARCH\s+RUNTIME\s+STATUS/m);
    assert.doesNotMatch(images.stdout, /^\s*[[{]/);

    const imagesJson = run(bin, ["image", "list", "--json", "--data-dir", dataDirectory]);
    assert.equal(imagesJson.status, 0, imagesJson.stderr);
    assert.ok(Array.isArray(JSON.parse(imagesJson.stdout)));

    const invalid = run(bin, ["image", "doctor", "--json"]);
    assert.equal(invalid.status, 1);
    const invalidDiagnostic = JSON.parse(invalid.stderr);
    assert.equal(invalidDiagnostic.command, "image doctor");
    assert.equal(invalidDiagnostic.code, "INVALID_ARGUMENT");

    const doctor = run(bin, ["doctor", "--json", "--data-dir", dataDirectory]);
    const checks = JSON.parse(doctor.stdout).checks;
    const runtime = checks.find((check) => check.name === "runtime");
    assert.ok(runtime);
    assert.equal(runtime.status, "ok");
    assert.match(runtime.detail, /unkernel 0\.2\.0-261128-df6d726/);
  } finally {
    await rm(outputRoot, { recursive: true, force: true });
    await rm(prefix, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(npmCache, { recursive: true, force: true });
  }
});
