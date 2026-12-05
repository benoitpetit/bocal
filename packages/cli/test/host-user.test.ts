import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isRootHostUser } from "../src/host-user.js";
import { runCli } from "../src/index.js";

describe("host process privilege", () => {
  it("identifies the root UID so the CLI can refuse to run privileged", () => {
    expect(isRootHostUser(0)).toBe(true);
    expect(isRootHostUser(1000)).toBe(false);
    expect(isRootHostUser(undefined)).toBe(false);
  });

  it("refuses a CLI command before parsing or opening the sandbox as root", async () => {
    const effectiveUid = vi.spyOn(process, "geteuid").mockReturnValue(0);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(runCli(["doctor"])).resolves.toBe(1);
      expect(stderrWrite).toHaveBeenCalledWith(
        "bocal: Refusing to run as root. [PERMISSION_DENIED]\n",
      );
      await expect(runCli(["doctor", "--json"])).resolves.toBe(1);
      expect(stderrWrite).toHaveBeenCalledWith(
        `${JSON.stringify({
          event: "cli.error",
          command: "doctor",
          code: "PERMISSION_DENIED",
          detail: "Refusing to run as root.",
        })}\n`,
      );
    } finally {
      effectiveUid.mockRestore();
      stderrWrite.mockRestore();
    }
  });

  it("adds a contextual help hint to invalid command errors", async () => {
    const effectiveUid = vi.spyOn(process, "geteuid").mockReturnValue(1000);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(runCli(["sandbox", "repo", "invalid"])).resolves.toBe(1);
      expect(stderrWrite).toHaveBeenCalledWith(
        expect.stringContaining("Run `bocal sandbox repo --help` for usage."),
      );
    } finally {
      effectiveUid.mockRestore();
      stderrWrite.mockRestore();
    }
  });

  it("shows command help even when the selected config file is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-help-"));
    const effectiveUid = vi.spyOn(process, "geteuid").mockReturnValue(1000);
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(
        runCli(["--config", join(directory, "missing.json"), "sandbox", "--help"]),
      ).resolves.toBe(0);
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("Usage: bocal sandbox"));
      expect(stderrWrite).not.toHaveBeenCalled();
    } finally {
      effectiveUid.mockRestore();
      stdoutWrite.mockRestore();
      stderrWrite.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
