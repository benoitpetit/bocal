import { runDaemon } from "@bocal/mcp";

const dataDirectory = process.env.BOCAL_DAEMON_DATA_DIRECTORY;
if (!dataDirectory) process.exit(1);

await runDaemon({
  dataDirectory,
  backend: {
    async callTool() {
      return {};
    },
    async openTerminal() {
      throw new Error("Terminal access is not part of this fixture.");
    },
    async shutdown() {
      throw new Error("Expected fixture shutdown failure.");
    },
  },
});
