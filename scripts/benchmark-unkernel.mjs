import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, availableParallelism, cpus, platform, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { markBenchmarkInterrupted, writeBenchmarkReport } from "./benchmark-report.mjs";
import { summarizeDurationField, summarizeSamples } from "./benchmark-stats.mjs";
import { checkUnkernelImageManifest } from "./check-unkernel-image-manifest.mjs";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageRequire = createRequire(resolve(workspace, "packages/mcp/package.json"));
const { Client } = packageRequire("@modelcontextprotocol/client");
const { getDefaultEnvironment, StdioClientTransport } = packageRequire(
  "@modelcontextprotocol/client/stdio",
);
const imageId = "bocal-unkernel-aarch64-v1";
const bootCycleTarget = 10;
const execSampleTarget = 30;
const transferBytes = 1024 * 1024;
const cgroupFallbackWarning =
  "bocal: systemd cgroup limits unavailable; this worker has no per-worker host resource quotas.\n";
const callTimeoutMs = 15_000;
const bootTimeoutMs = 90_000;
const execTimeoutMs = 20_000;
const workerSampleIntervalMs = 100;
const outputPath = resolve(
  workspace,
  process.env.BOCAL_BENCHMARK_REPORT ?? ".build/benchmark-unkernel.json",
);
const cliEntrypoint = resolve(workspace, "packages/cli/dist/index.js");
const manifestPath = resolve(workspace, "images/unkernel-aarch64-v1/manifest.json");
const cliManifestPath = resolve(
  workspace,
  "packages/cli/resources/bocal-unkernel-aarch64-v1/manifest.json",
);
const rootfsPath = resolve(workspace, ".build/unkernel-image/distro/bocal.erofs");

class DeadlineError extends Error {
  constructor(message) {
    super(message);
    this.name = "DeadlineError";
  }
}

export function createBenchmarkReport({ startedAt = new Date().toISOString() } = {}) {
  return {
    schema: "bocal-unkernel-benchmark/1",
    status: "running",
    started_at_utc: startedAt,
    environment: null,
    runtime: null,
    image: null,
    cold_boot_destroy: {
      target_sample_count: bootCycleTarget,
      methodology:
        "10 fresh Unkernel AArch64 Linux guests created and destroyed through the official MCP stdio client",
      summary: null,
      boot_duration_summary: null,
      destroy_duration_summary: null,
      samples: [],
    },
    guest_exec: {
      target_sample_count: execSampleTarget,
      command: ":",
      methodology: "30 sequential MCP sandbox_exec calls in one freshly booted Linux guest",
      summary: null,
      samples: [],
    },
    file_transfer: {
      payload_size_bytes: transferBytes,
      payload_sha256: null,
      upload: null,
      download: null,
      summary: null,
    },
    worker_observations: {
      source: "/proc/<worker-pid>/{status,stat}",
      sample_interval_ms: workerSampleIntervalMs,
      samples: [],
      confirmed_exit_count: 0,
    },
    host_resource_limits: { status: "not_observed", stderr_warning: null },
    cleanup: {
      state: "not_started",
      tracked_worker_pids: [],
      workers_confirmed_stopped: 0,
      failures: [],
    },
    fatal_error: null,
  };
}

export function finalizeBenchmarkReport(report) {
  const boot = report.cold_boot_destroy;
  boot.summary = summarizeSamples(boot.samples);
  boot.boot_duration_summary = summarizeDurationField(
    boot.samples,
    "boot_duration_ms",
    "boot_status",
  );
  boot.destroy_duration_summary = summarizeDurationField(
    boot.samples,
    "destroy_duration_ms",
    "destroy_status",
  );
  report.guest_exec.summary = summarizeSamples(report.guest_exec.samples);
  const transfers = [report.file_transfer.upload, report.file_transfer.download]
    .filter(Boolean)
    .map((sample, index) => ({
      index,
      status: sample.status,
      duration_ms: sample.duration_ms,
      cleanup_confirmed: sample.cleanup_confirmed,
    }));
  report.file_transfer.summary = summarizeSamples(transfers);
  const stoppedPids = new Set(
    report.worker_observations.samples
      .filter((sample) => sample.exit_confirmed === true)
      .map((sample) => sample.pid),
  );
  report.worker_observations.confirmed_exit_count = stoppedPids.size;
  report.cleanup.workers_confirmed_stopped = stoppedPids.size;
  return report;
}

