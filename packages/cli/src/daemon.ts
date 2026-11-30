import { createServiceBackend, runDaemon } from "@bocal/mcp";
import {
  loadOperatorConfig,
  platformDefaultDataDirectory,
  resolveDataDirectory,
} from "./config.js";
import { createOperatorServices, describeOperatorHostIsolation } from "./server.js";

const dataDirectoryEnv = process.env.BOCAL_DAEMON_DATA_DIRECTORY;
if (!dataDirectoryEnv) {
  process.stderr.write("bocal: the daemon entry point requires a data directory.\n");
  process.exit(1);
}

const config = await loadOperatorConfig();
const dataDirectory = resolveDataDirectory({
  ...(config.data_directory === undefined
    ? {}
    : { configuredDataDirectory: config.data_directory }),
  cliDataDirectory: dataDirectoryEnv,
  defaultDirectory: platformDefaultDataDirectory(),
});
const hostIsolation = await describeOperatorHostIsolation(config);
const services = createOperatorServices({
  config,
  dataDirectory,
  logLevel: "info",
  hostIsolation,
});
await runDaemon({ dataDirectory, backend: createServiceBackend(services) });
