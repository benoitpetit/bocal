import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type Clock,
  CoreError,
  type FileService,
  type IdempotencyStore,
  type SandboxManager,
  type StructuredLogger,
} from "@bocal/core";
import { parseGuestPath, type ToolInput, type ToolOutput } from "@bocal/protocol";
import type { FileMutationService } from "./file-mutations.js";
import {
  computeRepoDigest,
  diffWorkspace,
  type RepoIndex,
  type RepoIndexEntry,
  relativeGuestPath,
  type WorkspaceFile,
} from "./repo-diff.js";
import { BUILTIN_IGNORES, isIgnored, parseIgnoreRules } from "./repo-ignore.js";

export interface RepoServiceOptions {
  files: FileService;
  mutations: FileMutationService;
  sandboxes: SandboxManager;
  idempotencyStore: IdempotencyStore;
  clock: Clock;
  logger?: StructuredLogger;
  sources?: readonly { name: string; path: string }[];
  allowApply: boolean;
  maxFiles: number;
  maxBytes: number;
  diffMaxBytes: number;
  applyMaxBytes: number;
}

export interface RepoService {
  open(
    ownerId: string,
    input: ToolInput<"sandbox_repo_open">,
  ): Promise<ToolOutput<"sandbox_repo_open">>;
  diff(
    ownerId: string,
    input: ToolInput<"sandbox_repo_diff">,
  ): Promise<ToolOutput<"sandbox_repo_diff">>;
  apply(
    ownerId: string,
    input: ToolInput<"sandbox_repo_apply">,
  ): Promise<ToolOutput<"sandbox_repo_apply">>;
  forget(sandboxId: string): void;
  /** Copies an open repository index onto a forked sandbox (M3). */
  forkIndex(fromSandboxId: string, toSandboxId: string): void;
}

type SkipReason = "ignored" | "too-large";

interface WalkResult {
  files: Array<{ relative: string; guestPath: string; data: Buffer }>;
  skipped: Array<{ path: string; reason: SkipReason }>;
  skippedTruncated: boolean;
  totalBytes: number;
}

const WORKSPACE_ROOT = "/workspace";
const MAX_DIFF_ENTRIES = 512;

interface WalkBounds {
  maxFileBytes: number;
  maxFiles: number;
  maxBytes: number;
}

/** Read-only walker over a host directory: no symlink follows, O_NOFOLLOW.
 * Files larger than maxFileBytes are skipped unread; the count and byte
 * quotas abort the walk incrementally, with the bounded skip list attached. */
async function walkHostDirectory(
  root: string,
  ignoreText: string,
  bounds: WalkBounds,
): Promise<WalkResult> {
  const rootPath = resolve(root);
  const rules = parseIgnoreRules(`${BUILTIN_IGNORES.join("\n")}\n${ignoreText}`);
  const files: WalkResult["files"] = [];
  const skipped: WalkResult["skipped"] = [];
  let skippedTruncated = false;
  let totalBytes = 0;
  let skippedBytes = 0;
  const quotaAbort = (): CoreError =>
    new CoreError("QUOTA_EXCEEDED", "The repository exceeds the configured file or byte budget.", {
      details: {
        files: files.length,
        bytes: totalBytes + skippedBytes,
        max_files: bounds.maxFiles,
        max_bytes: bounds.maxBytes,
        skipped: JSON.stringify(skipped.slice(0, 64)),
        skipped_truncated: skippedTruncated,
      },
    });

  const stack: string[] = [""];
  while (stack.length > 0) {
    const relative = stack.pop() as string;
    const absolute = relative.length === 0 ? rootPath : join(rootPath, relative);
    const info = await lstat(absolute).catch(() => undefined);
    if (info === undefined || !info.isDirectory()) continue;
    const names = (await readdir(absolute, { encoding: "utf8" })).sort();
    for (const name of names) {
      const childRelative = relative.length === 0 ? name : `${relative}/${name}`;
      const childPath = join(rootPath, childRelative);
      const childInfo = await lstat(childPath).catch(() => undefined);
      if (childInfo === undefined) continue;
      if (childInfo.isDirectory()) {
        if (isIgnored(rules, childRelative, true)) {
          if (skipped.length < 64)
            skipped.push({ path: `/workspace/${childRelative}`, reason: "ignored" });
          else skippedTruncated = true;
          continue;
        }
        stack.push(childRelative);
        continue;
      }
      if (!childInfo.isFile()) {
        // Symlinks, devices and sockets never enter the workspace.
        if (skipped.length < 64)
          skipped.push({ path: `/workspace/${childRelative}`, reason: "ignored" });
        else skippedTruncated = true;
        continue;
      }
      if (isIgnored(rules, childRelative, false)) {
        if (skipped.length < 64)
          skipped.push({ path: `/workspace/${childRelative}`, reason: "ignored" });
        else skippedTruncated = true;
        continue;
      }
      if (childInfo.size > bounds.maxFileBytes) {
        if (skipped.length < 64)
          skipped.push({ path: `/workspace/${childRelative}`, reason: "too-large" });
        else skippedTruncated = true;
        // An oversize file still counts against the repository byte budget.
        skippedBytes += childInfo.size;
        if (totalBytes + skippedBytes > bounds.maxBytes) throw quotaAbort();
        continue;
      }
      if (
        files.length + 1 > bounds.maxFiles ||
        totalBytes + skippedBytes + childInfo.size > bounds.maxBytes
      ) {
        throw quotaAbort();
      }
      const data = await readFile(childPath);
      files.push({ relative: childRelative, guestPath: `/workspace/${childRelative}`, data });
      totalBytes += data.length;
    }
  }
  return { files, skipped, skippedTruncated, totalBytes };
}

