#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
  probeSystemdResourceControls,
  probeWorkerSandbox,
  systemctlPath,
  systemdManagerEnvironment,
  systemdRunPath,
  UnkernelRuntimeAdapter,
} from "../packages/runtime-unkernel/dist/index.js";

const MODES = ["disabled", "required"];

export function buildHostIsolationReport(samples) {
  const profiles = MODES.map((mode) => {
    const sample = samples.find((entry) => entry.mode === mode);
    return sample
      ? {
          mode: sample.mode,
          bootMs: sample.bootMs,
          destroyMs: sample.destroyMs,
          isolation: sample.isolation,
        }
      : { mode, bootMs: null, destroyMs: null, isolation: "unavailable" };
  });
  const baseline = profiles[0];
  const hardened = profiles[1];
  return {
    profiles,
    bootDeltaMs:
      baseline.bootMs !== null && hardened.bootMs !== null
        ? hardened.bootMs - baseline.bootMs
        : null,
  };
}

export function validateHostIsolationReport(report) {
  if (!Array.isArray(report?.profiles) || report.profiles.length !== MODES.length) return false;
  for (const [index, profile] of report.profiles.entries()) {
    if (profile.mode !== MODES[index]) return false;
    if (profile.bootMs === null || profile.destroyMs === null) return false;
    if (
      !Number.isFinite(profile.bootMs) ||
      profile.bootMs <= 0 ||
      !Number.isFinite(profile.destroyMs) ||
      profile.destroyMs < 0
    ) {
      return false;
    }
  }
  return Number.isFinite(report.bootDeltaMs) && report.bootDeltaMs >= 0;
}

async function measure(mode) {
  const adapter = new UnkernelRuntimeAdapter({ hostIsolation: mode });
  const options = {
    sandbox_id: randomUUID(),
    runtime: "unkernel",
    image: "bocal-unkernel-aarch64-v1",
    memory_mib: 96,
    ttl_ms: 60_000,
    limits: adapter.describe().limits,
    generation: 1,
  };
  const signal = new AbortController().signal;
  const instance = await adapter.create(options, signal);
  const bootStart = performance.now();
  const guest = await instance.ready(signal);
  const bootMs = Math.max(1, Math.round(performance.now() - bootStart));
  const destroyStart = performance.now();
  const evidence = await instance.destroy();
  const destroyMs = Math.max(0, Math.round(performance.now() - destroyStart));
  if (evidence !== "runtime_stopped" || guest.arch !== "aarch64") {
    throw new Error(`Host isolation benchmark did not confirm ${mode} worker cleanup.`);
  }
  return { mode, bootMs, destroyMs, isolation: instance.hostIsolationStatus };
}

async function main() {
  const systemdRun = systemdRunPath();
  const systemctl = systemctlPath();
  const managerEnvironment = systemdManagerEnvironment(process.env);
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    !systemdRun ||
    !systemctl ||
    !(await probeSystemdResourceControls(systemdRun, systemctl, managerEnvironment)) ||
    !(await probeWorkerSandbox(managerEnvironment))
  ) {
    process.stdout.write(
      `${JSON.stringify({ status: "NOT_RUN", reason: "hardened host isolation unavailable" })}\n`,
    );
    return;
  }

  const samples = [];
  for (const mode of MODES) {
    samples.push(await measure(mode));
  }
  const report = buildHostIsolationReport(samples);
  if (!validateHostIsolationReport(report)) {
    throw new Error(`Invalid host isolation benchmark report: ${JSON.stringify(report)}`);
  }
  process.stdout.write(`${JSON.stringify({ status: "OK", ...report })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
