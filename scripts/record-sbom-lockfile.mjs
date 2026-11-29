import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sbomPath = resolve(workspace, "docs/sbom/bocal-node.cdx.json");
const lockfilePath = resolve(workspace, "pnpm-lock.yaml");
const propertyName = "bocal:pnpm-lockfile-sha256";

const [sbomBytes, lockfileBytes] = await Promise.all([readFile(sbomPath), readFile(lockfilePath)]);
const sbom = JSON.parse(sbomBytes.toString("utf8"));
const lockfileSha256 = createHash("sha256").update(lockfileBytes).digest("hex");

assert.equal(sbom.bomFormat, "CycloneDX", "pnpm did not produce a CycloneDX BOM");
assert.equal(sbom.specVersion, "1.7", "unexpected CycloneDX spec version");
assert.equal(sbom.metadata?.component?.name, "bocal", "BOM metadata is not for Bocal");
assert.ok(
  sbom.metadata?.tools?.components?.some(
    (tool) => tool.name === "pnpm" && tool.version === "11.29.0",
  ),
  "BOM does not identify the pinned pnpm generator",
);

const properties = sbom.metadata.properties ?? [];
sbom.metadata.properties = [
  ...properties.filter((property) => property.name !== propertyName),
  { name: propertyName, value: lockfileSha256 },
];

const temporaryPath = `${sbomPath}.tmp-${process.pid}`;
await writeFile(temporaryPath, `${JSON.stringify(sbom, null, 2)}\n`, { mode: 0o600 });
await rename(temporaryPath, sbomPath);
process.stdout.write(
  `${JSON.stringify({ path: "docs/sbom/bocal-node.cdx.json", lockfile_sha256: lockfileSha256 })}\n`,
);
