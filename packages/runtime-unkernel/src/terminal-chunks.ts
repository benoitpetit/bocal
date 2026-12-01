import { MAX_TERMINAL_CHUNK_BYTES } from "./ipc.js";

/** A PTY stream chunk may be arbitrarily large; IPC responses are bounded. */
export function splitTerminalChunk(bytes: Uint8Array): Uint8Array[] {
  if (bytes.byteLength === 0) return [new Uint8Array(0)];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_TERMINAL_CHUNK_BYTES) {
    chunks.push(bytes.slice(offset, offset + MAX_TERMINAL_CHUNK_BYTES));
  }
  return chunks;
}
