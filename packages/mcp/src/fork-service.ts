import type { Clock, IdempotencyStore, SandboxManager, StructuredLogger } from "@bocal/core";
import { CoreError } from "@bocal/core";
import type { ToolInput, ToolOutput } from "@bocal/protocol";
import type { RepoService } from "./repo-service.js";
import type { SnapshotService } from "./snapshot-service.js";

export interface ForkServiceOptions {
  snapshots: SnapshotService;
  sandboxes: SandboxManager;
  repo: RepoService;
  idempotencyStore: IdempotencyStore;
  clock: Clock;
  logger?: StructuredLogger;
  bootTimeoutMs?: number;
}

export interface ForkService {
  fork(ownerId: string, input: ToolInput<"sandbox_fork">): Promise<ToolOutput<"sandbox_fork">>;
}

export function createForkService(options: ForkServiceOptions): ForkService {
  const bootTimeoutMs = options.bootTimeoutMs ?? 180_000;

  async function forkUncached(
    ownerId: string,
    parentId: string,
  ): Promise<ToolOutput<"sandbox_fork">> {
    const snapshot = await options.snapshots.create(ownerId, parentId);

    const child = await options.sandboxes.create(ownerId, {}, { forkedFrom: parentId });
    const childId = child.sandbox_id;
    try {
      const deadline = options.clock.monotonicMs() + bootTimeoutMs;
      let state: string = child.state;
      while (state !== "ready") {
        if (options.clock.monotonicMs() >= deadline) {
          throw new CoreError(
            "RUNTIME_UNAVAILABLE",
            "The forked sandbox did not become ready within the boot deadline.",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        const status = await options.sandboxes.status(ownerId, childId);
        state = status.sandbox.state;
        if (state === "failed") {
          throw new CoreError("RUNTIME_UNAVAILABLE", "The forked sandbox failed to boot.");
        }
        if (state === "destroyed" || state === "stopping") {
          throw new CoreError("RUNTIME_UNAVAILABLE", "The forked sandbox stopped booting.");
        }
      }
      options.repo.forkIndex(parentId, childId);
      await options.snapshots.restore(ownerId, snapshot.snapshot_id, childId);
      const status = await options.sandboxes.status(ownerId, childId);
      return { sandbox: status.sandbox, snapshot_id: snapshot.snapshot_id };
    } catch (error) {
      // No orphan children: a fork that failed after boot destroys the child.
      await options.sandboxes.destroy(ownerId, childId).catch(() => undefined);
      throw error;
    }
  }

  return {
    async fork(ownerId, input) {
      const run = () => forkUncached(ownerId, input.sandbox_id);
      if (input.request_id === undefined) return run();
      return options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_fork", request_id: input.request_id },
        { sandbox_id: input.sandbox_id },
        run,
      );
    },
  };
}
