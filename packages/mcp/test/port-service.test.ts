import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPortService } from "../src/port-service.js";

const OWNER = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
const SB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const RELAY = "11111111-1111-4111-8111-111111111111";

function fakeManager() {
  const writes: Array<Uint8Array> = [];
  const runtime = {
    publishPort: async (_port: number) => ({ relay_id: RELAY }),
    writePort: async (_id: string, data: Uint8Array) => { writes.push(data); },
    closePort: (_id: string) => undefined,
  };
  const sandboxes = {
    acquireFileOperation: () => ({ runtime, release: () => undefined }),
    assertReady: () => undefined,
  };
  return { sandboxes: sandboxes as never, writes, runtime };
}

describe("port service", () => {
  it("publishes on loopback, lists and closes; refuses privileged guest ports and over-cap calls", async () => {
    const { sandboxes } = fakeManager();
    const service = createPortService({ sandboxes, maxPorts: 1, byteBudget: 1024, idleMs: 60_000 });
    await expect(service.publish(OWNER, SB, 80)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const published = await service.publish(OWNER, SB, 3000);
    expect(published.guest_port).toBe(3000);
    expect(published.host_port).toBeGreaterThan(0);
    expect(service.list(OWNER, SB).ports).toHaveLength(1);
    await expect(service.publish(OWNER, SB, 3001)).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(service.close(OWNER, SB, RELAY)).toEqual({ closed: true });
    expect(service.list(OWNER, SB).ports).toHaveLength(0);
    service.forget(SB);
  });
});