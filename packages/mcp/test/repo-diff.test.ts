import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  computeRepoDigest,
  diffWorkspace,
  type RepoIndex,
  type RepoIndexEntry,
  relativeGuestPath,
  renderUnifiedDiff,
} from "../src/repo-diff.js";

function entry(path: string, data: string): RepoIndexEntry {
  openContents.set(path, data);
  return {
    path,
    size: Buffer.byteLength(data, "utf8"),
    sha256: createHash("sha256").update(data, "utf8").digest("hex"),
  };
}

function index(entries: RepoIndexEntry[], source = "demo"): RepoIndex {
  return {
    source,
    digest: computeRepoDigest(entries),
    entries: new Map(entries.map((e) => [e.path, e])),
  };
}

function current(files: Record<string, string>) {
  return new Map(
    Object.entries(files).map(([path, data]) => {
      const bytes = Buffer.from(data, "utf8");
      return [path, { data: bytes, sha256: createHash("sha256").update(bytes).digest("hex") }];
    }),
  );
}

async function changesOf(
  indexEntries: RepoIndexEntry[],
  files: Record<string, string>,
  diffMaxBytes = 262_144,
) {
  return diffWorkspace(index(indexEntries), current(files), { diffMaxBytes }, async (path) => {
    const before = openContents.get(path);
    return before === undefined ? undefined : Buffer.from(before, "utf8");
  });
}

const openContents = new Map<string, string>();

describe("repository diff", () => {
  it("reports no changes when both sides are empty", async () => {
    const report = await changesOf([], {});
    expect(report.changes).toEqual([]);
    expect(report.truncated).toBe(false);
  });

  it("classifies modified, added and deleted with sizes", async () => {
    const entries = [
      entry("/workspace/notes.txt", "old line\n"),
      entry("/workspace/gone.txt", "bye\n"),
    ];
    const report = await changesOf(entries, {
      "/workspace/notes.txt": "new line\n",
      "/workspace/fresh.txt": "hello world\n",
    });
    const kinds = report.changes.map((change) => [change.path, change.kind]);
    expect(kinds).toEqual([
      ["/workspace/fresh.txt", "added"],
      ["/workspace/gone.txt", "deleted"],
      ["/workspace/notes.txt", "modified"],
    ]);
    const modified = report.changes.find((change) => change.kind === "modified");
    expect(modified?.old_size).toBe(9);
    expect(modified?.new_size).toBe(9);
    const deleted = report.changes.find((change) => change.kind === "deleted");
    expect(deleted?.old_size).toBe(4);
  });

  it("does not report identical content as modified", async () => {
    const entries = [entry("/workspace/a.txt", "same\n")];
    const report = await changesOf(entries, { "/workspace/a.txt": "same\n" });
    expect(report.changes).toEqual([]);
  });

  it("renders a text diff for modified files", async () => {
    const entries = [entry("/workspace/notes.txt", "old line\n")];
    const report = await changesOf(entries, { "/workspace/notes.txt": "hello world\n" });
    const modified = report.changes.find((change) => change.kind === "modified");
    const diff = Buffer.from(modified?.diff_b64 ?? "", "base64").toString("utf8");
    expect(diff).toContain("--- a/notes.txt");
    expect(diff).toContain("+++ b/notes.txt");
    expect(diff).toContain("-old line");
    expect(diff).toContain("+hello world");
  });

  it("marks binary content without a diff", async () => {
    const binary = Buffer.from([0x4c, 0x00, 0x56, 0x12]);
    const entries = [
      {
        path: "/workspace/blob.bin",
        size: binary.length,
        sha256: createHash("sha256").update(binary).digest("hex"),
      },
    ];
    const map = new Map([
      [
        "/workspace/blob.bin",
        { data: Buffer.from([0x4c, 0x00, 0x99, 0x77]), sha256: "ff".repeat(64) },
      ],
    ]);
    const report = await diffWorkspace(index(entries), map, { diffMaxBytes: 262_144 });
    const modified = report.changes.find((change) => change.kind === "modified");
    expect(modified?.binary).toBe(true);
    expect(modified?.diff_b64).toBeUndefined();
  });

  it("stops adding diffs at the byte budget and reports truncation", async () => {
    const entries = Array.from({ length: 8 }, (_, index) =>
      entry(`/workspace/f${index}.txt`, "original\n"),
    );
    const files: Record<string, string> = {};
    for (let i = 0; i < 8; i += 1) files[`/workspace/f${i}.txt`] = `replacement line ${i}\n`;
    const report = await changesOf(entries, files, 256);
    expect(report.truncated).toBe(true);
    expect(report.diff_bytes).toBeLessThanOrEqual(256 + 80);
  });

  it("computes an order-independent digest", () => {
    const entries = [entry("/workspace/a.txt", "a\n"), entry("/workspace/b.txt", "b\n")];
    expect(computeRepoDigest(entries)).toBe(computeRepoDigest([...entries].reverse()));
  });

  it("strips the workspace prefix and refuses foreign paths", () => {
    expect(relativeGuestPath("/workspace/x/y")).toBe("x/y");
    expect(() => relativeGuestPath("/etc/passwd")).toThrow();
    expect(() => relativeGuestPath("/workspace")).toThrow();
  });

  it("renders a bounded unified diff directly", () => {
    const diff = renderUnifiedDiff(
      "notes.txt",
      Buffer.from("one\ntwo\nthree\n", "utf8"),
      Buffer.from("one\nTWO\nthree\n", "utf8"),
    );
    expect(diff).toContain("--- a/notes.txt");
    expect(diff).toContain("@@");
    expect(diff).toContain("-two");
    expect(diff).toContain("+TWO");
  });
});
