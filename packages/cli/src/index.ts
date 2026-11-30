#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serveBocalHttp } from "@bocal/mcp";
import { parseArgs } from "./args.js";
import { runOperatorCommand } from "./commands.js";
import {
  loadOperatorConfig,
  platformDefaultDataDirectory,
  resolveDataDirectory,
} from "./config.js";
import { inspectDoctor } from "./doctor.js";
import { isRootHostUser } from "./host-user.js";
import { fetchImage, listImages, verifyImage } from "./images.js";
import {
  createRecoveredOperatorServices,
  runOperatorServer,
  serveOperatorStdioThroughDaemon,
} from "./server.js";

function writeJson(value: unknown) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export async function runCli(argv: readonly string[]): Promise<number> {
  if (isRootHostUser(process.geteuid?.())) {
    process.stderr.write("bocal: refusing to run as root.\n");
    return 1;
  }

  let commandName = "unknown";
  try {
    const args = parseArgs(argv);
    commandName = args.command;
    const config = await loadOperatorConfig(args.configPath);
    const dataDirectory = resolveDataDirectory({
      ...(config.data_directory === undefined
        ? {}
        : { configuredDataDirectory: config.data_directory }),
      ...(args.dataDirectory === undefined ? {} : { cliDataDirectory: args.dataDirectory }),
      defaultDirectory: platformDefaultDataDirectory(),
    });
    if (args.logLevel === "debug") {
      process.stderr.write(
        '{"event":"cli.debug_logging_enabled","warning":"Debug logs may include operational metadata."}\n',
      );
    }

    if (args.command === "help" || args.command === "daemon" || args.command === "sandbox") {
      return await runOperatorCommand({
        args,
        dataDirectory,
        write: (line) => process.stdout.write(`${line}\n`),
        writeError: (line) => process.stderr.write(`${line}\n`),
        stdin: process.stdin as never,
      });
    }
    if (args.command === "doctor") {
      const report = await inspectDoctor({ config, dataDirectory });
      writeJson(report);
      return report.ready ? 0 : 1;
    }
    if (args.command === "image-list") {
      writeJson(await listImages({ dataDirectory }));
      return 0;
    }
    if (args.command === "image-fetch") {
      writeJson(
        await fetchImage({
          imageId: args.imageId ?? "",
          dataDirectory,
          imageSources: config.image_sources,
          allowedOrigins: config.allowed_origins,
        }),
      );
      return 0;
    }
    if (args.command === "image-verify") {
      writeJson(await verifyImage({ imageId: args.imageId ?? "", dataDirectory }));
      return 0;
    }

    if (args.command === "serve-stdio") {
      await serveOperatorStdioThroughDaemon(dataDirectory);
      return 0;
    }
    if (args.command === "serve-http") {
      const token = process.env.BOCAL_HTTP_TOKEN;
      if (!token || token.length < 16) {
        process.stderr.write("bocal: BOCAL_HTTP_TOKEN must contain at least 16 characters.\n");
        return 1;
      }
      const services = await createRecoveredOperatorServices({ config, dataDirectory });
      await serveBocalHttp({
        services,
        port: args.port,
        token,
        allowedOrigins: config.allowed_origins,
      });
      return 0;
    }
    await runOperatorServer({ config, dataDirectory, logLevel: args.logLevel });
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown failure";
    process.stderr.write(
      `${JSON.stringify({ event: "cli.error", command: commandName, code: "COMMAND_FAILED", detail })}\n`,
    );
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
