import { Buffer } from "node:buffer";
import { CoreError, type RuntimeTerminal } from "@bocal/core";
import { describe, expect, it, vi } from "vitest";
import { type ResizeSignal, relayTerminal, type TerminalStreams } from "../src/terminal.js";

function fakeStreams(isTTY = true): TerminalStreams & {
  modes: boolean[];
  written: string[];
} {
  const modes: boolean[] = [];
  const written: string[] = [];
  return {
    isTTY,
    columns: 120,
    rows: 40,
    setRawMode: (mode) => modes.push(mode),
    on: () => undefined,
    off: () => undefined,
    resume: () => undefined,
    pause: () => undefined,
    write: (chunk) => {
      written.push(Buffer.from(chunk).toString("utf8"));
      return true;
    },
    modes,
    written,
  };
}

function fakeTerminal(
  reads: Array<{ data: Uint8Array; ended: null | { type: "exit"; code: number } }>,
) {
  const resize = vi.fn(async () => undefined);
  const terminal = {
    id: "terminal-test",
    read: vi.fn(
      async () =>
        reads.shift() ?? { data: new Uint8Array(0), ended: { type: "exit", code: 0 } as const },
    ),
    write: vi.fn(async () => undefined),
    resize,
    close: vi.fn(async () => undefined),
    ended: Promise.resolve({ type: "exit", code: 0 } as const),
  } as unknown as RuntimeTerminal;
  return { terminal, resize };
}

const resizeSignal: ResizeSignal = { on: () => undefined, off: () => undefined };

describe("operator terminal relay", () => {
  it("surfaces a keyboard write failure instead of silently dropping input", async () => {
    const streams = fakeStreams();
    let onData: ((chunk: Buffer) => void) | undefined;
    Object.assign(streams, {
      on: (_event: string, listener: (chunk: Buffer) => void) => {
        onData = listener;
      },
    });
    const { terminal } = fakeTerminal([]);
    const write = vi.fn(async () => {
      throw new CoreError("RUNTIME_LOST", "The terminal was lost.");
    });
    Object.assign(terminal, {
      write,
      read: vi.fn(() => new Promise(() => undefined)),
    });

    const relaying = relayTerminal(terminal, streams, resizeSignal);
    while (!onData) await new Promise((resolve) => setTimeout(resolve, 0));
    onData(Buffer.from("x"));
    await expect(relaying).rejects.toMatchObject({ code: "RUNTIME_LOST" });
    expect(streams.modes.at(-1)).toBe(false);
  });

  it("requires a local TTY", async () => {
    const { terminal } = fakeTerminal([]);
    await expect(relayTerminal(terminal, fakeStreams(false), resizeSignal)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("forwards output, sets the initial size and always restores raw mode", async () => {
    const streams = fakeStreams();
    const { terminal, resize } = fakeTerminal([
      { data: Buffer.from("hello"), ended: null },
      { data: new Uint8Array(0), ended: { type: "exit", code: 0 } },
    ]);
    expect(await relayTerminal(terminal, streams, resizeSignal)).toBe(0);
    expect(resize).toHaveBeenCalledWith(120, 40);
    expect(streams.written).toEqual(["hello"]);
    expect(streams.modes).toEqual([true, false]);
  });

  it("restores raw mode when guest reads fail", async () => {
    const streams = fakeStreams();
    const terminal = {
      id: "terminal-test",
      read: vi.fn(async () => {
        throw new Error("guest lost");
      }),
      write: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      ended: Promise.resolve({ type: "lost" } as const),
    } as unknown as RuntimeTerminal;
    await expect(relayTerminal(terminal, streams, resizeSignal)).rejects.toThrow(/guest lost/);
    expect(streams.modes).toEqual([true, false]);
  });
});
