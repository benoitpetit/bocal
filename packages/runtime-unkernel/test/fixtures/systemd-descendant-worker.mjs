import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

function response(request, payload) {
  return {
    v: 1,
    type: "response",
    request_id: request.request_id,
    generation: request.generation,
    op: request.op,
    ok: true,
    payload,
  };
}

function send(message, callback) {
  if (process.connected) process.send(message, callback);
}

process.on("message", (request) => {
  if (request?.type !== "request") return;

  if (request.op === "boot") {
    const child = spawn("/usr/bin/sleep", ["30"], {
      detached: true,
      stdio: "ignore",
    });
    child.once("spawn", () => {
      child.unref();
      writeSync(2, `SYSTEMD_DESCENDANT_PID:${child.pid}\n`);
      send(
        response(request, {
          guest_daemon_ready: true,
          guest_info: {
            guest_protocol: "GSP/0.2",
            arch: "aarch64",
            image_id: "fixture-image",
            image_digest: "a".repeat(64),
            capabilities: ["shell.exec"],
          },
        }),
      );
    });
    child.once("error", (error) => {
      writeSync(2, `SYSTEMD_DESCENDANT_ERROR:${error.code ?? "unknown"}\n`);
      process.exitCode = 1;
    });
    return;
  }

  if (request.op === "destroy") {
    send(response(request, {}), () => {
      process.disconnect();
      process.exitCode = 0;
    });
  }
});
