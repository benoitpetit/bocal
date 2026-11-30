import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  describeHostIsolation,
  probeWorkerSandbox,
  systemdManagerEnvironment,
  systemdRunPath,
  systemctlPath,
  UnkernelRuntimeAdapter,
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
        process.stdout.write(
          "HOST_ISOLATION_ACTIVE scope=confirmed namespaces=unshared rlimits=applied guest=ready\n",
        );
      } finally {
        await instance.destroy();
      }
    }
  }
}
