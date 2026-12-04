import { describe, expect, it } from "vitest";
import { decodeGspFrames, encodeGspFrame } from "../src/frames.js";
import { createBrowserWorker } from "../src/runtime.js";

function silentKernel() {
  return {
    vsock: {
      listen() {
        return {
          async accept() {
            return {
              readable: new ReadableStream<Uint8Array>(),
              writable: new WritableStream<Uint8Array>(),
              close() {},
            };
          },
          close() {},
        };
      },
    },
    async stop() {},
  };
}

function readyKernel(spawn: (...args: unknown[]) => Promise<unknown>, events: string[] = []) {
  let guestController: ReadableStreamDefaultController<Uint8Array>;
  return {
    vsock: {
      listen() {
        return {
          async accept() {
            const readable = new ReadableStream<Uint8Array>({
              start(controller) {
                guestController = controller;
              },
            });
            const writable = new WritableStream<Uint8Array>({
              write(bytes) {
                for (const message of decodeGspFrames(bytes)) {
                  if (message.type !== "request" || message.op !== "hello") continue;
                  guestController.enqueue(
                    encodeGspFrame({
                      v: 2,
                      type: "response",
                      id: message.id,
                      ok: true,
                      payload: {
                        guest_protocol: "GSP/0.2",
                        host_challenge: message.payload.host_challenge,
                        runtime: "unkernel",
                        guest_arch: "aarch64",
                        image_id: message.payload.image_id,
                        image_digest: message.payload.image_digest,
                        capabilities: [],
                      },
                    }),
                  );
                }
              },
            });
            return { readable, writable, close() {} };
          },
          close() {},
        };
      },
    },
    async spawn(...args: unknown[]) {
      events.push("spawn");
      return spawn(...args);
    },
    async stop() {
      events.push("stop-kernel");
    },
  };
}

function fakePty(events: string[] = []) {
  let outputController: ReadableStreamDefaultController<Uint8Array>;
  let finished = false;
  let finish: (end: { type: "exit"; code: number } | { type: "closed" }) => void =
    () => undefined;
  const writes: Uint8Array[] = [];
  const sizes: Array<[number, number]> = [];
  const ended = new Promise<{ type: "exit"; code: number } | { type: "closed" }>(
    (resolve) => {
      finish = resolve;
    },
  );
  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      outputController = controller;
    },
  });
  return {
    output,
    ended,
    writes,
    sizes,
    emit(bytes: Uint8Array) {
      outputController.enqueue(bytes);
    },
    exit(code = 0) {
      if (finished) return;
      finished = true;
      outputController.close();
      finish({ type: "exit", code });
    },
    async write(bytes: Uint8Array) {
      writes.push(bytes);
    },
    resize(cols: number, rows: number) {
      sizes.push([cols, rows]);
    },
    async close() {
      events.push("close-pty");
      if (!finished) {
        finished = true;
        outputController.close();
        finish({ type: "closed" });
      }
    },
  };
}

function browserWorker(kernel: unknown) {
  return createBrowserWorker({
    kernelFactory: async () => kernel as never,
    distroUrl: "https://example.invalid/distro",
    imageId: "bocal-unkernel-aarch64-v1",
    imageDigest: "a".repeat(64),
  });
}

describe("browser worker timeouts", () => {
  it("bounds a silent hello stream by bootTimeoutMs", async () => {
    const worker = createBrowserWorker({
      kernelFactory: async () => silentKernel(),
      distroUrl: "https://example.invalid/distro",
      imageId: "bocal-unkernel-aarch64-v1",
      imageDigest: "a".repeat(64),
      bootTimeoutMs: 60,
    });
    const started = Date.now();
    await expect(worker.ready()).rejects.toThrow(/timed out/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("browser worker terminal sessions", () => {
  it("opens ash as bocal with the requested terminal profile and dimensions", async () => {
    const pty = fakePty();
    let spawnArguments: unknown[] = [];
    const kernel = readyKernel(async (...args) => {
      spawnArguments = args;
      return pty;
    });
    const worker = browserWorker(kernel);

    await worker.ready();
    const session = await worker.openTerminal({ cols: 92, rows: 30 });

    expect(spawnArguments).toEqual([
      "/bin/ash",
      ["-i"],
      {
        cwd: "/workspace",
        user: "bocal",
        env: { TERM: "xterm-256color" },
        cols: 92,
        rows: 30,
      },
    ]);
    await session.close();
    await worker.destroy();
  });

  it("uses the default terminal dimensions when none are requested", async () => {
    const pty = fakePty();
    let spawnArguments: unknown[] = [];
    const worker = browserWorker(
      readyKernel(async (...args) => {
        spawnArguments = args;
        return pty;
      }),
    );
    await worker.ready();

    const session = await worker.openTerminal();

    expect(spawnArguments[2]).toMatchObject({ cols: 80, rows: 24 });
    await session.close();
    await worker.destroy();
  });

  it("forwards output, input, resize, and PTY end state", async () => {
    const pty = fakePty();
    const worker = browserWorker(readyKernel(async () => pty));
    await worker.ready();
    const session = await worker.openTerminal();
    const reader = session.output.getReader();
    const output = reader.read();
    const bytes = new Uint8Array([0xc3, 0xa9, 0x1b, 0x5b, 0x33, 0x31, 0x6d]);

    pty.emit(bytes);
    expect((await output).value).toEqual(bytes);

    const input = new TextEncoder().encode("echo hello\n");
    await session.write(input);
    await session.resize(100, 33);
    expect(pty.writes).toEqual([input]);
    expect(pty.sizes).toEqual([[100, 33]]);

    pty.exit(7);
    await expect(session.ended).resolves.toEqual({ type: "exit", code: 7 });
    await reader.read();
    await session.close();
    await worker.destroy();
  });

  it("rejects a second active PTY and invalid input or dimensions", async () => {
    const pty = fakePty();
    const worker = browserWorker(readyKernel(async () => pty));
    await worker.ready();
    const session = await worker.openTerminal();

    await expect(worker.openTerminal()).rejects.toThrow(/already open/i);
    await expect(session.write(new Uint8Array(4097))).rejects.toThrow(/4096/i);
    await expect(session.resize(0, 24)).rejects.toThrow(/dimension/i);
    await expect(session.resize(80, 1001)).rejects.toThrow(/dimension/i);

    await session.close();
    const replacement = await worker.openTerminal();
    await replacement.close();
    await worker.destroy();
  });

  it("closes the PTY before stopping the kernel when the worker is destroyed", async () => {
    const events: string[] = [];
    const pty = fakePty(events);
    const kernel = readyKernel(async () => pty, events);
    const worker = browserWorker(kernel);

    await worker.ready();
    await worker.openTerminal();
    await worker.destroy();

    expect(events.indexOf("close-pty")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("close-pty")).toBeLessThan(events.indexOf("stop-kernel"));
  });

  it("releases a pending output read when the worker is destroyed", async () => {
    const pty = fakePty();
    const worker = browserWorker(readyKernel(async () => pty));
    await worker.ready();
    const session = await worker.openTerminal();
    const reader = session.output.getReader();
    const pendingRead = reader.read();

    await worker.destroy();

    await expect(pendingRead).resolves.toMatchObject({ done: true });
  });
});
