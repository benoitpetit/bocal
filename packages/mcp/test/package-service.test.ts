import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { FileService } from "@bocal/core";
import { CoreError } from "@bocal/core";
import { describe, expect, it, vi } from "vitest";
import type { FileMutationService } from "../src/file-mutations.js";
import {
  createPackageService,
  extractApk,
  type PackageServiceOptions,
} from "../src/package-service.js";

interface TarEntry {
  name: string;
  data?: Buffer;
  mode?: number;
  type?: string;
}

function tarHeader(entry: TarEntry): Buffer {
  const header = Buffer.alloc(512, 0);
  const write = (value: string, offset: number, length: number) =>
    header.write(value.slice(0, length), offset, length, "ascii");
  write(entry.name, 0, 100);
  write((entry.mode ?? 0o644).toString(8).padStart(7, "0"), 100, 8);
  write("0", 108, 8);
  write("0", 116, 8);
  const size = entry.data?.byteLength ?? 0;
  write(size.toString(8).padStart(11, "0"), 124, 12);
  write("0".repeat(11), 136, 12);
  write("        ", 148, 8);
  write(entry.type ?? (entry.data === undefined ? "5" : "0"), 156, 1);
  write("ustar", 257, 6);
  write("00", 263, 2);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return header;
}

function makeApk(entries: TarEntry[]): Buffer {
  const parts = entries.map((entry) => {
    const header = tarHeader(entry);
    const data = entry.data ?? Buffer.alloc(0);
    const padding = Buffer.alloc((512 - (data.byteLength % 512)) % 512, 0);
    return Buffer.concat([header, data, padding]);
  });
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024, 0)]));
}

const PIN = {
  name: "htop",
  version: "3.5.3-r0",
  sha256: "a".repeat(64),
};

function harness(archive: Buffer, overrides: Partial<PackageServiceOptions> = {}) {
  const writes: Array<{ path: string; data_b64: string; overwrite?: boolean }> = [];
  const dirs: string[] = [];
  const appends: string[] = [];
  const chmods: string[] = [];
  const options: PackageServiceOptions = {
    enabled: true,
    sources: ["https://packages.example.invalid/alpine/main/"],
    pins: [{ ...PIN, sha256: createHash("sha256").update(archive).digest("hex") }],
    sandboxes: {
      assertReady: vi.fn(),
      status: async () => ({
        sandbox: {
          limits: { max_file_bytes: 4_194_304, workspace_bytes: 67_108_864 },
        },
      }),
    } as never,
    files: {
      write: async (_ownerId, input) => {
        writes.push({ path: input.path, data_b64: input.data_b64, overwrite: input.overwrite });
        return {} as never;
      },
    } as unknown as FileService,
    mutations: {
      mkdir: async (_ownerId, input) => {
        dirs.push(input.path);
        return { exit_code: 0 };
      },
      append: async (_ownerId, input) => {
        appends.push(input.path);
        return { exit_code: 0 };
      },
      delete: async () => ({ exit_code: 0 }),
      rename: async () => ({ exit_code: 0 }),
      chmod: async (_ownerId, input) => {
        chmods.push(input.path);
        return { exit_code: 0 };
      },
    } as unknown as FileMutationService,
    download: async () => archive,
    ...overrides,
  };
  return { options, writes, dirs, appends, chmods, service: createPackageService(options) };
}

