import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_DOCUMENTS } from "../dist/index.js";

const packageDirectory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = resolve(packageDirectory, "../../../schemas/v0.2");

/** Returns every produced schema whose file differs, plus every obsolete file. */
export async function checkGeneratedSchemas(directory, documents = SCHEMA_DOCUMENTS) {
  const differences = [];
  for (const [relativePath, schema] of Object.entries(documents)) {
    const actual = await readFile(join(directory, relativePath), "utf8").catch(() => undefined);
    if (actual !== `${JSON.stringify(schema, null, 2)}\n`) differences.push(relativePath);
  }

  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const relativePath = relative(directory, join(entry.parentPath ?? directory, entry.name))
      .split(/[\\/]/)
      .join("/");
    if (entry.isFile() && relativePath !== "README.md" && !(relativePath in documents)) {
      differences.push(relativePath);
    }
  }

  return [...new Set(differences)].sort();
}

async function writeGeneratedSchemas(directory, documents) {
  for (const [relativePath, schema] of Object.entries(documents)) {
    const path = join(directory, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(schema, null, 2)}\n`, "utf8");
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const checkOnly = process.argv.includes("--check");
  if (checkOnly) {
    const differences = await checkGeneratedSchemas(outputDirectory);
    if (differences.length > 0) {
      process.stderr.write(`Generated schemas differ: ${differences.join(", ")}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`Verified ${Object.keys(SCHEMA_DOCUMENTS).length} generated schemas.\n`);
    }
  } else {
    await writeGeneratedSchemas(outputDirectory, SCHEMA_DOCUMENTS);
    process.stdout.write(`Generated ${Object.keys(SCHEMA_DOCUMENTS).length} schemas in schemas/v0.2.\n`);
  }
}
