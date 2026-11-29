import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { UnkernelRuntimeAdapter } from "../dist/index.js";

const IMAGE_ID = "bocal-unkernel-aarch64-v1";
const IMAGE_DIGEST = JSON.parse(
  await readFile(new URL("../../../images/unkernel-aarch64-v1/manifest.json", import.meta.url), "utf8"),
).image_digest;
const MEMORY_MIB = 128;
const EXEC_LIMITS = { timeout_ms: 20_000, max_output_bytes: 1024 };

function createOptions(adapter) {
  return {
    sandbox_id: randomUUID(),
    runtime: "unkernel",
    image: IMAGE_ID,
    memory_mib: MEMORY_MIB,
    ttl_ms: 3_600_000,
    limits: adapter.describe().limits,
    generation: 1,
  };
}

async function createReady(adapter, trackedInstances, onInstanceCreated = () => {}) {
  const instance = await adapter.create(createOptions(adapter), new AbortController().signal);
  trackedInstances.add(instance);
  try {
    const ready = instance.ready(new AbortController().signal);
    const guest = await ready;
    assert.equal(guest.guest_protocol, "GSP/0.2");
    assert.equal(guest.arch, "aarch64");
    assert.equal(guest.image_id, IMAGE_ID);
    assert.equal(guest.image_digest, IMAGE_DIGEST);
    onInstanceCreated(instance);
    return { instance, guest };
  } catch (error) {
    const pid = instance.workerPid;
    let stopped = await instance.destroy();
    if (stopped !== "runtime_stopped") stopped = await instance.destroy();
    if (stopped !== "runtime_stopped") {
      throw new AggregateError([error], "Guest readiness failed and worker stop was not confirmed.");
    }
    if (pid !== undefined) {
      assert.deepEqual(await instance.waitForWorkerExit(), { code: 0, signal: null });
      assertNoProcess(pid, "failed-readiness");
    }
    trackedInstances.delete(instance);
    throw error;
  }
}

function assertNoProcess(pid, label) {
  assert.throws(
    () => process.kill(pid, 0),
    (error) => error?.code === "ESRCH",
    `${label} worker process ${pid} must no longer exist after close`,
  );
}

async function workerRssKiB(pid) {
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  const match = /^VmRSS:\s+(\d+) kB$/m.exec(status);
  return match ? Number(match[1]) : undefined;
}

