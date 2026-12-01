import { BROWSER_WORKER_CAPABILITIES } from "@bocal/protocol";

export * from "./frames.js";
export * from "./runtime.js";

export const BROWSER_WORKER_PROFILE = {
  id: "browser-worker",
  kind: "linux-wasm-browser",
  arch: "aarch64",
  isolation: "wasm",
  capabilities: [...BROWSER_WORKER_CAPABILITIES],
} as const;
