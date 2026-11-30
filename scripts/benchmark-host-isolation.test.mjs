import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildHostIsolationReport,
  validateHostIsolationReport,
} from "./benchmark-host-isolation.mjs";

const samples = [
  { mode: "disabled", bootMs: 1200, destroyMs: 30, isolation: "disabled" },
  { mode: "required", bootMs: 1450, destroyMs: 40, isolation: "active" },
];

test("host isolation benchmark reports both profiles and their delta", () => {
  const report = buildHostIsolationReport(samples);
  assert.deepEqual(
    report.profiles.map((profile) => profile.mode),
    ["disabled", "required"],
  );
  assert.equal(report.bootDeltaMs, 250);
  assert.equal(validateHostIsolationReport(report), true);
});

test("host isolation benchmark rejects missing or inconsistent samples", () => {
  const report = buildHostIsolationReport([
    { mode: "disabled", bootMs: 1200, destroyMs: 30, isolation: "disabled" },
  ]);
  assert.equal(validateHostIsolationReport(report), false);
  assert.equal(
    validateHostIsolationReport({
      ...buildHostIsolationReport(samples),
      bootDeltaMs: -1,
    }),
    false,
  );
});
