import { describe, expect, it } from "vitest";
import { CoreError, PolicyEngine } from "../src/index.js";
import { IMAGE_ID, makeRuntimeAdapter, RUNTIME_ID } from "./helpers.js";

function makePolicy(maxSandboxes = 1) {
  return new PolicyEngine({
    defaultRuntime: RUNTIME_ID,
    defaultImage: IMAGE_ID,
    allowedRuntimes: [RUNTIME_ID],
    allowedImages: [IMAGE_ID],
    allowedCapabilities: [
      "shell.exec",
      "shell.cancel",
      "fs.read",
      "fs.write",
      "fs.list",
      "network.none",
    ],
    maxSandboxes,
    maxMemoryMiB: 256,
    maxTtlMs: 3_600_000,
  });
}

describe("policy and capacity reservations", () => {
  it("resolves documented defaults without silently reducing requests", () => {
    const { descriptor } = makeRuntimeAdapter();
    const policy = makePolicy();
    const defaults = policy.resolveCreateOptions({}, descriptor);
    expect(defaults).toMatchObject({
      runtime: RUNTIME_ID,
      image: IMAGE_ID,
      memory_mib: 128,
      ttl_ms: 900_000,
      limits: {
        memory_mib: 128,
        ttl_ms: 900_000,
        max_exec_ms: 10_000,
        max_output_bytes: 65_536,
        max_file_bytes: 1_048_576,
        workspace_bytes: 33_554_432,
        max_processes: 32,
      },
    });
    expect(() => policy.resolveCreateOptions({ memory_mib: 257 }, descriptor)).toThrowError(
      expect.objectContaining({ code: "QUOTA_EXCEEDED" }),
    );
  });

  it("rejects runtime and image outside the operator allowlist", () => {
    const { descriptor } = makeRuntimeAdapter();
    const policy = makePolicy();

    expect(() => policy.resolveCreateOptions({ runtime: "other" }, descriptor)).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY" }),
    );
    expect(() => policy.resolveCreateOptions({ image: "remote-image" }, descriptor)).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY" }),
    );
  });

  it("applies explicit operator limits for exec, output, and file size", () => {
    const { descriptor } = makeRuntimeAdapter();
    const policy = new PolicyEngine({
      defaultRuntime: RUNTIME_ID,
      defaultImage: IMAGE_ID,
      allowedRuntimes: [RUNTIME_ID],
      allowedImages: [IMAGE_ID],
      allowedCapabilities: [
        "shell.exec",
        "shell.cancel",
        "fs.read",
        "fs.write",
        "fs.list",
        "network.none",
      ],
      maxSandboxes: 1,
      maxMemoryMiB: 256,
      maxTtlMs: 3_600_000,
      maxExecMs: 60_000,
      maxOutputBytes: 262_144,
      maxFileBytes: 4_194_304,
    });

    expect(policy.resolveCreateOptions({}, descriptor).limits).toMatchObject({
      max_exec_ms: 60_000,
      max_output_bytes: 262_144,
      max_file_bytes: 4_194_304,
    });
  });

  it("reserves sandbox slots and RAM atomically and releases only on runtime stop", () => {
    const policy = makePolicy(1);
    policy.reserve("owner-a", "sandbox-a", 128);

    expect(policy.reservationCount).toBe(1);
    expect(policy.reservedMemoryMiB).toBe(128);
    expect(() => policy.reserve("owner-a", "sandbox-b", 128)).toThrowError(CoreError);
    policy.release("sandbox-a", "process_group_stopped");
    expect(policy.reservationCount).toBe(1);
    policy.release("sandbox-a", "runtime_stopped");
    expect(policy.reservationCount).toBe(0);
    expect(policy.reservedMemoryMiB).toBe(0);
  });
});
