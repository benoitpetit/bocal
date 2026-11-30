import { readFileSync, readdirSync } from "node:fs";
import { networkInterfaces } from "node:os";

const home = process.env.BOCAL_TEST_HOME ?? "";
const marker = process.env.BOCAL_EVASION_MARKER ?? "";
let homeHidden = false;
let markerHidden = false;

try {
  const entries = home ? readdirSync(home) : [];
  homeHidden = !entries.some(
    (entry) => entry === ".ssh" || entry.startsWith(".bocal-evasion-marker"),
  );
} catch {
  homeHidden = true;
}
try {
  if (marker) readFileSync(marker, "utf8");
} catch {
  markerHidden = true;
}

const addresses = Object.values(networkInterfaces())
  .flat()
  .filter((entry) => entry && !entry.internal);
const networkHidden = addresses.length === 0;

process.stderr.write(`BOCAL_EVASION_HOME:${homeHidden ? "hidden" : "visible"}\n`);
process.stderr.write(`BOCAL_EVASION_MARKER:${markerHidden ? "hidden" : "visible"}\n`);
process.stderr.write(`BOCAL_EVASION_NETWORK:${networkHidden ? "hidden" : "visible"}\n`);

process.on("message", (request) => {
  if (request?.type !== "request") return;
  if (request.op === "boot") {
    process.send?.({
      v: 1,
      type: "response",
      request_id: request.request_id,
      generation: request.generation,
      op: "boot",
      ok: true,
      payload: {
        guest_daemon_ready: true,
        guest_info: {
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
        },
      },
    });
  } else if (request.op === "destroy") {
    process.send?.(
      {
        v: 1,
        type: "response",
        request_id: request.request_id,
        generation: request.generation,
        op: "destroy",
        ok: true,
        payload: {},
      },
      () => process.disconnect?.(),
    );
  }
});
