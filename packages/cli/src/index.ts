#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CoreError } from "@bocal/core";
import { serveBocalHttp } from "@bocal/mcp";
import { type CliArguments, cliHelpHint, parseArgs } from "./args.js";
import { runOperatorCommand } from "./commands.js";
import { runSetup } from "./setup.js";
import {
  configFingerprint,
  loadOperatorConfig,
  type OperatorConfig,
  platformDefaultDataDirectory,
  resolveDataDirectory,
} from "./config.js";
import { inspectDoctor } from "./doctor.js";
import { isRootHostUser } from "./host-user.js";
import { fetchImage, listImages, verifyImage } from "./images.js";
import { writeCliDiagnostic, writeCliOutput } from "./output.js";
import { isSupportedHost } from "./platform.js";
import {
  createRecoveredOperatorServices,
  runOperatorServer,
  serveOperatorStdioThroughDaemon,
} from "./server.js";
import { decodeTrustKeys, fetchThirdPartyImage, parseImageIdEntry } from "./third-party-images.js";

function cliCommandLabel(args: CliArguments) {
  switch (args.command) {
    case "help":
      return "help";
    case "version":
      return "version";
    case "update":
      return "update";
    case "setup":
      return "setup";
    case "doctor":
      return "doctor";
    case "image-list":
      return "image list";
    case "image-fetch":
      return `image fetch ${args.imageId ?? ""}`.trim();
    case "image-verify":
      return `image verify ${args.imageId ?? ""}`.trim();
    case "daemon":
      return `daemon ${args.action ?? ""}`.trim();
    case "audit":
      return `audit ${args.action ?? ""}`.trim();
    case "sandbox": {
      const indexed =
        args.action === "file" ||
        args.action === "job" ||
        args.action === "repo" ||
        args.action === "port";
      const subcommand = indexed
        ? args.rest[1]
        : ["package", "network"].includes(args.action ?? "")
          ? args.rest[0]
          : undefined;
      return ["sandbox", args.action, subcommand].filter(Boolean).join(" ");
    }
    case "serve-stdio":
      return "serve --stdio";
    case "serve-http":
      return "serve --http";
  }
}

