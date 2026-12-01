import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { UnkernelImageManifestSchema } from "../packages/protocol/dist/index.js";
import { endpointBindFailure } from "./guest-network-check.mjs";

const requireRealEgressTest = process.env.BOCAL_REQUIRE_REAL_EGRESS_TEST === "1";

const runtimeRequire = createRequire(
  new URL("../packages/runtime-unkernel/package.json", import.meta.url),
);
const { createKernel } = await import(runtimeRequire.resolve("unkernel/node"));

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = resolve(repoRoot, "images/unkernel-aarch64-v1/manifest.json");
const imageOutput = resolve(repoRoot, ".build/unkernel-image/distro");
const imageBufferLimit = 65_536;

function assertFrame(frame) {
  const payload = Buffer.from(JSON.stringify(frame), "utf8");
  assert.ok(payload.byteLength > 0 && payload.byteLength <= imageBufferLimit);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.byteLength);
  return Buffer.concat([header, payload]);
}

function createFrameReader(readable) {
  const reader = readable.getReader();
  let pending = Buffer.alloc(0);
  return {
    async readExact(length) {
      while (pending.byteLength < length) {
        const { value, done } = await reader.read();
        assert.equal(done, false, "vsock stream closed before a complete GSP frame arrived");
        pending = Buffer.concat([pending, Buffer.from(value)]);
      }
      const result = pending.subarray(0, length);
      pending = pending.subarray(length);
      return result;
    },
    async readMessage() {
      const header = await this.readExact(4);
      const length = header.readUInt32BE();
      assert.ok(length > 0 && length <= imageBufferLimit);
      return JSON.parse((await this.readExact(length)).toString("utf8"));
    },
    release() {
      reader.releaseLock();
    },
  };
}

async function writeMessage(writer, message) {
  await writer.write(assertFrame(message));
}

function assertResponse(message, id, ok = true) {
  assert.equal(message.type, "response");
  assert.equal(message.v, 2);
  assert.equal(message.id, id);
  assert.equal(message.ok, ok);
  return message.payload;
}

