import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  systemEnvPath,
  systemdManagerEnvironment,
  systemdRunPath,
  systemctlPath,
  probeSystemdResourceControls,
} from "../dist/host-resources.js";
import { UnkernelRuntimeAdapter, WorkerSupervisor } from "../dist/index.js";

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z";
  } catch (error) {
    if (error.code === "ESRCH" || error.code === "ENOENT") return false;
    throw error;
  }
}

async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isProcessAlive(pid);
}

async function waitForDescendantPid(supervisor) {
  const marker = "SYSTEMD_DESCENDANT_PID:";
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const line = supervisor.stderrTail.split("\n").find((part) => part.startsWith(marker));
    if (line) {
      const pid = Number(line.slice(marker.length));
      assert.ok(Number.isSafeInteger(pid) && pid > 1, `invalid host descendant PID: ${line}`);
      return pid;
    }
    const failure = supervisor.stderrTail
      .split("\n")
      .find((part) => part.startsWith("SYSTEMD_DESCENDANT_ERROR:"));
    if (failure) throw new Error(`Could not start cgroup descendant: ${failure}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Worker did not report a host descendant PID: ${supervisor.stderrTail}`);
}

if (process.platform !== "linux" || process.arch !== "x64") {
  process.stdout.write("NOT_RUN C13 host quotas: the measurement requires Linux x86_64.\n");
} else {
  const systemdRun = systemdRunPath();
  const systemctl = systemctlPath();
  const envPath = systemEnvPath();
  if (!systemdRun || !systemctl || !envPath) {
    process.stdout.write("NOT_RUN C13 host quotas: systemd-run, systemctl or env is unavailable.\n");
  } else {
    const managerEnvironment = systemdManagerEnvironment(process.env);
    const available = await probeSystemdResourceControls(systemdRun, systemctl, managerEnvironment);
    if (!available) {
      process.stdout.write("NOT_RUN C13 host quotas: the user systemd manager rejected the bounded scope probe.\n");
    } else {
      const adapter = new UnkernelRuntimeAdapter({
        hostResourceLimits: "required",
        hostIsolation: "disabled",
      });
      const instance = await adapter.create(
        {
          sandbox_id: randomUUID(),
          runtime: "unkernel",
          image: "bocal-unkernel-aarch64-v1",
          memory_mib: 96,
          ttl_ms: 60_000,
          limits: adapter.describe().limits,
          generation: 1,
        },
        new AbortController().signal,
      );
      let descendantSupervisor;
      let descendantPid;

      try {
        const guest = await instance.ready(new AbortController().signal);
        assert.equal(guest.arch, "aarch64");
        const supervisor = instance.supervisor;
        assert.equal(supervisor.hostResourceControl, "systemd-cgroup");
        const scope = supervisor.hostResourceScope;
        assert.match(scope, /^bocal-unkernel-worker-[a-f0-9-]+\.scope$/);
        const properties = execFileSync(
          systemctl,
          [
            "--user",
            "show",
            scope,
            "-p",
            "MemoryMax",
            "-p",
            "MemorySwapMax",
            "-p",
            "CPUQuotaPerSecUSec",
            "-p",
            "TasksMax",
          ],
          { env: managerEnvironment, encoding: "utf8" },
        );
        assert.match(properties, /^MemoryMax=1073741824$/m);
        assert.match(properties, /^MemorySwapMax=0$/m);
        assert.match(properties, /^CPUQuotaPerSecUSec=1s$/m);
        assert.match(properties, /^TasksMax=128$/m);

        const workerPid = instance.workerPid;
        assert.ok(Number.isInteger(workerPid) && workerPid > 1);
        assert.equal(await instance.destroy(), "runtime_stopped");
        assert.deepEqual(await instance.waitForWorkerExit(), { code: 0, signal: null });
        assert.throws(() => process.kill(workerPid, 0), { code: "ESRCH" });

        descendantSupervisor = new WorkerSupervisor(81, {
          workerEntryForTests: "systemd-descendant-worker.mjs",
          hostResourceLimits: "required",
          hostIsolation: "disabled",
        });
        await descendantSupervisor.start(96);
        assert.equal(descendantSupervisor.hostResourceControl, "systemd-cgroup");
        descendantPid = await waitForDescendantPid(descendantSupervisor);
        assert.equal(isProcessAlive(descendantPid), true);
        assert.equal(await descendantSupervisor.destroy(), "runtime_stopped");
        assert.deepEqual(await descendantSupervisor.exit, { code: 0, signal: null });
        assert.equal(await waitForProcessExit(descendantPid, 2_000), true);

        const memoryProbe = spawnSync(
          systemdRun,
          [
            "--user",
            "--scope",
            "--quiet",
            `--unit=bocal-unkernel-probe-${randomUUID()}.scope`,
            "--property=MemoryMax=128M",
            "--property=MemorySwapMax=0",
            "--property=CPUQuota=100%",
            "--property=TasksMax=16",
            "--",
            process.execPath,
            "-e",
            "const data=Buffer.alloc(256*1024*1024);for(let i=0;i<data.length;i+=4096)data[i]=0x5a;",
          ],
          { env: managerEnvironment, encoding: "utf8", timeout: 15_000, maxBuffer: 8_192 },
        );
        assert.equal(
          memoryProbe.signal,
          "SIGKILL",
          `128 MiB cgroup did not contain the 256 MiB allocation: ${memoryProbe.stderr}`,
        );

        const taskProgram =
          'const {spawn}=require("node:child_process");const children=[];let done=false;function finish(value){if(done)return;done=true;for(const child of children)child.kill("SIGKILL");Promise.all(children.map(child=>new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)return resolve();child.once("close",resolve);setTimeout(resolve,1000)}))).then(()=>{console.log(value);if(value!=="EAGAIN")process.exitCode=2})}function launch(){if(done)return;if(children.length>=128)return finish("NO_LIMIT");const child=spawn("/usr/bin/sleep",["30"],{stdio:"ignore"});children.push(child);child.once("spawn",launch);child.once("error",error=>finish(error.code))}launch();';
        const taskProbe = spawnSync(
          systemdRun,
          [
            "--user",
            "--scope",
            "--quiet",
            `--unit=bocal-unkernel-probe-${randomUUID()}.scope`,
            "--property=MemoryMax=128M",
            "--property=MemorySwapMax=0",
            "--property=CPUQuota=100%",
            "--property=TasksMax=16",
            "--",
            envPath,
            "-i",
            "PATH=/usr/bin:/bin",
            "LANG=C",
            "TZ=UTC",
            process.execPath,
            "-e",
            taskProgram,
          ],
          { env: managerEnvironment, encoding: "utf8", timeout: 15_000, maxBuffer: 8_192 },
        );
        assert.equal(taskProbe.status, 0, taskProbe.stderr);
        assert.equal(taskProbe.stdout.trim(), "EAGAIN");

        process.stdout.write(
          "SYSTEMD_UNKERNEL_WORKER_SCOPE limits=observed memory_oom=contained tasks_cap=confirmed detached_descendant=cleaned worker_exit=confirmed\n",
        );
      } finally {
        await instance.destroy();
        if (descendantSupervisor) await descendantSupervisor.destroy();
        if (descendantPid && isProcessAlive(descendantPid)) {
          const scope = descendantSupervisor?.hostResourceScope;
          if (scope) {
            spawnSync("systemctl", ["--user", "stop", scope], {
              env: managerEnvironment,
              encoding: "utf8",
              timeout: 5_000,
              stdio: "ignore",
            });
          }
        }
      }
    }
  }
}
