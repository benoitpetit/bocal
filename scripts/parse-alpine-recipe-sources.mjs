import { basename } from "node:path";

function staticAssignments(recipe) {
  const values = new Map();
  for (const line of recipe.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*$/);
    if (!match) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (/^[A-Za-z0-9._+-]*$/.test(value)) values.set(match[1], value);
  }
  return values;
}

function quotedAssignment(recipe, name) {
  const lines = recipe.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`${name}="`));
  if (start < 0) return "";
  const first = lines[start].slice(name.length + 2);
  const parts = [first];
  if (first.endsWith('"')) {
    parts[0] = first.slice(0, -1);
    return parts[0];
  }
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === '"') return parts.join("\n");
    parts.push(line);
  }
  throw new Error(`Alpine recipe ${name} assignment is not closed.`);
}

function expandReviewedVariables(value, variables, packageName) {
  return value
    .replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_match, name) => {
      const replacement = variables.get(name);
      if (replacement === undefined) {
        throw new Error(
          `Alpine recipe ${packageName} uses an unsupported source variable: ${name}`,
        );
      }
      return replacement;
    })
    .replace(/\$/g, () => {
      throw new Error(`Alpine recipe ${packageName} uses an unsupported source variable.`);
    });
}

function numericReleaseVersion(variables, packageName) {
  const version = variables.get("pkgver") ?? "";
  const parts = version.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^\d+$/.test(part))) {
    throw new Error(`Alpine ${packageName} recipe has an unsupported version: ${version}`);
  }
  return parts;
}

function reviewedSourceVariables(recipe, variables) {
  const packageName = variables.get("pkgname");
  if (packageName === "bash") {
    const parts = numericReleaseVersion(variables, packageName);
    for (const assignment of [
      "_patchlevel=${pkgver##*.}",
      "_myver=${pkgver%.*}",
      "_patchbase=${_myver/./}",
    ]) {
      if (!recipe.split(/\r?\n/).includes(assignment)) {
        throw new Error(`Alpine Bash recipe has an unsupported source assignment: ${assignment}`);
      }
    }

    const patchLoop =
      'while [ $_i -le $_patchlevel ]; do [ $_i -ge 10 ] && _pad="0" [ $_i -ge 100 ] && _pad= source="$source https://ftp.gnu.org/gnu/bash/bash-$_myver-patches/bash$_patchbase-$_pad$_i" _i=$(( _i + 1)) done';
    if (!recipe.replace(/\s+/g, " ").includes(patchLoop)) {
      throw new Error("Alpine Bash recipe has an unsupported generated patch source loop.");
    }
    variables.set("_patchlevel", parts[2]);
    variables.set("_myver", `${parts[0]}.${parts[1]}`);
    variables.set("_patchbase", `${parts[0]}${parts[1]}`);
  } else if (packageName === "readline") {
    const parts = numericReleaseVersion(variables, packageName);
    if (!recipe.split(/\r?\n/).includes("_myver=${pkgver%.*}")) {
      throw new Error("Alpine Readline recipe has an unsupported source assignment.");
    }
    const patchLoop =
      'while [ $_i -le ${pkgver##*.} ]; do _patch=$(printf "%03d" $_i) _name=$pkgname${_myver//./}-$_patch source="$source $_name.patch::https://ftp.gnu.org/gnu/readline/readline-$_myver-patches/$_name" _i=$((_i+1)) done';
    if (!recipe.replace(/\s+/g, " ").includes(patchLoop)) {
      throw new Error("Alpine Readline recipe has an unsupported generated patch source loop.");
    }
    variables.set("_myver", `${parts[0]}.${parts[1]}`);
  } else if (packageName === "ncurses") {
    if (!recipe.split(/\r?\n/).includes("_pkgver=${pkgver/_p/-}")) {
      throw new Error("Alpine ncurses recipe has an unsupported source assignment.");
    }
    const version = variables.get("pkgver") ?? "";
    if (!/^\d+\.\d+_p\d+$/.test(version)) {
      throw new Error(`Alpine ncurses recipe has an unsupported version: ${version}`);
    }
    variables.set("_pkgver", version.replace("_p", "-"));
  }
  return variables;
}

