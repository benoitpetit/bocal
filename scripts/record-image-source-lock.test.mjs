import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createImageSourceLock, verifyImageSourceLock } from "./record-image-source-lock.mjs";

const DATABASE = [
  [
    "P:busybox",
    "V:1.37.0-r31",
    "L:GPL-2.0-only",
    "U:https://busybox.net/",
    "o:busybox",
    "t:1768059508",
    "c:c3ef5d10e6ef6528852c51f0564963e2f8c1be19",
  ].join("\n"),
  [
    "P:busybox-binsh",
    "V:1.37.0-r31",
    "L:GPL-2.0-only",
    "U:https://busybox.net/",
    "o:busybox",
    "t:1768059508",
    "c:c3ef5d10e6ef6528852c51f0564963e2f8c1be19",
  ].join("\n"),
].join("\n\n");

const MANIFEST = {
  id: "bocal-unkernel-aarch64-v1",
  image_digest: "1".repeat(64),
  rootfs: { sha256: "2".repeat(64) },
};

test("creates a stable package lock grouped by exact Alpine source commit", () => {
  const lock = createImageSourceLock(DATABASE, MANIFEST);

  assert.equal(lock.schema_version, 1);
  assert.equal(lock.image_id, MANIFEST.id);
  assert.equal(lock.image_digest, MANIFEST.image_digest);
  assert.equal(lock.rootfs_sha256, MANIFEST.rootfs.sha256);
  assert.deepEqual(
    lock.packages.map(({ name }) => name),
    ["busybox", "busybox-binsh"],
  );
  assert.deepEqual(lock.sources, [
    {
      origin: "busybox",
      commit: "c3ef5d10e6ef6528852c51f0564963e2f8c1be19",
      packages: ["busybox", "busybox-binsh"],
    },
  ]);
  assert.deepEqual(createImageSourceLock(DATABASE, MANIFEST), lock);
});

test("rejects installed packages without exact source provenance", () => {
  const incomplete = DATABASE.replace(/^c:[a-f0-9]{40}$/m, "");

  assert.throws(() => createImageSourceLock(incomplete, MANIFEST), /source commit/i);
  assert.throws(() => createImageSourceLock("", MANIFEST), /no installed packages/i);
});

test("rejects malformed commits and incomplete image identity", () => {
  const malformed = DATABASE.replaceAll("c3ef5d10e6ef6528852c51f0564963e2f8c1be19", "bad");

  assert.throws(() => createImageSourceLock(malformed, MANIFEST), /source commit/i);
  assert.throws(
    () => createImageSourceLock(DATABASE, { ...MANIFEST, image_digest: "0" }),
    /image digest/i,
  );
});

test("checks the recorded source lock against the current image evidence", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "bocal-image-source-lock-"));
  const lockPath = resolve(directory, "alpine-packages.lock.json");
  try {
    const lock = createImageSourceLock(DATABASE, MANIFEST);
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    assert.deepEqual(
      await verifyImageSourceLock({ database: DATABASE, manifest: MANIFEST, lockPath }),
      lock,
    );

    const changedDatabase = DATABASE.replace("busybox-binsh", "busybox-sh");
    await assert.rejects(
      verifyImageSourceLock({ database: changedDatabase, manifest: MANIFEST, lockPath }),
      /differs from the checked-in source lock/i,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
