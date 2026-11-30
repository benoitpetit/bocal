export * from "./frames.js";
export * from "./runtime.js";

export const BROWSER_WORKER_PROFILE = {
  id: "browser-worker",
  kind: "linux-wasm-browser",
  arch: "aarch64",
  isolation: "wasm",
  capabilities: ["shell.exec", "fs.read", "fs.write", "fs.list", "network.none"],
} as const;
