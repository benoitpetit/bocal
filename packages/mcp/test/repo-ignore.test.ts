import { describe, expect, it } from "vitest";
import { BUILTIN_IGNORES, isIgnored, parseIgnoreRules } from "../src/repo-ignore.js";

function parseRules(text: string) {
  return parseIgnoreRules(text);
}

function builtins() {
  return parseIgnoreRules(BUILTIN_IGNORES.join("\n"));
}

describe("repository ignore rules", () => {
  it("ignores built-in directories and everything under them", () => {
    const rules = builtins();
    expect(isIgnored(rules, "node_modules/foo/bar.js", false)).toBe(true);
    expect(isIgnored(rules, "target/debug/x", false)).toBe(true);
    expect(isIgnored(rules, ".git/config", false)).toBe(true);
    expect(isIgnored(rules, ".venv/lib/python", false)).toBe(true);
    expect(isIgnored(rules, ".cache/sqlite", false)).toBe(true);
    expect(isIgnored(rules, "src/node_modules-free.js", false)).toBe(false);
    expect(isIgnored(rules, "src/main.ts", false)).toBe(false);
  });

  it("matches literal rules at any depth", () => {
    const parsed = parseRules("build.log\n");
    expect(isIgnored(parsed, "build.log", false)).toBe(true);
    expect(isIgnored(parsed, "a/b/build.log", false)).toBe(true);
    expect(isIgnored(parsed, "build.log.d/bar", false)).toBe(false);
  });

  it("anchors a leading slash to the repository root", () => {
    const parsed = parseRules("/dist\n");
    expect(isIgnored(parsed, "dist", true)).toBe(true);
    expect(isIgnored(parsed, "dist/out.bin", false)).toBe(true);
    expect(isIgnored(parsed, "src/dist/out.bin", false)).toBe(false);
  });

  it("honors directory-only rules for directories and their contents", () => {
    const parsed = parseRules("docs/build/\n");
    expect(isIgnored(parsed, "docs/build", true)).toBe(true);
    expect(isIgnored(parsed, "docs/build/out.txt", false)).toBe(true);
    expect(isIgnored(parsed, "docs/build", false)).toBe(false);
  });

  it("keeps * within a single segment", () => {
    const parsed = parseRules("*.log\n");
    expect(isIgnored(parsed, "a.log", false)).toBe(true);
    expect(isIgnored(parsed, "deep/a.log", false)).toBe(true);
    expect(isIgnored(parsed, "a/b.log", false)).toBe(true);
    expect(isIgnored(parsed, "logx", false)).toBe(false);
  });

  it("lets ** cross segments", () => {
    const parsed = parseRules("**/generated/**\n");
    expect(isIgnored(parsed, "src/generated/x.ts", false)).toBe(true);
    expect(isIgnored(parsed, "generated", true)).toBe(true);
    expect(isIgnored(parsed, "src/generator/x.ts", false)).toBe(false);
  });

  it("drops comments and blank lines", () => {
    const parsed = parseRules("# a comment\n\n   \nnode_modules\n");
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.pattern).toBe("node_modules");
  });

  it("ignores the guest control directory without a user rule", () => {
    expect(isIgnored(builtins(), ".bocal-control/staging/x", false)).toBe(true);
  });

  it("treats a negation rule as a literal name", () => {
    const parsed = parseRules("!keep\n");
    expect(parsed[0]?.negated).toBe(false);
    expect(isIgnored(parsed, "!keep", false)).toBe(true);
    expect(isIgnored(parsed, "keep", false)).toBe(false);
  });
});
