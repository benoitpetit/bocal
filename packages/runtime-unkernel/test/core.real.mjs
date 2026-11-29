import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  FileService,
  IdempotencyStore,
  JobManager,
  PolicyEngine,
  SandboxManager,
  SystemClock,
} from "../../core/dist/index.js";
import { UnkernelRuntimeAdapter } from "../dist/index.js";

const adapter = new UnkernelRuntimeAdapter({ hostResourceLimits: "disabled" });
const descriptor = adapter.describe();
const clock = new SystemClock();
const policy = new PolicyEngine({
  defaultRuntime: descriptor.id,
  defaultImage: descriptor.images[0],
  allowedRuntimes: [descriptor.id],
  allowedImages: descriptor.images,
  allowedCapabilities: descriptor.capabilities,
  maxSandboxes: 2,
  maxMemoryMiB: descriptor.limits.memory_mib,
  maxTtlMs: descriptor.limits.ttl_ms,
});
const idempotency = new IdempotencyStore({ clock, maxEntries: 32 });
const sandboxes = new SandboxManager({ adapter, policy, clock });
const files = new FileService({ sandboxes, clock, idempotencyStore: idempotency });
const jobs = new JobManager({ sandboxes, clock, idempotencyStore: idempotency });
const ownerA = "unkernel-core-owner-a";
const ownerB = "unkernel-core-owner-b";
const abortSignal = () => new AbortController().signal;

async function createSandbox(ownerId, ttlMs = 60_000) {
  return sandboxes.create(ownerId, {
    runtime: descriptor.id,
    image: descriptor.images[0],
    memory_mib: 96,
    ttl_ms: ttlMs,
  });
}

async function waitUntilReady(ownerId, sandboxId) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const status = await sandboxes.status(ownerId, sandboxId);
    if (status.sandbox.state === "ready") return status.sandbox;
    if (status.sandbox.state === "failed" || status.sandbox.state === "destroyed") {
      throw new Error(`Unkernel core sandbox failed: ${JSON.stringify(status.last_error)}`);
    }
    await delay(25);
  }
  throw new Error(`Unkernel core sandbox ${sandboxId} did not become ready within 90 seconds.`);
}

async function waitForJob(ownerId, sandboxId, jobId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = await jobs.status(ownerId, sandboxId, jobId);
    if (status.state === "succeeded" || status.state === "failed" || status.state === "timed_out") {
      return status;
    }
    await delay(10);
  }
  throw new Error(`Job ${jobId} did not reach a terminal state.`);
}

async function createReady(ownerId) {
  const sandbox = await createSandbox(ownerId);
  const readySandbox = await waitUntilReady(ownerId, sandbox.sandbox_id);
  const lease = sandboxes.acquireFileOperation(ownerId, sandbox.sandbox_id);
  const runtime = lease.runtime;
  lease.release();
  assert.equal(readySandbox.arch, "aarch64");
  return { sandboxId: sandbox.sandbox_id, runtime };
}

function assertPathDenied(promise) {
  return assert.rejects(promise, (error) => error?.code === "PATH_DENIED");
}

let primary;
let secondary;
let crashSandboxId;
let primaryDestroyed = false;
let secondaryDestroyed = false;
let crashDestroyed = false;