export function validateBenchmarkReport(report) {
  const validStatuses = new Set(["running", "passed", "failed", "aborted"]);
  if (!validStatuses.has(report?.status)) throw new TypeError("benchmark status is invalid");
  if (!Array.isArray(report.worker_observations?.samples)) {
    throw new TypeError("benchmark worker RSS observations are missing");
  }
  const exits = new Set(
    report.worker_observations.samples
      .filter((sample) => sample.exit_confirmed === true)
      .map((sample) => sample.pid),
  );
  for (const pid of report.cleanup?.tracked_worker_pids ?? []) {
    if (!exits.has(pid) && report.cleanup?.state === "confirmed") {
      throw new Error("benchmark is missing confirmed worker exit evidence");
    }
  }
  if (report.status === "passed") {
    if (!report.environment || !report.runtime?.version || !report.image?.image_digest) {
      throw new Error("passed benchmark is missing host, runtime, or image identity");
    }
    if (
      report.cold_boot_destroy.samples.length !== report.cold_boot_destroy.target_sample_count ||
      report.cold_boot_destroy.samples.some((sample) => sample.status !== "passed") ||
      report.guest_exec.samples.length !== report.guest_exec.target_sample_count ||
      report.guest_exec.samples.some((sample) => sample.status !== "passed") ||
      report.file_transfer.upload?.status !== "passed" ||
      report.file_transfer.download?.status !== "passed"
    ) {
      throw new Error("passed benchmark contains incomplete or unsuccessful workload samples");
    }
    if (
      !new Set(["systemd-cgroup-confirmed", "unavailable"]).has(report.host_resource_limits?.status)
    ) {
      throw new Error("passed benchmark is missing host resource-limit evidence");
    }
    if (
      report.cleanup?.state !== "confirmed" ||
      exits.size !== report.cleanup.tracked_worker_pids.length
    ) {
      throw new Error("passed benchmark lacks confirmed worker exit evidence");
    }
  }
  return true;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sanitizeError(error) {
  return String(error?.message ?? error)
    .replaceAll(workspace, "<workspace>")
    .replaceAll(tmpdir(), "<tmp>")
    .slice(0, 1000);
}

function statusForError(error) {
  return error instanceof DeadlineError ||
    /timeout|timed out/i.test(String(error?.message ?? error))
    ? "timeout"
    : "failed";
}

function notRunSample(index, reason) {
  return {
    index,
    status: "not_run",
    duration_ms: null,
    error: reason,
    cleanup_confirmed: null,
  };
}

async function collectHostMetadata() {
  const [cpuInfo, memoryInfo, rootPackage] = await Promise.all([
    readFile("/proc/cpuinfo", "utf8").catch(() => ""),
    readFile("/proc/meminfo", "utf8").catch(() => ""),
    readFile(resolve(workspace, "package.json"), "utf8").then((value) => JSON.parse(value)),
  ]);
  const expectedPnpmVersion = rootPackage.packageManager?.match(/^pnpm@([^+]+)(?:\+.*)?$/)?.[1];
  const actualPnpmVersion = process.env.npm_config_user_agent?.match(/(?:^|\s)pnpm\/([^\s]+)/)?.[1];
  assert.ok(expectedPnpmVersion, "package.json does not pin pnpm");
  assert.equal(
    actualPnpmVersion,
    expectedPnpmVersion,
    `benchmark must run under pinned pnpm ${expectedPnpmVersion}`,
  );
  const cpuModel = cpuInfo.match(/^model name\s*:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const memoryKiB = Number(memoryInfo.match(/^MemTotal:\s+(\d+)\s+kB$/m)?.[1] ?? 0);
  return {
    platform: platform(),
    architecture: arch(),
    kernel_release: release(),
    node_version: process.version,
    pnpm_version: actualPnpmVersion,
    pnpm_version_source: "npm_config_user_agent; matched package.json#packageManager",
    cpu_model: cpuModel,
    cpu_count: availableParallelism(),
    logical_cpu_count: cpus().length,
    memory_total_bytes: memoryKiB > 0 ? memoryKiB * 1024 : null,
  };
}

async function prepareImageCache() {
  const [manifestBytes, cliManifestBytes] = await Promise.all([
    readFile(manifestPath),
    readFile(cliManifestPath),
  ]);
  assert.deepEqual(cliManifestBytes, manifestBytes, "CLI trust root differs from image manifest");
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  assert.equal(manifest.id, imageId);
  assert.equal(manifest.runtime, "unkernel");
  assert.equal(manifest.arch, "aarch64");
  const image = await checkUnkernelImageManifest({
    repoRoot: workspace,
    manifestPath,
    imagePath: rootfsPath,
  });

  const scratch = await mkdtemp(join(tmpdir(), "bocal-unkernel-bench-"));
  await chmod(scratch, 0o700);
  const dataDirectory = join(scratch, "data");
  const imageDirectory = join(dataDirectory, "images", imageId);
  await mkdir(imageDirectory, { recursive: true, mode: 0o700 });
  try {
    const bytes = await readFile(rootfsPath);
    assert.equal(bytes.byteLength, manifest.rootfs.size_bytes);
    assert.equal(sha256(bytes), manifest.rootfs.sha256);
    await writeFile(join(imageDirectory, manifest.rootfs.file), bytes, { mode: 0o600 });
    await writeFile(join(imageDirectory, "manifest.json"), manifestBytes, { mode: 0o600 });
    return {
      scratch,
      dataDirectory,
      manifest,
      manifest_sha256: sha256(manifestBytes),
      rootfs: image,
    };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}

async function startClient(dataDirectory) {
  const client = new Client(
    { name: "bocal-unkernel-benchmark", version: "0.1.0" },
    { versionNegotiation: { mode: "legacy" } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntrypoint, "serve", "--stdio", "--log-level", "silent", "--data-dir", dataDirectory],
    cwd: workspace,
    env: getDefaultEnvironment(),
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  try {
    await client.connect(transport);
    return { client, transport, stderr: () => stderr };
  } catch (error) {
    await client.close().catch(() => undefined);
    const pid = transport.pid;
    if (typeof pid === "number") {
      try {
        try {
          process.kill(pid, "SIGTERM");
        } catch (signalError) {
          if (signalError?.code !== "ESRCH") throw signalError;
        }
        await waitFor(
          async () => transport.pid,
          (currentPid) => currentPid === null,
          "failed stdio benchmark server cleanup",
          15_000,
        );
      } catch (cleanupError) {
        const failure = new Error(
          "MCP startup failed and server process cleanup was not confirmed: " +
            sanitizeError(cleanupError),
        );
        failure.cleanupUnconfirmed = true;
        throw failure;
      }
    }
    throw error;
  }
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, { timeout: callTimeoutMs });
  if (result.isError) {
    const content = result.content.find((item) => item.type === "text")?.text ?? "tool error";
    const code = JSON.parse(content).error?.code ?? "UNKNOWN";
    const error = new Error(`${name} returned ${code}`);
    error.code = code;
    throw error;
  }
  assert.ok(result.structuredContent, `${name} did not return structured MCP content`);
  return result.structuredContent;
}

async function waitFor(read, predicate, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (predicate(value)) return value;
    await delay(50);
  }
  throw new DeadlineError(`${label} did not finish within ${timeoutMs} ms`);
}

async function readProcFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`could not inspect process record ${path}: ${error?.code ?? "read failed"}`);
  }
}

