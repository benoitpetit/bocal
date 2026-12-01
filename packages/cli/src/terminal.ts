import type { Buffer } from "node:buffer";
import { CoreError, type RuntimeTerminal, type TerminalEnd } from "@bocal/core";

export interface TerminalStreams {
  readonly isTTY: boolean;
  readonly columns?: number;
  readonly rows?: number;
  setRawMode(mode: boolean): void;
  on(event: "data", listener: (chunk: Buffer) => void): void;
  off(event: "data", listener: (chunk: Buffer) => void): void;
  resume(): void;
  pause(): void;
  write(chunk: Uint8Array | string): boolean;
}

export interface ResizeSignal {
  on(event: "SIGWINCH", listener: () => void): void;
  off(event: "SIGWINCH", listener: () => void): void;
}

export function terminalSize(streams: TerminalStreams): { cols: number; rows: number } {
  const cols = streams.columns ?? 80;
  const rows = streams.rows ?? 24;
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < 1 ||
    cols > 1_000 ||
    rows < 1 ||
    rows > 1_000
  ) {
    throw new CoreError("INVALID_ARGUMENT", "Host terminal dimensions are out of range.");
  }
  return { cols, rows };
}

export async function relayTerminal(
  terminal: RuntimeTerminal,
  streams: TerminalStreams,
  resizeSignal: ResizeSignal = process,
): Promise<number> {
  if (!streams.isTTY) {
    throw new CoreError("INVALID_ARGUMENT", "An interactive shell requires a local TTY.");
  }
  const initial = terminalSize(streams);
  await terminal.resize(initial.cols, initial.rows);
  streams.setRawMode(true);
  streams.resume();
  let failPendingRead: ((error: Error) => void) | undefined;
  const keyboardFailure = new Promise<never>((_resolve, reject) => {
    failPendingRead = reject;
  });
  const onData = (chunk: Buffer) => {
    void terminal.write(Uint8Array.from(chunk)).catch((error: unknown) => {
      failPendingRead?.(
        error instanceof Error
          ? error
          : new CoreError("RUNTIME_LOST", "The operator terminal could not write input."),
      );
    });
  };
  let ended: TerminalEnd = { type: "lost" };
  try {
    streams.on("data", onData);
    resizeSignal.on("SIGWINCH", onResize);
    while (true) {
      const result = await Promise.race([terminal.read(), keyboardFailure]);
      if (result.data.byteLength > 0) streams.write(result.data);
      if (result.ended) {
        ended = result.ended;
        break;
      }
    }
    return ended.type === "exit" && ended.code > 0 && ended.code <= 255 ? ended.code : 0;
  } finally {
    streams.off("data", onData);
    resizeSignal.off("SIGWINCH", onResize);
    streams.setRawMode(false);
    streams.pause();
  }

  function onResize() {
    const size = terminalSize(streams);
    void terminal.resize(size.cols, size.rows).catch(() => undefined);
  }
}