try {
  // C01: a real worker boot deadline fails startup and still confirms process exit.
  const timeoutAdapter = new UnkernelRuntimeAdapter({
    hostResourceLimits: "disabled",
    bootTimeoutMsForTests: 1,
  });
  const timeoutInstance = await timeoutAdapter.create(
    {
      sandbox_id: randomUUID(),
      runtime: "unkernel",
      image: "bocal-unkernel-aarch64-v1",
      memory_mib: 96,
      ttl_ms: 60_000,
      limits: timeoutAdapter.describe().limits,
      generation: 1,
    },
    abortSignal(),
  );
  const timedOutReady = timeoutInstance.ready(abortSignal());
  await assert.rejects(timedOutReady, /timed out|startup|worker/i);
  const timeoutExit = await timeoutInstance.waitForWorkerExit();
  assert.ok(timeoutExit.code !== null || timeoutExit.signal !== null);
  const timedOutPid = timeoutInstance.workerPid;
  if (timedOutPid) assert.throws(() => process.kill(timedOutPid, 0), { code: "ESRCH" });
  assert.equal(await timeoutInstance.destroy(), "runtime_stopped");
  console.log("CORE_PROGRESS boot_timeout_confirmed");

  primary = await createReady(ownerA);
  secondary = await createReady(ownerB);
  console.log("CORE_PROGRESS two_guests_ready");

  // C19: an untrusted guest command cannot open another connection to the GSP listener.
  const extraControlConnection = await primary.runtime.exec(
    {
      job_id: randomUUID(),
      command: "kwbox vsock connect 5000",
      cwd: "/workspace",
      env: {},
      timeout_ms: 5_000,
      max_output_bytes: 1024,
    },
    abortSignal(),
  );
  assert.equal(extraControlConnection.termination, "normal");
  assert.equal(extraControlConnection.exit_code, 1);
  assert.match(
    Buffer.from(extraControlConnection.stderr_b64, "base64").toString("utf8"),
    /Connection (?:refused|reset by peer)/i,
  );
  assert.deepEqual(await primary.runtime.health(), { status: "healthy" });
  console.log("CORE_PROGRESS extra_control_connection_reset");

  // C11: separate real guests and principals cannot observe one another.
  const markerPath = "/workspace/core-isolation.txt";
  const markerA = Buffer.from("owner-a-only");
  const markerB = Buffer.from("owner-b-only");
  await Promise.all([
    primary.runtime.writeFile(markerPath, markerA, false, abortSignal()),
    secondary.runtime.writeFile(markerPath, markerB, false, abortSignal()),
  ]);
  assert.deepEqual(Buffer.from(await primary.runtime.readFile(markerPath, abortSignal())), markerA);
  assert.deepEqual(Buffer.from(await secondary.runtime.readFile(markerPath, abortSignal())), markerB);
  await assert.rejects(
    files.read(ownerB, { sandbox_id: primary.sandboxId, path: markerPath }),
    (error) => error?.code === "NOT_FOUND",
  );
  await assert.rejects(
    sandboxes.status(ownerB, primary.sandboxId),
    (error) => error?.code === "NOT_FOUND",
  );

  // C02: Core JobManager preserves stdout/stderr and nonzero exit as a succeeded job.
  const jobStart = await jobs.start(ownerA, {
    sandbox_id: primary.sandboxId,
    command: "printf core-stdout; printf core-stderr >&2; exit 7",
  });
  const coreJob = await waitForJob(ownerA, primary.sandboxId, jobStart.job_id);
  assert.equal(coreJob.state, "succeeded");
  assert.equal(coreJob.result.exit_code, 7);
  assert.equal(Buffer.from(coreJob.result.stdout_b64, "base64").toString(), "core-stdout");
  assert.equal(Buffer.from(coreJob.result.stderr_b64, "base64").toString(), "core-stderr");

  // C03/C16: FileService hashes bytes; request_id retries preserve a result and reject changed input.
  const binary = Uint8Array.from({ length: 65_539 }, (_value, index) => (index * 37) & 0xff);
  const binaryB64 = Buffer.from(binary).toString("base64");
  const requestId = randomUUID();
  const fileInput = {
    sandbox_id: primary.sandboxId,
    path: "/workspace/core-binary.bin",
    data_b64: binaryB64,
    overwrite: false,
    request_id: requestId,
  };
  const writeOne = await files.write(ownerA, fileInput);
  const writeRetry = await files.write(ownerA, fileInput);
  assert.deepEqual(writeRetry, writeOne);
  await assert.rejects(
    files.write(ownerA, { ...fileInput, request_id: randomUUID() }),
    (error) => error?.code === "FILE_EXISTS",
  );
  assert.equal(writeOne.size_bytes, binary.byteLength);
  assert.equal(writeOne.sha256, createHash("sha256").update(binary).digest("hex"));
  await assert.rejects(
    files.write(ownerA, { ...fileInput, data_b64: Buffer.from("different").toString("base64") }),
    (error) => error?.code === "CONFLICT",
  );
  const binaryRead = await files.read(ownerA, {
    sandbox_id: primary.sandboxId,
    path: fileInput.path,
  });
  assert.equal(binaryRead.data_b64, binaryB64);
  const unicode = Buffer.from("bocal: héllo 世界 🥣", "utf8");
  await primary.runtime.writeFile("/workspace/core-unicode.txt", unicode, false, abortSignal());
  assert.deepEqual(
    Buffer.from(await primary.runtime.readFile("/workspace/core-unicode.txt", abortSignal())),
    unicode,
  );
  console.log("CORE_PROGRESS file_and_idempotency_checks_passed");

  // C09: traversal, symlinks, hardlinks, FIFOs and devices never become readable files.
  const unsafeSetup = await primary.runtime.exec(
    {
      job_id: randomUUID(),
      command:
        "set -e; printf safe > /workspace/c09-target; ln -s /etc/passwd /workspace/c09-symlink; ln /workspace/c09-target /workspace/c09-hardlink; mkfifo /workspace/c09-fifo",
      cwd: "/workspace",
      env: {},
      timeout_ms: 10_000,
      max_output_bytes: 1024,
    },
    abortSignal(),
  );
  assert.equal(unsafeSetup.exit_code, 0, Buffer.from(unsafeSetup.stderr_b64, "base64").toString());
  for (const path of [
    "/workspace/../etc/passwd",
    "/workspace/c09-symlink",
    "/workspace/c09-hardlink",
    "/workspace/c09-fifo",
    "/dev/null",
    "/etc/passwd",
  ]) {
    await assertPathDenied(files.read(ownerA, { sandbox_id: primary.sandboxId, path }));
  }
  assert.deepEqual(await primary.runtime.health(), { status: "healthy" });
  const unsafeListing = await primary.runtime.listFiles(
    "/workspace",
    null,
    100,
    abortSignal(),
  );
  for (const name of ["c09-symlink", "c09-hardlink", "c09-fifo"]) {
    assert.equal(unsafeListing.entries.find((entry) => entry.name === name)?.type, "other");
  }
  console.log("CORE_PROGRESS unsafe_file_checks_passed");

  // C10: replace a symlink during concurrent descriptor-rooted reads; only the safe marker may return.
  const raceCommand =
    "i=0; while [ $i -lt 200 ]; do rm -f /workspace/c10-link; ln -s /etc/passwd /workspace/c10-link; mv -f /workspace/c10-link /workspace/c10-race; printf safe-marker > /workspace/c10-next; mv -f /workspace/c10-next /workspace/c10-race; i=$((i+1)); done";
  const raceJob = primary.runtime.exec(
    {
      job_id: randomUUID(),
      command: raceCommand,
      cwd: "/workspace",
      env: {},
      timeout_ms: 10_000,
      max_output_bytes: 1024,
    },
    abortSignal(),
  );
  void raceJob.catch(() => undefined);
  const raceReads = [];
  for (let index = 0; index < 40; index += 1) {
    try {
      const bytes = Buffer.from(await primary.runtime.readFile("/workspace/c10-race", abortSignal()));
      assert.equal(bytes.toString(), "safe-marker", `unexpected C10 bytes at read ${index + 1}`);
      raceReads.push("safe");
    } catch (error) {
      assert.ok(
        ["PATH_DENIED", "FILE_NOT_FOUND", "CONFLICT"].includes(error?.code),
        JSON.stringify({ code: error?.code, message: error?.message }),
      );
      raceReads.push(error.code);
    }
    if ((index + 1) % 5 === 0) console.log(`CORE_PROGRESS symlink_reads_${index + 1}`);
  }
  let raceResult;
  try {
    raceResult = await raceJob;
  } catch (error) {
    const runtimeInternals = primary.runtime;
    process.stderr.write(
      `C10_DIAGNOSTIC ${JSON.stringify({
        reads: raceReads.length,
        error: { name: error?.name, message: error?.message, code: error?.code, details: error?.details },
        gspFailure: runtimeInternals.client?.failure?.message,
        workerFailure: runtimeInternals.supervisor?.failure,
        workerStderr: runtimeInternals.supervisor?.stderrTail,
        workerPid: runtimeInternals.workerPid,
      })}\n`,
    );
    throw error;
  }
  assert.equal(raceResult.exit_code, 0);
  assert.ok(raceReads.length > 0);
  console.log("CORE_PROGRESS symlink_race_passed");

  // C05/C06: a timeout kills the job group; a setsid descendant cannot leave a delayed marker.
  const setsidCheck = await primary.runtime.exec(
    {
      job_id: randomUUID(),
      command: "command -v setsid",
      cwd: "/workspace",
      env: {},
      timeout_ms: 5_000,
      max_output_bytes: 1024,
    },
    abortSignal(),
  );
  assert.equal(setsidCheck.exit_code, 0, "the guest image must provide setsid for C06");
  const sentinel = `/workspace/c06-survivor-${randomUUID()}`;
  const timeoutJob = primary.runtime.exec(
    {
      job_id: randomUUID(),
      command: `setsid sh -c 'sleep 1; printf escaped > ${sentinel}' </dev/null >/dev/null 2>&1 & echo launched; sleep 30`,
      cwd: "/workspace",
      env: {},
      timeout_ms: 200,
      max_output_bytes: 1024,
    },
    abortSignal(),
  );
  const timeoutResult = await timeoutJob;
  assert.equal(timeoutResult.termination, "timeout");
  await delay(1_300);
  await assert.rejects(primary.runtime.readFile(sentinel, abortSignal()), (error) => error?.code === "FILE_NOT_FOUND");
  console.log("CORE_PROGRESS setsid_timeout_passed");

  // C07: repeated cancellation racing destruction never reports a successful command.
  const raceJobId = randomUUID();
  const running = primary.runtime.exec(
    {
      job_id: raceJobId,
      command: "sleep 30",
      cwd: "/workspace",
      env: {},
      timeout_ms: 10_000,
      max_output_bytes: 1024,
    },
    abortSignal(),
  );
  await delay(100);
  const cancelCalls = [primary.runtime.cancel(raceJobId), primary.runtime.cancel(raceJobId)];
  const destroyCall = sandboxes.destroy(ownerA, primary.sandboxId);
  const cancelResults = await Promise.allSettled(cancelCalls);
  assert.equal((await destroyCall).state, "destroyed");
  const runningResult = await Promise.allSettled([running]);
  for (const result of cancelResults) {
    if (result.status === "fulfilled") {
      assert.ok(["process_group_stopped", "runtime_stopped"].includes(result.value));
    } else assert.equal(result.reason?.code, "RUNTIME_LOST");
  }
  if (runningResult[0].status === "fulfilled") {
    assert.notEqual(runningResult[0].value.termination, "normal");
  } else assert.equal(runningResult[0].reason?.code, "RUNTIME_LOST");
  assert.deepEqual(await primary.runtime.waitForWorkerExit(), { code: 0, signal: null });
  primaryDestroyed = true;
  console.log("CORE_PROGRESS cancel_destroy_race_passed");

  assert.equal((await sandboxes.destroy(ownerB, secondary.sandboxId)).state, "destroyed");
  assert.deepEqual(await secondary.runtime.waitForWorkerExit(), { code: 0, signal: null });
  secondaryDestroyed = true;

  // C12: a real worker crash becomes unhealthy, then cleanup releases the policy reservation.
  const crashSandbox = await createSandbox(ownerA);
  crashSandboxId = crashSandbox.sandbox_id;
  await waitUntilReady(ownerA, crashSandboxId);
  const crashLease = sandboxes.acquireFileOperation(ownerA, crashSandboxId);
  const crashRuntime = crashLease.runtime;
  crashLease.release();
  const crashPid = crashRuntime.workerPid;
  assert.ok(Number.isInteger(crashPid) && crashPid > 1);
  process.kill(crashPid, "SIGKILL");
  assert.deepEqual(await crashRuntime.waitForWorkerExit(), { code: null, signal: "SIGKILL" });
  assert.deepEqual(await crashRuntime.health(), { status: "lost" });
  assert.equal(policy.reservationCount, 1, "capacity remains reserved until manager cleanup confirms stop");
  assert.equal((await sandboxes.destroy(ownerA, crashSandboxId)).state, "destroyed");
  assert.equal(policy.reservationCount, 0);
  crashDestroyed = true;
  console.log("CORE_PROGRESS crash_cleanup_passed");

  process.stdout.write(
    `REAL_UNKERNEL_CORE ${JSON.stringify({ boot_timeout_exit: timeoutExit, owners_isolated: true, extra_control_connection: "reset", binary_bytes: binary.byteLength, unicode_bytes: unicode.byteLength, unsafe_entries: ["symlink", "hardlink", "fifo", "device"], symlink_race_reads: raceReads.length, setsid_timeout: timeoutResult.termination, cancel_destroy: "confirmed", crash_cleanup: "confirmed", idempotent_retry: "same result", changed_retry: "CONFLICT", policy_reservations_after_cleanup: policy.reservationCount })}\n`,
  );
} finally {
  for (const [instance, destroyed] of [
    [primary?.runtime, primaryDestroyed],
    [secondary?.runtime, secondaryDestroyed],
  ]) {
    if (instance && !destroyed) {
      const result = await instance.destroy();
      assert.equal(result, "runtime_stopped");
    }
  }
  if (primary && !primaryDestroyed) {
    await sandboxes.destroy(ownerA, primary.sandboxId).catch(() => undefined);
  }
  if (secondary && !secondaryDestroyed) {
    await sandboxes.destroy(ownerB, secondary.sandboxId).catch(() => undefined);
  }
  if (crashSandboxId && !crashDestroyed) {
    await sandboxes.destroy(ownerA, crashSandboxId).catch(() => undefined);
  }
}
