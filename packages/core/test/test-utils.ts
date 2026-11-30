import { PolicyEngine } from "../src/index.js";
import { IMAGE_ID, RUNTIME_ID } from "./helpers.js";

export function makePolicy(maxSandboxes = 1, maxConcurrentJobs = 1) {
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
    maxConcurrentJobs,
  });
}
