import { createConnection } from "node:net";
import { IdempotencyStore, SystemClock } from "@bocal/core";
import { describe, expect, it } from "vitest";
import { createPortService } from "../src/port-service.js";

const OWNER = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
const SB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const RELAY = "11111111-1111-4111-8111-111111111111";
const REQUEST = "22222222-2222-4222-8222-222222222222";

function fakeManager(
  options: { failPublish?: boolean; gate?: Promise<void>; relayIds?: string[] } = {},
) {
  const writes: Array<Uint8Array> = [];
  const closed: string[] = [];
  const published: number[] = [];
  let emitted: ((seq: number, data_b64: string) => void) | undefined;
  let next = 0;
  const runtime = {
    publishPort: async (port: number, onData: (seq: number, data_b64: string) => void) => {
      published.push(port);
      emitted = onData;
      if (options.gate !== undefined) await options.gate;
      if (options.failPublish === true) throw new Error("guest refused");
      const relayId = options.relayIds?.[next++] ?? RELAY;
      return { relay_id: relayId };
    },
    writePort: async (_id: string, data: Uint8Array) => {
      writes.push(data);
    },
    closePort: async (id: string) => {
      closed.push(id);
    },
  };
  const sandboxes = {
    runtimeFor: () => runtime,
    assertReady: () => undefined,
  };
  return {
    sandboxes: sandboxes as never,
    writes,
    closed,
    published,
    emit: (seq: number, b64: string) => emitted?.(seq, b64),
  };
}

function makeIdempotencyStore() {
  return new IdempotencyStore({ clock: new SystemClock(), maxEntries: 64 });
}

async function connect(port: number) {
  const socket = createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) =>
    socket.once("connect", resolve).once("error", reject),
  );
  return socket;
}

function closesWithin(socket: ReturnType<typeof createConnection>, ms = 300) {
  return Promise.race([
    new Promise<void>((resolve) => socket.once("close", () => resolve())),
    new Promise<void>((_resolve, reject) =>
      setTimeout(() => reject(new Error("socket survived")), ms),
    ),
  ]);
}

