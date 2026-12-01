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
});
