import { LocalControlClient } from "../../dist/index.js";

const client = new LocalControlClient({ dataDirectory: process.argv[2] });
await client.callTool("sandbox_capabilities", {});
client.close();
process.stdout.write("done\n");
