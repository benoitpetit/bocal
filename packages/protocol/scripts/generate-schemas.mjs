import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_DOCUMENTS } from "../dist/index.js";

const packageDirectory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = resolve(packageDirectory, "../../../schemas/v0.1");
const checkOnly = process.argv.includes("--check");
const differences = [];

for (const [relativePath, schema] of Object.entries(SCHEMA_DOCUMENTS)) {
  const outputPath = join(outputDirectory, relativePath);
  const expected = `${JSON.stringify(schema, null, 2)}\n`;

  if (checkOnly) {
    const actual = await readFile(outputPath, "utf8").catch(() => undefined);
    if (actual !== expected) differences.push(relativePath);
    continue;
  }

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, expected, "utf8");
}

if (differences.length > 0) {
  process.stderr.write(`Generated schemas differ: ${differences.join(", ")}\n`);
  process.exitCode = 1;
} else if (checkOnly) {
  process.stdout.write(`Verified ${Object.keys(SCHEMA_DOCUMENTS).length} generated schemas.\n`);
} else {
  process.stdout.write(`Generated ${Object.keys(SCHEMA_DOCUMENTS).length} schemas in schemas/v0.1.\n`);
}
