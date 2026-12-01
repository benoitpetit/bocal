import { BOCAL_IMAGE_ID } from "@bocal/protocol";
import { describe, expect, it, vi } from "vitest";
import { compareVersions, createUpdateCommand, defaultUpdateDependencies } from "../src/update.js";

function harness(overrides: Record<string, unknown> = {}) {
  const exec = vi.fn(async (command: string) => {
    void command;
    return { stdout: "" };
  });
  const confirm = vi.fn(async () => true);
  const command = createUpdateCommand({
    fetchJson: async () => ({ version: "9.9.9" }),
    exec,
    confirm,
    isGlobalInstall: () => true,
    ...overrides,
  });
  return { command, exec, confirm };
}

describe("version comparison", () => {
  it("orders prereleases before their final release and ignores build metadata", () => {
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBeLessThan(0);
    expect(compareVersions("1.0.0+build.2", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.4", "0.1.5")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "0.9.9")).toBeGreaterThan(0);
  });
});

describe("global install detection", () => {
  it("recognizes a global npm layout even through a shell shim", () => {
    expect(
      defaultUpdateDependencies("/usr/lib/node_modules/bocal/dist/update.js").isGlobalInstall(),
    ).toBe(true);
    expect(
      defaultUpdateDependencies(
        "/home/user/workspace/bocal/packages/cli/dist/update.js",
      ).isGlobalInstall(),
    ).toBe(false);
  });
});

describe("bocal update", () => {
  it("reports an available version in --check mode without mutating", async () => {
    const { command, exec } = harness();
    expect(await command({ check: true, yes: true })).toMatchObject({
      current: expect.any(String),
      latest: "9.9.9",
      update_available: true,
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it("refuses a local checkout installation with an explicit hint", async () => {
    const { command, exec } = harness({ isGlobalInstall: () => false });
    await expect(command({ yes: true })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: /pnpm setup:local/,
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it("updates npm, then the pinned image, then runs doctor", async () => {
    const { command, exec } = harness();
    await command({ yes: true });
    expect(exec.mock.calls.map(([value]) => value)).toEqual([
      "npm install --global bocal@9.9.9",
      `bocal image fetch ${BOCAL_IMAGE_ID}`,
      "bocal doctor",
    ]);
  });

  it("requires confirmation when no TTY is available", async () => {
    const { command, exec } = harness({ confirm: async () => false });
    await expect(command({})).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("rejects a non-semver version from the registry before executing anything", async () => {
    const { command, exec } = harness({ fetchJson: async () => ({ version: "1.0.0; rm -rf /" }) });
    await expect(command({ yes: true })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("does nothing when already up to date", async () => {
    const { command, exec } = harness({ fetchJson: async () => ({ version: "0.1.6" }) });
    expect(await command({ yes: true })).toMatchObject({ update_available: false });
    expect(exec).not.toHaveBeenCalled();
  });
});
