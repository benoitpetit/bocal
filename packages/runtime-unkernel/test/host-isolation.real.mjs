import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import {
  describeHostIsolation,
  parseSubidFile,
  probeWorkerSandbox,
  systemdManagerEnvironment,
  systemdRunPath,
  systemctlPath,
  UnkernelRuntimeAdapter,
  WorkerSupervisor,
} from "../dist/index.js";

if (process.platform !== "linux" || process.arch !== "x64") {
  process.stdout.write("NOT_RUN host isolation: requires Linux x86_64.\n");
} else {
  const systemdRun = systemdRunPath();
  const systemctl = systemctlPath();
  if (!systemdRun || !systemctl) {
    process.stdout.write("NOT_RUN host isolation: systemd-run or systemctl is unavailable.\n");
  } else {
    const managerEnvironment = systemdManagerEnvironment(process.env);
    const available = await probeWorkerSandbox(managerEnvironment);
    if (!available) {
      process.stdout.write("NOT_RUN host isolation: the user systemd manager rejected the hardened scope.\n");
    } else {
      const report = await describeHostIsolation("required", {
        managerEnvironment,
        resourceControlsAvailable: true,
        isolationAvailable: true,
      });
      assert.deepEqual(report, {
        mode: "required",
        status: "active",
        detail: "Hardened systemd worker scope is active.",
      });

      const adapter = new UnkernelRuntimeAdapter({ hostIsolation: "required" });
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

      try {
        const guest = await instance.ready(new AbortController().signal);
        assert.equal(guest.arch, "aarch64");
        assert.equal(instance.hostIsolationStatus, "active");
        const scope = instance.hostIsolationScope;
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
            "CPUQuotaPerSecUSec",
            "-p",
            "TasksMax",
          ],
          { env: managerEnvironment, encoding: "utf8" },
        );
        assert.match(properties, /^MemoryMax=1073741824$/m);
        assert.match(properties, /^CPUQuotaPerSecUSec=1s$/m);
        assert.match(properties, /^TasksMax=128$/m);

        const identitySupervisor = new WorkerSupervisor(97, {
          workerEntryForTests: "identity-worker.mjs",
          hostIsolation: "required",
        });
        try {
          await identitySupervisor.start(96);
          const deadline = Date.now() + 5_000;
          let marker;
          while (Date.now() < deadline) {
            marker = identitySupervisor.stderrTail
              .split("\n")
              .find((line) => line.startsWith("BOCAL_WORKER_UID:"));
            if (marker) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.ok(marker, `worker did not report its UID: ${identitySupervisor.stderrTail}`);
          const workerUid = Number(marker.slice("BOCAL_WORKER_UID:".length));
          const subuids = parseSubidFile(
            readFileSync("/etc/subuid", "utf8"),
            userInfo().username,
          );
          assert.ok(subuids, "no subordinate UID range for the operator");
          // Inside the namespace the worker is UID 1; the uid_map maps that
          // to the operator's first subordinate UID on the host.
          assert.equal(workerUid, 1);
          assert.notEqual(subuids.start, process.getuid());
        } finally {
          await identitySupervisor.destroy();
        }

        const markerPath = `${homedir()}/.bocal-evasion-marker-${process.pid}`;
        writeFileSync(markerPath, "secret", { mode: 0o600 });
        const evasionSupervisor = new WorkerSupervisor(113, {
          workerEntryForTests: "evasion-worker.mjs",
          hostIsolation: "required",
          workerEnvironmentForTests: {
            BOCAL_TEST_HOME: homedir(),
            BOCAL_EVASION_MARKER: markerPath,
          },
        });
        try {
          await evasionSupervisor.start(96);
          const deadline = Date.now() + 5_000;
          let tail = evasionSupervisor.stderrTail;
          while (
            Date.now() < deadline &&
            !tail.includes("BOCAL_EVASION_NETWORK:")
          ) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            tail = evasionSupervisor.stderrTail;
          }
          assert.match(tail, /BOCAL_EVASION_HOME:hidden/);
          assert.match(tail, /BOCAL_EVASION_MARKER:hidden/);
          assert.match(tail, /BOCAL_EVASION_NETWORK:hidden/);
        } finally {
          await evasionSupervisor.destroy();
          rmSync(markerPath, { force: true });
        }

        process.stdout.write(
          "HOST_ISOLATION_ACTIVE scope=confirmed namespaces=unshared rlimits=applied distinct_uid=confirmed host_home=hidden network=hidden guest=ready\n",
        );
      } finally {
        await instance.destroy();
      }
    }
  }
}
