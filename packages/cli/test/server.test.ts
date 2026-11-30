import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultOperatorConfig } from "../src/config.js";
import { createOperatorServices } from "../src/server.js";

const scratchDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    scratchDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("operator services", () => {
  it("passes the host isolation report through to MCP capabilities", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-server-"));
    scratchDirectories.push(directory);
    const hostIsolation = {
      mode: "required" as const,
      status: "active" as const,
      detail: "Hardened systemd worker scope is active.",
    };

    const services = createOperatorServices({
      config: defaultOperatorConfig(),
      dataDirectory: directory,
      hostIsolation,
    });
    try {
      expect(services.capabilities().host_isolation).toEqual(hostIsolation);
    } finally {
      await services.shutdown();
    }
  });
});