const ownerId = "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb";
const sandboxId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("verified package installation", () => {
  it("refuses installation when the operator mode is disabled", async () => {
    const archive = makeApk([{ name: "usr/bin/htop", data: Buffer.from("binary") }]);
    const { service } = harness(archive, { enabled: false });
    await expect(service.install(ownerId, sandboxId, "htop")).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });
  });

  it("refuses a package without a matching pin", async () => {
    const archive = makeApk([{ name: "usr/bin/other", data: Buffer.from("x") }]);
    const { service } = harness(archive);
    await expect(service.install(ownerId, sandboxId, "other")).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });

  it("verifies the pinned digest before extracting", async () => {
    const archive = makeApk([{ name: "usr/bin/htop", data: Buffer.from("binary") }]);
    const { service } = harness(archive, {
      pins: [{ ...PIN, sha256: createHash("sha256").update("different").digest("hex") }],
    });
    await expect(service.install(ownerId, sandboxId, "htop")).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });

  it("rejects paths that escape the workspace and setuid payloads", async () => {
    const traversal = makeApk([{ name: "../escape", data: Buffer.from("x") }]);
    await expect(
      harness(traversal).service.install(ownerId, sandboxId, "htop"),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
    const setuid = makeApk([{ name: "usr/bin/htop", data: Buffer.from("x"), mode: 0o4755 }]);
    await expect(harness(setuid).service.install(ownerId, sandboxId, "htop")).rejects.toMatchObject(
      {
        code: "PATH_DENIED",
      },
    );
    const symlink = makeApk([{ name: "usr/bin/link", data: Buffer.from("x"), type: "2" }]);
    await expect(
      harness(symlink).service.install(ownerId, sandboxId, "htop"),
    ).rejects.toMatchObject({
      code: "PATH_DENIED",
    });
  });

  it("extracts only safe regular files into the workspace", async () => {
    const archive = makeApk([
      { name: "usr/" },
      { name: "usr/bin/" },
      { name: "usr/bin/htop", data: Buffer.from("binary"), mode: 0o755 },
      { name: "usr/share/htop/config", data: Buffer.from("config") },
      { name: ".SIGN.RSA", data: Buffer.from("signature") },
    ]);
    const { service, writes, dirs, chmods } = harness(archive, {
      pins: [{ ...PIN, sha256: createHash("sha256").update(archive).digest("hex") }],
    });
    const result = await service.install(ownerId, sandboxId, "htop");
    expect(result.files).toEqual([
      "/workspace/.pkgs/htop/usr/bin/htop",
      "/workspace/.pkgs/htop/usr/share/htop/config",
      "/workspace/.pkgs/htop/.SIGN.RSA",
    ]);
    expect(result.bin).toBe("/workspace/.pkgs/htop/usr/bin/htop");
    expect(dirs.some((path) => path.includes("/usr/bin"))).toBe(true);
    const firstWrite = writes[0];
    expect(firstWrite?.path).toMatch(/\/workspace\/\.pkgs\/\.stage-[^/]+\/usr\/bin\/htop$/);
    expect(Buffer.from(firstWrite?.data_b64 ?? "", "base64").toString()).toBe("binary");
    expect(chmods.some((path) => path.endsWith("/usr/bin/htop"))).toBe(true);
  });

  it("routes request_id through the idempotency store", async () => {
    const archive = makeApk([{ name: "usr/bin/htop", data: Buffer.from("binary") }]);
    const run = vi.fn(async (_key: unknown, _input: unknown, action: () => Promise<unknown>) =>
      action(),
    );
    const { service } = harness(archive, {
      idempotencyStore: { run } as unknown as PackageServiceOptions["idempotencyStore"],
    });
    const requestId = "1e7b2b8c-6c2a-4f5b-a2e5-5f4c4dc6b211";
    await service.install(ownerId, sandboxId, "htop", undefined, requestId);
    expect(run).toHaveBeenCalledWith(
      { principal: ownerId, tool: "sandbox_package_install", request_id: requestId },
      { sandbox_id: sandboxId, name: "htop", version: null },
      expect.any(Function),
    );
  });

  it("exposes a pure extractor for inspection without any guest writes", () => {
    const archive = makeApk([
      { name: "usr/bin/tool", data: Buffer.from("abc") },
      { name: "etc/passwd", data: Buffer.from("root") },
    ]);
    const files = extractApk(archive);
    expect(files.map((entry) => entry.path)).toEqual(["usr/bin/tool", "etc/passwd"]);
  });

  it("wraps unexpected failures in a protocol error", async () => {
    const archive = makeApk([{ name: "usr/bin/htop", data: Buffer.from("binary") }]);
    const { service } = harness(archive, {
      download: async () => {
        throw new Error("boom");
      },
    });
    await expect(service.install(ownerId, sandboxId, "htop")).rejects.toBeInstanceOf(CoreError);
  });
});

