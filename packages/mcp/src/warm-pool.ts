import type { Clock, SandboxManager, StructuredLogger } from "@bocal/core";
import { CoreError } from "@bocal/core";
import type { Sandbox } from "@bocal/protocol";

export interface WarmPoolOptions {
  sandboxes: SandboxManager;
  ownerId: string;
  clock: Clock;
  logger?: StructuredLogger;
  size: number;
  /** Extra create options for pre-booted sandboxes (e.g. smaller memory). */
  createInput?: Partial<import("@bocal/protocol").ToolInput<"sandbox_create">>;
}

export interface WarmPool {
  /** Best-effort pre-boot up to `size` sandboxes; capacity errors are swallowed. */
  fill(): Promise<void>;
  /** Hands out the first ready warm sandbox with a re-armed TTL, then refills. */
  take(): Promise<Sandbox | undefined>;
  pendingCount(): number;
}

export function createWarmPool(options: WarmPoolOptions): WarmPool {
  const tracked = new Set<string>();
  let filling = false;

  async function fill(): Promise<void> {
    if (filling) return;
    filling = true;
    try {
      while (tracked.size < options.size) {
        const created = await options.sandboxes
          .create(options.ownerId, options.createInput ?? {})
          .catch((error: unknown) => {
            // Best-effort: capacity or runtime failures retry on the next handout.
            if (error instanceof CoreError) return undefined;
            throw error;
          });
        if (created === undefined) return;
        tracked.add(created.sandbox_id);
      }
    } finally {
      filling = false;
    }
  }

  return {
    async take() {
      for (const sandboxId of tracked) {
        const status = await options.sandboxes.status(options.ownerId, sandboxId).catch(() => undefined);
        if (status === undefined || status.sandbox.state !== "ready") continue;
        tracked.delete(sandboxId);
        const rearmed = options.sandboxes.rearmTtl(options.ownerId, sandboxId);
        void fill().catch(() => undefined);
        return rearmed;
      }
      return undefined;
    },
    async fill() {
      await fill();
    },
    pendingCount() {
      return tracked.size;
    },
  };
}
