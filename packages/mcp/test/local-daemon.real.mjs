import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import test from "node:test";
import { LocalControlClient } from "../dist/index.js";
import { startOperatorDaemon, stopOperatorDaemon } from "../../cli/dist/server.js";

const execFileAsync = promisify(execFile);
const workspace = resolve(import.meta.dirname, "../../..");
const cliEntrypoint = resolve(workspace, "packages/cli/dist/index.js");
const imageId = "bocal-unkernel-aarch64-v1";

async function prepareDataDirectory() {
  const scratch = await mkdtemp(join(tmpdir(), "bocal-local-daemon-"));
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

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out.`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readUntil(terminal, marker, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let text = "";
  while (!text.includes(marker)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for ${marker}; saw ${JSON.stringify(text)}`);
    const result = await withTimeout(terminal.read(), remaining, `read ${marker}`);
    text += Buffer.from(result.data).toString("utf8");
    if (result.ended) throw new Error(`Terminal ended before ${marker}: ${JSON.stringify(result.ended)}`);
  }
  return text;
}

async function readToEnd(terminal, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let text = "";
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for terminal EOF; saw ${JSON.stringify(text)}`);
    const result = await withTimeout(terminal.read(), remaining, "terminal EOF");
    text += Buffer.from(result.data).toString("utf8");
    if (result.ended) return result.ended;
  }
}

async function cli(dataDirectory, args) {
  const { stdout } = await execFileAsync(process.execPath, [
    cliEntrypoint,
    "--data-dir",
    dataDirectory,
    "--json",
    ...args,
  ]);
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

test("MCP-created sandbox survives client exit and the operator can reattach Bash", async () => {
  const { scratch, dataDirectory } = await prepareDataDirectory();
  let client;
  try {
    await startOperatorDaemon(dataDirectory);
    client = new Client({ name: "bocal-local-daemon-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntrypoint, "--data-dir", dataDirectory, "serve", "--stdio"],
      cwd: workspace,
      env: getDefaultEnvironment(),
      stderr: "pipe",
    });
    await client.connect(transport);

    const created = await client.callTool({ name: "sandbox_create", arguments: {} });
    assert.notEqual(created.isError, true);
    const sandboxId = created.structuredContent.sandbox.sandbox_id;
    let state = "creating";
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && state === "creating") {
      const status = await client.callTool({
        name: "sandbox_status",
        arguments: { sandbox_id: sandboxId },
      });
      state = status.structuredContent.sandbox.state;
      if (state === "ready") break;
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(state, "ready");

    const sample = Buffer.from("created through MCP");
    const written = await client.callTool({
      name: "sandbox_file_write",
      arguments: {
        sandbox_id: sandboxId,
        path: "/workspace/daemon-check.txt",
        data_b64: sample.toString("base64"),
      },
    });
    assert.notEqual(written.isError, true);
    assert.equal(written.structuredContent.size_bytes, sample.byteLength);

    const read = await client.callTool({
      name: "sandbox_file_read",
      arguments: { sandbox_id: sandboxId, path: "/workspace/daemon-check.txt" },
    });
    assert.notEqual(read.isError, true);
    assert.deepEqual(Buffer.from(read.structuredContent.data_b64, "base64"), sample);

    const started = await client.callTool({
      name: "sandbox_exec",
      arguments: {
        sandbox_id: sandboxId,
        command: "cat /workspace/daemon-check.txt",
        timeout_ms: 10_000,
      },
    });
    assert.notEqual(started.isError, true);
    const jobId = started.structuredContent.job_id;
    let job;
    const jobDeadline = Date.now() + 20_000;
    while (Date.now() < jobDeadline) {
      const status = await client.callTool({
        name: "sandbox_job_status",
        arguments: { sandbox_id: sandboxId, job_id: jobId },
      });
      assert.notEqual(status.isError, true);
      job = status.structuredContent;
      if (!["queued", "running"].includes(job.state)) break;
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(job?.state, "succeeded");
    assert.deepEqual(Buffer.from(job.result.stdout_b64, "base64"), sample);

    const listed = await cli(dataDirectory, ["sandbox", "list"]);
    assert.ok(listed.sandboxes.some((sandbox) => sandbox.sandbox_id === sandboxId));

    const control = new LocalControlClient({ dataDirectory });
    const first = await control.openTerminal(sandboxId, { shell: "bash" });
    await first.write(Buffer.from("printf 'BOCAL_E2E=%s:%s\\n' \"$(tty)\" \"$(id -u)\"\n"));
    const output = await readUntil(first, "BOCAL_E2E=/dev/pts/");
    assert.match(output, /BOCAL_E2E=\/dev\/pts\/\d+:1000/);
    await first.write(Buffer.from("exit\n"));
    assert.deepEqual(await readToEnd(first), { type: "exit", code: 0 });

    const statusAfterShell = await cli(dataDirectory, ["sandbox", "status", sandboxId]);
    assert.equal(statusAfterShell.sandbox.state, "ready");

    const second = await control.openTerminal(sandboxId, { shell: "bash" });
    await second.write(Buffer.from("printf 'BOCAL_REATTACH=%s\\n' \"$(id -u)\"\n"));
    assert.match(await readUntil(second, "BOCAL_REATTACH=1000"), /BOCAL_REATTACH=1000/);
    await second.write(Buffer.from("exit\n"));
    assert.deepEqual(await readToEnd(second), { type: "exit", code: 0 });
    control.close();

    await client.close();
    await new Promise((done) => setTimeout(done, 100));
    const afterClientExit = await cli(dataDirectory, ["sandbox", "status", sandboxId]);
    assert.equal(afterClientExit.sandbox.state, "ready");
  } finally {
    await client?.close().catch(() => undefined);
    await stopOperatorDaemon(dataDirectory).catch(() => undefined);
    await rm(scratch, { recursive: true, force: true });
  }
});