async function waitSandboxReady(client, sandboxId) {
  const status = await waitFor(
    () => call(client, "sandbox_status", { sandbox_id: sandboxId }),
    (value) => ["ready", "failed", "destroyed"].includes(value.sandbox.state),
    "sandbox boot",
    bootTimeoutMs,
  );
  if (status.sandbox.state !== "ready") {
    throw new Error(`sandbox boot failed: ${JSON.stringify(status.last_error)}`);
  }
  return status.sandbox;
}

async function waitJob(client, sandboxId, jobId) {
  return waitFor(
    () => call(client, "sandbox_job_status", { sandbox_id: sandboxId, job_id: jobId }),
    (status) => !["queued", "running"].includes(status.state),
    `guest job ${jobId}`,
    execTimeoutMs,
  );
}

async function workerPids(serverPid) {
  const children = await readProcFile(`/proc/${serverPid}/task/${serverPid}/children`);
  if (children === null)
    throw new Error(`cannot confirm child list for benchmark server ${serverPid}`);
  const pids = [];
  for (const child of children.trim().split(/\s+/).filter(Boolean)) {
    const pid = Number(child);
    const command = await readProcFile(`/proc/${pid}/cmdline`);
    if (command?.includes("/packages/runtime-unkernel/dist/worker.js")) pids.push(pid);
  }
  return pids;
}

