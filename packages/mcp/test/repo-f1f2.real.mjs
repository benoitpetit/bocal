// Real-runtime regression validation for F1 (repo open with subdirectories)
// and F2 (repo apply skips ignored paths, applies the rest). Boots a real
// Unkernel guest from the pinned image in a throwaway data directory.
// Run from the repo root after `pnpm -r build`:
//   node packages/mcp/test/repo-f1f2.real.mjs
import { mkdir, mkdtemp, readFile, rm, stat, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createOperatorServices } from "../../cli/dist/server.js";
import { defaultOperatorConfig } from "../../cli/dist/config.js";

const workspace = resolve(import.meta.dirname, "../../..");
const imageId = "bocal-unkernel-aarch64-v1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function prepareDataDirectory() {
  const scratch = await mkdtemp(join(tmpdir(), "bocal-repo-f1f2-"));
  await chmod(scratch, 0o700);
  const dataDirectory = join(scratch, "data");
  const imageDirectory = join(dataDirectory, "images", imageId);
  await mkdir(imageDirectory, { recursive: true, mode: 0o700 });
  const manifest = await readFile(resolve(workspace, "images", "unkernel-aarch64-v1", "manifest.json"));
  const rootfs = await readFile(resolve(workspace, ".build/unkernel-image/distro/bocal.erofs"));
  await writeFile(join(imageDirectory, "manifest.json"), manifest, { mode: 0o600 });
  await writeFile(join(imageDirectory, "bocal.erofs"), rootfs, { mode: 0o600 });
  return { scratch, dataDirectory };
}

async function waitReady(services, sandboxId, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await services.sandboxes.status(services.ownerId, sandboxId);
    if (status.sandbox.state === "ready") return;
    if (status.sandbox.state === "failed" || status.sandbox.state === "destroyed") {
      throw new Error(`sandbox not ready: ${status.sandbox.state} ${JSON.stringify(status.last_error)}`);
    }
    await sleep(250);
  }
  throw new Error("sandbox did not become ready in time");
}

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}`);
  if (!cond) failures += 1;
}

async function main() {
  const { scratch, dataDirectory } = await prepareDataDirectory();
  const hostRepo = await mkdtemp(join(tmpdir(), "bocal-f1f2-hostrepo-"));
  console.log("dataDirectory:", dataDirectory);
  console.log("hostRepo:", hostRepo);

  // Host repository WITH subdirectories (the F1 repro) plus an ignored dir.
  await mkdir(join(hostRepo, "src", "nested", "deep"), { recursive: true });
  await writeFile(join(hostRepo, "README.md"), "hello\n");
  await writeFile(join(hostRepo, "src", "a.txt"), "a\n");
  await writeFile(join(hostRepo, "src", "nested", "deep", "b.txt"), "b\n");
  await mkdir(join(hostRepo, "node_modules"), { recursive: true });
  await writeFile(join(hostRepo, "node_modules", "ignored.js"), "ignored\n");

  const base = defaultOperatorConfig();
  const config = {
    ...base,
    data_directory: dataDirectory,
    allow_repo_apply: true,
    allow_snapshots: true,
    max_exec_ms: 60_000,
    repo_sources: [{ name: "demo", path: hostRepo }],
    allowed_capabilities: [
      "shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list",
      "network.none", "snapshot", "repo.apply",
    ],
    audit: { enabled: false, record_commands: false, max_bytes: 8_388_608 },
  };

  const services = await createOperatorServices({
    config,
    dataDirectory,
    logLevel: "error",
  });

  try {
    console.log("creating sandbox (boot can take up to 90s)…");
    const created = await services.sandboxes.create(services.ownerId, {});
    const sandboxId = created.sandbox_id;
    await waitReady(services, sandboxId);
    console.log("sandbox ready:", sandboxId);

    // ---- F1: repo open with subdirectories ----
    console.log("--- F1: repo open with subdirectories ---");
    let openOut;
    try {
      openOut = await services.repo.open(services.ownerId, { sandbox_id: sandboxId, source: "demo" });
      check("F1 repo.open succeeds on nested repo", true);
    } catch (error) {
      check(`F1 repo.open succeeds on nested repo (got ${error.code}: ${error.message})`, false);
      throw error;
    }
    check(`F1 streamed 3 files, node_modules ignored (got ${openOut.files})`, openOut.files === 3);
    check(
      "F1 node_modules reported skipped/ignored",
      openOut.skipped.some((s) => s.path.includes("node_modules") && s.reason === "ignored"),
    );

    const read = await services.files.read(services.ownerId, {
      sandbox_id: sandboxId,
      path: "/workspace/src/nested/deep/b.txt",
    });
    check(
      "F1 nested file content round-trips",
      Buffer.from(read.data_b64, "base64").toString("utf8") === "b\n",
    );

    const diff0 = await services.repo.diff(services.ownerId, { sandbox_id: sandboxId });
    check("F1 diff clean immediately after open", diff0.changes.length === 0);

    // ---- F2: apply skips ignored paths, applies the rest ----
    console.log("--- F2: apply skips ignored, applies rest ---");
    await services.files.write(services.ownerId, {
      sandbox_id: sandboxId,
      path: "/workspace/README.md",
      data_b64: Buffer.from("changed\n", "utf8").toString("base64"),
      overwrite: true,
    });
    await services.mutations.mkdir(services.ownerId, {
      sandbox_id: sandboxId,
      path: "/workspace/node_modules",
    });
    await services.files.write(services.ownerId, {
      sandbox_id: sandboxId,
      path: "/workspace/node_modules/evil.js",
      data_b64: Buffer.from("evil\n", "utf8").toString("base64"),
    });
    await services.mutations.mkdir(services.ownerId, {
      sandbox_id: sandboxId,
      path: "/workspace/src/newdir",
    });
    await services.files.write(services.ownerId, {
      sandbox_id: sandboxId,
      path: "/workspace/src/newdir/new.txt",
      data_b64: Buffer.from("new\n", "utf8").toString("base64"),
    });

    let applyOut;
    try {
      applyOut = await services.repo.apply(services.ownerId, { sandbox_id: sandboxId });
      check("F2 apply succeeds despite ignored path in diff", true);
    } catch (error) {
      check(`F2 apply succeeds despite ignored path (got ${error.code}: ${error.message})`, false);
      throw error;
    }
    check(`F2 valid changes applied (written=${applyOut.written}>=2)`, applyOut.written >= 2);
    check(
      "F2 ignored path absent from relative_paths",
      !applyOut.relative_paths.some((p) => p.includes("node_modules")),
    );
    check(
      "F2 host README.md updated",
      (await readFile(join(hostRepo, "README.md"), "utf8")) === "changed\n",
    );
    check(
      "F2 host nested new file written",
      (await readFile(join(hostRepo, "src", "newdir", "new.txt"), "utf8")) === "new\n",
    );
    let evilExists = true;
    await stat(join(hostRepo, "node_modules", "evil.js")).catch(() => {
      evilExists = false;
    });
    check("F2 ignored evil.js NOT written to host", !evilExists);

    console.log(failures === 0 ? "\nALL REAL-RUNTIME CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  } finally {
    await services.shutdown().catch(() => {});
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    await rm(hostRepo, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("ERROR:", error);
  process.exit(2);
});
