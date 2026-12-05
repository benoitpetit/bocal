import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { serveBocalHttp, validateHttpOrigin, validateHttpToken } from "../src/http.js";
import { isPrivateAddress } from "../src/network-service.js";

const HTTP_TOKEN = "bocal-http-test-token-123456";

async function unusedLoopbackPort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function waitForHttpServer(port: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (response.status === 200) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error("HTTP server did not become ready.");
}

describe("local HTTP transport guards", () => {
  it("requires a bearer token that matches the configured token", () => {
    expect(validateHttpToken("Bearer secret", "secret")).toBe(true);
    expect(validateHttpToken("Bearer wrong", "secret")).toBe(false);
    expect(validateHttpToken(undefined, "secret")).toBe(false);
  });

  it("accepts only loopback hosts and configured origins", () => {
    expect(validateHttpOrigin("http://127.0.0.1:3000", 3000, [])).toBe(true);
    expect(validateHttpOrigin("https://evil.example", 3000, ["https://evil.example"])).toBe(false);
    expect(validateHttpOrigin("http://localhost:3000", 3000, [])).toBe(true);
    expect(validateHttpOrigin(undefined, 3000, [])).toBe(true);
  });

  it("accepts MCP HTTP requests when the caller omits Accept", async () => {
    const port = await unusedLoopbackPort();
    const running = serveBocalHttp({
      backend: { callTool: async () => ({}) },
      port,
      token: HTTP_TOKEN,
    });
    try {
      await waitForHttpServer(port);
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${HTTP_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "http-test", version: "1" },
          },
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"protocolVersion":"2025-03-26"');
    } finally {
      process.emit("BOCAL_HTTP_STOP");
      await running;
    }
  });

  it("rejects a non-loopback Host header", () => {
    expect(validateHttpOrigin("http://example.com", 3000, ["http://example.com"])).toBe(false);
  });

  it("blocks the full set of private, link-local and multicast ranges", () => {
    for (const address of ["192.0.0.1", "224.0.0.1", "240.0.0.1", "fe80::1", "198.18.0.1"]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
  });

  it("rejects bearer tokens of a different length or value", () => {
    expect(validateHttpToken("Bearer secret-longer", "secret")).toBe(false);
    expect(validateHttpToken("Bearer ", "secret")).toBe(false);
  });

  it("accepts a bounded file transfer body at the protocol file limit", async () => {
    const port = await unusedLoopbackPort();
    const running = serveBocalHttp({
      backend: { callTool: async () => ({}) },
      port,
      token: HTTP_TOKEN,
    });
    try {
      await waitForHttpServer(port);
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "sandbox_file_write",
          arguments: {
            sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
            path: "/workspace/large.bin",
            data_b64: Buffer.alloc(4_194_304).toString("base64"),
          },
        },
      });
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${HTTP_TOKEN}`,
          "content-type": "application/json",
        },
        body,
      });
      expect(response.status).not.toBe(413);
    } finally {
      process.emit("BOCAL_HTTP_STOP");
      await running;
    }
  });

  it("shuts down owned services when the HTTP bind fails", async () => {
    const occupied = createTcpServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(0, "127.0.0.1", resolve);
    });
    const port = (occupied.address() as AddressInfo).port;
    const shutdown = vi.fn(async () => undefined);
    try {
      await expect(
        serveBocalHttp({
          backend: { callTool: async () => ({}) },
          port,
          token: HTTP_TOKEN,
          shutdown,
        }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(shutdown).toHaveBeenCalledOnce();
    } finally {
      await new Promise<void>((resolve, reject) =>
        occupied.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("propagates an HTTP shutdown failure to its caller", async () => {
    const port = await unusedLoopbackPort();
    const shutdown = vi.fn(async () => {
      throw new Error("Expected HTTP shutdown failure.");
    });
    const running = serveBocalHttp({
      backend: { callTool: async () => ({}) },
      port,
      token: HTTP_TOKEN,
      shutdown,
    });
    try {
      await waitForHttpServer(port);
      process.emit("BOCAL_HTTP_STOP");
      await expect(running).rejects.toThrow("Expected HTTP shutdown failure.");
      expect(shutdown).toHaveBeenCalledOnce();
    } finally {
      process.emit("BOCAL_HTTP_STOP");
    }
  });
});
