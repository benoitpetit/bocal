import { randomUUID } from "node:crypto";
import {
  CoreError,
  type RuntimeTerminal,
  type SandboxManager,
  type TerminalShell,
} from "@bocal/core";

interface ManagedTerminal {
  ownerId: string;
  sandboxId: string;
  lease: {
    terminal: RuntimeTerminal;
    release(): Promise<void>;
  };
}

export type AgentTerminalEnd =
  | { type: "exit"; code: number }
  | { type: "signal"; signal: number; coreDumped: boolean }
  | { type: "closed" }
  | { type: "lost" };

export interface AgentTerminalService {
  open(
    ownerId: string,
    input: { sandbox_id: string; shell?: TerminalShell | undefined },
  ): Promise<{
    terminal_id: string;
    shell: TerminalShell;
    cols: number;
    rows: number;
  }>;
  write(ownerId: string, input: { terminal_id: string; data_b64: string }): Promise<void>;
  read(
    ownerId: string,
    input: { terminal_id: string },
  ): Promise<{
    data_b64: string;
    ended: AgentTerminalEnd | null;
  }>;
  resize(
    ownerId: string,
    input: { terminal_id: string; cols: number; rows: number },
  ): Promise<void>;
  close(ownerId: string, input: { terminal_id: string }): Promise<void>;
}

export function createTerminalService(
  sandboxes: SandboxManager,
  enabled: boolean,
): AgentTerminalService {
  const terminals = new Map<string, ManagedTerminal>();

  function requireOwned(ownerId: string, terminalId: string): ManagedTerminal {
    if (!enabled) {
      throw new CoreError("UNSUPPORTED_CAPABILITY", "Agent terminal access is not enabled.");
    }
    const record = terminals.get(terminalId);
    if (!record || record.ownerId !== ownerId) {
      throw new CoreError("NOT_FOUND", "Terminal was not found.");
    }
    return record;
  }

  async function write(ownerId: string, input: { terminal_id: string; data_b64: string }) {
    const record = requireOwned(ownerId, input.terminal_id);
    const bytes = Buffer.from(input.data_b64, "base64");
    if (bytes.toString("base64") !== input.data_b64 || bytes.byteLength > 4_096) {
      throw new CoreError("INVALID_ARGUMENT", "Terminal data is not canonical base64.");
    }
    await record.lease.terminal.write(bytes);
  }

  async function read(ownerId: string, input: { terminal_id: string }) {
    const record = requireOwned(ownerId, input.terminal_id);
    const result = await record.lease.terminal.read();
    return {
      data_b64: Buffer.from(result.data).toString("base64"),
      ended: result.ended,
    };
  }

  return {
    async open(ownerId, input) {
      if (!enabled) {
        throw new CoreError("UNSUPPORTED_CAPABILITY", "Agent terminal access is not enabled.");
      }
      const terminalId = randomUUID();
      const lease = await sandboxes.openTerminal(
        ownerId,
        input.sandbox_id,
        { shell: input.shell ?? "bash" },
        new AbortController().signal,
      );
      terminals.set(terminalId, { ownerId, sandboxId: input.sandbox_id, lease });
      return {
        terminal_id: terminalId,
        shell: input.shell ?? "bash",
        cols: 80,
        rows: 24,
      };
    },
    write,
    read,
    async resize(ownerId, input) {
      const record = requireOwned(ownerId, input.terminal_id);
      await record.lease.terminal.resize(input.cols, input.rows);
    },
    async close(ownerId, input) {
      const record = requireOwned(ownerId, input.terminal_id);
      await record.lease.release();
      terminals.delete(input.terminal_id);
    },
  };
}