function attemptedCommandLabel(argv: readonly string[]): string {
  const index = argv.findIndex((value) =>
    ["doctor", "image", "daemon", "sandbox", "serve", "setup"].includes(value),
  );
  if (index < 0) return "unknown";
  const name = argv[index] ?? "unknown";
  const action = argv[index + 1];
  return action && !action.startsWith("-") ? `${name} ${action}` : name;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  if (!isSupportedHost(process.platform)) {
    writeCliDiagnostic((line) => process.stderr.write(`${line}\n`), argv.includes("--json"), {
      event: "cli.error",
      command: "platform",
      code: "PERMISSION_DENIED",
      detail: "Bocal supports macOS (arm64) and Linux (x86_64); this platform is not supported.",
    });
    return 1;
  }
  let jsonOutput = argv.includes("--json");
  let commandName = attemptedCommandLabel(argv);
  if (isRootHostUser(process.geteuid?.())) {
    writeCliDiagnostic((line) => process.stderr.write(`${line}\n`), jsonOutput, {
      event: "cli.error",
      command: commandName,
      code: "PERMISSION_DENIED",
      detail: "Refusing to run as root.",
    });
    return 1;
  }

  try {
    let args: CliArguments;
    try {
      args = parseArgs(argv);
    } catch (error) {
      throw new CoreError(
        "INVALID_ARGUMENT",
        `${error instanceof Error ? error.message : "Invalid command arguments."}\nRun \`${cliHelpHint(argv)}\` for usage.`,
      );
    }
    jsonOutput = args.json;
    commandName = cliCommandLabel(args);
    if (args.command === "help") {
      return await runOperatorCommand({
        args,
        dataDirectory: args.dataDirectory ?? platformDefaultDataDirectory(),
        write: (line) => process.stdout.write(`${line}\n`),
        writeError: (line) => process.stderr.write(`${line}\n`),
        stdin: process.stdin as never,
      });
    }
    if (args.command === "setup") {
      return await runOperatorCommand({
        args,
        dataDirectory: args.dataDirectory ?? platformDefaultDataDirectory(),
        write: (line) => process.stdout.write(`${line}\n`),
        writeError: (line) => process.stderr.write(`${line}\n`),
        stdin: process.stdin as never,
        setupRunner: () => runSetup(args),
      });
    }
    if (args.configPath) process.env.BOCAL_CONFIG_PATH = resolve(args.configPath);
    const config = await loadOperatorConfig(args.configPath);
    const fingerprint = await configFingerprint(args.configPath);
    const dataDirectory = resolveDataDirectory({
      ...(config.data_directory === undefined
        ? {}
        : { configuredDataDirectory: config.data_directory }),
      ...(args.dataDirectory === undefined ? {} : { cliDataDirectory: args.dataDirectory }),
      defaultDirectory: platformDefaultDataDirectory(),
    });
    if (args.logLevel === "debug") {
      writeCliDiagnostic((line) => process.stderr.write(`${line}\n`), args.json, {
        event: "cli.debug_logging_enabled",
        warning: "Debug logs may include operational metadata.",
      });
    }

    if (
      args.command === "version" ||
      args.command === "update" ||
      args.command === "daemon" ||
      args.command === "sandbox" ||
      args.command === "audit"
    ) {
      return await runOperatorCommand({
        args,
        dataDirectory,
        configFingerprint: fingerprint,
        write: (line) => process.stdout.write(`${line}\n`),
        writeError: (line) => process.stderr.write(`${line}\n`),
        stdin: process.stdin as never,
      });
    }
    if (args.command === "doctor") {
      const report = await inspectDoctor({ config, dataDirectory });
      writeCliOutput((line) => process.stdout.write(`${line}\n`), args.json, {
        kind: "doctor",
        data: report,
      });
      return report.ready ? 0 : 1;
    }
    if (args.command === "image-list") {
      writeCliOutput((line) => process.stdout.write(`${line}\n`), args.json, {
        kind: "image-list",
        data: await listImages({ dataDirectory, thirdParty: buildThirdPartyContext(config) }),
      });
      return 0;
    }
    if (args.command === "image-fetch") {
      const imageId = args.imageId ?? "";
      if (imageId !== "bocal-unkernel-aarch64-v1") {
        // M5: third-party images are fetched from an operator --from source
        // and verified against the configured trust keys.
        if (args.from === undefined) {
          throw new CoreError(
            "INVALID_ARGUMENT",
            "A third-party image fetch requires --from <path-or-https-directory>.",
          );
        }
        writeCliOutput((line) => process.stdout.write(`${line}\n`), args.json, {
          kind: "image-fetched",
          data: await fetchThirdPartyImage({
            imageId,
            from: args.from,
            dataDirectory,
            trustKeys: decodeTrustKeys(config.image_trust_keys),
          }),
        });
        return 0;
      }
      writeCliOutput((line) => process.stdout.write(`${line}\n`), args.json, {
        kind: "image-fetched",
        data: await fetchImage({
          imageId,
          dataDirectory,
          imageSources: config.image_sources,
          allowedOrigins: config.allowed_origins,
        }),
      });
      return 0;
    }
    if (args.command === "image-verify") {
      const imageId = args.imageId ?? "";
      const thirdPartyContext = buildThirdPartyContext(config);
      writeCliOutput((line) => process.stdout.write(`${line}\n`), args.json, {
        kind: "image-verified",
        data: await verifyImage({ imageId, dataDirectory, thirdParty: thirdPartyContext }),
      });
      return 0;
    }

    if (args.command === "serve-stdio") {
      await serveOperatorStdioThroughDaemon(dataDirectory, args.configPath);
      return 0;
    }
    if (args.command === "serve-http") {
      const token = process.env.BOCAL_HTTP_TOKEN;
      if (!token || token.length < 16) {
        writeCliDiagnostic((line) => process.stderr.write(`${line}\n`), args.json, {
          event: "cli.error",
          command: commandName,
          code: "INVALID_ARGUMENT",
          detail: "BOCAL_HTTP_TOKEN must contain at least 16 characters.",
        });
        return 1;
      }
      const services = await createRecoveredOperatorServices({ config, dataDirectory });
      await serveBocalHttp({
        services,
        port: args.port,
        token,
      });
      return 0;
    }
    await runOperatorServer({ config, dataDirectory, logLevel: args.logLevel });
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown failure";
    writeCliDiagnostic((line) => process.stderr.write(`${line}\n`), jsonOutput, {
      event: "cli.error",
      command: commandName,
      code: error instanceof CoreError ? error.code : "COMMAND_FAILED",
      detail,
    });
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
  const cliExitCode = await runCli(process.argv.slice(2));
  // Never erase a failure already recorded by the stdio/HTTP server.
  if (process.exitCode === undefined) process.exitCode = cliExitCode;
}

function buildThirdPartyContext(config: OperatorConfig) {
  const trustKeys = decodeTrustKeys(config.image_trust_keys);
  const digestPins = new Map<string, string>();
  for (const entry of config.allowed_images) {
    const parsed = parseImageIdEntry(entry);
    if (parsed.digestPin !== undefined) digestPins.set(parsed.name, parsed.digestPin);
  }
  return { trustKeys, digestPins };
}
