import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const protocol = await import("../src/index.js");
const schemasDirectory = fileURLToPath(new URL("../../../schemas/v0.2/", import.meta.url));
const fixturesDirectory = fileURLToPath(new URL("./fixtures/", import.meta.url));

const expectedTools = [
  "sandbox_capabilities",
  "sandbox_create",
  "sandbox_list",
  "sandbox_status",
  "sandbox_destroy",
  "sandbox_exec",
  "sandbox_job_status",
  "sandbox_job_cancel",
  "sandbox_file_read",
  "sandbox_file_write",
  "sandbox_file_list",
  "sandbox_terminal_open",
  "sandbox_terminal_write",
  "sandbox_terminal_read",
  "sandbox_terminal_resize",
  "sandbox_terminal_close",
  "sandbox_file_mkdir",
  "sandbox_file_delete",
  "sandbox_file_rename",
  "sandbox_file_append",
  "sandbox_snapshot_create",
  "sandbox_snapshot_restore",
  "sandbox_network_request",
  "sandbox_package_install",
  "sandbox_repo_open",
  "sandbox_repo_diff",
  "sandbox_fork",
  "sandbox_repo_apply",
  "sandbox_port_publish",
  "sandbox_port_list",
  "sandbox_port_close",
];

describe("Bocal 0.2 contract schemas", () => {
  it("exports the fixed contract version and every tool name", () => {
    expect(protocol.SPEC_VERSION).toBe("0.2.0");
    expect(protocol.TOOL_NAMES).toEqual(expectedTools);
    expect(expectedTools).toEqual(Object.keys(protocol.ToolSchemas));
  });

  it("checks in strict Draft 2020-12 schemas for every tool input and output", async () => {
    const toolDirectory = `${schemasDirectory}/tools`;
    const files = await readdir(toolDirectory).catch(() => []);

    expect(files).toHaveLength(expectedTools.length * 2);
    for (const tool of expectedTools) {
      for (const direction of ["input", "output"]) {
        const source = await readFile(`${toolDirectory}/${tool}.${direction}.json`, "utf8");
        const schema = JSON.parse(source);
        const documentKey = `tools/${tool}.${direction}.json`;
        expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
        expect(schema.additionalProperties).toBe(false);
        expect(schema).toEqual(protocol.SCHEMA_DOCUMENTS[documentKey]);
        expect(source).toBe(`${JSON.stringify(protocol.SCHEMA_DOCUMENTS[documentKey], null, 2)}\n`);
      }
    }
  });

  it("checks in every generated schema document, including common schemas", async () => {
    for (const [relativePath, schema] of Object.entries(protocol.SCHEMA_DOCUMENTS)) {
      const source = await readFile(`${schemasDirectory}/${relativePath}`, "utf8");
      expect(source).toBe(`${JSON.stringify(schema, null, 2)}\n`);
    }
  });

  it("publishes the documented defaults as JSON Schema annotations", async () => {
    const create = JSON.parse(
      await readFile(`${schemasDirectory}/tools/sandbox_create.input.json`, "utf8"),
    );
    const execution = JSON.parse(
      await readFile(`${schemasDirectory}/tools/sandbox_exec.input.json`, "utf8"),
    );
    const fileList = JSON.parse(
      await readFile(`${schemasDirectory}/tools/sandbox_file_list.input.json`, "utf8"),
    );

    expect(create.properties.runtime.default).toBe("unkernel");
    expect(create.properties.image.default).toBe("bocal-unkernel-aarch64-v1");
    expect(create.properties.memory_mib.default).toBe(128);
    expect(execution.properties.cwd.default).toBe("/workspace");
    expect(execution.properties.timeout_ms.default).toBe(10_000);
    expect(fileList.properties.limit.default).toBe(20);
  });

  it("publishes GSP/0.2 as the sole strict runtime schema", async () => {
    const gsp = JSON.parse(await readFile(`${schemasDirectory}/gsp.json`, "utf8"));
    const gspFiles = (await readdir(schemasDirectory)).filter((file) => file.startsWith("gsp"));
    const versions = new Set<number>();
    const visit = (schema: unknown) => {
      if (schema === null || typeof schema !== "object") return;
      const record = schema as Record<string, unknown>;
      const properties = record.properties as Record<string, unknown> | undefined;
      const version = (properties?.v as Record<string, unknown> | undefined)?.const;
      if (typeof version === "number") versions.add(version);
      for (const value of Object.values(record)) visit(value);
    };
    visit(gsp);

    expect(gspFiles).toEqual(["gsp.json"]);
    expect(gsp).toEqual(protocol.SCHEMA_DOCUMENTS["gsp.json"]);
    expect([...versions]).toEqual([2]);
    expect(protocol.SUPPORTED_GSP_VERSIONS).toEqual(["GSP/0.2"]);
  });

  it("keeps valid and invalid JSON fixtures for contract conformance", async () => {
    const valid = await readdir(`${fixturesDirectory}/valid`).catch(() => []);
    const invalid = await readdir(`${fixturesDirectory}/invalid`).catch(() => []);

    expect(valid).toContain("tool-cases.json");
    expect(invalid).toContain("tool-cases.json");
  });

  it("accepts valid tool fixtures and rejects invalid fixtures", async () => {
    const validateInput = protocol.validateInput;
    const validateOutput = protocol.validateOutput;
    expect(typeof validateInput).toBe("function");
    expect(typeof validateOutput).toBe("function");
    if (typeof validateInput !== "function" || typeof validateOutput !== "function") return;

    const validCases = JSON.parse(
      await readFile(`${fixturesDirectory}/valid/tool-cases.json`, "utf8"),
    );
    const invalidCases = JSON.parse(
      await readFile(`${fixturesDirectory}/invalid/tool-cases.json`, "utf8"),
    );

    for (const fixture of validCases) {
      expect(validateInput(fixture.tool, fixture.input)).toEqual(fixture.input);
      expect(validateOutput(fixture.tool, fixture.output)).toEqual(fixture.output);
    }
    for (const fixture of invalidCases) {
      const validate = fixture.direction === "output" ? validateOutput : validateInput;
      expect(() => validate(fixture.tool, fixture.value)).toThrow();
    }
  });
});
