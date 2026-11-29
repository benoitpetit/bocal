import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { markBenchmarkInterrupted, writeBenchmarkReport } from "./benchmark-report.mjs";

test("a run replaces an older green report immediately and persists SIGTERM status", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bocal-benchmark-report-"));
  const output = join(directory, "report.json");
  try {
    await writeFile(output, JSON.stringify({ status: "passed" }));
    const report = { status: "running", samples: [], cleanup: { state: "not_started" } };
    await writeBenchmarkReport(output, report);
    assert.equal(JSON.parse(await readFile(output, "utf8")).status, "running");

    markBenchmarkInterrupted(report, "SIGTERM", "2026-11-28T01:00:00.000Z");
    await writeBenchmarkReport(output, report);
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {
      status: "aborted",
      samples: [],
      cleanup: { state: "pending" },
      interruption_signal: "SIGTERM",
      interrupted_at_utc: "2026-11-28T01:00:00.000Z",
      fatal_error: "Benchmark interrupted by SIGTERM",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
