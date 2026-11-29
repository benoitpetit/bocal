import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { UnkernelRuntimeAdapter } from "../dist/index.js";

const adapter = new UnkernelRuntimeAdapter({ hostResourceLimits: "disabled" });
const sandboxId = randomUUID();
const instance = await adapter.create(
  {
    sandbox_id: sandboxId,
    runtime: "unkernel",
    image: "bocal-unkernel-aarch64-v1",
    memory_mib: 256,
    ttl_ms: 60_000,
    limits: adapter.describe().limits,
    generation: 1,
  },
  new AbortController().signal,
);

let destroyed = false;
try {
  let guest;
  try {
    guest = await instance.ready(new AbortController().signal);
  } catch (error) {
    process.stderr.write(
      `worker startup diagnostics: ${JSON.stringify({
        pid: instance.workerPid,
        exit: await instance.waitForWorkerExit(),
        failure: instance.supervisor.failure,
        stderr: instance.supervisor.stderrTail,
      })}\n`,
    );
    throw error;
  }
  assert.deepEqual(
    { arch: guest.arch, guest_protocol: guest.guest_protocol, image_id: guest.image_id },
    {
      arch: "aarch64",
      guest_protocol: "GSP/0.2",
      image_id: "bocal-unkernel-aarch64-v1",
    },
  );
  assert.ok(instance.workerPid && instance.workerPid > 0, "worker process is running");
  assert.deepEqual(await instance.health(), { status: "healthy" });

  const uname = await instance.exec(
    {
      job_id: randomUUID(),
      command: "uname -m",
      cwd: "/workspace",
      env: {},
      timeout_ms: 10_000,
      max_output_bytes: 1024,
    },
    new AbortController().signal,
  );
  assert.equal(Buffer.from(uname.stdout_b64, "base64").toString("utf8").trim(), "aarch64");
  assert.equal(uname.termination, "normal");

  const path = `/workspace/.bocal-adapter-${sandboxId}.bin`;
  const fileBytes = Uint8Array.from({ length: 65_539 }, (_, index) => (index * 37) & 0xff);
  await instance.writeFile(path, fileBytes, false, new AbortController().signal);
  assert.deepEqual(await instance.readFile(path, new AbortController().signal), fileBytes);
  const listing = await instance.listFiles("/workspace", null, 100, new AbortController().signal);
  assert.ok(listing.entries.some((entry) => entry.name === path.split("/").at(-1)));

  const jobId = randomUUID();
  const sleeping = instance.exec(
    {
      job_id: jobId,
      command: "sleep 30",
      cwd: "/workspace",
      env: {},
      timeout_ms: 30_000,
      max_output_bytes: 1024,
    },
    new AbortController().signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await instance.cancel(jobId), "process_group_stopped");
  assert.equal((await sleeping).termination, "cancelled");

  assert.equal(await instance.destroy(), "runtime_stopped");
  destroyed = true;
  const exit = await instance.waitForWorkerExit();
  assert.equal(exit.signal, null);
  if (exit.code !== 0) {
    process.stderr.write(
      `worker exit diagnostics: ${JSON.stringify({
        failure: instance.supervisor.failure,
        stderr: instance.supervisor.stderrTail,
      })}\n`,
    );
  }
  assert.equal(exit.code, 0);

  const manifest = JSON.parse(
    await readFile(new URL("../../../images/unkernel-aarch64-v1/manifest.json", import.meta.url), "utf8"),
  );
  assert.equal(guest.image_digest, manifest.image_digest);
  process.stdout.write("real Unkernel adapter: AArch64 GSP/0.2, exec, cancel, file transfer, list, health, and confirmed worker exit passed\n");
} finally {
  if (!destroyed) await instance.destroy();
}
