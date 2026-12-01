import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { RuntimeInstance, StopEvidence } from "@bocal/core";
import { type RuntimeDescriptor, SUPPORTED_GSP_VERSIONS } from "@bocal/protocol";

export interface RuntimeConformanceSession {
  runtime: RuntimeInstance;
  /** Advance the owning lifecycle manager to its configured TTL and confirm cleanup. */
  expireTtl(): Promise<StopEvidence>;
  /** Destroy through the owning lifecycle manager and confirm the worker/runtime exit. */
  destroy(): Promise<StopEvidence>;
}

export interface RuntimeConformanceProvider {
  describe(): RuntimeDescriptor;
  create(options: { ttl_ms: number }): Promise<RuntimeConformanceSession>;
  verifyNetworkIsolation?(runtime: RuntimeInstance): Promise<void>;
}

export interface RuntimeConformanceResult {
  name: string;
  status: "passed";
  duration_ms: number;
}

export interface RuntimeConformanceReport {
  profile_version: "Core Shell 0.1";
  runtime: string;
  runtime_version: string;
  image: string;
  arch: string;
  guest_protocol: string;
  results: RuntimeConformanceResult[];
}

export async function runRuntimeConformance(
  provider: RuntimeConformanceProvider,
): Promise<RuntimeConformanceReport> {
  const descriptor = provider.describe();
  const image = descriptor.images[0];
  const execLimitMs = Math.min(10_000, descriptor.limits.max_exec_ms);
  const outputLimit = Math.min(128, descriptor.limits.max_output_bytes);
  assert.ok(image, "runtime must advertise at least one image");
  assert.ok(
    descriptor.capabilities.includes("shell.exec"),
    "Core Shell conformance requires shell.exec",
  );
  assert.ok(descriptor.capabilities.includes("fs.read"), "Core Shell conformance requires fs.read");
  assert.ok(
    descriptor.capabilities.includes("fs.write"),
    "Core Shell conformance requires fs.write",
  );
  assert.ok(descriptor.capabilities.includes("fs.list"), "Core Shell conformance requires fs.list");
  assert.ok(execLimitMs >= 1, "runtime must permit a bounded command");
  assert.ok(outputLimit >= 1, "runtime must permit bounded output");
  assert.ok(
    descriptor.limits.max_file_bytes >= 32_771,
    "runtime must permit the conformance binary fixture",
  );

  const results: RuntimeConformanceResult[] = [];
  let guestArch = "unknown";
  let guestProtocol = "unknown";

  async function check(name: string, run: () => Promise<void>) {
    const startedAt = performance.now();
    await run();
    results.push({
      name,
      status: "passed",
      duration_ms: Math.round(performance.now() - startedAt),
    });
  }

  const session = await provider.create({ ttl_ms: 60_000 });
  let sessionDestroyed = false;
  try {
    const runtime = session.runtime;
    await check("lifecycle-ready", async () => {
      const guest = await runtime.ready(new AbortController().signal);
      assert.ok(
        SUPPORTED_GSP_VERSIONS.includes(guest.guest_protocol),
        `unsupported guest protocol ${guest.guest_protocol}`,
      );
      assert.ok(descriptor.architectures.includes(guest.arch));
      assert.equal(guest.image_id, image);
      assert.match(guest.image_digest, /^[a-f0-9]{64}$/);
      guestArch = guest.arch;
      guestProtocol = guest.guest_protocol;
    });

    await check("non-zero-exit", async () => {
      const result = await runtime.exec(
        {
          job_id: randomUUID(),
          command: "printf conformance-nonzero; printf conformance-stderr >&2; exit 7",
          cwd: "/workspace",
          env: {},
          timeout_ms: execLimitMs,
          max_output_bytes: outputLimit,
        },
        new AbortController().signal,
      );
      assert.equal(result.termination, "normal");
      assert.equal(result.exit_code, 7);
      assert.equal(
        Buffer.from(result.stdout_b64, "base64").toString("utf8"),
        "conformance-nonzero",
      );
      assert.equal(Buffer.from(result.stderr_b64, "base64").toString("utf8"), "conformance-stderr");
      assert.equal(result.stdout_truncated, false);
      assert.equal(result.stderr_truncated, false);
    });

    await check("independent-output-limits", async () => {
      const result = await runtime.exec(
        {
          job_id: randomUUID(),
          command: "head -c 2048 /dev/zero & head -c 3072 /dev/zero >&2 & wait",
          cwd: "/workspace",
          env: {},
          timeout_ms: execLimitMs,
          max_output_bytes: outputLimit,
        },
        new AbortController().signal,
      );
      assert.equal(result.termination, "normal");
      assert.equal(Buffer.from(result.stdout_b64, "base64").byteLength, outputLimit);
      assert.equal(Buffer.from(result.stderr_b64, "base64").byteLength, outputLimit);
      assert.equal(result.stdout_bytes, 2048);
      assert.equal(result.stderr_bytes, 3072);
      assert.equal(result.stdout_truncated, true);
      assert.equal(result.stderr_truncated, true);
    });

    await check("binary-and-unicode-round-trip", async () => {
      const bytes = Uint8Array.from({ length: 32_771 }, (_value, index) => index % 256);
      const path = `/workspace/conformance-${randomUUID()}.bin`;
      await runtime.writeFile(path, bytes, false, new AbortController().signal);
      const returned = await runtime.readFile(path, new AbortController().signal);
      assert.deepEqual(returned, bytes);
      assert.equal(
        createHash("sha256").update(returned).digest("hex"),
        createHash("sha256").update(bytes).digest("hex"),
      );

      const unicode = Buffer.from("bocal: héllo 世界 🥣", "utf8");
      const unicodePath = `/workspace/conformance-${randomUUID()}.txt`;
      await runtime.writeFile(unicodePath, unicode, false, new AbortController().signal);
      assert.deepEqual(
        Buffer.from(await runtime.readFile(unicodePath, new AbortController().signal)),
        unicode,
      );
    });

    await check("directory-pagination", async () => {
      const names = ["conformance-page-a", "conformance-page-b", "conformance-page-c"];
      const directory = `/workspace/conformance-list-${randomUUID()}`;
      const created = await runtime.exec(
        {
          job_id: randomUUID(),
          command: `mkdir ${directory}`,
          cwd: "/workspace",
          env: {},
          timeout_ms: execLimitMs,
          max_output_bytes: outputLimit,
        },
        new AbortController().signal,
      );
      assert.equal(created.exit_code, 0);
      for (const name of names) {
        await runtime.writeFile(
          `${directory}/${name}`,
          Buffer.from(name),
          false,
          new AbortController().signal,
        );
      }
      const collected = [];
      let cursor: string | null = null;
      let generation: string | undefined;
      let pageCount = 0;
      const seenCursors = new Set<string>();
      const firstPage = await runtime.listFiles(directory, null, 2, new AbortController().signal);
      pageCount += 1;
      assert.equal(firstPage.entries.length, 2);
      generation = firstPage.generation;
      collected.push(...firstPage.entries.map((entry) => entry.name));
      cursor = firstPage.next_cursor;
      assert.ok(cursor);
      seenCursors.add(cursor);

      await runtime.writeFile(
        `${directory}/conformance-page-z`,
        Buffer.from("new entry"),
        false,
        new AbortController().signal,
      );
      await assert.rejects(
        runtime.listFiles(directory, cursor, 2, new AbortController().signal),
        (error) => error instanceof Error && "code" in error && error.code === "CONFLICT",
      );

      pageCount = 0;
      cursor = null;
      generation = undefined;
      collected.length = 0;
      do {
        const page = await runtime.listFiles(directory, cursor, 2, new AbortController().signal);
        pageCount += 1;
        assert.ok(pageCount <= 4, "pagination must finish within the bounded fixture pages");
        assert.ok(page.entries.length > 0, "a non-terminal page must include entries");
        assert.ok(page.entries.length <= 2, "runtime must honor the requested page limit");
        generation ??= page.generation;
        assert.equal(page.generation, generation);
        collected.push(...page.entries.map((entry) => entry.name));
        cursor = page.next_cursor;
        if (cursor) {
          assert.ok(!seenCursors.has(cursor), "pagination cursor must advance");
          seenCursors.add(cursor);
        }
      } while (cursor !== null);
      assert.equal(pageCount, 2, "three fixture entries with a page size of two require two pages");
      assert.equal(collected.length, names.length + 1);
      assert.equal(new Set(collected).size, collected.length);
      assert.deepEqual([...collected].sort(), [...names, "conformance-page-z"].sort());
    });

    await check("timeout-confirms-stop", async () => {
      const jobId = randomUUID();
      const result = await runtime.exec(
        {
          job_id: jobId,
          command: "sleep 30",
          cwd: "/workspace",
          env: {},
          timeout_ms: 100,
          max_output_bytes: outputLimit,
        },
        new AbortController().signal,
      );
      assert.equal(result.termination, "timeout");
      assert.equal(await runtime.cancel(jobId), "process_group_stopped");
    });

    await check("health", async () => {
      assert.deepEqual(await runtime.health(), { status: "healthy" });
    });

    const verifyNetworkIsolation = provider.verifyNetworkIsolation;
    if (verifyNetworkIsolation) {
      await check("network-isolation", async () => {
        await verifyNetworkIsolation(runtime);
      });
    }

    await check("confirmed-destroy", async () => {
      assert.equal(await session.destroy(), "runtime_stopped");
      sessionDestroyed = true;
    });
  } finally {
    if (!sessionDestroyed) await session.destroy();
  }

  const ttlSession = await provider.create({ ttl_ms: 5_000 });
  let ttlExpired = false;
  try {
    await check("ttl-expiry", async () => {
      await ttlSession.runtime.ready(new AbortController().signal);
      assert.equal(await ttlSession.expireTtl(), "runtime_stopped");
      ttlExpired = true;
    });
  } finally {
    if (!ttlExpired) await ttlSession.destroy();
  }

  return {
    profile_version: "Core Shell 0.1",
    runtime: descriptor.id,
    runtime_version: descriptor.version,
    image,
    arch: guestArch,
    guest_protocol: guestProtocol,
    results,
  };
}