async function liveWorker(pid) {
  const [command, stat] = await Promise.all([
    readProcFile(`/proc/${pid}/cmdline`),
    readProcFile(`/proc/${pid}/stat`),
  ]);
  if (stat === null) return false;
  const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 1)[0];
  if (state === "Z") return false;
  if (!command?.includes("/packages/runtime-unkernel/dist/worker.js")) {
    throw new Error(`cannot identify live worker process ${pid} after cleanup`);
  }
  return true;
}

async function workerMetrics(pid) {
  const [status, stat] = await Promise.all([
    readFile(`/proc/${pid}/status`, "utf8"),
    readFile(`/proc/${pid}/stat`, "utf8"),
  ]);
  const readBytes = (key) => {
    const value = status.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m"))?.[1];
    return value === undefined ? null : Number(value) * 1024;
  };
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
  return {
    rss_bytes: readBytes("VmRSS"),
    peak_rss_bytes: readBytes("VmHWM"),
    cpu_ticks: fields.length > 12 ? Number(fields[11]) + Number(fields[12]) : null,
    state: fields[0] ?? null,
  };
}

async function waitForWorker(serverPid) {
  return waitFor(
    () => workerPids(serverPid),
    (pids) => pids.length === 1,
    "one real Unkernel worker process",
    10_000,
  ).then((pids) => pids[0]);
}

async function waitForWorkerCleanup(serverPid, workerPid) {
  await waitFor(
    () => workerPids(serverPid),
    (pids) => pids.length === 0,
    "worker child exit",
    20_000,
  );
  await waitFor(
    () => liveWorker(workerPid),
    (isLive) => !isLive,
    "worker /proc exit",
    10_000,
  );
}

function observeWorkerUntilExit(serverPid, workerPid, observations, label) {
  const started = performance.now();
  return (async () => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const pids = await workerPids(serverPid);
      const isLive = await liveWorker(workerPid);
      if (!pids.includes(workerPid) && !isLive) {
        observations.push({
          phase: "exit",
          label,
          pid: workerPid,
          observed_at_utc: new Date().toISOString(),
          elapsed_ms: performance.now() - started,
          state: "exited",
          rss_bytes: null,
          peak_rss_bytes: null,
          cpu_ticks: null,
          exit_confirmed: true,
        });
        return;
      }
      const metrics = await workerMetrics(workerPid).catch((error) => {
        if (error?.code === "ENOENT") return null;
        throw error;
      });
      if (metrics) {
        observations.push({
          phase: label,
          pid: workerPid,
          observed_at_utc: new Date().toISOString(),
          elapsed_ms: performance.now() - started,
          ...metrics,
        });
      }
      await delay(workerSampleIntervalMs);
    }
    throw new DeadlineError(`worker ${workerPid} did not exit within 120000 ms`);
  })();
}

async function destroySandbox(client, serverPid, sandboxId, workerPid, monitorPromise) {
  const started = performance.now();
  await call(client, "sandbox_destroy", { sandbox_id: sandboxId });
  await waitFor(
    () => call(client, "sandbox_status", { sandbox_id: sandboxId }),
    (status) => status.sandbox.state === "destroyed",
    "sandbox destroy confirmation",
    30_000,
  );
  if (workerPid !== null) {
    await waitForWorkerCleanup(serverPid, workerPid);
    await monitorPromise;
  }
  return performance.now() - started;
}

