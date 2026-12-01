import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { ToolCallBackend } from "./local-control.js";
import type { BocalServices } from "./services.js";
import { createBocalMcpServer, createServiceToolBackend } from "./tools.js";

const SIGNAL_EXIT_CODES = new Map([
  ["SIGINT", 130],
  ["SIGTERM", 143],
]);

export async function serveBocalStdio({
  services,
  backend,
  shutdown,
}: {
  services?: BocalServices;
  backend?: ToolCallBackend;
  shutdown?: () => Promise<void>;
}): Promise<void> {
  const toolBackend = backend ?? (services ? createServiceToolBackend(services) : undefined);
  if (!toolBackend) throw new TypeError("serveBocalStdio requires services or a tool backend.");
  let finish: (() => void) | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let signalExitCode: number | undefined;
  let handle: ReturnType<typeof serveStdio>;
  // A pending Promise and a stdin data listener alone do not keep Node alive.
  const keepAlive = setInterval(() => undefined, 60_000);

  const report = (event: "transport_error" | "shutdown_failed") => {
    process.stderr.write(`${JSON.stringify({ event: `mcp.${event}` })}\n`);
  };

  const stopping = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const stop = (signal?: NodeJS.Signals) => {
    if (shutdownPromise) return shutdownPromise;
    signalExitCode = signal ? SIGNAL_EXIT_CODES.get(signal) : undefined;
    if (signal) process.stdin.pause();

    shutdownPromise = (async () => {
      try {
        try {
          await handle.close();
        } catch {
          report("transport_error");
          process.exitCode = 1;
        }

        try {
          if (shutdown) await shutdown();
          else if (services) await services.shutdown();
        } catch {
          report("shutdown_failed");
          process.exitCode = 1;
        }
      } finally {
        process.stdin.off("end", onInputEnd);
        process.stdin.off("close", onInputEnd);
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
        clearInterval(keepAlive);
        if (signalExitCode !== undefined && process.exitCode !== 1) {
          process.exitCode = signalExitCode;
        }
        finish?.();
      }
    })();
    return shutdownPromise;
  };

  function onInputEnd() {
    void stop();
  }
  function onSigint() {
    void stop("SIGINT");
  }
  function onSigterm() {
    void stop("SIGTERM");
  }

  handle = serveStdio(() => createBocalMcpServer(toolBackend), {
    onerror: () => report("transport_error"),
  });
  process.stdin.once("end", onInputEnd);
  process.stdin.once("close", onInputEnd);
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  await stopping;
}