async function execGuestCommand(reader, writer, command, timeoutMs = 10_000) {
  const id = randomUUID();
  const jobID = randomUUID();
  await writeMessage(writer, {
    v: 2,
    type: "request",
    id,
    op: "exec.start",
    payload: {
      job_id: jobID,
      command,
      cwd: "/workspace",
      env: {},
      timeout_ms: timeoutMs,
      max_output_bytes: 16_384,
    },
  });

  const stdout = [];
  const stderr = [];
  while (true) {
    const message = await reader.readMessage();
    assert.equal(message.v, 2);
    assert.equal(message.id, id);
    if (message.type === "event") {
      assert.equal(message.op, "exec.chunk");
      assert.equal(message.payload.job_id, jobID);
      const target = message.payload.stream === "stdout" ? stdout : stderr;
      assert.ok(message.payload.stream === "stdout" || message.payload.stream === "stderr");
      target.push(Buffer.from(message.payload.data_b64, "base64"));
      continue;
    }
    const result = assertResponse(message, id);
    return {
      ...result,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    };
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

test("boots the pinned Bocal image, handshakes over vsock, transfers binary data and powers off", {
  timeout: 240_000,
}, async () => {
  const rawManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const manifest = UnkernelImageManifestSchema.parse(rawManifest);
  const imagePath = resolve(imageOutput, manifest.rootfs.file);
  const imageStat = await lstat(imagePath);
  assert.ok(imageStat.isFile(), "trusted .erofs asset must be a regular file");
  assert.equal(imageStat.size, manifest.rootfs.size_bytes);
  assert.equal(
    createHash("sha256")
      .update(await readFile(imagePath))
      .digest("hex"),
    manifest.rootfs.sha256,
  );

  let hostRequests = 0;
  const canary = createServer((_request, response) => {
    hostRequests += 1;
    response.end("unexpected host network access");
  });
  canary.listen(0, "127.0.0.1");
  try {
    await once(canary, "listening");
  } catch (error) {
    endpointBindFailure(error, requireRealEgressTest);
  }
  const address = canary.address();
  assert.ok(address && typeof address === "object");

  let vm;
  let listener;
  let connection;
  let reader;
  let writer;
  let accepted;
  let unsubscribeOutput;
  let consoleOutput = "";
  try {
    vm = await createKernel({ distro: imagePath });
    unsubscribeOutput = vm.onOutput((bytes) => {
      consoleOutput = `${consoleOutput}${Buffer.from(bytes).toString("utf8")}`.slice(-8192);
    });
    listener = vm.vsock.listen(5000);
    accepted = listener.accept();

    connection = await withTimeout(
      accepted,
      60_000,
      "guest agent did not connect over vsock",
    ).catch((error) => {
      throw new Error(`${error.message}\nGuest console output:\n${consoleOutput}`);
    });
    assert.ok(connection);
    reader = createFrameReader(connection.readable);
    writer = connection.writable.getWriter();

    const architecture = await execGuestCommand(reader, writer, "uname -m");
    assert.equal(architecture.exit_code, 0);
    assert.match(architecture.stdout, /^aarch64\s*$/);

    const interfaces = await execGuestCommand(reader, writer, "cat /proc/net/dev");
    assert.equal(interfaces.exit_code, 0);
    const names = [...interfaces.stdout.matchAll(/^\s*([^\s:]+):/gm)].map(([, name]) => name);
    assert.deepEqual(names, ["lo", "dummy0"]);
    assert.equal(names.includes("eth0"), false);
    const dummyState = await execGuestCommand(
      reader,
      writer,
      "cat /sys/class/net/dummy0/operstate",
    );
    assert.equal(dummyState.exit_code, 0);
    assert.equal(dummyState.stdout.trim(), "down");
    const routes = await execGuestCommand(reader, writer, "cat /proc/net/route");
    assert.equal(routes.exit_code, 0);
    assert.equal(routes.stdout.trim().split("\n").length, 1);

    const egressAttempt = await execGuestCommand(
      reader,
      writer,
      `wget -T 2 -O /dev/null http://10.0.2.2:${address.port}/canary`,
      5_000,
    );
    assert.notEqual(egressAttempt.exit_code, 0);
    assert.match(`${egressAttempt.stdout}${egressAttempt.stderr}`, /Network unreachable/);
    assert.equal(hostRequests, 0);

    const challenge = randomUUID();
    const helloID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: helloID,
      op: "hello",
      payload: {
        host_challenge: challenge,
        guest_protocol: "GSP/0.2",
        image_id: manifest.id,
        image_digest: manifest.image_digest,
      },
    });
    const hello = assertResponse(await reader.readMessage(), helloID);
    assert.deepEqual(hello, {
      guest_protocol: "GSP/0.2",
      host_challenge: challenge,
      runtime: "unkernel",
      guest_arch: "aarch64",
      image_id: manifest.id,
      image_digest: manifest.image_digest,
      capabilities: [
        "shell.exec",
        "shell.cancel",
        "fs.read",
        "fs.write",
        "fs.list",
        "network.none",
      ],
    });

    const bytes = Buffer.from([0, 255, 1, 128, 13, 10, 42, 0, 254, 65]);
    const transferID = randomUUID();
    const beginID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: beginID,
      op: "fs.write.begin",
      payload: {
        transfer_id: transferID,
        path: "/workspace/binary.bin",
        overwrite: false,
        size_bytes: bytes.byteLength,
        sha256: sha256(bytes),
      },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), beginID), {
      transfer_id: transferID,
    });

    const chunkID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: chunkID,
      op: "fs.write.chunk",
      payload: { transfer_id: transferID, seq: 0, data_b64: bytes.toString("base64") },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), chunkID), {
      transfer_id: transferID,
      seq: 0,
    });

    const commitID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: commitID,
      op: "fs.write.commit",
      payload: { transfer_id: transferID },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), commitID), {
      size_bytes: bytes.byteLength,
      sha256: sha256(bytes),
    });

    const readID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: readID,
      op: "fs.read",
      payload: { path: "/workspace/binary.bin", max_bytes: 1024 },
    });
    const chunk = await reader.readMessage();
    assert.equal(chunk.type, "event");
    assert.equal(chunk.v, 2);
    assert.equal(chunk.id, readID);
    assert.equal(chunk.op, "fs.read.chunk");
    assert.equal(chunk.payload.seq, 0);
    assert.deepEqual(Buffer.from(chunk.payload.data_b64, "base64"), bytes);
    assert.deepEqual(assertResponse(await reader.readMessage(), readID), {
      size_bytes: bytes.byteLength,
      sha256: sha256(bytes),
    });

    // C21: aborting a partially received overwrite leaves the committed target intact.
    const original = Buffer.from("c21-original-committed-content");
    const originalTransferID = randomUUID();
    const originalBeginID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: originalBeginID,
      op: "fs.write.begin",
      payload: {
        transfer_id: originalTransferID,
        path: "/workspace/c21-atomic.txt",
        overwrite: false,
        size_bytes: original.byteLength,
        sha256: sha256(original),
      },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), originalBeginID), {
      transfer_id: originalTransferID,
    });
    const originalChunkID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: originalChunkID,
      op: "fs.write.chunk",
      payload: { transfer_id: originalTransferID, seq: 0, data_b64: original.toString("base64") },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), originalChunkID), {
      transfer_id: originalTransferID,
      seq: 0,
    });
    const originalCommitID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: originalCommitID,
      op: "fs.write.commit",
      payload: { transfer_id: originalTransferID },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), originalCommitID), {
      size_bytes: original.byteLength,
      sha256: sha256(original),
    });

    const replacement = Buffer.from("c21-incomplete-replacement");
    const abortedTransferID = randomUUID();
    const abortedBeginID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: abortedBeginID,
      op: "fs.write.begin",
      payload: {
        transfer_id: abortedTransferID,
        path: "/workspace/c21-atomic.txt",
        overwrite: true,
        size_bytes: replacement.byteLength,
        sha256: sha256(replacement),
      },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), abortedBeginID), {
      transfer_id: abortedTransferID,
    });
    const abortedChunkID = randomUUID();
    const partialReplacement = replacement.subarray(0, Math.floor(replacement.byteLength / 2));
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: abortedChunkID,
      op: "fs.write.chunk",
      payload: {
        transfer_id: abortedTransferID,
        seq: 0,
        data_b64: partialReplacement.toString("base64"),
      },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), abortedChunkID), {
      transfer_id: abortedTransferID,
      seq: 0,
    });
    const abortID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: abortID,
      op: "fs.write.abort",
      payload: { transfer_id: abortedTransferID },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), abortID), {
      transfer_id: abortedTransferID,
    });

    const retryBytes = Buffer.from("c21-transfer-slot-released");
    const retryTransferID = randomUUID();
    const retryBeginID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: retryBeginID,
      op: "fs.write.begin",
      payload: {
        transfer_id: retryTransferID,
        path: "/workspace/c21-after-abort.txt",
        overwrite: false,
        size_bytes: retryBytes.byteLength,
        sha256: sha256(retryBytes),
      },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), retryBeginID), {
      transfer_id: retryTransferID,
    });
    const retryChunkID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: retryChunkID,
      op: "fs.write.chunk",
      payload: { transfer_id: retryTransferID, seq: 0, data_b64: retryBytes.toString("base64") },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), retryChunkID), {
      transfer_id: retryTransferID,
      seq: 0,
    });
    const retryCommitID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: retryCommitID,
      op: "fs.write.commit",
      payload: { transfer_id: retryTransferID },
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), retryCommitID), {
      size_bytes: retryBytes.byteLength,
      sha256: sha256(retryBytes),
    });
    const preservedReadID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: preservedReadID,
      op: "fs.read",
      payload: { path: "/workspace/c21-atomic.txt", max_bytes: 1024 },
    });
    const preservedChunk = await reader.readMessage();
    assert.equal(preservedChunk.type, "event");
    assert.equal(preservedChunk.id, preservedReadID);
    assert.equal(preservedChunk.op, "fs.read.chunk");
    assert.deepEqual(Buffer.from(preservedChunk.payload.data_b64, "base64"), original);
    assert.deepEqual(assertResponse(await reader.readMessage(), preservedReadID), {
      size_bytes: original.byteLength,
      sha256: sha256(original),
    });

    const shutdownID = randomUUID();
    await writeMessage(writer, {
      v: 2,
      type: "request",
      id: shutdownID,
      op: "runtime.shutdown",
      payload: {},
    });
    assert.deepEqual(assertResponse(await reader.readMessage(), shutdownID), {
      shutdown_started: true,
    });
    const exit = await withTimeout(vm.exited, 30_000, "guest did not power off cleanly");
    assert.equal(exit.code, 0);
    assert.equal(exit.kind, "halt");
    assert.equal(hostRequests, 0);
  } finally {
    reader?.release();
    writer?.releaseLock();
    unsubscribeOutput?.();
    connection?.close();
    listener?.close();
    if (vm) {
      let settled = false;
      void vm.exited.then(() => {
        settled = true;
      });
      await new Promise((resolvePromise) => setImmediate(resolvePromise));
      if (!settled) await vm.stop({ reason: "real-image test cleanup" });
    }
    const closed = once(canary, "close");
    canary.close();
    await closed;
  }
});