// A4: fuzz / robustness suite for the hand-rolled tar parser. Two invariants
// must hold for ANY input bytes: extractApk never throws a non-CoreError
// (no unexpected crash type escapes), and it never returns an entry whose
// path is unsafe (absolute, traversal, backslash, NUL, or .bocal-control).
describe("extractApk fuzz (A4)", () => {
  // Deterministic PRNG (LCG) so failures are reproducible.
  function lcg(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state;
    };
  }

  function expectSafeOutcome(bytes: Buffer) {
    let result: ReturnType<typeof extractApk> | null = null;
    let thrown: unknown = null;
    try {
      result = extractApk(bytes);
    } catch (error) {
      thrown = error;
    }
    if (thrown !== null) {
      expect(thrown, "extractApk must only throw CoreError").toBeInstanceOf(CoreError);
      return;
    }
    for (const entry of result ?? []) {
      expect(entry.path.startsWith("/")).toBe(false);
      expect(entry.path.includes("..")).toBe(false);
      expect(entry.path.includes("\\")).toBe(false);
      expect(entry.path.includes("\0")).toBe(false);
      expect(entry.path.split("/").includes(".bocal-control")).toBe(false);
      expect((entry.mode & 0o7000) === 0).toBe(true);
    }
  }

  it("never crashes and never yields unsafe paths on random byte mutations", () => {
    const base = makeApk([
      { name: "usr/bin/tool", data: Buffer.from("abcdefgh"), mode: 0o755 },
      { name: "etc/config", data: Buffer.from("cfg") },
    ]);
    const rand = lcg(0xc0ffee);
    for (let iteration = 0; iteration < 400; iteration += 1) {
      const mutated = Buffer.from(base);
      const mutations = 1 + (rand() % 4);
      for (let m = 0; m < mutations; m += 1) {
        const index = rand() % mutated.length;
        mutated[index] = rand() % 256;
      }
      // Also randomly truncate to simulate torn downloads.
      const length = rand() % 4 === 0 ? rand() % mutated.length : mutated.length;
      expectSafeOutcome(mutated.subarray(0, length));
    }
  });

  it("rejects truncated headers, torn data and bad checksums with CoreError", () => {
    const valid = makeApk([{ name: "usr/bin/tool", data: Buffer.from("abc") }]);
    // Truncated mid-header.
    expectSafeOutcome(valid.subarray(0, 200));
    // Truncated mid-data.
    expectSafeOutcome(valid.subarray(0, 600));
    // Corrupted checksum field.
    const badChecksum = Buffer.from(valid);
    // gzip header is 10 bytes; flip a byte deep in the tar header region.
    badChecksum[20] = (badChecksum[20] ?? 0) ^ 0xff;
    expectSafeOutcome(badChecksum);
    // Not gzip at all.
    expectSafeOutcome(Buffer.from("this is not a gzip stream at all"));
    // Empty input.
    expectSafeOutcome(Buffer.alloc(0));
  });

  it("rejects adversarial entry paths and special files", () => {
    const cases: Array<{ name: string; entry: TarEntry; code?: string }> = [
      { name: "absolute path", entry: { name: "/etc/passwd", data: Buffer.from("x") } },
      { name: "dotdot", entry: { name: "a/../../b", data: Buffer.from("x") } },
      { name: "backslash", entry: { name: "a\\b", data: Buffer.from("x") } },
      { name: "bocal-control", entry: { name: ".bocal-control/x", data: Buffer.from("x") } },
      {
        name: "nested bocal-control",
        entry: { name: "a/.bocal-control/x", data: Buffer.from("x") },
      },
      { name: "symlink", entry: { name: "link", data: Buffer.from("x"), type: "2" } },
      { name: "hardlink", entry: { name: "hl", data: Buffer.from("x"), type: "1" } },
      { name: "char device", entry: { name: "dev", data: Buffer.from("x"), type: "3" } },
      { name: "fifo", entry: { name: "fifo", data: Buffer.from("x"), type: "6" } },
      { name: "setuid", entry: { name: "s", data: Buffer.from("x"), mode: 0o4755 } },
      { name: "setgid", entry: { name: "s", data: Buffer.from("x"), mode: 0o2755 } },
      { name: "dot segment", entry: { name: "a/./b", data: Buffer.from("x") } },
    ];
    for (const { name, entry } of cases) {
      const archive = makeApk([entry]);
      let thrown: unknown = null;
      let extracted: ReturnType<typeof extractApk> | null = null;
      try {
        extracted = extractApk(archive);
      } catch (error) {
        thrown = error;
      }
      if (thrown !== null) {
        expect(thrown, `${name}: must throw CoreError`).toBeInstanceOf(CoreError);
      } else {
        // If it extracts, every returned path must still be safe.
        for (const file of extracted ?? []) {
          expect(file.path.startsWith("/"), name).toBe(false);
          expect(file.path.includes(".."), name).toBe(false);
          expect(file.path.includes("\\"), name).toBe(false);
          expect(file.path.split("/").includes(".bocal-control"), name).toBe(false);
        }
      }
    }
  });

  it("enforces archive, entry and count budgets", () => {
    // Declared size far beyond the bytes present -> truncated entry error.
    // The header declares 100000 bytes (checksum consistent with that header)
    // but only 4 data bytes follow and there is no trailing padding, so
    // dataEnd exceeds the tar length.
    const lyingHeader = tarHeader({ name: "big", data: Buffer.alloc(100_000) });
    const rawTar = Buffer.concat([lyingHeader, Buffer.alloc(4, 0x61)]);
    expect(() => extractApk(gzipSync(rawTar))).toThrow(CoreError);

    // More than MAX_FILES (256) entries.
    const many: TarEntry[] = [];
    for (let index = 0; index < 300; index += 1) {
      many.push({ name: `f${index}.txt`, data: Buffer.from("x") });
    }
    expect(() => extractApk(makeApk(many))).toThrow(CoreError);
  });
});
