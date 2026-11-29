import assert from "node:assert/strict";
import test from "node:test";
import {
  createBenchmarkReport,
  finalizeBenchmarkReport,
  validateBenchmarkReport,
} from "./benchmark-unkernel.mjs";

test("final report retains runtime identity, distributions, outcomes, and RSS through worker exit", () => {
  const report = createBenchmarkReport({ startedAt: "2026-11-29T00:00:00.000Z" });
  report.status = "failed";
  report.cold_boot_destroy.target_sample_count = 4;
  report.guest_exec.target_sample_count = 4;
  report.environment = {
    platform: "linux",
    architecture: "x64",
    kernel_release: "test-kernel",
    node_version: "v26.13.1",
    pnpm_version: "11.29.0",
    cpu_model: "test CPU",
    cpu_count: 12,
    logical_cpu_count: 12,
    memory_total_bytes: 16_000_000_000,
  };
  report.runtime = {
    id: "unkernel",
    version: "0.2.0-261128-df6d726",
    source_commit: "df6d726178d9f37b141a8f3af5f355cc36590f67",
  };
  report.image = {
    id: "bocal-unkernel-aarch64-v1",
    architecture: "aarch64",
    image_digest: "a".repeat(64),
    manifest_sha256: "b".repeat(64),
    rootfs: { file: "bocal.erofs", size_bytes: 100, sha256: "c".repeat(64) },
  };
  report.cold_boot_destroy.samples = [
    {
      index: 0,
      status: "passed",
      boot_status: "passed",
      boot_duration_ms: 100,
      destroy_status: "passed",
      destroy_duration_ms: 10,
      duration_ms: 110,
      cleanup_confirmed: true,
    },
    {
      index: 1,
      status: "failed",
      boot_status: "failed",
      boot_duration_ms: 80,
      destroy_status: "passed",
      destroy_duration_ms: 8,
      duration_ms: 88,
      cleanup_confirmed: true,
      error: "boot rejected",
    },
    {
      index: 2,
      status: "timeout",
      boot_status: "timeout",
      boot_duration_ms: 200,
      destroy_status: "timeout",
      destroy_duration_ms: null,
      duration_ms: 200,
      cleanup_confirmed: false,
      error: "boot timeout",
    },
    {
      index: 3,
      status: "not_run",
      boot_status: "not_run",
      boot_duration_ms: null,
      destroy_status: "not_run",
      destroy_duration_ms: null,
      duration_ms: null,
      cleanup_confirmed: null,
      error: "interrupted",
    },
  ];
  report.guest_exec.samples = [
    { index: 0, status: "passed", duration_ms: 3, cleanup_confirmed: true },
    { index: 1, status: "failed", duration_ms: 8, cleanup_confirmed: true, error: "exit code 7" },
    {
      index: 2,
      status: "timeout",
      duration_ms: 20,
      cleanup_confirmed: true,
      error: "job deadline",
    },
    {
      index: 3,
      status: "not_run",
      duration_ms: null,
      cleanup_confirmed: null,
      error: "interrupted",
    },
  ];
  report.worker_observations.samples = [
    {
      phase: "boot",
      pid: 42,
      elapsed_ms: 0,
      state: "running",
      rss_bytes: 100,
      peak_rss_bytes: 100,
      cpu_ticks: 1,
    },
    {
      phase: "shutdown",
      pid: 42,
      elapsed_ms: 120,
      state: "running",
      rss_bytes: 120,
      peak_rss_bytes: 130,
      cpu_ticks: 2,
    },
    {
      phase: "exit",
      pid: 42,
      elapsed_ms: 130,
      state: "exited",
      rss_bytes: null,
      peak_rss_bytes: null,
      cpu_ticks: null,
      exit_confirmed: true,
    },
  ];
  report.cleanup = {
    state: "confirmed",
    tracked_worker_pids: [42],
    workers_confirmed_stopped: 1,
    failures: [],
  };
  report.host_resource_limits = {
    status: "unavailable",
    stderr_warning:
      "bocal: systemd cgroup limits unavailable; this worker has no per-worker host resource quotas.",
  };

  finalizeBenchmarkReport(report);

  assert.equal(report.runtime.id, "unkernel");
  assert.equal(report.image.architecture, "aarch64");
  assert.equal(report.host_resource_limits.status, "unavailable");
  assert.equal(report.cold_boot_destroy.summary.sample_count, 4);
  assert.equal(report.cold_boot_destroy.summary.failed_count, 1);
  assert.equal(report.cold_boot_destroy.summary.timeout_count, 1);
  assert.equal(report.cold_boot_destroy.summary.not_run_count, 1);
  assert.equal(report.cold_boot_destroy.boot_duration_summary.duration_observation_count, 3);
  assert.equal(report.cold_boot_destroy.destroy_duration_summary.timeout_count, 1);
  assert.equal(report.guest_exec.summary.failed_count, 1);
  assert.equal(report.guest_exec.summary.timeout_count, 1);
  assert.equal(report.guest_exec.summary.not_run_count, 1);
  assert.deepEqual(report.worker_observations.samples.at(-1), {
    phase: "exit",
    pid: 42,
    elapsed_ms: 130,
    state: "exited",
    rss_bytes: null,
    peak_rss_bytes: null,
    cpu_ticks: null,
    exit_confirmed: true,
  });
  assert.equal(validateBenchmarkReport(report), true);
});

test("report validation rejects a worker series without confirmed exit evidence", () => {
  const report = createBenchmarkReport();
  report.status = "passed";
  report.environment = { platform: "linux", architecture: "x64" };
  report.runtime = {
    id: "unkernel",
    version: "0.2.0-261128-df6d726",
    source_commit: "df6d726178d9f37b141a8f3af5f355cc36590f67",
  };
  report.image = {
    id: "bocal-unkernel-aarch64-v1",
    architecture: "aarch64",
    image_digest: "a".repeat(64),
    manifest_sha256: "b".repeat(64),
  };
  report.worker_observations.samples = [
    {
      phase: "boot",
      pid: 42,
      elapsed_ms: 0,
      state: "running",
      rss_bytes: 100,
      peak_rss_bytes: 100,
      cpu_ticks: 1,
    },
  ];
  report.cleanup = {
    state: "confirmed",
    tracked_worker_pids: [42],
    workers_confirmed_stopped: 1,
    failures: [],
  };

  assert.throws(() => validateBenchmarkReport(report), /confirmed worker exit/i);
});
