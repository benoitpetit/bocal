import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const protocol = await import("../src/index.js");
const scripts = await import("../scripts/generate-schemas.mjs");

describe("contract exhaustiveness", () => {
  it("derives the tool name list from the schema registry", () => {
    expect(protocol.TOOL_NAMES).toEqual(Object.keys(protocol.ToolSchemas));
    expect(protocol.TOOL_NAMES).toHaveLength(31);
  });

  it("detects generated schema files that are no longer produced", async () => {
    const buildDirectory = fileURLToPath(new URL("../../../.build/", import.meta.url));
    mkdirSync(buildDirectory, { recursive: true });
    const directory = mkdtempSync(join(buildDirectory, "bocal-schemas-"));
    for (const [relativePath, schema] of Object.entries(protocol.SCHEMA_DOCUMENTS)) {
      const path = join(directory, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(schema, null, 2)}\n`);
    }
    writeFileSync(join(directory, "obsolete.json"), "{}\n");

    const differences = await scripts.checkGeneratedSchemas(directory);
    expect(differences).toContain("obsolete.json");
    expect(differences).toHaveLength(1);
  });
});
