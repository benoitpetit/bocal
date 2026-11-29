import { describe, expect, it } from "vitest";
import { SandboxManager } from "../src/index.js";
import { flushPromises, ManualClock, makeRuntimeAdapter } from "./helpers.js";
import { makeReadySandbox } from "./service-fixtures.js";
import { makePolicy } from "./test-utils.js";

describe("sandbox ownership", () => {
  it("hides a foreign sandbox ID as NOT_FOUND for status, destroy, and list", async () => {
    const runtime = makeRuntimeAdapter();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy: makePolicy(),
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const created = await manager.create("owner-a", {});
    runtime.readyGate.resolve({
      guest_protocol: "GSP/0.2",
      arch: "aarch64",
      image_id: "bocal-unkernel-aarch64-v1",
      image_digest: "a".repeat(64),
      capabilities: [
        "shell.exec",
        "shell.cancel",
        "fs.read",
        "fs.write",
        "fs.list",
        "network.none",
      ],
    });
    await flushPromises();

    await expect(manager.status("owner-b", created.sandbox_id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(manager.destroy("owner-b", created.sandbox_id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await manager.list("owner-b")).toEqual([]);
  });

  it("refuses a terminal for a sandbox owned by another principal", async () => {
    const { runtime, manager, sandbox } = await makeReadySandbox();
    await expect(
      manager.openTerminal(
        "owner-b",
        sandbox.sandbox_id,
        { shell: "bash" },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(runtime.terminals).toHaveLength(0);
  });

  it("advertises only capabilities shared by runtime, guest handshake, and policy", async () => {
    const runtime = makeRuntimeAdapter({
      capabilities: ["shell.exec", "fs.read", "network.allowlist", "snapshot"],
    });
    const policy = makePolicy();
    const manager = new SandboxManager({
      adapter: runtime.adapter,
      policy,
      clock: new ManualClock(),
      idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    });
    const created = await manager.create("owner-a", {});
    runtime.readyGate.resolve({
      guest_protocol: "GSP/0.2",
      arch: "aarch64",
      image_id: "bocal-unkernel-aarch64-v1",
      image_digest: "a".repeat(64),
      capabilities: ["shell.exec", "fs.read", "network.allowlist", "snapshot"],
    });
    await flushPromises();

    expect((await manager.status("owner-a", created.sandbox_id)).sandbox.capabilities).toEqual([
      "shell.exec",
      "fs.read",
    ]);
  });
});
