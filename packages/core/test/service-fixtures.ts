import { SandboxManager } from "../src/index.js";
import {
  flushPromises,
  ManualClock,
  makeRuntimeAdapter,
  RUNTIME_ID,
  readyGuest,
} from "./helpers.js";
import { makePolicy } from "./test-utils.js";

export async function makeReadySandbox() {
  const runtime = makeRuntimeAdapter();
  const clock = new ManualClock();
  const policy = makePolicy();
  const manager = new SandboxManager({
    adapter: runtime.adapter,
    policy,
    clock,
    idFactory: () => "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
  });
  const sandbox = await manager.create("owner-a", { runtime: RUNTIME_ID });
  runtime.readyGate.resolve(readyGuest());
  await flushPromises();
  return { runtime, clock, policy, manager, sandbox };
}
