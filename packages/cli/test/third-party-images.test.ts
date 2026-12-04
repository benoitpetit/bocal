import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  generateKeyPairSync,
} from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, UNKERNEL_RUNTIME_VERSION } from "@bocal/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { parseOperatorConfig } from "../src/config.js";
import {
  fetchThirdPartyImage,
  parseImageIdEntry,
  verifyThirdPartyImage,
} from "../src/third-party-images.js";

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function directory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  scratch.push(path);
  return path;
}

function keyMaterial() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privateDer = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const publicDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return { privateDer, publicDer, publicKeyB64: publicDer.toString("base64") };
}

function signManifest(manifest: Record<string, unknown>, privateDer: Buffer): string {
  const withoutSignature = { ...manifest };
  delete withoutSignature.signature;
  const canonical = Buffer.from(canonicalJson(withoutSignature), "utf8");
  return Buffer.from(
    cryptoSign(
      null,
      canonical,
      createPrivateKey({ key: privateDer, format: "der", type: "pkcs8" }),
    ),
  ).toString("base64");
}

async function sourceImage(key: ReturnType<typeof keyMaterial>, signer = "demo-key") {
  const source = await directory("bocal-m5-src-");
  const rootfs = Buffer.from("third party rootfs bytes");
  const manifest = {
    id: "demo",
    arch: "aarch64",
    runtime: "unkernel",
    runtime_version: UNKERNEL_RUNTIME_VERSION,
    guest_protocol: "GSP/0.2",
    image_digest: "e".repeat(64),
    rootfs: {
      file: "bocal.erofs",
      size_bytes: rootfs.length,
      sha256: createHash("sha256").update(rootfs).digest("hex"),
      source: "fixture",
      version: "1.0.0",
      license: "MIT",
    },
    signer,
    signature: "",
  };
  manifest.signature = signManifest(manifest, key.privateDer);
  await writeFile(join(source, "manifest.json"), JSON.stringify(manifest, null, 1), {
    mode: 0o600,
  });
  await writeFile(join(source, "bocal.erofs"), rootfs, { mode: 0o600 });
  return {
    source,
    rootfs,
    manifestDigest: createHash("sha256")
      .update(JSON.stringify(manifest, null, 1))
      .digest("hex"),
  };
}

const demoKey = keyMaterial();

function trustKeys(key = demoKey) {
  return [{ name: "demo-key", publicKeyDer: key.publicDer }];
}

