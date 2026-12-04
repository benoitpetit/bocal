import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { TerminalEnd, TerminalRead } from "@bocal/core";
import { PRODUCT_VERSION, ToolSchemas } from "@bocal/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  daemonStatus,
  LOCAL_CONTROL_SOCKET_NAME,
  type LocalControlBackend,
  LocalControlClient,
  LocalControlServer,
  LocalTerminal,
  MAX_CONTROL_FRAME_BYTES,
  startDaemon,
  stopDaemon,
} from "../src/local-control.js";

const directories: string[] = [];
const servers: LocalControlServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function dataDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "bocal-control-"));
  directories.push(directory);
  return directory;
}

function fakeTerminal() {
  const queue: TerminalRead[] = [];
  const close = vi.fn(async () => undefined);
  const terminal = {
    id: "terminal-test",
    read: async () => queue.shift() ?? { data: new Uint8Array(0), ended: null },
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    close,
    ended: Promise.resolve({ type: "closed" } as TerminalEnd),
  };
  return { terminal, queue, close };
}

function backend(overrides: Partial<LocalControlBackend> = {}): LocalControlBackend {
  return {
    callTool: async () => ({ spec_version: "0.2.0", runtimes: [], default_runtime: null }),
    openTerminal: async (_sandboxId: string, _shell: "bash" | "sh" | "ash") => {
      const { terminal } = fakeTerminal();
      return { terminal, release: async () => terminal.close() };
    },
    shutdown: async () => undefined,
    ...overrides,
  };
}

async function start(dataDir: string, control = backend()) {
  const server = new LocalControlServer({ dataDirectory: dataDir, backend: control });
  servers.push(server);
  await server.start();
  return server;
}

const execFileAsync = promisify(execFile);

describe("local terminal disconnection", () => {
  it("resolves pending reads on disconnect and refuses new ones", async () => {
    const terminal = new LocalTerminal("terminal-1", new Socket());
    const pending = terminal.read();
    terminal.disconnect();
    await expect(pending).resolves.toMatchObject({ ended: { type: "lost" } });
    await expect(terminal.read()).rejects.toMatchObject({ code: "RUNTIME_LOST" });
    await expect(terminal.ended).resolves.toEqual({ type: "lost" });
  });
});

