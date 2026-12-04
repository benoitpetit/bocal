/**
 * A gitignore subset for repository workspaces: blank lines, `#` comments,
 * trailing-`/` directory rules, leading-`/` anchors, `*` within one
 * segment and `**` across segments. Negation (`!`) is not supported: a
 * leading `!` is treated as part of a literal name and the docs say so.
 * Internal slashes anchor the pattern to the repository root, as in git.
 */

export const BUILTIN_IGNORES: readonly string[] = [
  ".git",
  "node_modules",
  "target",
  ".venv",
  ".cache",
  ".bocal-control",
];

export interface IgnoreRule {
  source: string;
  directoryOnly: boolean;
  anchored: boolean;
  pattern: string;
  negated: false;
}

export function parseIgnoreRules(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    let source = line;
    let directoryOnly = false;
    if (source.endsWith("/")) {
      directoryOnly = true;
      source = source.slice(0, -1);
      if (source.length === 0) continue;
    }
    let anchored = false;
    if (source.startsWith("/")) {
      anchored = true;
      source = source.slice(1);
    }
    if (source.includes("/")) anchored = true;
    if (source.length === 0) continue;
    rules.push({
      source: rawLine.trim(),
      directoryOnly,
      anchored,
      pattern: source,
      negated: false,
    });
  }
  return rules;
}

function segmentMatches(pattern: string, segment: string): boolean {
  // \* matches within a segment only; \*\* is handled at segment level.
  const regex = new RegExp(`^${pattern.split("*").map(escapeRegex).join("[^/]*")}$`);
  return regex.test(segment);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchSegments(patternSegments: string[], segments: readonly string[]): boolean {
  let p = 0;
  let s = 0;
  let starWildcard = -1;
  let starSeg = -1;
  while (s < segments.length) {
    if (p < patternSegments.length && patternSegments[p] === "**") {
      starWildcard = p;
      starSeg = s;
      p += 1;
      continue;
    }
    const patternSegment = patternSegments[p];
    const pathSegment = segments[s];
    if (
      patternSegment !== undefined &&
      pathSegment !== undefined &&
      segmentMatches(patternSegment, pathSegment)
    ) {
      p += 1;
      s += 1;
      continue;
    }
    if (starWildcard >= 0) {
      p = starWildcard + 1;
      starSeg += 1;
      s = starSeg;
      continue;
    }
    return false;
  }
  while (p < patternSegments.length && patternSegments[p] === "**") p += 1;
  return p === patternSegments.length;
}

function ruleMatchesPath(
  rule: IgnoreRule,
  segments: readonly string[],
  isDirectory: boolean,
): boolean {
  if (rule.directoryOnly && !isDirectory) return false;
  const patternSegments = rule.pattern.split("/");
  if (rule.anchored) {
    return matchSegments(patternSegments, segments);
  }
  // Unanchored: a suffix match (basename or any trailing directory chain).
  for (let start = 0; start < segments.length; start += 1) {
    if (matchSegments(patternSegments, segments.slice(start))) return true;
  }
  return false;
}

export function isIgnored(
  rules: readonly IgnoreRule[],
  relativePath: string,
  isDirectory: boolean,
): boolean {
  const segments = relativePath.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  if (rules.some((rule) => ruleMatchesPath(rule, segments, isDirectory))) return true;
  // Directory rules and unanchored name rules prune whole subtrees: any
  // ancestor directory matching a rule ignores everything beneath it.
  for (let depth = 1; depth < segments.length; depth += 1) {
    const ancestor = segments.slice(0, depth);
    if (rules.some((rule) => ruleMatchesPath(rule, ancestor, true))) return true;
  }
  return false;
}