/** Read-only enumeration of the guest workspace through the file service. */
async function walkGuestWorkspace(
  ownerId: string,
  files: FileService,
  sandboxId: string,
  maxFiles: number,
): Promise<Map<string, WorkspaceFile>> {
  const collected = new Map<string, WorkspaceFile>();
  const pending = [WORKSPACE_ROOT];
  while (pending.length > 0) {
    const directory = pending.pop() as string;
    let cursor: string | null = null;
    while (true) {
      const page = await files.list(ownerId, {
        sandbox_id: sandboxId,
        path: directory,
        ...(cursor ? { cursor } : {}),
      });
      for (const entry of page.entries) {
        const path =
          directory === WORKSPACE_ROOT
            ? `${directory}/${entry.name}`
            : `${directory}/${entry.name}`;
        if (entry.type === "dir") {
          pending.push(path);
          continue;
        }
        if (entry.type !== "file") continue;
        if (collected.size >= maxFiles) {
          throw new CoreError(
            "QUOTA_EXCEEDED",
            "The workspace holds more files than the repository budget allows.",
          );
        }
        const read = await files.read(ownerId, { sandbox_id: sandboxId, path });
        const data = Buffer.from(read.data_b64, "base64");
        collected.set(path, {
          data,
          sha256: createHash("sha256").update(data).digest("hex"),
        });
      }
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
  }
  return collected;
}

async function sha256OfHostFile(path: string): Promise<string | undefined> {
  const data = await readFile(path).catch(() => undefined);
  if (data === undefined) return undefined;
  return createHash("sha256").update(data).digest("hex");
}

/**
 * F7: create each missing parent directory of an apply-back target under the
 * host repository, one component at a time, without following symlinks. Every
 * existing component must be a real directory (lstat, not stat); a symlink or
 * non-directory component refuses the apply rather than redirecting the write
 * outside the repository.
 */
async function ensureHostDirectory(rootPath: string, relativeDir: string): Promise<void> {
  const components = relativeDir.split("/").filter((component) => component.length > 0);
  let current = rootPath;
  for (const component of components) {
    current = join(current, component);
    const info = await lstat(current).catch(() => undefined);
    if (info !== undefined) {
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new CoreError("CONFLICT", `The host parent ${relativeDir} is not a real directory.`);
      }
      continue;
    }
    await mkdir(current, { mode: 0o700 });
  }
}

