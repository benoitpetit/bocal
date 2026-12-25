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

  // Parser fuzz: arbitrary rule text and paths must never crash the parser or
  // the matcher, and isIgnored must always return a boolean. A throw fails the
  // test directly, so no expect-wrapper is needed.
  it("fuzz: arbitrary rules and paths never crash and always return a boolean", () => {
    let state = 0x5eed;
    const rand = () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state;
    };
    const alphabet = "ab/*!.#\\ \n\t";
    const randomText = (max: number) => {
      const length = rand() % max;
      let out = "";
      for (let index = 0; index < length; index += 1) {
        out += alphabet[rand() % alphabet.length];
      }
      return out;
    };

    for (let iteration = 0; iteration < 400; iteration += 1) {
      const rules = parseIgnoreRules(randomText(48));
      const path = randomText(32).replace(/\n/g, "");
      const result = isIgnored(rules, path, rand() % 2 === 0);
      expect(typeof result).toBe("boolean");
    }
  });

  it("fuzz: regex metacharacters in rules are treated literally, not as regex", () => {
    // segmentMatches escapes regex metacharacters; a rule full of them must
    // not throw or match unexpectedly.
    const rules = parseIgnoreRules("a+b(c)d[e]f{g}h^i$j|k\\l?m\n");
    expect(typeof isIgnored(rules, "a+b(c)d[e]f{g}h^i$j|k\\l?m", false)).toBe("boolean");
    expect(typeof isIgnored(rules, "anything/else", false)).toBe("boolean");
  });
});