describe("private local control socket", () => {
  it("validates tool calls and rejects malformed or oversized frames", async () => {
    const directory = await dataDirectory();
    await start(directory);
    const client = new LocalControlClient({ dataDirectory: directory });
    try {
      const result = await client.callTool("sandbox_capabilities", {});
      expect(result).toMatchObject({ spec_version: "0.2.0" });
      await expect(client.callTool("unknown_tool" as never, {})).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      await expect(
        client.callTool("sandbox_create", { padding: "x".repeat(MAX_CONTROL_FRAME_BYTES) }),
      ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
      expect(Object.keys(ToolSchemas)).toContain("sandbox_capabilities");
    } finally {
      client.close();
    }
  });

  it("creates a private 0700 directory and a 0600 socket", async () => {
    const directory = await dataDirectory();
    await start(directory);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(directory, LOCAL_CONTROL_SOCKET_NAME))).mode & 0o777).toBe(0o600);
  });

  it("refuses symlinks, non-socket files and active sockets, but removes a stale socket", async () => {
    const directory = await dataDirectory();
    const path = join(directory, LOCAL_CONTROL_SOCKET_NAME);
    const { symlink, writeFile } = await import("node:fs/promises");

    await symlink("/tmp/bocal-not-a-socket", path);
    await expect(start(directory)).rejects.toThrow(/symlink|socket/i);
    await rm(path);

    await writeFile(path, "not a socket");
    await expect(start(directory)).rejects.toThrow(/socket/i);
    await rm(path);

    const stale: Server = createServer();
    await new Promise<void>((resolve) => stale.listen(path, resolve));
    await new Promise<void>((resolve) => stale.close(() => resolve()));
    await expect(start(directory)).resolves.toBeDefined();

    const active = servers[0];
    await expect(
      new LocalControlServer({ dataDirectory: directory, backend: backend() }).start(),
    ).rejects.toThrow(/active|socket/i);
    await active.close();
  });

  it("does not leave a request timer keeping a client process alive", async () => {
    const directory = await dataDirectory();
    await start(directory);
    const fixture = resolve(import.meta.dirname, "fixtures", "tool-client.mjs");
    const started = Date.now();
    await execFileAsync(process.execPath, [fixture, directory], { timeout: 5_000 });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("accepts more than one frame limit of terminal input over a session", async () => {
    const directory = await dataDirectory();
    const { terminal, close } = fakeTerminal();
    await start(
      directory,
      backend({ openTerminal: async () => ({ terminal, release: () => close() }) }),
    );
    const client = new LocalControlClient({ dataDirectory: directory });
    try {
      const session = await client.openTerminal("6bf622f0-a9c1-4b38-81b0-9b5c124a43cb");
      const chunk = new Uint8Array(2_000).fill(7);
      for (let index = 0; index < 30; index += 1) await session.write(chunk);
      const deadline = Date.now() + 2_000;
      while (
        Date.now() < deadline &&
        (terminal.write as ReturnType<typeof vi.fn>).mock.calls.length < 30
      ) {
        await new Promise((done) => setTimeout(done, 10));
      }
      expect(terminal.write).toHaveBeenCalledTimes(30);
    } finally {
      client.close();
    }
  });

  it("starts, reports and stops one detached daemon", async () => {
    const directory = await dataDirectory();
    const options = {
      dataDirectory: directory,
      entryPath: resolve(import.meta.dirname, "fixtures", "daemon.mjs"),
    };
    expect(await daemonStatus(options)).toMatchObject({ active: false });
    expect(await startDaemon(options)).toMatchObject({
      active: true,
      version: PRODUCT_VERSION,
    });
    await expect(startDaemon(options)).rejects.toThrow(/already active/i);
    await stopDaemon(options);
    expect(await daemonStatus(options)).toMatchObject({ active: false });
    await assert.rejects(lstat(join(directory, LOCAL_CONTROL_SOCKET_NAME)), { code: "ENOENT" });
  });

  it("restarts automatically when the active daemon comes from another version", async () => {
    const directory = await dataDirectory();
    const options = {
      dataDirectory: directory,
      entryPath: resolve(import.meta.dirname, "fixtures", "daemon.mjs"),
    };
    expect(await startDaemon(options)).toMatchObject({ active: true });
    const firstPid = (await daemonStatus(options)).pid;
    await writeFile(join(directory, "bocal.daemon-version"), "0.0.0-old\n", { mode: 0o600 });

    const restarted = await startDaemon(options);
    expect(restarted.active).toBe(true);
    expect(restarted.pid).not.toBe(firstPid);
    expect(JSON.parse(await readFile(join(directory, "bocal.daemon-version"), "utf8"))).toEqual({
      version: PRODUCT_VERSION,
      config_fingerprint: "",
    });
    await stopDaemon(options);
  });

  it("restarts automatically when the operator config fingerprint changes", async () => {
    const directory = await dataDirectory();
    const options = {
      dataDirectory: directory,
      entryPath: resolve(import.meta.dirname, "fixtures", "daemon.mjs"),
      configFingerprint: "a".repeat(64),
    };
    expect(await startDaemon(options)).toMatchObject({ active: true });
    const firstPid = (await daemonStatus(options)).pid;
    expect(await daemonStatus(options)).toMatchObject({ configFingerprint: "a".repeat(64) });

    const restarted = await startDaemon({ ...options, configFingerprint: "b".repeat(64) });
    expect(restarted.active).toBe(true);
    expect(restarted.pid).not.toBe(firstPid);
    expect(await daemonStatus(options)).toMatchObject({ configFingerprint: "b".repeat(64) });
    await stopDaemon(options);
  });

  it("releases a terminal lease when its client disconnects", async () => {
    const directory = await dataDirectory();
    const { terminal, close } = fakeTerminal();
    const release = vi.fn(async () => terminal.close());
    await start(directory, backend({ openTerminal: async () => ({ terminal, release }) }));

    const client = new LocalControlClient({ dataDirectory: directory });
    const session = await client.openTerminal("6bf622f0-a9c1-4b38-81b0-9b5c124a43cb");
    expect(session.id).toBe("terminal-test");
    await session.write(Uint8Array.from([7, 8]));
    client.close();

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(release).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
});

describe("socket path limits", () => {
  it("refuses a socket path beyond the 104-byte darwin-safe limit", async () => {
    const directory = await dataDirectory();
    // build a nested path so that <dir>/bocal.sock exceeds 104 bytes
    // The socket file is <dataDirectory>/bocal.sock (11 bytes): aim the
    // directory at 94-97 bytes so the socket path lands in [105, 108] —
    // inside the old Linux-style guard, outside the darwin limit.
    let long = directory;
    const pad = "n";
    while ((long + "/bocal.sock").length < 105) {
      if ((long + "/n/bocal.sock").length > 108)
        long += pad.repeat(Math.min(4, 105 - (long + "/bocal.sock").length));
      else long = join(long, "n");
    }
    const oversized = long;
    await mkdir(oversized, { recursive: true, mode: 0o700 });
    const socketPath = join(oversized, "bocal.sock");
    expect(Buffer.byteLength(socketPath)).toBeGreaterThanOrEqual(105);
    expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(108);
    const server = new LocalControlServer({ dataDirectory: oversized, backend: backend() });
    servers.push(server);
    await expect(server.start()).rejects.toThrow(/104|socket path/i);
  });
});