export function createRepoService(options: RepoServiceOptions): RepoService {
  const indexes = new Map<string, RepoIndex>();

  function sourceFor(label: string): string {
    const source = options.sources?.find((entry) => entry.name === label);
    if (source === undefined) {
      throw new CoreError(
        "PERMISSION_DENIED",
        "The requested repository source is not configured by the operator.",
      );
    }
    return source.path;
  }

  function indexFor(ownerId: string, sandboxId: string): RepoIndex {
    options.sandboxes.assertOwned(ownerId, sandboxId);
    const index = indexes.get(sandboxId);
    if (index === undefined) {
      throw new CoreError(
        "CONFLICT",
        "No repository is open in this sandbox; open one before diffing or applying.",
      );
    }
    return index;
  }

  async function currentWorkspace(
    ownerId: string,
    sandboxId: string,
  ): Promise<Map<string, WorkspaceFile>> {
    return walkGuestWorkspace(ownerId, options.files, sandboxId, options.maxFiles);
  }

  async function openUncached(
    ownerId: string,
    sandboxId: string,
    source: string,
  ): Promise<ToolOutput<"sandbox_repo_open">> {
    const started = options.clock.monotonicMs();
    const hostRoot = resolve(sourceFor(source));
    if (indexes.has(sandboxId)) {
      throw new CoreError(
        "CONFLICT",
        "A repository is already open in this sandbox; it cannot be re-opened in 0.3.",
      );
    }

    // Refuse a non-empty workspace before mutating the guest. A top-level
    // listing is sufficient: any pre-existing content produces an entry.
    let maxFileBytes: number;
    {
      const lease = options.sandboxes.acquireFileOperation(ownerId, sandboxId, true);
      try {
        const existing = await lease.runtime.listFiles(WORKSPACE_ROOT, null, 1, lease.signal);
        if (existing.entries.length > 0) {
          throw new CoreError(
            "CONFLICT",
            "The workspace is not empty; a repository can only be opened into a fresh sandbox.",
          );
        }
        maxFileBytes = lease.sandbox.limits.max_file_bytes;
      } finally {
        lease.release();
      }
    }

    const ignoreText = await readFile(join(hostRoot, ".gitignore"), "utf8").catch(() => "");
    const walk = await walkHostDirectory(hostRoot, ignoreText, {
      maxFileBytes,
      maxFiles: options.maxFiles,
      maxBytes: options.maxBytes,
    });

    // F1: the guest write path does not create missing parent directories
    // (the agent's openParent fails with FILE_NOT_FOUND), and job-based
    // mutations cannot run while a file-operation lease is held. Create every
    // parent directory first, lease-free, then stream the files under a
    // single lease. Lexicographic order lists parents before their children.
    const parentDirs = new Set<string>();
    for (const file of walk.files) {
      let dir = file.guestPath.slice(0, file.guestPath.lastIndexOf("/"));
      while (dir.length > WORKSPACE_ROOT.length) {
        parentDirs.add(dir);
        dir = dir.slice(0, dir.lastIndexOf("/"));
      }
    }
    const createdDirs = [...parentDirs].sort();
    // Validate every path before creating anything, so a refusal leaves no
    // directories behind.
    for (const dir of createdDirs) parseGuestPath(dir, "directory");
    try {
      // Batch the creations into as few guest jobs as possible.
      await options.mutations.mkdirAll(ownerId, { sandbox_id: sandboxId, paths: createdDirs });
    } catch (error) {
      // mkdirAll validates all paths before its first job, so a validation
      // refusal (PATH_DENIED/INVALID_ARGUMENT) created nothing. Only a
      // mid-batch job failure may have left directories to remove.
      const code = error instanceof CoreError ? error.code : undefined;
      if (code !== "PATH_DENIED" && code !== "INVALID_ARGUMENT") {
        for (const dir of [...createdDirs].reverse()) {
          await options.mutations
            .delete(ownerId, { sandbox_id: sandboxId, path: dir, recursive: true })
            .catch(() => undefined);
        }
      }
      throw error;
    }

    const lease = options.sandboxes.acquireFileOperation(ownerId, sandboxId, true);
    const entries: RepoIndexEntry[] = [];
    const writtenPaths: string[] = [];
    try {
      // Close the window between the empty check and the streaming lease: the
      // top level must contain only the directories created above. A nested
      // file planted concurrently inside one of those directories is not
      // detectable here; the daemon is single-user.
      const topLevelDirs = new Set(
        createdDirs.filter((dir) => !dir.slice(WORKSPACE_ROOT.length + 1).includes("/")),
      );
      let cursor: string | null = null;
      do {
        const page = await lease.runtime.listFiles(WORKSPACE_ROOT, cursor, 100, lease.signal);
        for (const entry of page.entries) {
          if (entry.type !== "dir" || !topLevelDirs.has(`${WORKSPACE_ROOT}/${entry.name}`)) {
            throw new CoreError(
              "CONFLICT",
              "The workspace changed while the repository was being opened.",
            );
          }
        }
        cursor = page.next_cursor;
      } while (cursor !== null);

      for (const file of walk.files) {
        parseGuestPath(file.guestPath);
        await lease.runtime.writeFile(file.guestPath, file.data, false, lease.signal);
        writtenPaths.push(file.guestPath);
        entries.push({
          path: file.guestPath,
          size: file.data.length,
          sha256: createHash("sha256").update(file.data).digest("hex"),
        });
      }
    } catch (error) {
      // Best-effort cleanup so no half-streamed workspace survives a
      // mid-stream failure. The held file-operation lease makes job-based
      // deletes throw BUSY, so release it first (release is idempotent and
      // the finally below becomes a no-op).
      lease.release();
      for (const path of writtenPaths) {
        await options.mutations
          .delete(ownerId, { sandbox_id: sandboxId, path, recursive: true })
          .catch(() => undefined);
      }
      for (const dir of [...createdDirs].reverse()) {
        await options.mutations
          .delete(ownerId, { sandbox_id: sandboxId, path: dir, recursive: true })
          .catch(() => undefined);
      }
      throw error;
    } finally {
      lease.release();
    }

    const index: RepoIndex = {
      source,
      digest: computeRepoDigest(entries),
      entries: new Map(entries.map((entry) => [entry.path, entry])),
    };
    indexes.set(sandboxId, index);
    const skipped = [...walk.skipped].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    return {
      sandbox_id: sandboxId,
      source,
      repo_digest: index.digest,
      files: entries.length,
      bytes: entries.reduce((total, entry) => total + entry.size, 0),
      skipped,
      skipped_truncated: walk.skippedTruncated,
      elapsed_ms: Math.max(0, Math.round(options.clock.monotonicMs() - started)),
    };
  }

  async function applyUncached(
    ownerId: string,
    sandboxId: string,
  ): Promise<ToolOutput<"sandbox_repo_apply">> {
    if (!options.allowApply) {
      throw new CoreError(
        "UNSUPPORTED_CAPABILITY",
        "Repository apply-back requires the operator flag allow_repo_apply.",
      );
    }
    const index = indexFor(ownerId, sandboxId);
    const hostRoot = resolve(sourceFor(index.source));
    const current = await currentWorkspace(ownerId, sandboxId);
    const beforeContent = async (path: string): Promise<Uint8Array | undefined> => {
      const relative = relativeGuestPath(path);
      return readFile(join(hostRoot, relative)).catch(() => undefined);
    };
    const report = await diffWorkspace(
      index,
      current,
      { diffMaxBytes: options.diffMaxBytes },
      beforeContent,
    );

    if (report.changes.length === 0) {
      return {
        sandbox_id: sandboxId,
        written: 0,
        deleted: 0,
        bytes: 0,
        relative_paths: [],
        truncated: false,
      };
    }

    // F2: ignore-matched paths never reach the host. They are skipped and the
    // remaining changes are applied; a single ignored path must not abort the
    // whole apply.
    const rules = parseIgnoreRules(`${BUILTIN_IGNORES.join("\n")}\n`);
    const changes = report.changes.filter(
      (change) => !isIgnored(rules, relativeGuestPath(change.path), false),
    );

    if (changes.length === 0) {
      return {
        sandbox_id: sandboxId,
        written: 0,
        deleted: 0,
        bytes: 0,
        relative_paths: [],
        truncated: report.truncated,
      };
    }
    if (changes.length > 512) {
      // The output schema caps relative_paths at 512: refusing before the
      // write loop keeps the host and the agent's view consistent.
      throw new CoreError(
        "QUOTA_EXCEEDED",
        "The workspace diff exceeds the 512-change apply budget.",
      );
    }

    // Conflict check: a host file that changed since open blocks the apply.
    // Modified paths must still exist, be regular files and carry the
    // open-time digest; an unreadable digest conflicts rather than passing.
    // An added path must not collide with anything the host created since
    // open. A deleted path whose host file already vanished is a no-op.
    for (const change of changes) {
      const relative = relativeGuestPath(change.path);
      const hostPath = join(hostRoot, relative);
      const info = await lstat(hostPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw new CoreError("CONFLICT", `The host path ${relative} is not accessible.`);
      });
      if (change.kind === "added") {
        if (info !== undefined) {
          throw new CoreError(
            "CONFLICT",
            `A host entry appeared at ${relative} since the repository was opened.`,
          );
        }
        continue;
      }
      const entry = index.entries.get(change.path);
      if (change.kind === "modified") {
        if (info === undefined || !info.isFile()) {
          throw new CoreError(
            "CONFLICT",
            `The host file ${relative} moved since the repository was opened.`,
          );
        }
      } else if (info !== undefined && !info.isFile()) {
        throw new CoreError("CONFLICT", `The host path ${relative} is not a regular file.`);
      }
      if (info === undefined) continue;
      const digest = await sha256OfHostFile(hostPath);
      if (digest === undefined || digest !== entry?.sha256) {
        throw new CoreError(
          "CONFLICT",
          `The host file ${relative} changed since the repository was opened.`,
        );
      }
    }

    const newBytes = changes
      .filter((change) => change.kind !== "deleted")
      .reduce((total, change) => total + (change.new_size ?? 0), 0);
    if (newBytes > options.applyMaxBytes) {
      throw new CoreError("QUOTA_EXCEEDED", "The apply-back exceeds the configured byte budget.");
    }

    const relativePaths: string[] = [];
    let written = 0;
    let deleted = 0;
    let bytes = 0;
    for (const change of changes) {
      const relative = relativeGuestPath(change.path);
      const hostPath = join(hostRoot, relative);
      if (change.kind === "deleted") {
        const info = await lstat(hostPath).catch(() => undefined);
        if (info?.isFile()) {
          await unlink(hostPath);
          deleted += 1;
        }
        relativePaths.push(relative);
        continue;
      }
      const file = current.get(change.path);
      if (!file) continue;
      // F7: an added file may live in a directory the host does not have yet;
      // create the parent chain (symlink-safe) before writing.
      const slash = relative.lastIndexOf("/");
      const parentRelative = slash === -1 ? "" : relative.slice(0, slash);
      if (parentRelative.length > 0) {
        await ensureHostDirectory(hostRoot, parentRelative);
      }
      const handle = await open(
        hostPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await handle.writeFile(file.data);
      } finally {
        await handle.close();
      }
      written += 1;
      bytes += file.data.length;
      relativePaths.push(relative);
    }
    return {
      sandbox_id: sandboxId,
      written,
      deleted,
      bytes,
      relative_paths: relativePaths,
      truncated: report.truncated,
    };
  }

  return {
    async open(ownerId, input) {
      const run = () => openUncached(ownerId, input.sandbox_id, input.source);
      if (input.request_id === undefined) return run();
      return options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_repo_open", request_id: input.request_id },
        { sandbox_id: input.sandbox_id, source: input.source },
        run,
      );
    },
    async diff(ownerId, input) {
      const index = indexFor(ownerId, input.sandbox_id);
      const current = await currentWorkspace(ownerId, input.sandbox_id);
      const hostRoot = resolve(sourceFor(index.source));
      const beforeContent = async (path: string): Promise<Uint8Array | undefined> => {
        const relative = relativeGuestPath(path);
        return readFile(join(hostRoot, relative)).catch(() => undefined);
      };
      const report = await diffWorkspace(
        index,
        current,
        { diffMaxBytes: options.diffMaxBytes },
        beforeContent,
      );
      const digestInput = [...current.entries()].map(([path, file]) => ({
        path,
        size: file.data.length,
        sha256: file.sha256,
      }));
      return {
        sandbox_id: input.sandbox_id,
        repo_digest: index.digest,
        workspace_digest: computeRepoDigest(digestInput),
        changes: report.changes.slice(0, MAX_DIFF_ENTRIES),
        truncated: report.truncated || report.changes.length > MAX_DIFF_ENTRIES,
        diff_bytes: report.diff_bytes,
      };
    },
    async apply(ownerId, input) {
      const run = () => applyUncached(ownerId, input.sandbox_id);
      if (input.request_id === undefined) return run();
      return options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_repo_apply", request_id: input.request_id },
        { sandbox_id: input.sandbox_id },
        run,
      );
    },
    forget(sandboxId) {
      indexes.delete(sandboxId);
    },
    forkIndex(fromSandboxId, toSandboxId) {
      const index = indexes.get(fromSandboxId);
      if (index !== undefined) indexes.set(toSandboxId, index);
    },
  };
}
