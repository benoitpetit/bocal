import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSecurityContext, readSecurityContext } from "../src/security-profile.js";

const scratchFiles: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(scratchFiles.splice(0).map((path) => rm(path, { force: true })));
});

describe("mandatory access control detection", () => {
  it("recognizes confined AppArmor profiles", () => {
    expect(parseSecurityContext("bocal-worker (enforce)")).toMatchObject({
      kind: "apparmor",
      confined: true,
    });
    expect(parseSecurityContext("unconfined")).toMatchObject({
      kind: "apparmor",
      confined: false,
    });
  });

  it("recognizes SELinux contexts without treating unconfined as confined", () => {
    expect(parseSecurityContext("system_u:system_r:bocal_worker_t:s0")).toMatchObject({
      kind: "selinux",
      confined: true,
    });
    expect(parseSecurityContext("unconfined_u:unconfined_r:unconfined_t:s0")).toMatchObject({
      kind: "selinux",
      confined: false,
    });
  });

  it("reads and bounds the kernel attribute file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-mac-"));
    const path = join(directory, "current");
    await writeFile(path, "bocal-worker (enforce)\n", { mode: 0o600 });
    scratchFiles.push(path);
    await expect(readSecurityContext(path)).resolves.toMatchObject({
      kind: "apparmor",
      confined: true,
    });
  });
});