async function cleanupUnidentifiedSandboxes(client, serverPid, report, trackedWorkerPids) {
  const listed = await call(client, "sandbox_list", { limit: 50 });
  const monitors = new Map();
  for (const sandbox of listed.sandboxes) {
    if (sandbox.state === "destroyed") continue;
    const pids = await workerPids(serverPid);
    for (const workerPid of pids) {
      if (monitors.has(workerPid)) continue;
      trackedWorkerPids.add(workerPid);
      monitors.set(
        workerPid,
        observeWorkerUntilExit(serverPid, workerPid, report.worker_observations.samples, "cleanup"),
      );
    }
    await destroySandbox(client, serverPid, sandbox.sandbox_id, null, null);
  }
  await Promise.all(monitors.values());
  if ((await workerPids(serverPid)).length !== 0) {
    throw new Error("worker cleanup could not be confirmed after benchmark cleanup");
  }
}

async function bootCycle(client, serverPid, index, report, trackedWorkerPids) {
  const started = performance.now();
  let sandboxId = null;
  let workerPid = null;
  let monitorPromise = null;
  let bootDurationMs = null;
  let destroyDurationMs = null;
  let bootStatus = "running";
  let cleanupConfirmed = false;
  try {
    const created = await call(client, "sandbox_create", {
      runtime: "unkernel",
      image: imageId,
    });
    sandboxId = created.sandbox.sandbox_id;
    workerPid = await waitForWorker(serverPid);
    trackedWorkerPids.add(workerPid);
    monitorPromise = observeWorkerUntilExit(
      serverPid,
      workerPid,
      report.worker_observations.samples,
      `cold-cycle-${index}`,
    );
    const ready = await waitSandboxReady(client, sandboxId);
    assert.equal(ready.arch, "aarch64");
    bootDurationMs = performance.now() - started;
    bootStatus = "passed";
    destroyDurationMs = await destroySandbox(
      client,
      serverPid,
      sandboxId,
      workerPid,
      monitorPromise,
    );
    cleanupConfirmed = true;
    return {
      index,
      status: "passed",
      duration_ms: performance.now() - started,
      boot_status: bootStatus,
      boot_duration_ms: bootDurationMs,
      destroy_status: "passed",
      destroy_duration_ms: destroyDurationMs,
      sandbox_id: sandboxId,
      worker_pid: workerPid,
      cleanup_confirmed: true,
    };
  } catch (error) {
    if (bootStatus === "running") {
      bootDurationMs = performance.now() - started;
      bootStatus = statusForError(error);
    }
    let cleanupError = null;
    try {
      if (sandboxId !== null) {
        if (workerPid === null) {
          const pids = await workerPids(serverPid);
          if (pids.length === 1) {
            workerPid = pids[0];
            trackedWorkerPids.add(workerPid);
            monitorPromise = observeWorkerUntilExit(
              serverPid,
              workerPid,
              report.worker_observations.samples,
              `failed-cycle-${index}`,
            );
          }
        }
        await destroySandbox(client, serverPid, sandboxId, workerPid, monitorPromise);
      } else {
        await cleanupUnidentifiedSandboxes(client, serverPid, report, trackedWorkerPids);
      }
      cleanupConfirmed = true;
    } catch (failure) {
      cleanupError = sanitizeError(failure);
    }
    return {
      index,
      status: statusForError(error),
      duration_ms: performance.now() - started,
      boot_status: bootStatus,
      boot_duration_ms: bootDurationMs,
      destroy_status: cleanupConfirmed ? "passed" : cleanupError ? "failed" : "not_run",
      destroy_duration_ms: null,
      sandbox_id: sandboxId,
      worker_pid: workerPid,
      cleanup_confirmed: cleanupConfirmed,
      error: sanitizeError(error),
      cleanup_error: cleanupError,
    };
  }
}

