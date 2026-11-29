import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeBenchmarkReport(path, report) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, path);
}

export function markBenchmarkInterrupted(report, signal, timestamp = new Date().toISOString()) {
  report.status = "aborted";
  report.interruption_signal = signal;
  report.interrupted_at_utc = timestamp;
  report.fatal_error = `Benchmark interrupted by ${signal}`;
  if (report.cleanup) report.cleanup.state = "pending";
  return report;
}