function startRssSampler(pid) {
  const samples = [];
  let stopped = false;
  const finished = (async () => {
    while (!stopped) {
      const rss = await workerRssKiB(pid).catch(() => undefined);
      if (rss !== undefined) samples.push(rss);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const final = await workerRssKiB(pid).catch(() => undefined);
    if (final !== undefined) samples.push(final);
  })();
  return {
    samples,
    async stop() {
      stopped = true;
      await finished;
    },
  };
}

async function destroyAndAssertClosed(instance, label, trackedInstances) {
  const pid = instance.workerPid;
  assert.ok(Number.isInteger(pid) && pid > 0, `${label} worker PID must be observable for RSS sampling`);
  assert.equal(await instance.destroy(), "runtime_stopped", `${label} stop must be confirmed`);
  const exit = await instance.waitForWorkerExit();
  assert.deepEqual(exit, { code: 0, signal: null }, `${label} worker must exit cleanly`);
  assertNoProcess(pid, label);
  trackedInstances.delete(instance);
  return { pid, exit };
}

async function runGate3() {
    assert.equal(process.platform, "linux", "the dated Gate 3 measurement is Linux-only");
    assert.equal(process.arch, "x64", "the dated Gate 3 measurement is x86_64-only");
    const adapter = new UnkernelRuntimeAdapter();
    const descriptor = adapter.describe();
    assert.equal(descriptor.version, "0.2.0-261128-df6d726");
    assert.equal(descriptor.limits.memory_mib, 256);
    assert.equal(descriptor.limits.workspace_bytes, 67_108_864);
    const startedAt = performance.now();
    let isolationReport;
    let rssReport;
    const cycles = [];
    const trackedInstances = new Set();
    const samplers = [];

    try {
      const first = await createReady(adapter, trackedInstances);
      console.log("GATE3_PROGRESS first_vm_ready");
      const second = await createReady(adapter, trackedInstances);
      console.log("GATE3_PROGRESS two_vms_ready");
      const firstPid = first.instance.workerPid;
      const secondPid = second.instance.workerPid;
      assert.ok(firstPid && secondPid && firstPid !== secondPid);
      const firstSampler = startRssSampler(firstPid);
      const secondSampler = startRssSampler(secondPid);
      samplers.push(firstSampler, secondSampler);

      const markerPath = "/workspace/gate3-isolation.txt";
      const firstMarker = Buffer.from(`first-${randomUUID()}`);
      const secondMarker = Buffer.from(`second-${randomUUID()}`);
      await Promise.all([
        first.instance.writeFile(markerPath, firstMarker, false, new AbortController().signal),
        second.instance.writeFile(markerPath, secondMarker, false, new AbortController().signal),
      ]);
      assert.deepEqual(
        Buffer.from(await first.instance.readFile(markerPath, new AbortController().signal)),
        firstMarker,
      );
      assert.deepEqual(
        Buffer.from(await second.instance.readFile(markerPath, new AbortController().signal)),
        secondMarker,
      );
      console.log("GATE3_PROGRESS isolation_passed");

      const workload = await first.instance.exec(
        {
          job_id: randomUUID(),
          command:
            "set -eu; grep -q ' /workspace tmpfs ' /proc/mounts; dd if=/dev/zero of=/workspace/gate3-workspace.bin bs=4096 count=16 2>/dev/null; test $(wc -c < /workspace/gate3-workspace.bin) -eq 65536; dd if=/dev/zero of=/workspace/gate3-memory.bin bs=4096 count=512 2>/dev/null; test $(wc -c < /workspace/gate3-memory.bin) -eq 2097152; sha256sum /workspace/gate3-memory.bin >/dev/null; head -c 1048576 /dev/zero | sha256sum >/dev/null; rm /workspace/gate3-workspace.bin /workspace/gate3-memory.bin; if dd if=/dev/zero of=/workspace/gate3-volume.bin bs=1048576 count=65 2>/dev/null; then exit 40; else volume_bytes=$(wc -c < /workspace/gate3-volume.bin); echo volume_limited:$volume_bytes; test $volume_bytes -gt 66060288; test $volume_bytes -le 67108864; fi; rm /workspace/gate3-volume.bin; test ! -s /proc/net/dev; printf bounded-workload-ok",
          cwd: "/workspace",
          env: {},
          ...EXEC_LIMITS,
        },
        new AbortController().signal,
      );
      assert.equal(workload.termination, "normal");
      const workloadStdout = Buffer.from(workload.stdout_b64, "base64").toString("utf8");
      const workloadStderr = Buffer.from(workload.stderr_b64, "base64").toString("utf8");
      assert.equal(workload.exit_code, 0, JSON.stringify({ workloadStdout, workloadStderr }));
      const limitedVolume = /volume_limited:(\d+)/.exec(workloadStdout);
      assert.ok(limitedVolume, `tmpfs exhaustion must stop a 65 MiB write: ${workloadStdout}`);
      const writtenVolumeBytes = Number(limitedVolume[1]);
      assert.ok(writtenVolumeBytes > 66_060_288 && writtenVolumeBytes <= 67_108_864);
      assert.ok(workloadStdout.endsWith("bounded-workload-ok"));
      assert.equal(first.guest.capabilities.includes("network.none"), true);
      assert.equal(second.guest.capabilities.includes("network.none"), true);
      console.log("GATE3_PROGRESS bounded_workload_and_network_absence_passed");

      const firstClosed = await destroyAndAssertClosed(
        first.instance,
        "first-isolation",
        trackedInstances,
      );
      const secondClosed = await destroyAndAssertClosed(
        second.instance,
        "second-isolation",
        trackedInstances,
      );
      console.log("GATE3_PROGRESS concurrent_workers_closed");
      await Promise.all([firstSampler.stop(), secondSampler.stop()]);
      const allSamples = [...firstSampler.samples, ...secondSampler.samples];
      assert.ok(allSamples.length > 0, "must sample worker RSS from /proc while the workers are alive");
      rssReport = {
        sample_count: allSamples.length,
        samples_kib: allSamples,
        peak_kib: Math.max(...allSamples),
        worker_pids: [firstClosed.pid, secondClosed.pid],
      };
      isolationReport = {
        image: IMAGE_ID,
        image_digest: IMAGE_DIGEST,
        arch: first.guest.arch,
        guest_memory_mib_each: MEMORY_MIB,
        same_path_has_distinct_contents: true,
        workspace_tmpfs_file_bytes: 65_536,
        workspace_tmpfs_max_bytes: 67_108_864,
        workspace_volume_exhaustion: `write stopped at ${writtenVolumeBytes} bytes under the 67,108,864-byte tmpfs cap`,
        guest_tmpfs_memory_touch_bytes: 2_097_152,
        workload_memory_stream_bytes: 1_048_576,
        block_disk: "not attached",
        workload_cpu_hash: "passed",
        guest_network_stack: "absent (/proc/net/dev missing)",
      };

      for (let index = 0; index < 20; index += 1) {
        const cycleStartedAt = performance.now();
        let cycleSampler;
        const { instance, guest } = await createReady(adapter, trackedInstances, (created) => {
          const pid = created.workerPid;
          assert.ok(Number.isInteger(pid) && pid > 0, "cycle worker PID must be observable");
          cycleSampler = startRssSampler(pid);
          samplers.push(cycleSampler);
        });
        assert.equal(guest.image_digest, IMAGE_DIGEST);
        const pid = instance.workerPid;
        assert.ok(pid);
        const result = await instance.exec(
          {
            job_id: randomUUID(),
            command: `printf cycle-${index + 1}`,
            cwd: "/workspace",
            env: {},
            ...EXEC_LIMITS,
          },
          new AbortController().signal,
        );
        assert.equal(result.exit_code, 0);
        assert.equal(Buffer.from(result.stdout_b64, "base64").toString("utf8"), `cycle-${index + 1}`);
        const closed = await destroyAndAssertClosed(
          instance,
          `cycle-${index + 1}`,
          trackedInstances,
        );
        await cycleSampler.stop();
        assert.ok(cycleSampler.samples.length > 0, `cycle ${index + 1} must have live RSS samples`);
        assert.equal(closed.pid, pid);
        cycles.push({
          cycle: index + 1,
          pid,
          worker_exit: closed.exit,
          duration_ms: Math.round(performance.now() - cycleStartedAt),
          worker_rss: {
            sample_count: cycleSampler.samples.length,
            first_kib: cycleSampler.samples[0],
            peak_kib: Math.max(...cycleSampler.samples),
            last_kib: cycleSampler.samples.at(-1),
          },
        });
        console.log(`GATE3_PROGRESS ${JSON.stringify(cycles.at(-1))}`);
      }

      const host = {
        os: `${os.type()} ${os.release()}`,
        arch: os.arch(),
        node: process.version,
        cpu_count: os.availableParallelism(),
        total_memory_bytes: os.totalmem(),
      };
      console.log(
        `REAL_UNKERNEL_GATE3 ${JSON.stringify({ host, runtime: descriptor.version, isolation: isolationReport, worker_rss: rssReport, cycle_count: cycles.length, cycles, total_ms: Math.round(performance.now() - startedAt) })}`,
      );
    } finally {
      await Promise.all(samplers.map((sampler) => sampler.stop()));
      await Promise.all(
        [...trackedInstances].map(async (instance) => {
          const pid = instance.workerPid;
          let stopped = await instance.destroy();
          if (stopped !== "runtime_stopped") stopped = await instance.destroy();
          assert.equal(stopped, "runtime_stopped");
          if (pid !== undefined) {
            assert.deepEqual(await instance.waitForWorkerExit(), { code: 0, signal: null });
            assertNoProcess(pid, "gate-cleanup");
          }
          trackedInstances.delete(instance);
        }),
      );
    }
}

try {
  if (process.platform === "linux" && process.arch === "x64") {
    await runGate3();
  } else {
    console.log("NOT_RUN Unkernel Gate 3: this measurement requires Linux x86_64.");
  }
} catch (error) {
  console.error("GATE3_FAILED", error);
  process.exitCode = 1;
}
