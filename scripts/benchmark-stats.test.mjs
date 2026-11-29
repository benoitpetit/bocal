import assert from "node:assert/strict";
import test from "node:test";
import { percentile, summarizeDurationField, summarizeSamples } from "./benchmark-stats.mjs";

test("percentile uses documented linear interpolation", () => {
  assert.equal(percentile([10, 20, 30, 40], 0.5), 25);
  assert.equal(percentile([10, 20, 30, 40], 0.95), 38.5);
});

test("30-sample series preserves failures and timeouts in its p95 population", () => {
  const samples = Array.from({ length: 30 }, (_, index) => ({
    index,
    status: "passed",
    duration_ms: 10 + index,
    cleanup_confirmed: true,
  }));
  samples[3] = {
    ...samples[3],
    status: "failed",
    error: "guest returned a non-zero exit code",
  };
  samples[12] = { ...samples[12], status: "timeout", error: "guest execution timed out" };
  samples[21] = { ...samples[21], cleanup_confirmed: false };

  const summary = summarizeSamples(samples);

  assert.equal(summary.sample_count, 30);
  assert.equal(summary.duration_observation_count, 30);
  assert.equal(summary.passed_count, 28);
  assert.equal(summary.failed_count, 1);
  assert.equal(summary.timeout_count, 1);
  assert.equal(summary.not_run_count, 0);
  assert.equal(summary.cleanup_failure_count, 1);
  assert.equal(summary.percentiles_include_failed_and_timed_out, true);
  assert.equal(summary.durations_ms.p95, 37.55);
  assert.deepEqual(summary.samples, samples);
});

test("not-run samples remain visible but are excluded from duration percentiles", () => {
  const samples = [
    { index: 0, status: "passed", duration_ms: 10 },
    { index: 1, status: "not_run", duration_ms: null, error: "image unavailable" },
  ];

  const summary = summarizeSamples(samples);

  assert.equal(summary.sample_count, 2);
  assert.equal(summary.duration_observation_count, 1);
  assert.equal(summary.not_run_count, 1);
  assert.equal(summary.durations_ms.p95, 10);
  assert.deepEqual(summary.samples, samples);
});

test("stage summaries preserve parent failures when that stage has no duration", () => {
  const samples = [
    { index: 0, status: "passed", boot_duration_ms: 10, cleanup_confirmed: true },
    { index: 1, status: "failed", boot_duration_ms: 20, cleanup_confirmed: true },
    { index: 2, status: "failed", boot_duration_ms: null, cleanup_confirmed: false },
    { index: 3, status: "not_run", boot_duration_ms: null },
  ];

  const summary = summarizeDurationField(samples, "boot_duration_ms");

  assert.equal(summary.sample_count, 4);
  assert.equal(summary.duration_observation_count, 2);
  assert.equal(summary.passed_count, 1);
  assert.equal(summary.failed_count, 2);
  assert.equal(summary.not_run_count, 1);
  assert.equal(summary.cleanup_failure_count, 1);
  assert.equal(summary.durations_ms.p95, 19.5);
  assert.deepEqual(
    summary.samples.map(({ status, parent_status, duration_ms }) => ({
      status,
      parent_status,
      duration_ms,
    })),
    [
      { status: "passed", parent_status: "passed", duration_ms: 10 },
      { status: "failed", parent_status: "failed", duration_ms: 20 },
      { status: "failed", parent_status: "failed", duration_ms: null },
      { status: "not_run", parent_status: "not_run", duration_ms: null },
    ],
  );
});

test("stage summaries keep failed boot outcomes separate from unrun durations", () => {
  const samples = [
    { index: 0, status: "passed", boot_status: "passed", boot_duration_ms: 10 },
    { index: 1, status: "timeout", boot_status: "timeout", boot_duration_ms: null },
    { index: 2, status: "failed", boot_status: "failed", boot_duration_ms: 0 },
    { index: 3, status: "not_run", boot_status: "not_run", boot_duration_ms: null },
  ];

  const summary = summarizeDurationField(samples, "boot_duration_ms", "boot_status");

  assert.equal(summary.sample_count, 4);
  assert.equal(summary.duration_observation_count, 2);
  assert.equal(summary.passed_count, 1);
  assert.equal(summary.failed_count, 1);
  assert.equal(summary.timeout_count, 1);
  assert.equal(summary.not_run_count, 1);
  assert.equal(summary.cleanup_failure_count, 0);
  assert.deepEqual(
    summary.samples.map(({ status, duration_ms }) => ({ status, duration_ms })),
    [
      { status: "passed", duration_ms: 10 },
      { status: "timeout", duration_ms: null },
      { status: "failed", duration_ms: 0 },
      { status: "not_run", duration_ms: null },
    ],
  );
});

test("invalid durations and statuses are rejected rather than hidden", () => {
  assert.throws(() => summarizeSamples([{ status: "failed", duration_ms: -1 }]), /duration/);
  assert.throws(() => summarizeSamples([{ status: "mystery", duration_ms: 1 }]), /status/);
  assert.equal(percentile([], 0.95), null);
});
