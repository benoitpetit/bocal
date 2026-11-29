const SAMPLE_STATUSES = new Set(["passed", "failed", "timeout", "not_run"]);

export function percentile(values, quantile) {
  if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1) {
    throw new RangeError("quantile must be between 0 and 1");
  }
  if (!Array.isArray(values)) throw new TypeError("values must be an array");
  if (values.length === 0) return null;
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new TypeError("percentile values must be finite non-negative numbers");
  }

  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * quantile;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  if (lowerIndex === upperIndex) return sorted[lowerIndex];
  const fraction = position - lowerIndex;
  return sorted[lowerIndex] + (sorted[upperIndex] - sorted[lowerIndex]) * fraction;
}

export function summarizeSamples(samples) {
  if (!Array.isArray(samples)) throw new TypeError("samples must be an array");

  for (const [index, sample] of samples.entries()) {
    if (!sample || !SAMPLE_STATUSES.has(sample.status)) {
      throw new TypeError(`sample ${index} has an invalid status`);
    }
    if (sample.status === "not_run") {
      if (sample.duration_ms !== null) {
        throw new TypeError(`sample ${index} marked not_run must have a null duration`);
      }
    } else if (
      sample.duration_ms !== null &&
      (!Number.isFinite(sample.duration_ms) || sample.duration_ms < 0)
    ) {
      throw new TypeError(`sample ${index} must have a finite non-negative duration`);
    }
  }

  const durations = samples
    .filter((sample) => sample.duration_ms !== null)
    .map((sample) => sample.duration_ms);
  const sum = durations.reduce((total, value) => total + value, 0);
  const counts = {
    passed_count: samples.filter((sample) => sample.status === "passed").length,
    failed_count: samples.filter((sample) => sample.status === "failed").length,
    timeout_count: samples.filter((sample) => sample.status === "timeout").length,
    not_run_count: samples.filter((sample) => sample.status === "not_run").length,
    cleanup_failure_count: samples.filter((sample) => sample.cleanup_confirmed === false).length,
  };

  return {
    sample_count: samples.length,
    duration_observation_count: durations.length,
    ...counts,
    percentiles_include_failed_and_timed_out: true,
    percentile_method: "linear interpolation at (n - 1) * quantile",
    durations_ms: durations.length
      ? {
          min: Math.min(...durations),
          mean: sum / durations.length,
          p50: percentile(durations, 0.5),
          p95: percentile(durations, 0.95),
          p99: percentile(durations, 0.99),
          max: Math.max(...durations),
        }
      : null,
    samples: samples.map((sample) => ({ ...sample })),
  };
}

export function summarizeDurationField(samples, field, statusField = "status") {
  if (typeof field !== "string" || field.length === 0) {
    throw new TypeError("field must be a non-empty string");
  }

  if (!Array.isArray(samples)) throw new TypeError("samples must be an array");
  const projected = samples.map((sample, index) => {
    if (!sample || !SAMPLE_STATUSES.has(sample.status)) {
      throw new TypeError(`sample ${index} has an invalid status`);
    }
    const duration = sample[field] ?? null;
    const observed = duration !== null && duration !== undefined;
    const status = sample[statusField] ?? sample.status;
    if (!SAMPLE_STATUSES.has(status)) {
      throw new TypeError(`sample ${index} has an invalid ${statusField}`);
    }
    if (status === "not_run" && observed) {
      throw new TypeError(`sample ${index} marked not_run must have a null ${field}`);
    }
    if (observed && (!Number.isFinite(duration) || duration < 0)) {
      throw new TypeError(`sample ${index} must have a finite non-negative ${field}`);
    }
    return {
      index: sample.index ?? index,
      status,
      duration_ms: observed ? duration : null,
      cleanup_confirmed: sample.cleanup_confirmed,
      parent_status: sample.status,
    };
  });

  return summarizeSamples(projected);
}
