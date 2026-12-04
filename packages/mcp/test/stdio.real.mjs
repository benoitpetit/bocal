import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const workspace = resolve(import.meta.dirname, "../../..");
const fixture = resolve(import.meta.dirname, "fixtures/mock-stdio-server.mjs");

async function waitForText(path, expected, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await readFile(path, "utf8");
      if (value.endsWith(expected)) return;
    } catch {
      // The server has not reached shutdown yet.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  const actual = await readFile(path, "utf8").catch(() => "missing");
  throw new Error(`The stdio server did not reach the expected cleanup evidence: ${actual}`);
}

for (const protocol of [
  { name: "2025-11-25 legacy", mode: "legacy", era: "legacy" },
  { name: "2026-07-28 modern", mode: { pin: "2026-07-28" }, era: "modern" },
]) {
  test(`official SDK client uses ${protocol.name} over stdio and EOF cleans up`, async () => {
    const scratch = await mkdtemp(join(tmpdir(), "bocal-mcp-stdio-"));
    const marker = join(scratch, "cleanup.txt");
    const env = {
      ...getDefaultEnvironment(),
      BOCAL_SHUTDOWN_MARKER: marker,
    };
    const client = new Client(
      { name: "bocal-stdio-conformance", version: "1.0.0" },
      { versionNegotiation: { mode: protocol.mode } },
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fixture],
      cwd: workspace,
      env,
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    try {
      await client.connect(transport);
      assert.equal(client.getProtocolEra(), protocol.era);
      const { tools } = await client.listTools();
      assert.equal(tools.length, 31);

      const capabilities = await client.callTool({
        name: "sandbox_capabilities",
        arguments: {},
      });
      assert.notEqual(capabilities.isError, true);
      assert.equal(typeof capabilities.structuredContent, "object");
      const text = capabilities.content.find((block) => block.type === "text")?.text;
      assert.equal(text, JSON.stringify(capabilities.structuredContent));

      const created = await client.callTool({ name: "sandbox_create", arguments: {} });
      assert.notEqual(created.isError, true);
      const sandboxId = created.structuredContent.sandbox.sandbox_id;
      const deadline = Date.now() + 2_000;
      let state = "creating";
      while (Date.now() < deadline) {
        const status = await client.callTool({
          name: "sandbox_status",
          arguments: { sandbox_id: sandboxId },
        });
        state = status.structuredContent.sandbox.state;
        if (state === "ready") break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
      }
      assert.equal(state, "ready");

      const status = await client.callTool({
        name: "sandbox_status",
        arguments: { sandbox_id: sandboxId },
      });
      assert.notEqual(status.isError, true);
      assert.equal(status.structuredContent.sandbox.sandbox_id, sandboxId);

      const malformed = await client.callTool({
        name: "sandbox_status",
        arguments: { sandbox_id: "not-a-uuid" },
      });
      assert.equal(malformed.isError, true);

      await client.close();
      await waitForText(marker, "runtime_stopped\nshutdown_complete:0\n");
      assert.doesNotMatch(stderr, /stdout|command|secret/i);
    } catch (error) {
      throw new Error(`${error.message}\nServer stderr: ${stderr}`);
    } finally {
      await client.close().catch(() => undefined);
      await rm(scratch, { recursive: true, force: true });
    }
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} waits for sandbox destruction and the stdio child to exit`, async () => {
  const scratch = await mkdtemp(join(tmpdir(), "bocal-mcp-signal-"));
  const marker = join(scratch, "cleanup.txt");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fixture],
    cwd: workspace,
    env: { ...getDefaultEnvironment(), BOCAL_SHUTDOWN_MARKER: marker },
    stderr: "pipe",
  });
  let closeTransport;
  const closed = new Promise((resolvePromise) => {
    closeTransport = resolvePromise;
  });
  transport.onclose = () => closeTransport?.();
  const client = new Client(
    { name: "bocal-stdio-signal", version: "1.0.0" },
    { versionNegotiation: { mode: "legacy" } },
  );

  try {
    await client.connect(transport);
    const created = await client.callTool({ name: "sandbox_create", arguments: {} });
    assert.notEqual(created.isError, true);
    assert.equal(typeof transport.pid, "number");
    process.kill(transport.pid, signal);
    const exitCode = signal === "SIGINT" ? 130 : 143;
    await waitForText(marker, `runtime_stopped\nshutdown_complete:${exitCode}\n`);
    await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`The stdio child did not exit after ${signal}.`)),
        2_000,
      );
      closed.then(() => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
    assert.equal(transport.pid, null);
  } finally {
    await client.close().catch(() => undefined);
    await rm(scratch, { recursive: true, force: true });
  }
  });
}
