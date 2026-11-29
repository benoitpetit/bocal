import { describe, expect, it } from "vitest";
import { MockRuntimeAdapter } from "../src/index.js";

describe("deterministic test runtime", () => {
  it("exposes a stable descriptor and a controllable runtime instance", async () => {
    const adapter = new MockRuntimeAdapter();
    const descriptor = adapter.describe();
    const instance = await adapter.create(
      {
        sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        runtime: descriptor.id,
        image: descriptor.images[0],
        memory_mib: 128,
        ttl_ms: 900_000,
        limits: descriptor.limits,
        generation: 1,
      },
      new AbortController().signal,
    );

    expect(descriptor.kind).toBe("mock");
    expect(await instance.health()).toMatchObject({ status: "healthy" });
    expect(await instance.destroy()).toBe("runtime_stopped");
  });

  it("provides a bounded mock terminal that echoes input and closes cleanly", async () => {
    const adapter = new MockRuntimeAdapter();
    const instance = await adapter.create(
      {
        sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        runtime: adapter.describe().id,
        image: adapter.describe().images[0],
        memory_mib: 128,
        ttl_ms: 900_000,
        limits: adapter.describe().limits,
        generation: 1,
      },
      new AbortController().signal,
    );
    const terminal = await instance.openTerminal({ shell: "bash" }, new AbortController().signal);
    expect(terminal.id).toContain("bash");
    await terminal.write(Uint8Array.from([1, 2, 3]));
    expect(Array.from((await terminal.read()).data)).toEqual([1, 2, 3]);
    await terminal.resize(120, 40);
    await terminal.close();
    await expect(terminal.ended).resolves.toMatchObject({ type: "closed" });
  });
});
