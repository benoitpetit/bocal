import { createServer, type Server, type Socket } from "node:net";
import { CoreError, type SandboxManager } from "@bocal/core";

export interface PortServiceOptions {
  sandboxes: SandboxManager;
  maxPorts: number;
  byteBudget: number;
  idleMs: number;
}

interface PublishedPort {
  relayId: string;
  guestPort: number;
  hostPort: number;
  server: Server;
  bytes: number;
  idle: NodeJS.Timeout;
  onData: (seq: number, data_b64: string) => void;
}

export interface PortService {
  publish(ownerId: string, sandboxId: string, guestPort: number): Promise<{ relay_id: string; guest_port: number; host_port: number }>;
  list(ownerId: string, sandboxId: string): { ports: Array<{ relay_id: string; guest_port: number; host_port: number; bytes: number }> };
  close(ownerId: string, sandboxId: string, relayId: string): { closed: boolean };
  forget(sandboxId: string): void;
}

export function createPortService(options: PortServiceOptions): PortService {
  const bySandbox = new Map<string, Map<string, PublishedPort>>();

  function tearDown(record: PublishedPort): void {
    clearTimeout(record.idle);
    record.server.close();
  }

  function touch(record: PublishedPort, close: () => void): void {
    clearTimeout(record.idle);
    record.idle = setTimeout(close, options.idleMs);
    record.idle.unref?.();
  }

  return {
    async publish(ownerId, sandboxId, guestPort) {
      if (!Number.isInteger(guestPort) || guestPort < 1024 || guestPort > 65_535) {
        throw new CoreError("INVALID_ARGUMENT", "The guest port must be between 1024 and 65535.");
      }
      const lease = options.sandboxes.acquireFileOperation(ownerId, sandboxId, false);
      const runtime = lease.runtime;
      const publishPort = runtime.publishPort?.bind(runtime);
      const writePort = runtime.writePort?.bind(runtime);
      const closePort = runtime.closePort?.bind(runtime);
      lease.release();
      if (publishPort === undefined || writePort === undefined || closePort === undefined) {
        throw new CoreError("UNSUPPORTED_CAPABILITY", "The runtime does not support port publishing.");
      }
      let ports = bySandbox.get(sandboxId);
      if (ports === undefined) {
        ports = new Map();
        bySandbox.set(sandboxId, ports);
      }
      if (ports.size >= options.maxPorts) {
        throw new CoreError("QUOTA_EXCEEDED", "The sandbox port budget is exhausted.");
      }

      const relay = await publishPort(guestPort, (_seq, data_b64) => {
        ports?.get(relayId)?.onData(_seq, data_b64);
      });
      const relayId = relay.relay_id;
      const sockets = new Set<Socket>();
      let closeRelay = (): void => undefined;

      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("data", (chunk: Buffer) => {
          const record = ports?.get(relayId);
          if (record === undefined) {
            socket.destroy();
            return;
          }
          record.bytes += chunk.byteLength;
          touch(record, closeRelay);
          if (record.bytes > options.byteBudget) {
            closeRelay();
            socket.destroy();
            return;
          }
          void writePort(relayId, new Uint8Array(chunk)).catch(() => socket.destroy());
        });
        socket.on("close", () => sockets.delete(socket));
      });
      const record: PublishedPort = {
        relayId,
        guestPort,
        hostPort: 0,
        server,
        bytes: 0,
        idle: setTimeout(() => undefined, options.idleMs),
        onData: (_seq, data_b64) => {
          const payload = Buffer.from(data_b64, "base64");
          for (const socket of sockets) socket.write(payload);
        },
      };
      closeRelay = () => {
        tearDown(record);
        ports?.delete(relayId);
        closePort(relayId);
      };
      ports.set(relayId, record);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      record.hostPort = (server.address() as { port: number }).port;
      touch(record, closeRelay);
      return { relay_id: relayId, guest_port: guestPort, host_port: record.hostPort };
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
    close(ownerId, sandboxId, relayId) {
      options.sandboxes.assertReady(ownerId, sandboxId);
      const record = bySandbox.get(sandboxId)?.get(relayId);
      if (record === undefined) throw new CoreError("NOT_FOUND", "The port relay is not open.");
      tearDown(record);
      bySandbox.get(sandboxId)?.delete(relayId);
      return { closed: true };
    },
    forget(sandboxId) {
      const ports = bySandbox.get(sandboxId);
      if (ports === undefined) return;
      for (const record of ports.values()) tearDown(record);
      bySandbox.delete(sandboxId);
    },
  };
}