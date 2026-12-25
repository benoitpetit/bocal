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

  /** Drops tracked ids that failed, were swept or were destroyed out-of-band. */
  async function prune(): Promise<void> {
    for (const sandboxId of [...tracked]) {
      const status = await options.sandboxes
        .status(options.ownerId, sandboxId)
        .catch(() => undefined);
      if (
        status === undefined ||
        status.sandbox.state === "destroyed" ||
        status.sandbox.state === "failed" ||
        status.sandbox.state === "stopping"
      ) {
        tracked.delete(sandboxId);
      }
    }
  }

  async function fill(): Promise<void> {
    if (filling) return;
    filling = true;
    try {
      await prune();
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
      await prune();
      for (const sandboxId of [...tracked]) {
        // Claim synchronously: two overlapping creates must never receive the
        // same warm sandbox. A claimed id that turns out not ready is dropped;
        // the refill replaces it.
        tracked.delete(sandboxId);
        const status = await options.sandboxes
          .status(options.ownerId, sandboxId)
          .catch(() => undefined);
        if (status === undefined || status.sandbox.state !== "ready") {
          // A5: a claimed sandbox that never became ready must not leak until
          // the TTL sweep, holding a slot and a memory reservation. Destroy it
          // explicitly so the capacity is released. Terminal states
          // (stopping/destroyed/failed) need no destroy.
          if (status !== undefined && status.sandbox.state === "creating") {
            void options.sandboxes.destroy(options.ownerId, sandboxId).catch(() => undefined);
          }
          continue;
        }
        try {
          const rearmed = options.sandboxes.rearmTtl(options.ownerId, sandboxId);
          void fill().catch(() => undefined);
          return rearmed;
        } catch {
          // The sandbox disappeared between the status check and the rearm;
          // it is already gone, so there is nothing to clean up.
        }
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
