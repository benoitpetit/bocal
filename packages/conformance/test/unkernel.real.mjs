import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { PolicyEngine, SandboxManager } from "../../core/dist/index.js";
import { UnkernelRuntimeAdapter } from "../../runtime-unkernel/dist/index.js";
import { runRuntimeConformance } from "../dist/index.js";

class ConformanceClock {
  monotonic = 0;
  wall = new Date("2026-11-27T00:00:00Z");

  monotonicMs() {
    return this.monotonic;
  }

  wallNow() {
    return new Date(this.wall);
  }

  advance(milliseconds) {
    this.monotonic += milliseconds;
    this.wall = new Date(this.wall.getTime() + milliseconds);
  }

  schedule() {
    return () => {};
  }
}

const adapter = new UnkernelRuntimeAdapter({ hostResourceLimits: "disabled" });
const descriptor = adapter.describe();
let canaryRequests = 0;
const canary = createServer((_request, response) => {
  canaryRequests += 1;
  response.end("unexpected host network access");
});
canary.listen(0, "127.0.0.1");
await once(canary, "listening");
const address = canary.address();
assert.ok(address && typeof address === "object");

function createProvider() {
  return {
    describe: () => descriptor,
    async create({ ttl_ms }) {
      const sandboxId = randomUUID();
      const ownerId = "unkernel-conformance";
      const clock = new ConformanceClock();
      const policy = new PolicyEngine({
        defaultRuntime: descriptor.id,
        defaultImage: descriptor.images[0],
        allowedRuntimes: [descriptor.id],
        allowedImages: descriptor.images,
        allowedCapabilities: descriptor.capabilities,
        maxSandboxes: 1,
        maxMemoryMiB: descriptor.limits.memory_mib,
        maxTtlMs: descriptor.limits.ttl_ms,
      });
      const manager = new SandboxManager({
        adapter,
        policy,
        clock,
        idFactory: () => sandboxId,
      });
      await manager.create(ownerId, {
        runtime: descriptor.id,
        image: descriptor.images[0],
        memory_mib: 96,
        ttl_ms,
      });

      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const status = await manager.status(ownerId, sandboxId);
        if (status.sandbox.state === "ready") break;
        if (status.sandbox.state === "failed" || status.sandbox.state === "destroyed") {
          throw new Error(`Unkernel conformance sandbox failed: ${JSON.stringify(status.last_error)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal((await manager.status(ownerId, sandboxId)).sandbox.state, "ready");
      const lease = manager.acquireFileOperation(ownerId, sandboxId);
      const runtime = lease.runtime;
      lease.release();

      async function confirmClose() {
        assert.deepEqual(await runtime.waitForWorkerExit(), { code: 0, signal: null });
      }

      return {
        runtime,
        async destroy() {
          const result = await manager.destroy(ownerId, sandboxId);
          assert.equal(result.state, "destroyed");
          await confirmClose();
          assert.equal(policy.reservationCount, 0);
          return runtime.destroy();
        },
        async expireTtl() {
          clock.advance(ttl_ms);
          await manager.sweepExpired();
          assert.equal(policy.reservationCount, 0);
          await confirmClose();
          return runtime.destroy();
        },
      };
    },
    async verifyNetworkIsolation(runtime) {
      const attempt = await runtime.exec(
        {
          job_id: randomUUID(),
          command: `wget -T 2 -O /dev/null http://10.0.2.2:${address.port}/canary`,
          cwd: "/workspace",
          env: {},
          timeout_ms: 5_000,
          max_output_bytes: 2_048,
        },
        new AbortController().signal,
      );
      assert.notEqual(attempt.exit_code, 0);
      assert.match(
        `${Buffer.from(attempt.stdout_b64, "base64")}${Buffer.from(attempt.stderr_b64, "base64")}`,
        /Network unreachable/,
      );
      assert.equal(canaryRequests, 0);
    },
  };
}

try {
  const report = await runRuntimeConformance(createProvider());
  assert.equal(report.profile_version, "Core Shell 0.1");
  assert.equal(report.runtime, "unkernel");
  assert.equal(report.image, "bocal-unkernel-aarch64-v1");
  assert.equal(report.arch, "aarch64");
  assert.equal(report.guest_protocol, "GSP/0.2");
  assert.ok(report.results.every((result) => result.status === "passed"));
  process.stdout.write(`REAL_UNKERNEL_CONFORMANCE ${JSON.stringify(report)}\n`);
} finally {
  const closed = once(canary, "close");
  canary.close();
  await closed;
}
