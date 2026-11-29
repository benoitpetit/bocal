import { Buffer } from "node:buffer";
import { CoreError } from "../src/errors.js";
import type {
  RuntimeAdapter,
  RuntimeInstance,
  RuntimeTerminal,
  TerminalEnd,
} from "../src/runtime.js";

export const SANDBOX_ID = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
export const SECOND_SANDBOX_ID = "d4722101-07a8-4de9-8b44-e456dceee293";
export const JOB_ID = "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b";
export const IMAGE_ID = "bocal-unkernel-aarch64-v1";
export const RUNTIME_ID = "mock";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class ManualClock {
  private monotonic = 10_000;
  private wall = new Date("2026-11-27T10:00:00Z");
  private nextTimer = 0;
  private readonly timers = new Map<number, { due: number; callback: () => void }>();

  monotonicMs() {
    return this.monotonic;
  }

  wallNow() {
    return new Date(this.wall);
  }

  advance(ms: number) {
    this.monotonic += ms;
    this.wall = new Date(this.wall.getTime() + ms);
    for (const [id, timer] of this.timers) {
      if (timer.due > this.monotonic) continue;
      this.timers.delete(id);
      timer.callback();
    }
  }

  schedule(delayMs: number, callback: () => void) {
    const id = this.nextTimer++;
    this.timers.set(id, { due: this.monotonic + delayMs, callback });
    return () => this.timers.delete(id);
  }
}

export function makeRuntimeAdapter(
  options: {
    create?: () => Promise<RuntimeInstance>;
    capabilities?: ReturnType<RuntimeAdapter["describe"]>["capabilities"];
    limits?: ReturnType<RuntimeAdapter["describe"]>["limits"];
  } = {},
) {
  const readyGate = deferred<Awaited<ReturnType<RuntimeInstance["ready"]>>>();
  const files = new Map<string, Uint8Array>();
  const terminals: Array<RuntimeTerminal & { closed: boolean; closeCalls: number }> = [];
  let directoryGeneration = 0;
  const instance = {
    ready: () => readyGate.promise,
    exec: async () => {
      throw new Error("exec is not used by lifecycle tests");
    },
    cancel: async () => "process_group_stopped" as const,
    readFile: async (path: string) => {
      const value = files.get(path);
      if (!value) throw new CoreError("FILE_NOT_FOUND", "Missing test file.");
      return value.slice();
    },
    writeFile: async (path: string, data: Uint8Array, overwrite: boolean) => {
      if (!overwrite && files.has(path)) throw new CoreError("FILE_EXISTS", "Test file exists.");
      files.set(path, data.slice());
      directoryGeneration += 1;
    },
    listFiles: async (path: string, cursor: string | null, limit: number) => {
      const prefix = path === "/workspace" ? "/workspace/" : `${path}/`;
      const names = new Map<string, { name: string; type: "file" | "dir"; size_bytes: number }>();
      for (const [filePath, bytes] of files) {
        if (!filePath.startsWith(prefix)) continue;
        const remaining = filePath.slice(prefix.length);
        const slash = remaining.indexOf("/");
        const name = slash === -1 ? remaining : remaining.slice(0, slash);
        if (name) {
          names.set(name, {
            name,
            type: slash === -1 ? "file" : "dir",
            size_bytes: slash === -1 ? bytes.byteLength : 0,
          });
        }
      }
      const sorted = [...names.values()].sort((a, b) =>
        Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
      );
      const offset = cursor === null ? 0 : Number(cursor);
      const entries = sorted.slice(offset, offset + limit);
      const nextOffset = offset + entries.length;
      return {
        entries,
        generation: String(directoryGeneration),
        next_cursor: nextOffset < sorted.length ? String(nextOffset) : null,
      };
    },
    openTerminal: async () => {
      let resolveEnded: (end: TerminalEnd) => void = () => undefined;
      const ended = new Promise<TerminalEnd>((resolvePromise) => {
        resolveEnded = resolvePromise;
      });
      const terminal = {
        id: `terminal-${terminals.length + 1}`,
        closed: false,
        closeCalls: 0,
        read: async () => ({ data: new Uint8Array(0), ended: null }),
        write: async () => undefined,
        resize: async () => undefined,
        close: async () => {
          if (terminal.closed) return;
          terminal.closed = true;
          terminal.closeCalls += 1;
          resolveEnded({ type: "closed" });
        },
        ended,
      } satisfies RuntimeTerminal & { closed: boolean; closeCalls: number };
      terminals.push(terminal);
      return terminal;
    },
    health: async () => ({ status: "healthy" as const }),
    destroy: async () => "runtime_stopped" as const,
  } satisfies RuntimeInstance;
  const descriptor = {
    id: RUNTIME_ID,
    kind: "mock",
    version: "test-1",
    architectures: ["aarch64"],
    images: [IMAGE_ID],
    capabilities: options.capabilities ?? [
      "shell.exec",
      "shell.cancel",
      "fs.read",
      "fs.write",
      "fs.list",
      "network.none",
    ],
    limits: options.limits ?? {
      memory_mib: 256,
      ttl_ms: 3_600_000,
      max_exec_ms: 60_000,
      max_output_bytes: 262_144,
      max_file_bytes: 4_194_304,
      workspace_bytes: 67_108_864,
      max_processes: 64,
    },
    isolation: "wasm",
  } satisfies ReturnType<RuntimeAdapter["describe"]>;
  let createCalls = 0;
  const adapter = {
    describe: () => descriptor,
    create: async () => {
      createCalls += 1;
      return options.create ? options.create() : instance;
    },
  } satisfies RuntimeAdapter;
  return {
    adapter,
    descriptor,
    instance,
    readyGate,
    terminals,
    get createCalls() {
      return createCalls;
    },
  };
}

export function readyGuest() {
  return {
    guest_protocol: "GSP/0.2",
    arch: "aarch64",
    image_id: IMAGE_ID,
    image_digest: "a".repeat(64),
    capabilities: [
      "shell.exec",
      "shell.cancel",
      "fs.read",
      "fs.write",
      "fs.list",
      "network.none",
    ] as const,
  };
}

export async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