describe("third-party image fetch and verify", () => {
  it("fetches from a local path and records provenance", async () => {
    const { source, manifestDigest } = await sourceImage(demoKey);
    const dataDirectory = await directory("bocal-m5-data-");
    const record = await fetchThirdPartyImage({
      imageId: "demo",
      from: source,
      dataDirectory,
      trustKeys: trustKeys(),
    });
    expect(record.verified).toBe(true);
    expect(record.id).toBe("demo");
    expect(record.manifestSha256).toBe(manifestDigest);
    const provenance = JSON.parse(
      await readFile(join(dataDirectory, "images", "demo", "provenance.json"), "utf8"),
    );
    expect(provenance.signer).toBe("demo-key");
    expect(provenance.manifest_sha256).toBe(manifestDigest);
  });

  it("refuses fetch without a trusted key for the signer", async () => {
    const { source } = await sourceImage(demoKey);
    const dataDirectory = await directory("bocal-m5-data-");
    await expect(
      fetchThirdPartyImage({ imageId: "demo", from: source, dataDirectory, trustKeys: [] }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("refuses an image signed by an untrusted party", async () => {
    const other = keyMaterial();
    const { source } = await sourceImage(other, "other-key");
    const dataDirectory = await directory("bocal-m5-data-");
    await expect(
      fetchThirdPartyImage({
        imageId: "demo",
        from: source,
        dataDirectory,
        trustKeys: trustKeys(),
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("fails verify when the rootfs is tampered after fetch", async () => {
    const { source } = await sourceImage(demoKey);
    const dataDirectory = await directory("bocal-m5-data-");
    await fetchThirdPartyImage({
      imageId: "demo",
      from: source,
      dataDirectory,
      trustKeys: trustKeys(),
    });
    await writeFile(join(dataDirectory, "images", "demo", "bocal.erofs"), Buffer.from("tampered"));
    await expect(
      verifyThirdPartyImage({ imageId: "demo", dataDirectory, trustKeys: trustKeys() }),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });

  it("fails verify when the provenance digest is tampered", async () => {
    const { source, manifestDigest } = await sourceImage(demoKey);
    const dataDirectory = await directory("bocal-m5-data-");
    await fetchThirdPartyImage({
      imageId: "demo",
      from: source,
      dataDirectory,
      trustKeys: trustKeys(),
    });
    const provenancePath = join(dataDirectory, "images", "demo", "provenance.json");
    const provenance = JSON.parse(await readFile(provenancePath, "utf8"));
    provenance.manifest_sha256 = "b".repeat(64);
    await writeFile(provenancePath, JSON.stringify(provenance), { mode: 0o600 });
    await expect(
      verifyThirdPartyImage({ imageId: "demo", dataDirectory, trustKeys: trustKeys() }),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    void manifestDigest;
  });

  it("enforces the digest pin from allowed_images", async () => {
    const { source, manifestDigest } = await sourceImage(demoKey);
    const dataDirectory = await directory("bocal-m5-data-");
    await fetchThirdPartyImage({
      imageId: "demo",
      from: source,
      dataDirectory,
      trustKeys: trustKeys(),
    });
    await expect(
      verifyThirdPartyImage({
        imageId: "demo",
        dataDirectory,
        trustKeys: trustKeys(),
        digestPin: "c".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await expect(
      verifyThirdPartyImage({
        imageId: "demo",
        dataDirectory,
        trustKeys: trustKeys(),
        digestPin: manifestDigest,
      }),
    ).resolves.toBeDefined();
  });

  it("refuses an oversize rootfs", async () => {
    const source = await directory("bocal-m5-big-");
    const rootfs = Buffer.alloc(65 * 1024 * 1024, 1); // over MAX_CONFIGURED_ASSET_BYTES (64 MiB)
    const manifest = {
      id: "demo",
      arch: "aarch64",
      runtime: "unkernel",
      runtime_version: UNKERNEL_RUNTIME_VERSION,
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "bocal.erofs",
        size_bytes: rootfs.length,
        sha256: createHash("sha256").update(rootfs).digest("hex"),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    manifest.signature = signManifest(manifest, demoKey.privateDer);
    await writeFile(join(source, "manifest.json"), JSON.stringify(manifest, null, 1), {
      mode: 0o600,
    });
    await writeFile(join(source, "bocal.erofs"), rootfs, { mode: 0o600 });
    const dataDirectory = await directory("bocal-m5-data-");
    await expect(
      fetchThirdPartyImage({
        imageId: "demo",
        from: source,
        dataDirectory,
        trustKeys: trustKeys(),
      }),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });

  it("parses config entries and image id entries", () => {
    const config = parseOperatorConfig({
      allowed_images: ["bocal-unkernel-aarch64-v1", "demo", `demo@${"a".repeat(64)}`],
      image_trust_keys: [{ name: "demo-key", public_key: demoKey.publicKeyB64 }],
    });
    expect(config.allowed_images).toHaveLength(3);
    expect(config.image_trust_keys[0]?.name).toBe("demo-key");
    expect(() => parseOperatorConfig({ allowed_images: ["Demo"] })).toThrow();
    expect(parseImageIdEntry("demo@abc")).toEqual({ name: "demo", digestPin: "abc" });
    expect(parseImageIdEntry("demo")).toEqual({ name: "demo" });
  });
});

describe("third-party image boot wiring", () => {
  it("advertises a fetched image and routes its boot through the signed loader", async () => {
    const { generateKeyPairSync, createHash, createPrivateKey, sign } = await import("node:crypto");
    const { canonicalJson, UNKERNEL_RUNTIME_VERSION } = await import("@bocal/protocol");
    const keys = generateKeyPairSync("ed25519");
    const publicDer = keys.publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const privateDer = keys.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
    const source = await directory("bocal-m5-boot-src-");
    const dataDirectory = await directory("bocal-m5-boot-data-");
    const rootfs = Buffer.from("fixture rootfs without a real kernel");
    const manifest: Record<string, unknown> = {
      id: "demo",
      arch: "aarch64",
      runtime: "unkernel",
      runtime_version: UNKERNEL_RUNTIME_VERSION,
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "bocal.erofs",
        size_bytes: rootfs.length,
        sha256: createHash("sha256").update(rootfs).digest("hex"),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    const without = { ...manifest };
    delete without.signature;
    manifest.signature = sign(
      null,
      Buffer.from(canonicalJson(without), "utf8"),
      createPrivateKey({ key: privateDer, format: "der", type: "pkcs8" }),
    ).toString("base64");
    const fs = await import("node:fs/promises");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(join(source, "manifest.json"), JSON.stringify(manifest, null, 1), {
      mode: 0o600,
    });
    await fs.writeFile(join(source, "bocal.erofs"), rootfs, { mode: 0o600 });

    const config = parseOperatorConfig({
      allowed_images: ["demo", "bocal-unkernel-aarch64-v1"],
      image_trust_keys: [{ name: "demo-key", public_key: publicDer.toString("base64") }],
      default_runtime: "unkernel",
      max_sandboxes: 2,
      memory_mib_max: 256,
      ttl_ms_max: 3_600_000,
    });
    await fetchThirdPartyImage({
      imageId: "demo",
      from: source,
      dataDirectory,
      trustKeys: [{ name: "demo-key", publicKeyDer: publicDer }],
    });

    const { createOperatorServices } = await import("../src/server.js");
    const services = await createOperatorServices({
      config,
      dataDirectory,
      logLevel: "silent",
      bootTimeoutMsForTests: 2_000,
    });
    try {
      // the fetched image is advertised by the real adapter
      const caps = services.capabilities();
      const images = caps.runtimes.flatMap((runtime) => runtime.images);
      expect(images).toContain("demo");

      // booting it routes through the signed loader: the fixture rootfs has no
      // real kernel, so the sandbox must fail with a runtime error — never
      // UNSUPPORTED_CAPABILITY (which would mean the profile was ignored).
      const created = await services.sandboxes.create(services.ownerId, { image: "demo" } as never);
      const sandboxId = created.sandbox_id;
      const deadline = Date.now() + 15_000;
      let state = "creating";
      let lastError: { code?: string } | undefined;
      while (Date.now() < deadline) {
        const status = await services.sandboxes.status(services.ownerId, sandboxId);
        state = status.sandbox.state;
        lastError = status.last_error ?? undefined;
        if (state === "failed" || state === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(["failed", "destroyed"]).toContain(state);
      expect(["RUNTIME_UNAVAILABLE", "RUNTIME_LOST"]).toContain(lastError?.code);
    } finally {
      await services.shutdown();
    }
  }, 30_000);
});

describe("third-party image path safety", () => {
  it("refuses an asset filename that escapes the image directory", async () => {
    const { generateKeyPairSync, createHash, createPrivateKey, sign } = await import("node:crypto");
    const { canonicalJson, UNKERNEL_RUNTIME_VERSION } = await import("@bocal/protocol");
    const keys = generateKeyPairSync("ed25519");
    const privateDer = keys.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
    const publicDer = keys.publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const source = await directory("bocal-m5-trav-src-");
    const dataDirectory = await directory("bocal-m5-trav-data-");
    const rootfs = Buffer.from("evil bytes");
    const manifest: Record<string, unknown> = {
      id: "demo",
      arch: "aarch64",
      runtime: "unkernel",
      runtime_version: UNKERNEL_RUNTIME_VERSION,
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "../escape.erofs",
        size_bytes: rootfs.length,
        sha256: createHash("sha256").update(rootfs).digest("hex"),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    const without = { ...manifest };
    delete without.signature;
    manifest.signature = sign(
      null,
      Buffer.from(canonicalJson(without), "utf8"),
      createPrivateKey({ key: privateDer, format: "der", type: "pkcs8" }),
    ).toString("base64");
    const fs = await import("node:fs/promises");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(join(source, "manifest.json"), JSON.stringify(manifest, null, 1), {
      mode: 0o600,
    });
    await fs.writeFile(join(source, "escape.erofs"), rootfs, { mode: 0o600 });

    await expect(
      fetchThirdPartyImage({
        imageId: "demo",
        from: source,
        dataDirectory,
        trustKeys: [{ name: "demo-key", publicKeyDer: publicDer }],
      }),
    ).rejects.toMatchObject({ code: "PATH_DENIED" });
    await expect(fs.stat(join(dataDirectory, "escape.erofs"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
