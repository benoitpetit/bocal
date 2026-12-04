import { createHash } from "node:crypto";

export interface RepoIndexEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface RepoIndex {
  source: string;
  digest: string;
  entries: Map<string, RepoIndexEntry>;
}

export type RepoChangeKind = "modified" | "added" | "deleted";

export interface RepoChange {
  path: string;
  kind: RepoChangeKind;
  old_size?: number;
  new_size?: number;
  binary?: boolean;
  diff_b64?: string;
}

export interface RepoDiffOptions {
  diffMaxBytes: number;
  contextLines?: number;
}

export interface RepoDiffReport {
  changes: RepoChange[];
  truncated: boolean;
  diff_bytes: number;
}

const WORKSPACE_PREFIX = "/workspace/";
const BINARY_SNIFF_BYTES = 8192;

function isBinary(data: Uint8Array): boolean {
  const limit = Math.min(data.length, BINARY_SNIFF_BYTES);
  for (let index = 0; index < limit; index += 1) {
    if (data[index] === 0) return true;
  }
  return false;
}

export function computeRepoDigest(entries: Iterable<RepoIndexEntry>): string {
  const lines = [...entries]
    .map((entry) => `${entry.path}\0${entry.sha256}\0${entry.size}\n`)
    .sort();
  return createHash("sha256").update(lines.join(""), "utf8").digest("hex");
}

export function relativeGuestPath(guestPath: string): string {
  const message = "A workspace-relative path is required under /workspace/.";
  if (!guestPath.startsWith(WORKSPACE_PREFIX) || guestPath.length === WORKSPACE_PREFIX.length) {
    throw new Error(message);
  }
  const relative = guestPath.slice(WORKSPACE_PREFIX.length);
  if (relative.length === 0) throw new Error(message);
  return relative;
}

function splitLines(data: Uint8Array): string[] {
  const text = Buffer.from(data).toString("utf8");
  if (text.length === 0) return [];
  const split = text.split("\n");
  if (split.at(-1) === "") split.pop();
  return split;
}

/**
 * Correct, not minimal: trim the common prefix and suffix lines, then emit
 * the changed middle as consecutive removed/added blocks. No LCS pass.
 */
export function renderUnifiedDiff(
  relativePath: string,
  before: Uint8Array,
  after: Uint8Array,
  contextLines = 3,
): string {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  if (removed.length === 0 && added.length === 0) return "";

  const body: string[] = [];
  const contextStart = Math.max(0, prefix - contextLines);
  const beforeEnd = Math.min(beforeLines.length, prefix + removed.length + contextLines);
  const afterEnd = Math.min(afterLines.length, prefix + added.length + contextLines);
  for (let index = contextStart; index < prefix; index += 1) body.push(` ${beforeLines[index]}`);
  for (const line of removed) body.push(`-${line}`);
  for (const line of added) body.push(`+${line}`);
  for (let index = prefix + removed.length; index < beforeEnd; index += 1) {
    body.push(` ${beforeLines[index]}`);
  }

  const hunk = `@@ -${contextStart + 1},${beforeEnd - contextStart} +${contextStart + 1},${afterEnd - contextStart} @@`;
  return [`--- a/${relativePath}`, `+++ b/${relativePath}`, hunk, ...body, ""].join("\n");
}

export interface WorkspaceFile {
  data: Uint8Array;
  sha256: string;
}

/**
 * `beforeContent` supplies the open-time bytes for modified paths (read
 * from the host repository). Without it, modified files are classified and
 * sized but carry no text diff.
 */
export async function diffWorkspace(
  index: RepoIndex,
  current: Map<string, WorkspaceFile>,
  options: RepoDiffOptions,
  beforeContent?: (path: string) => Promise<Uint8Array | undefined>,
): Promise<RepoDiffReport> {
  const changes: RepoChange[] = [];
  let truncated = false;
  let diffBytes = 0;

  const deleted = [...index.entries.keys()].filter((path) => !current.has(path));
  const added = [...current.keys()].filter((path) => !index.entries.has(path));
  const modified = [...current.keys()].filter((path) => {
    const entry = index.entries.get(path);
    return entry !== undefined && entry.sha256 !== current.get(path)?.sha256;
  });

  const ordered: Array<{ path: string; kind: RepoChangeKind }> = [
    ...deleted.map((path) => ({ path, kind: "deleted" as const })),
    ...modified.map((path) => ({ path, kind: "modified" as const })),
    ...added.map((path) => ({ path, kind: "added" as const })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  for (const { path, kind } of ordered) {
    const change: RepoChange = { path, kind };
    if (kind === "deleted") {
      const entry = index.entries.get(path);
      if (entry) change.old_size = entry.size;
    } else {
      const file = current.get(path);
      if (!file) continue;
      if (kind === "added") change.new_size = file.data.length;
      if (kind === "modified") {
        const entry = index.entries.get(path);
        if (entry) change.old_size = entry.size;
        change.new_size = file.data.length;
      }
      if (isBinary(file.data)) {
        change.binary = true;
      } else {
        const before = kind === "added" ? new Uint8Array() : await beforeContent?.(path);
        if (before !== undefined) {
          const diff = renderUnifiedDiff(
            relativeGuestPath(path),
            before,
            file.data,
            options.contextLines ?? 3,
          );
          const bytes = Buffer.byteLength(diff, "utf8");
          if (diffBytes + bytes > options.diffMaxBytes) {
            truncated = true;
          } else {
            diffBytes += bytes;
            change.diff_b64 = Buffer.from(diff, "utf8").toString("base64");
          }
        }
      }
    }
    changes.push(change);
  }
  return { changes, truncated, diff_bytes: diffBytes };
}