describe("port service", () => {
  it("publishes on loopback, lists and closes; refuses privileged guest ports and over-cap calls", async () => {
    const { sandboxes, closed } = fakeManager();
    const service = createPortService({ sandboxes, maxPorts: 1, byteBudget: 1024, idleMs: 60_000 });
    await expect(service.publish(OWNER, SB, 80)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    const published = await service.publish(OWNER, SB, 3000);
    expect(published.guest_port).toBe(3000);
    expect(published.host_port).toBeGreaterThan(0);
    expect(service.list(OWNER, SB).ports).toHaveLength(1);
    await expect(service.publish(OWNER, SB, 3001)).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    expect(await service.close(OWNER, SB, RELAY)).toEqual({ closed: true });
    expect(closed).toEqual([RELAY]);
    expect(service.list(OWNER, SB).ports).toHaveLength(0);
    service.forget(SB);
  });

  it("destroys established host sockets on close and on forget", async () => {
    for (const mode of ["close", "forget"] as const) {
      const { sandboxes, closed } = fakeManager({ relayIds: [RELAY] });
      const service = createPortService({
        sandboxes,
        maxPorts: 2,
        byteBudget: 1024,
        idleMs: 60_000,
      });
      const published = await service.publish(OWNER, SB, 3000);
      const socket = await connect(published.host_port);
      const closedSocket = closesWithin(socket);
      if (mode === "close")
        expect(await service.close(OWNER, SB, published.relay_id)).toEqual({ closed: true });
      else service.forget(SB);
      await closedSocket;
      expect(closed).toEqual([RELAY]);
      expect(service.list(OWNER, SB).ports).toHaveLength(0);
    }
  });

  it("enforces the byte budget in both directions and expires idle relays", async () => {
    const { sandboxes, closed, emit } = fakeManager();
    const service = createPortService({ sandboxes, maxPorts: 2, byteBudget: 16, idleMs: 60_000 });
    const published = await service.publish(OWNER, SB, 3000);
    const socket = await connect(published.host_port);
    const gone = closesWithin(socket);
    emit(0, Buffer.alloc(64, 7).toString("base64")); // guest -> host flood
    await gone;
    expect(closed).toEqual([RELAY]);
    expect(service.list(OWNER, SB).ports).toHaveLength(0);

    const idle = fakeManager();
    const short = createPortService({
      sandboxes: idle.sandboxes,
      maxPorts: 2,
      byteBudget: 1024,
      idleMs: 30,
    });
    const second = await short.publish(OWNER, SB, 3000);
    const idleSocket = await connect(second.host_port);
    await closesWithin(idleSocket);
    expect(idle.closed).toEqual([RELAY]);
    expect(short.list(OWNER, SB).ports).toHaveLength(0);
  });

  it("replays early guest bytes to the first host client", async () => {
    const { sandboxes, emit } = fakeManager();
    const service = createPortService({ sandboxes, maxPorts: 1, byteBudget: 1024, idleMs: 60_000 });
    const published = await service.publish(OWNER, SB, 3000);
    emit(0, Buffer.from("HTTP/1.1 200 OK\r\n\r\nbanner").toString("base64"));
    const socket = await connect(published.host_port);
    const received = await Promise.race([
      new Promise<string>((resolve) =>
        socket.once("data", (chunk: Buffer) => resolve(chunk.toString())),
      ),
      new Promise<string>((_resolve, reject) =>
        setTimeout(() => reject(new Error("early bytes lost")), 300),
      ),
    ]);
    expect(received).toContain("banner");
    socket.destroy();
    service.forget(SB);
  });

  it("leaves no quota slot or relay behind when publish fails", async () => {
    const { sandboxes } = fakeManager({ failPublish: true });
    const service = createPortService({ sandboxes, maxPorts: 1, byteBudget: 1024, idleMs: 60_000 });
    await expect(service.publish(OWNER, SB, 3000)).rejects.toThrow("guest refused");
    expect(service.list(OWNER, SB).ports).toHaveLength(0);
    const good = fakeManager();
    const retryService = createPortService({
      sandboxes: good.sandboxes,
      maxPorts: 1,
      byteBudget: 1024,
      idleMs: 60_000,
    });
    await expect(retryService.publish(OWNER, SB, 3000)).resolves.toMatchObject({
      host_port: expect.any(Number),
    });
  });

  it("does not exceed maxPorts under concurrent publishes", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { sandboxes } = fakeManager({
      gate,
      relayIds: [RELAY, "22222222-2222-4222-8222-222222222222"],
    });
    const service = createPortService({ sandboxes, maxPorts: 1, byteBudget: 1024, idleMs: 60_000 });
    const first = service.publish(OWNER, SB, 3000);
    const second = service.publish(OWNER, SB, 3001);
    release();
    const results = await Promise.allSettled([first, second]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(service.list(OWNER, SB).ports).toHaveLength(1);
    service.forget(SB);
  });

  it("replays publish requests with the same request_id without opening another relay", async () => {
    const manager = fakeManager({
      relayIds: [RELAY, "33333333-3333-4333-8333-333333333333"],
    });
    const service = createPortService({
      sandboxes: manager.sandboxes,
      maxPorts: 2,
      byteBudget: 1024,
      idleMs: 60_000,
      idempotencyStore: makeIdempotencyStore(),
    });

    const first = await service.publish(OWNER, SB, 3000, REQUEST);
    const replay = await service.publish(OWNER, SB, 3000, REQUEST);

    expect(replay).toEqual(first);
    expect(manager.published).toEqual([3000]);
    service.forget(SB);
  });

  it("rejects a publish request_id reused with a different guest port", async () => {
    const manager = fakeManager();
    const service = createPortService({
      sandboxes: manager.sandboxes,
      maxPorts: 2,
      byteBudget: 1024,
      idleMs: 60_000,
      idempotencyStore: makeIdempotencyStore(),
    });

    await service.publish(OWNER, SB, 3000, REQUEST);
    await expect(service.publish(OWNER, SB, 3001, REQUEST)).rejects.toMatchObject({
      code: "CONFLICT",
    });

    expect(manager.published).toEqual([3000]);
    service.forget(SB);
  });

  it("replays port close and rejects the same request_id with a different relay", async () => {
    const manager = fakeManager();
    const service = createPortService({
      sandboxes: manager.sandboxes,
      maxPorts: 2,
      byteBudget: 1024,
      idleMs: 60_000,
      idempotencyStore: makeIdempotencyStore(),
    });
    await service.publish(OWNER, SB, 3000);

    const first = await service.close(OWNER, SB, RELAY, REQUEST);
    const replay = await service.close(OWNER, SB, RELAY, REQUEST);

    expect(first).toEqual({ closed: true });
    expect(replay).toEqual(first);
    expect(manager.closed).toEqual([RELAY]);
    await expect(
      service.close(OWNER, SB, "33333333-3333-4333-8333-333333333333", REQUEST),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(manager.closed).toEqual([RELAY]);
  });
});
