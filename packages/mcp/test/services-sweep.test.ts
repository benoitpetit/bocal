import { JobManager } from "@bocal/core";
import { MockRuntimeAdapter } from "@bocal/runtime-mock";
import { describe, expect, it, vi } from "vitest";
import { createBocalServices } from "../src/index.js";

describe("daemon reconciliation", () => {
  it("sweeps overdue jobs on the same interval as expired sandboxes", async () => {
    const sweep = vi.spyOn(JobManager.prototype, "sweepTimeouts");
    const services = createBocalServices({
      adapter: new MockRuntimeAdapter(),
      logLevel: "silent",
      sweepIntervalMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sweep).toHaveBeenCalled();
    sweep.mockRestore();
    await services.shutdown();
  });
});