function bashVendorPatchSources(packageName, variables, checksums) {
  if (packageName !== "bash") return [];

  const patchLevel = Number(variables.get("_patchlevel"));
  const version = variables.get("_myver");
  const patchBase = variables.get("_patchbase");
  if (!Number.isSafeInteger(patchLevel) || patchLevel < 1 || !version || !patchBase) {
    throw new Error("Alpine Bash recipe has incomplete reviewed patch source variables.");
  }
  const sources = [];
  for (let index = 1; index <= patchLevel; index += 1) {
    const file = `bash${patchBase}-${String(index).padStart(3, "0")}`;
    const sha512 = checksums.get(file);
    if (!sha512 || sha512 === "SKIP") {
      throw new Error(`Alpine Bash recipe source ${file} has no SHA-512 pin.`);
    }
    sources.push({
      file,
      url: `https://ftp.gnu.org/gnu/bash/bash-${version}-patches/${file}`,
      sha512,
    });
  }
  return sources;
}

function readlineVendorPatchSources(packageName, variables, checksums) {
  if (packageName !== "readline") return [];

  const parts = numericReleaseVersion(variables, packageName);
  const patchBase = `${parts[0]}${parts[1]}`;
  const version = variables.get("_myver");
  const patchLevel = Number(parts[2]);
  const sources = [];
  for (let index = 1; index <= patchLevel; index += 1) {
    const baseName = `readline${patchBase}-${String(index).padStart(3, "0")}`;
    const file = `${baseName}.patch`;
    const sha512 = checksums.get(file);
    if (!sha512 || sha512 === "SKIP") {
      throw new Error(`Alpine Readline recipe source ${file} has no SHA-512 pin.`);
    }
    sources.push({
      file,
      url: `https://ftp.gnu.org/gnu/readline/readline-${version}-patches/${baseName}`,
      sha512,
    });
  }
  return sources;
}

function parseChecksums(recipe, packageName) {
  const source = quotedAssignment(recipe, "sha512sums");
  const checksums = new Map();
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{128}|SKIP)\s+(\S+)$/);
    if (!match) throw new Error(`Alpine recipe ${packageName} has an unsupported SHA-512 entry.`);
    checksums.set(match[2], match[1].toLowerCase());
  }
  return checksums;
}

export function parseAlpineRecipeSources(recipe) {
  const variables = reviewedSourceVariables(recipe, staticAssignments(recipe));
  const packageName = variables.get("pkgname");
  const packageVersion = variables.get("pkgver");
  const packageRelease = variables.get("pkgrel");
  if (!packageName || !packageVersion || packageRelease === undefined) {
    throw new Error("Alpine recipe is missing static package identity fields.");
  }

  const checksums = parseChecksums(recipe, packageName);
  const sources = [];
  for (const token of quotedAssignment(recipe, "source").split(/\s+/).filter(Boolean)) {
    const separator = token.indexOf("::");
    const declaredFile = separator < 0 ? undefined : token.slice(0, separator);
    const declaredSource = separator < 0 ? token : token.slice(separator + 2);
    if (!declaredSource.includes("://")) continue;

    const url = expandReviewedVariables(declaredSource, variables, packageName);
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`Alpine recipe ${packageName} contains an invalid source URL.`);
    }
    if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password) {
      throw new Error(
        `Alpine recipe ${packageName} source URLs must use HTTPS without credentials.`,
      );
    }
    const file = declaredFile
      ? expandReviewedVariables(declaredFile, variables, packageName)
      : decodeURIComponent(basename(parsedUrl.pathname));
    if (
      !file ||
      file === "." ||
      file === ".." ||
      file.includes("/") ||
      file.includes("\\") ||
      file.includes("\0")
    ) {
      throw new Error(`Alpine recipe ${packageName} contains an unsafe source filename.`);
    }
    const sha512 = checksums.get(file);
    if (!sha512 || sha512 === "SKIP") {
      throw new Error(`Alpine recipe ${packageName} source ${file} has no SHA-512 pin.`);
    }
    sources.push({ file, url, sha512 });
  }

  sources.push(...bashVendorPatchSources(packageName, variables, checksums));
  sources.push(...readlineVendorPatchSources(packageName, variables, checksums));

  return {
    package_name: packageName,
    package_version: `${packageVersion}-r${packageRelease}`,
    sources,
  };
}
