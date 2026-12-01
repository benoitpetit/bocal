import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

const fixture = new URL("./fixtures/shutdown-failure-server.mjs", import.meta.url).pathname;

describe("stdio server shutdown", () => {
  it("exits with code 1 within a second when shutdown fails", async () => {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [fixture], { stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("serveBocalStdio stayed alive after a failed shutdown."));
      }, 1_000);
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
      child.stdin.end();
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("mcp.shutdown_failed");
  });
});