async function execSample(client, sandboxId, workerPid, index, observations) {
  const started = performance.now();
  try {
    const startedJob = await call(client, "sandbox_exec", {
      sandbox_id: sandboxId,
      command: ":",
      timeout_ms: 10_000,
    });
    const terminal = await waitJob(client, sandboxId, startedJob.job_id);
    const metrics = await workerMetrics(workerPid);
    observations.push({
      phase: "guest-exec",
      label: `exec-${index}`,
      pid: workerPid,
      observed_at_utc: new Date().toISOString(),
      elapsed_ms: performance.now() - started,
      ...metrics,
    });
    if (terminal.state === "timed_out") {
      return {
        index,
        status: "timeout",
        duration_ms: performance.now() - started,
        job_state: terminal.state,
        worker: metrics,
        error: terminal.error?.message ?? "guest execution timed out",
      };
    }
    if (terminal.state !== "succeeded" || terminal.result?.exit_code !== 0) {
      return {
        index,
        status: "failed",
        duration_ms: performance.now() - started,
        job_state: terminal.state,
        exit_code: terminal.result?.exit_code ?? null,
        worker: metrics,
        error: terminal.error?.message ?? "guest command did not succeed with exit code 0",
      };
    }
    return {
      index,
      status: "passed",
      duration_ms: performance.now() - started,
      job_state: terminal.state,
      exit_code: terminal.result.exit_code,
      worker: metrics,
    };
  } catch (error) {
    return {
      index,
      status: statusForError(error),
      duration_ms: performance.now() - started,
      error: sanitizeError(error),
    };
  }
}

async function transferSample(client, sandboxId, operation, payload, expectedSha256) {
  const started = performance.now();
  try {
    if (operation === "write") {
      const result = await call(client, "sandbox_file_write", {
        sandbox_id: sandboxId,
        path: "/workspace/benchmark-payload.bin",
        data_b64: payload.toString("base64"),
      });
      assert.equal(result.size_bytes, payload.byteLength);
      assert.equal(result.sha256, expectedSha256);
    } else {
      const result = await call(client, "sandbox_file_read", {
        sandbox_id: sandboxId,
        path: "/workspace/benchmark-payload.bin",
      });
      const bytes = Buffer.from(result.data_b64, "base64");
      assert.equal(result.size_bytes, payload.byteLength);
      assert.equal(bytes.byteLength, payload.byteLength);
      assert.equal(result.sha256, expectedSha256);
      assert.equal(sha256(bytes), expectedSha256);
    }
    const durationMs = performance.now() - started;
    return {
      operation,
      status: "passed",
      duration_ms: durationMs,
      bytes: payload.byteLength,
      sha256: expectedSha256,
      throughput_mib_per_second: payload.byteLength / 1024 / 1024 / (durationMs / 1000),
    };
  } catch (error) {
    return {
      operation,
      status: statusForError(error),
      duration_ms: performance.now() - started,
      bytes: payload.byteLength,
      sha256: expectedSha256,
      error: sanitizeError(error),
    };
  }
}

async function closeClient(session, report) {
  await session.client.close().catch(() => undefined);
  await waitFor(
    async () => session.transport.pid,
    (pid) => pid === null,
    "stdio server exit after EOF",
    20_000,
  );
  const stderr = session.stderr();
  if (stderr === "") {
    report.host_resource_limits = { status: "systemd-cgroup-confirmed", stderr_warning: null };
  } else if (stderr === cgroupFallbackWarning) {
    report.host_resource_limits = {
      status: "unavailable",
      stderr_warning: cgroupFallbackWarning.trim(),
    };
  } else {
    throw new Error(`successful stdio server wrote unexpected stderr: ${sanitizeError(stderr)}`);
  }
}

