import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { FileService, JobManager } from "../src/index.js";
import { deferred } from "./helpers.js";
import { makeReadySandbox } from "./service-fixtures.js";

describe("guest file API", () => {
  it("writes and reads bytes with canonical base64, size, and SHA-256", async () => {
    const { clock, manager, sandbox } = await makeReadySandbox();
    const files = new FileService({ sandboxes: manager, clock, idFactory: () => "cursor-a" });
    const write = await files.write("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      path: "/workspace/hello.txt",
      data_b64: "aGVsbG8=",
    });

    expect(write).toMatchObject({
      path: "/workspace/hello.txt",
      size_bytes: 5,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
    expect(
      await files.read("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace/hello.txt" }),
    ).toMatchObject({
      data_b64: "aGVsbG8=",
      size_bytes: 5,
      sha256: write.sha256,
    });
    await expect(
      files.write("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/hello.txt",
        data_b64: "d29ybGQ=",
      }),
    ).rejects.toMatchObject({ code: "FILE_EXISTS" });
    await files.write("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      path: "/workspace/hello.txt",
      data_b64: "d29ybGQ=",
      overwrite: true,
    });
    expect(
      (
        await files.read("owner-a", {
          sandbox_id: sandbox.sandbox_id,
          path: "/workspace/hello.txt",
        })
      ).data_b64,
    ).toBe("d29ybGQ=");
  });

  it("keeps file reads available but blocks writes during an operator terminal", async () => {
    const { clock, manager, sandbox } = await makeReadySandbox();
    const files = new FileService({
      sandboxes: manager,
      clock,
      idFactory: () => "cursor-terminal",
    });
    await files.write("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      path: "/workspace/hello.txt",
      data_b64: "aGVsbG8=",
    });
    const lease = await manager.openTerminal(
      "owner-a",
      sandbox.sandbox_id,
      { shell: "bash" },
      new AbortController().signal,
    );

    await expect(
      files.read("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace/hello.txt" }),
    ).resolves.toMatchObject({ data_b64: "aGVsbG8=" });
    await expect(
      files.list("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace" }),
    ).resolves.toMatchObject({ entries: expect.any(Array) });
    await expect(
      files.write("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/hello.txt",
        data_b64: "d29ybGQ=",
        overwrite: true,
      }),
    ).rejects.toMatchObject({ code: "BUSY" });

    await lease.release();
    await expect(
      files.write("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/hello.txt",
        data_b64: "d29ybGQ=",
        overwrite: true,
      }),
    ).resolves.toMatchObject({ size_bytes: 5 });
  });

  it("rejects root/traversal paths before any runtime file call", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    let reads = 0;
    runtime.instance.readFile = async () => {
      reads += 1;
      return Buffer.from("secret");
    };
    const files = new FileService({ sandboxes: manager, clock });

    await expect(
      files.read("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace" }),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
    await expect(
      files.read("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace/../etc/passwd" }),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
    expect(reads).toBe(0);
  });

  it("returns stable UTF-8 byte-ordered pages and conflicts after directory mutation", async () => {
    const { clock, manager, sandbox } = await makeReadySandbox();
    const files = new FileService({ sandboxes: manager, clock });
    for (const path of ["z.txt", "a.txt", "m.txt"]) {
      await files.write("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        path: `/workspace/${path}`,
        data_b64: "",
      });
    }
    const first = await files.list("owner-a", { sandbox_id: sandbox.sandbox_id, limit: 2 });
    expect(first.entries.map(({ name }) => name)).toEqual(["a.txt", "m.txt"]);
    expect(first.next_cursor).toBeTypeOf("string");
    const firstCursor = first.next_cursor;
    if (firstCursor === null) throw new Error("Expected another directory page.");
    const second = await files.list("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      limit: 2,
      cursor: firstCursor,
    });
    expect(second.entries.map(({ name }) => name)).toEqual(["z.txt"]);

    const stale = await files.list("owner-a", { sandbox_id: sandbox.sandbox_id, limit: 1 });
    const staleCursor = stale.next_cursor;
    if (staleCursor === null) throw new Error("Expected a cursor for the stale listing.");
    await expect(
      files.list("owner-b", {
        sandbox_id: sandbox.sandbox_id,
        limit: 1,
        cursor: staleCursor,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      files.list("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/subdir",
        limit: 1,
        cursor: staleCursor,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await files.write("owner-a", {
      sandbox_id: sandbox.sandbox_id,
      path: "/workspace/b.txt",
      data_b64: "",
    });
    await expect(
      files.list("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        limit: 1,
        cursor: staleCursor,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects duplicate names in a runtime directory page", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    runtime.instance.listFiles = async () => ({
      entries: [
        { name: "duplicate", type: "file", size_bytes: 1 },
        { name: "duplicate", type: "file", size_bytes: 1 },
      ],
      generation: "1",
      next_cursor: null,
    });
    const files = new FileService({ sandboxes: manager, clock });

    await expect(files.list("owner-a", { sandbox_id: sandbox.sandbox_id })).rejects.toMatchObject({
      code: "RUNTIME_LOST",
    });
  });

  it("expires public directory cursors after sixty seconds", async () => {
    const { clock, manager, sandbox } = await makeReadySandbox();
    const files = new FileService({ sandboxes: manager, clock });
    for (const path of ["a.txt", "b.txt"]) {
      await files.write("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        path: `/workspace/${path}`,
        data_b64: "",
      });
    }
    const first = await files.list("owner-a", { sandbox_id: sandbox.sandbox_id, limit: 1 });
    const cursor = first.next_cursor;
    if (cursor === null) throw new Error("Expected another directory page before expiry.");
    clock.advance(60_001);
    await expect(
      files.list("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        limit: 1,
        cursor,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects file operations while a job is active and serializes concurrent file calls", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const execGate = deferred<never>();
    runtime.instance.exec = async () => execGate.promise;
    const jobs = new JobManager({ sandboxes: manager, clock });
    const files = new FileService({ sandboxes: manager, clock });
    await jobs.start("owner-a", { sandbox_id: sandbox.sandbox_id, command: "sleep" });
    await expect(
      files.read("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace/file" }),
    ).rejects.toMatchObject({ code: "BUSY" });
  });

  it("serializes file operations within one sandbox", async () => {
    const { runtime, clock, manager, sandbox } = await makeReadySandbox();
    const gate = deferred<Uint8Array>();
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    runtime.instance.readFile = async () => {
      readStarted();
      return gate.promise;
    };
    const files = new FileService({ sandboxes: manager, clock });
    const first = files.read("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace/a" });
    await started;
    await expect(
      files.read("owner-a", { sandbox_id: sandbox.sandbox_id, path: "/workspace/b" }),
    ).rejects.toMatchObject({ code: "BUSY" });
    gate.resolve(Buffer.from("a"));
    await first;
  });

  it("rejects writes larger than the sandbox file limit", async () => {
    const { clock, manager, sandbox } = await makeReadySandbox();
    const files = new FileService({ sandboxes: manager, clock });
    const data_b64 = Buffer.alloc(1_048_577).toString("base64");
    await expect(
      files.write("owner-a", {
        sandbox_id: sandbox.sandbox_id,
        path: "/workspace/large",
        data_b64,
      }),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });
});