test("rejects an oversized GSP frame in a live pinned Linux guest", {
  timeout: 120_000,
}, async () => {
  const rawManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const manifest = UnkernelImageManifestSchema.parse(rawManifest);
  const imagePath = resolve(imageOutput, manifest.rootfs.file);
  assert.equal((await lstat(imagePath)).size, manifest.rootfs.size_bytes);
  assert.equal(
    createHash("sha256")
      .update(await readFile(imagePath))
      .digest("hex"),
    manifest.rootfs.sha256,
  );

  let vm;
  let listener;
  let connection;
  let writer;
  let unsubscribeOutput;
  let consoleOutput = "";
  try {
    vm = await createKernel({ distro: imagePath });
    unsubscribeOutput = vm.onOutput((bytes) => {
      consoleOutput = `${consoleOutput}${Buffer.from(bytes).toString("utf8")}`.slice(-8192);
    });
    listener = vm.vsock.listen(5000);
    connection = await withTimeout(
      listener.accept(),
      60_000,
      `guest agent did not connect for malformed-frame check\n${consoleOutput}`,
    );
    assert.ok(connection);
    writer = connection.writable.getWriter();

    const oversizedLength = Buffer.alloc(4);
    oversizedLength.writeUInt32BE(imageBufferLimit + 1);
    await writer.write(oversizedLength);
    const guestClosedStream = await withTimeout(
      connection.readable
        .getReader()
        .read()
        .then(
          (result) => result.done,
          () => true,
        ),
      10_000,
      "guest did not reject the oversized GSP frame promptly",
    );
    assert.equal(guestClosedStream, true);
  } finally {
    writer?.releaseLock();
    unsubscribeOutput?.();
    connection?.close();
    listener?.close();
    if (vm) {
      let settled = false;
      void vm.exited.then(() => {
        settled = true;
      });
      await new Promise((resolvePromise) => setImmediate(resolvePromise));
      if (!settled) await vm.stop({ reason: "malformed-frame test cleanup" });
    }
  }
});