async function runBenchmark() {
  const report = createBenchmarkReport();
  let reportWriteQueue = Promise.resolve();
  const persist = () => {
    const snapshot = JSON.parse(JSON.stringify(report));
    reportWriteQueue = reportWriteQueue
      .catch(() => undefined)
      .then(() => writeBenchmarkReport(outputPath, snapshot));
    return reportWriteQueue;
  };
  let scratch = null;
  let session = null;
  let serverPid = null;
  let execSandboxId = null;
  let execWorkerPid = null;
  let execMonitorPromise = null;
  let abortRemainingWork = false;
  let interruptionSignal = null;
  const trackedWorkerPids = new Set();

  process.once("SIGTERM", () => {
    interruptionSignal = "SIGTERM";
    abortRemainingWork = true;
    markBenchmarkInterrupted(report, interruptionSignal);
    void persist().catch((error) => {
      report.cleanup.failures.push({
        phase: "interrupt_report_write",
        error: sanitizeError(error),
      });
    });
  });

  await persist();
  try {
    report.environment = await collectHostMetadata();
    assert.equal(report.environment.platform, "linux", "benchmark requires Linux /proc");
    assert.equal(report.environment.architecture, "x64", "benchmark requires an x86_64 host");
    const image = await prepareImageCache();
    scratch = image.scratch;
    report.runtime = {
      id: "unkernel",
      version: image.manifest.runtime_version,
      source_commit: image.manifest.source_commits[0],
    };
    report.image = {
      id: image.manifest.id,
      architecture: image.manifest.arch,
      image_digest: image.manifest.image_digest,
      manifest_sha256: image.manifest_sha256,
      rootfs: {
        file: image.manifest.rootfs.file,
        size_bytes: image.rootfs.rootfs_bytes,
        sha256: image.rootfs.rootfs_sha256,
      },
    };
    session = await startClient(image.dataDirectory);
    serverPid = session.transport.pid;
    assert.equal(typeof serverPid, "number", "stdio server PID is unavailable");
    const capabilities = await call(session.client, "sandbox_capabilities");
    assert.ok(
      capabilities.runtimes.some(
        (runtime) => runtime.id === "unkernel" && runtime.images.includes(imageId),
      ),
    );

    for (let index = 0; index < bootCycleTarget; index += 1) {
      if (abortRemainingWork) {
        report.cold_boot_destroy.samples.push(notRunSample(index, "benchmark interrupted"));
        continue;
      }
      const sample = await bootCycle(session.client, serverPid, index, report, trackedWorkerPids);
      report.cold_boot_destroy.samples.push(sample);
      await persist();
      if (!sample.cleanup_confirmed) {
        abortRemainingWork = true;
        report.cleanup.failures.push({
          phase: "cold_boot_destroy",
          index,
          error: sample.cleanup_error ?? "worker shutdown was not confirmed",
        });
      }
    }

    if (abortRemainingWork) {
      for (let index = 0; index < execSampleTarget; index += 1) {
        report.guest_exec.samples.push(
          notRunSample(index, "aborted after unconfirmed worker cleanup"),
        );
      }
      report.file_transfer.upload = {
        operation: "write",
        status: "not_run",
        duration_ms: null,
        bytes: transferBytes,
        error: "aborted after unconfirmed worker cleanup",
      };
      report.file_transfer.download = {
        operation: "read",
        status: "not_run",
        duration_ms: null,
        bytes: transferBytes,
        error: "aborted after unconfirmed worker cleanup",
      };
    } else {
      const created = await call(session.client, "sandbox_create", {
        runtime: "unkernel",
        image: imageId,
      });
      execSandboxId = created.sandbox.sandbox_id;
      execWorkerPid = await waitForWorker(serverPid);
      trackedWorkerPids.add(execWorkerPid);
      execMonitorPromise = observeWorkerUntilExit(
        serverPid,
        execWorkerPid,
        report.worker_observations.samples,
        "workload",
      );
      const ready = await waitSandboxReady(session.client, execSandboxId);
      assert.equal(ready.arch, "aarch64");

      for (let index = 0; index < execSampleTarget; index += 1) {
        if (abortRemainingWork) {
          for (let remaining = index; remaining < execSampleTarget; remaining += 1) {
            report.guest_exec.samples.push(notRunSample(remaining, "benchmark interrupted"));
          }
          break;
        }
        report.guest_exec.samples.push(
          await execSample(
            session.client,
            execSandboxId,
            execWorkerPid,
            index,
            report.worker_observations.samples,
          ),
        );
        await persist();
      }

      if (abortRemainingWork) {
        report.file_transfer.upload = {
          operation: "write",
          status: "not_run",
          duration_ms: null,
          bytes: transferBytes,
          error: "benchmark interrupted",
        };
        report.file_transfer.download = {
          operation: "read",
          status: "not_run",
          duration_ms: null,
          bytes: transferBytes,
          error: "benchmark interrupted",
        };
      } else {
        const payload = Buffer.alloc(transferBytes, 0x42);
        const payloadSha256 = sha256(payload);
        report.file_transfer.payload_sha256 = payloadSha256;
        report.file_transfer.upload = await transferSample(
          session.client,
          execSandboxId,
          "write",
          payload,
          payloadSha256,
        );
        await persist();
        report.file_transfer.download = await transferSample(
          session.client,
          execSandboxId,
          "read",
          payload,
          payloadSha256,
        );
        await persist();
      }
      await destroySandbox(
        session.client,
        serverPid,
        execSandboxId,
        execWorkerPid,
        execMonitorPromise,
      );
      execSandboxId = null;
      execWorkerPid = null;
      execMonitorPromise = null;
    }
  } catch (error) {
    if (report.status !== "aborted") report.status = "failed";
    report.fatal_error ??= sanitizeError(error);
    while (report.cold_boot_destroy.samples.length < bootCycleTarget) {
      report.cold_boot_destroy.samples.push(
        notRunSample(report.cold_boot_destroy.samples.length, report.fatal_error),
      );
    }
    while (report.guest_exec.samples.length < execSampleTarget) {
      report.guest_exec.samples.push(
        notRunSample(report.guest_exec.samples.length, report.fatal_error),
      );
    }
    report.file_transfer.upload ??= {
      operation: "write",
      status: "not_run",
      duration_ms: null,
      bytes: transferBytes,
      error: report.fatal_error,
    };
    report.file_transfer.download ??= {
      operation: "read",
      status: "not_run",
      duration_ms: null,
      bytes: transferBytes,
      error: report.fatal_error,
    };
  } finally {
    if (session && serverPid !== null && execSandboxId !== null) {
      try {
        let canDestroy = true;
        if (execWorkerPid === null) {
          const pids = await workerPids(serverPid);
          if (pids.length > 1) {
            canDestroy = false;
            report.cleanup.failures.push({
              phase: "exec_sandbox",
              error: "multiple workers appeared during benchmark startup cleanup",
            });
          } else if (pids.length === 1) {
            execWorkerPid = pids[0];
            trackedWorkerPids.add(execWorkerPid);
            execMonitorPromise = observeWorkerUntilExit(
              serverPid,
              execWorkerPid,
              report.worker_observations.samples,
              "startup-cleanup",
            );
          }
        }
        if (canDestroy) {
          await destroySandbox(
            session.client,
            serverPid,
            execSandboxId,
            execWorkerPid,
            execMonitorPromise,
          );
          execSandboxId = null;
        }
      } catch (error) {
        report.cleanup.failures.push({
          phase: "exec_sandbox",
          error: sanitizeError(error),
        });
      }
    }
    if (session && serverPid !== null) {
      try {
        await cleanupUnidentifiedSandboxes(session.client, serverPid, report, trackedWorkerPids);
      } catch (error) {
        report.cleanup.failures.push({
          phase: "remaining_workers",
          error: sanitizeError(error),
        });
      }
    }
    if (session) {
      try {
        await closeClient(session, report);
      } catch (error) {
        report.cleanup.failures.push({
          phase: "stdio_server",
          error: sanitizeError(error),
        });
      }
    }
    if (scratch !== null)
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);

    const exitedPids = new Set(
      report.worker_observations.samples
        .filter((sample) => sample.exit_confirmed === true)
        .map((sample) => sample.pid),
    );
    report.cleanup.tracked_worker_pids = [...trackedWorkerPids].sort((a, b) => a - b);
    report.cleanup.workers_confirmed_stopped = exitedPids.size;
    report.cleanup.state =
      report.cleanup.failures.length === 0 &&
      [...trackedWorkerPids].every((pid) => exitedPids.has(pid))
        ? "confirmed"
        : "pending";
    if (interruptionSignal !== null) {
      report.status = "aborted";
    } else if (
      report.status === "running" &&
      report.cold_boot_destroy.samples.every((sample) => sample.status === "passed") &&
      report.guest_exec.samples.every((sample) => sample.status === "passed") &&
      report.file_transfer.upload?.status === "passed" &&
      report.file_transfer.download?.status === "passed" &&
      report.cleanup.state === "confirmed"
    ) {
      report.status = "passed";
    } else if (report.status === "running") {
      report.status = "failed";
    }
    finalizeBenchmarkReport(report);
    if (report.status === "passed") validateBenchmarkReport(report);
    await persist();
    await reportWriteQueue;
  }
  if (report.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runBenchmark();
}
