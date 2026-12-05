import { createServer, type Server, type Socket } from "node:net";
import { CoreError, type IdempotencyStore, type SandboxManager } from "@bocal/core";

export interface PortServiceOptions {
  sandboxes: SandboxManager;
  idempotencyStore?: IdempotencyStore;
  maxPorts: number;
  byteBudget: number;
  idleMs: number;
}

interface PublishedPort {
  relayId: string;
  guestPort: number;
  hostPort: number;
  server: Server;
  sockets: Set<Socket>;
  pending: Buffer[];
  bytes: number;
  idle: NodeJS.Timeout;
  ports: Map<string, PublishedPort>;
  closeGuestRelay: () => void;
}

export interface PortService {
  publish(
    ownerId: string,
    sandboxId: string,
    guestPort: number,
    requestId?: string,
  ): Promise<{ relay_id: string; guest_port: number; host_port: number }>;
  list(
    ownerId: string,
    sandboxId: string,
  ): { ports: Array<{ relay_id: string; guest_port: number; host_port: number; bytes: number }> };
  close(
    ownerId: string,
    sandboxId: string,
    relayId: string,
    requestId?: string,
  ): Promise<{ closed: boolean }>;
  forget(sandboxId: string): void;
}

export function createPortService(options: PortServiceOptions): PortService {
  const bySandbox = new Map<string, Map<string, PublishedPort>>();
  const reserved = new Map<string, number>();

  function tearDown(record: PublishedPort): void {
    clearTimeout(record.idle);
    // server.close() stops accepts but leaves established sockets alive.
    for (const socket of record.sockets) socket.destroy();
    record.sockets.clear();
    record.pending.length = 0;
    record.server.close();
    record.closeGuestRelay();
  }

  function unpublish(record: PublishedPort): void {
    if (!record.ports.delete(record.relayId)) return; // already unpublished
    tearDown(record);
  }

  function touch(record: PublishedPort): void {
    clearTimeout(record.idle);
    record.idle = setTimeout(() => unpublish(record), options.idleMs);
    record.idle.unref?.();
  }

  function account(record: PublishedPort, size: number): void {
    record.bytes += size;
    touch(record);
    if (record.bytes > options.byteBudget) unpublish(record);
  }

  async function publishUncached(ownerId: string, sandboxId: string, guestPort: number) {
    if (!Number.isInteger(guestPort) || guestPort < 1024 || guestPort > 65_535) {
      throw new CoreError("INVALID_ARGUMENT", "The guest port must be between 1024 and 65535.");
    }
    const runtime = options.sandboxes.runtimeFor(ownerId, sandboxId);
    const publishPort = runtime.publishPort?.bind(runtime);
    const writePort = runtime.writePort?.bind(runtime);
    const closePort = runtime.closePort?.bind(runtime);
    if (publishPort === undefined || writePort === undefined || closePort === undefined) {
      throw new CoreError(
        "UNSUPPORTED_CAPABILITY",
        "The runtime does not support port publishing.",
      );
    }

    // Reserve synchronously: concurrent publishes cannot both take the last slot.
    const count = (bySandbox.get(sandboxId)?.size ?? 0) + (reserved.get(sandboxId) ?? 0);
    if (count >= options.maxPorts) {
      throw new CoreError("QUOTA_EXCEEDED", "The sandbox port budget is exhausted.");
    }
    reserved.set(sandboxId, (reserved.get(sandboxId) ?? 0) + 1);

    let ports = bySandbox.get(sandboxId);
    if (ports === undefined) {
      ports = new Map();
      bySandbox.set(sandboxId, ports);
    }
    let record: PublishedPort | undefined;
    try {
      const relay = await publishPort(guestPort, (_seq, data_b64) => {
        if (record === undefined || !record.ports.has(record.relayId)) return;
        const payload = Buffer.from(data_b64, "base64");
        account(record, payload.byteLength);
        if (record.sockets.size === 0) record.pending.push(payload);
        else for (const socket of record.sockets) socket.write(payload);
        void _seq;
      });
      const relayId = relay.relay_id;

      const server = createServer((socket) => {
        if (record === undefined || !record.ports.has(relayId)) {
          socket.destroy();
          return;
        }
        record.sockets.add(socket);
        for (const chunk of record.pending) socket.write(chunk);
        record.pending.length = 0;
        touch(record);
        socket.on("data", (chunk: Buffer) => {
          if (record === undefined || !record.ports.has(relayId)) return;
          account(record, chunk.byteLength);
          void writePort(relayId, new Uint8Array(chunk)).catch(() => socket.destroy());
        });
        socket.on("close", () => record?.sockets.delete(socket));
      });
      record = {
        relayId,
        guestPort,
        hostPort: 0,
        server,
        sockets: new Set(),
        pending: [],
        bytes: 0,
        idle: setTimeout(() => undefined, options.idleMs),
        ports,
        closeGuestRelay: () => {
          void closePort(relayId);
        },
      };
      ports.set(relayId, record);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      server.removeAllListeners("error");
      record.hostPort = (server.address() as { port: number }).port;
      touch(record);
      return { relay_id: relayId, guest_port: guestPort, host_port: record.hostPort };
    } catch (error) {
      if (record !== undefined) unpublish(record);
      throw error;
    } finally {
      reserved.set(sandboxId, Math.max(0, (reserved.get(sandboxId) ?? 1) - 1));
    }
  }

  function closeUncached(ownerId: string, sandboxId: string, relayId: string) {
    options.sandboxes.assertReady(ownerId, sandboxId);
    const record = bySandbox.get(sandboxId)?.get(relayId);
    if (record === undefined) throw new CoreError("NOT_FOUND", "The port relay is not open.");
    unpublish(record);
    if (bySandbox.get(sandboxId)?.size === 0) bySandbox.delete(sandboxId);
    return { closed: true };
  }

  return {
    async publish(ownerId, sandboxId, guestPort, requestId) {
      if (requestId === undefined) return await publishUncached(ownerId, sandboxId, guestPort);
      if (!options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      return await options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_port_publish", request_id: requestId },
        { sandbox_id: sandboxId, guest_port: guestPort },
        () => publishUncached(ownerId, sandboxId, guestPort),
      );
    },
    list(ownerId, sandboxId) {
      options.sandboxes.assertReady(ownerId, sandboxId);
      return {
        ports: [...(bySandbox.get(sandboxId)?.values() ?? [])].map((record) => ({
          relay_id: record.relayId,
          guest_port: record.guestPort,
          host_port: record.hostPort,
          bytes: record.bytes,
        })),
      };
    },
    async close(ownerId, sandboxId, relayId, requestId) {
      if (requestId === undefined) return closeUncached(ownerId, sandboxId, relayId);
      if (!options.idempotencyStore) {
        throw new CoreError("INTERNAL", "Idempotency store is required for request_id.");
      }
      return await options.idempotencyStore.run(
        { principal: ownerId, tool: "sandbox_port_close", request_id: requestId },
        { sandbox_id: sandboxId, relay_id: relayId },
        () => closeUncached(ownerId, sandboxId, relayId),
      );
    },
    forget(sandboxId) {
      const ports = bySandbox.get(sandboxId);
      if (ports === undefined) return;
      for (const record of [...ports.values()]) unpublish(record);
      bySandbox.delete(sandboxId);
    },
  };
}
