import { createHash, randomUUID } from "node:crypto";
import { CoreError, type FileService, type SandboxManager } from "@bocal/core";
import type { FileMutationService } from "./file-mutations.js";

interface SnapshotFile {
  data: Uint8Array;
  sha256: string;
}

interface Snapshot {
  ownerId: string;
  sandboxId: string;
  files: Map<string, SnapshotFile>;
  totalBytes: number;
  checksum: string;
  createdAt: string;
}

export interface SnapshotService {
  create(
    ownerId: string,
    sandboxId: string,
  ): Promise<{
    snapshot_id: string;
    file_count: number;
    total_bytes: number;
    sha256: string;
  }>;
  restore(
    ownerId: string,
    snapshotId: string,
    sandboxId: string,
  ): Promise<{
    file_count: number;
    total_bytes: number;
  }>;
}

const MAX_SNAPSHOTS = 32;
const MAX_FILES = 4096;
const MAX_TOTAL_BYTES = 16_777_216;

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function createSnapshotService(
  files: FileService,
  mutations: FileMutationService,
  enabled = false,
  sandboxes?: SandboxManager,
): SnapshotService {
  const snapshots = new Map<string, Snapshot>();

  // Snapshots pin guest file bytes; without eviction, 32 forks (or creates)
  // exhaust the capacity for the daemon's remaining lifetime. create() first
  // drops snapshots whose sandbox no longer exists; evict() then removes the
  // least recently used entry. Map iteration order is insertion order, and
  // restore() re-inserts the snapshot to mark it recently used, so the first
  // key is always the LRU candidate.
  function evict(): void {
    while (snapshots.size >= MAX_SNAPSHOTS) {
      const oldest = snapshots.keys().next().value;
      if (oldest === undefined) return;
      snapshots.delete(oldest);
    }
  }

  return {
    async create(ownerId, sandboxId) {
      if (!enabled) {
        throw new CoreError("UNSUPPORTED_CAPABILITY", "Workspace snapshots are not enabled.");
      }
      if (sandboxes !== undefined) {
        for (const [snapshotId, snapshot] of [...snapshots.entries()]) {
          const status = await sandboxes
            .status(snapshot.ownerId, snapshot.sandboxId)
            .catch(() => undefined);
          if (
            status === undefined ||
            status.sandbox.state === "destroyed" ||
            status.sandbox.state === "failed"
          ) {
            snapshots.delete(snapshotId);
          }
        }
      }
      evict();
      const collected = new Map<string, SnapshotFile>();
      const pending = ["/workspace"];
      let totalBytes = 0;
      while (pending.length > 0) {
        const directory = pending.pop();
        if (directory === undefined) break;
        let cursor: string | undefined;
        do {
          const page = await files.list(ownerId, {
            sandbox_id: sandboxId,
            path: directory,
            ...(cursor ? { cursor } : {}),
          });
          for (const entry of page.entries) {
            const path =
              directory === "/workspace"
                ? `/workspace/${entry.name}`
                : `${directory}/${entry.name}`;
            if (entry.type === "dir") {
              pending.push(path);
              continue;
            }
            if (entry.type !== "file") continue;
            if (collected.size >= MAX_FILES) {
              throw new CoreError("QUOTA_EXCEEDED", "Snapshot file count is too large.");
            }
            const read = await files.read(ownerId, { sandbox_id: sandboxId, path });
            const data = Buffer.from(read.data_b64, "base64");
            totalBytes += data.byteLength;
            if (totalBytes > MAX_TOTAL_BYTES) {
              throw new CoreError("QUOTA_EXCEEDED", "Snapshot size is too large.");
            }
            collected.set(path, { data, sha256: sha256(data) });
          }
          cursor = page.next_cursor ?? undefined;
        } while (cursor);
      }
      const digest = createHash("sha256");
      for (const [path, file] of [...collected.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        digest.update(`${path}\0${file.sha256}\0${file.data.byteLength}\n`);
      }
      const snapshotId = randomUUID();
      snapshots.set(snapshotId, {
        ownerId,
        sandboxId,
        files: collected,
        totalBytes,
        checksum: digest.digest("hex"),
        createdAt: new Date().toISOString(),
      });
      return {
        snapshot_id: snapshotId,
        file_count: collected.size,
        total_bytes: totalBytes,
        sha256: snapshots.get(snapshotId)?.checksum ?? "",
      };
    },
    async restore(ownerId, snapshotId, sandboxId) {
      if (!enabled) {
        throw new CoreError("UNSUPPORTED_CAPABILITY", "Workspace snapshots are not enabled.");
      }
      const snapshot = snapshots.get(snapshotId);
      if (!snapshot || snapshot.ownerId !== ownerId) {
        throw new CoreError("NOT_FOUND", "Snapshot was not found.");
      }
      // Mark as recently used so LRU eviction keeps hot snapshots.
      snapshots.delete(snapshotId);
      snapshots.set(snapshotId, snapshot);
      for (const [path, file] of snapshot.files) {
        const directory = path.slice(0, path.lastIndexOf("/"));
        if (directory !== "/workspace") {
          await mutations.mkdir(ownerId, { sandbox_id: sandboxId, path: directory });
        }
        await files.write(ownerId, {
          sandbox_id: sandboxId,
          path,
          data_b64: Buffer.from(file.data).toString("base64"),
          overwrite: true,
        });
      }
      return { file_count: snapshot.files.size, total_bytes: snapshot.totalBytes };
    },
  };
}
