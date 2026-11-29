import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const productionRoots = [
  resolve(repositoryRoot, "packages/core/src"),
  resolve(repositoryRoot, "packages/runtime-mock/src"),
];

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
    }),
  );
  return nested.flat();
}

describe("host boundary security", () => {
  it("keeps process launch and host filesystem modules out of core and test runtime sources", async () => {
    const files = (await Promise.all(productionRoots.map(sourceFiles))).flat();
    const contents = await Promise.all(files.map((file) => readFile(file, "utf8")));
    const joined = contents.join("\n");

    expect(joined).not.toMatch(
      /(?:from\s*|import\s*\()\s*["']node:(?:child_process|fs)(?:\/[^"']*)?["']/,
    );
    expect(joined).not.toMatch(/\b(?:spawnSync|execFileSync|execSync|fork)\s*\(/);
    expect(joined).not.toMatch(/@bocal\/(?:mcp|cli|runtime-unkernel)/);
  });
});
