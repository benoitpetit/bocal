import { chmod } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

const directory = process.env.BOCAL_DAEMON_DATA_DIRECTORY;
if (!directory) process.exit(1);
const path = join(directory, "bocal.sock");
const server = createServer(() => undefined);
await new Promise((resolvePromise, rejectPromise) => {
  server.once("error", rejectPromise);
  server.listen(path, resolvePromise);
});
await chmod(path, 0o600);
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
setInterval(() => undefined, 60_000);
