import { appendFile } from "node:fs/promises";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { createBocalServices, serveBocalStdio } from "../../dist/index.js";

const marker = process.env.BOCAL_SHUTDOWN_MARKER;
if (!marker) throw new Error("The test shutdown marker is missing.");

const adapter = new MockRuntimeAdapter({
  stopEvidence: async () => {
    await appendFile(marker, "runtime_stopped\n", { mode: 0o600 });
    return "runtime_stopped";
  },
});
const services = createBocalServices({ adapter, logLevel: "silent" });

try {
  await serveBocalStdio({ services });
  await appendFile(marker, `shutdown_complete:${process.exitCode ?? 0}\n`, { mode: 0o600 });
} catch {
  process.stderr.write('{"event":"test_server_shutdown_failed"}\n');
  process.exitCode = 1;
}
