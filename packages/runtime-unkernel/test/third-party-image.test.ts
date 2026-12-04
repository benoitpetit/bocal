import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  generateKeyPairSync,
} from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, UNKERNEL_RUNTIME_VERSION } from "@bocal/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadThirdPartyImage } from "../src/assets.js";

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function keyMaterial() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privateDer: privateKey.export({ format: "der", type: "pkcs8" }) as Buffer,
    publicDer: publicKey.export({ format: "der", type: "spki" }) as Buffer,
    publicB64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

async function makeFixture(options: {
  key: ReturnType<typeof keyMaterial>;
  runtimeVersion?: string;
  rootfs?: Buffer;
  signed?: boolean;
}) {
  const directory = await mkdtemp(join(tmpdir(), "bocal-m5-boot-"));
  scratch.push(directory);
  const rootfs = options.rootfs ?? Buffer.from("third party rootfs");
  const manifest: Record<string, unknown> = {
    id: "demo",
    arch: "aarch64",
    runtime: "unkernel",
    runtime_version: options.runtimeVersion ?? UNKERNEL_RUNTIME_VERSION,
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
  if (options.signed !== false) {
    const without = { ...manifest };
    delete without.signature;
    manifest.signature = Buffer.from(
      cryptoSign(
        null,
        Buffer.from(canonicalJson(without), "utf8"),
        createPrivateKey({ key: options.key.privateDer, format: "der", type: "pkcs8" }),
      ),
    ).toString("base64");
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 1), "utf8");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "manifest.json"), manifestBytes, { mode: 0o600 });
  await writeFile(join(directory, "bocal.erofs"), rootfs, { mode: 0o600 });
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  const trustKeysJson = JSON.stringify([{ name: "demo-key", public_key: options.key.publicB64 }]);
  return { directory, manifestSha256, trustKeysJson, rootfs };
}

const key = keyMaterial();

describe("third-party image loader", () => {
  it("loads a signed v1 image and returns the rootfs", async () => {
    const fixture = await makeFixture({ key });
    const image = await loadThirdPartyImage(
      fixture.directory,
      fixture.manifestSha256,
      join(fixture.directory, "manifest.json"),
      fixture.trustKeysJson,
      "demo",
    );
    expect(image.manifest.id).toBe("demo");
    expect(image.manifest.image_digest).toBe("e".repeat(64));
    expect(image.rootfsBytes.toString("utf8")).toBe("third party rootfs");
  });

  it("refuses a self-consistent forged manifest without a valid signature", async () => {
    const fixture = await makeFixture({ key, signed: false });
    await expect(
      loadThirdPartyImage(
        fixture.directory,
        fixture.manifestSha256,
        join(fixture.directory, "manifest.json"),
        fixture.trustKeysJson,
        "demo",
      ),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });

  it("refuses a manifest whose runtime_version differs from the pinned runtime", async () => {
    const fixture = await makeFixture({ key, runtimeVersion: "9.9.9-other" });
    await expect(
      loadThirdPartyImage(
        fixture.directory,
        fixture.manifestSha256,
        join(fixture.directory, "manifest.json"),
        fixture.trustKeysJson,
        "demo",
      ),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });

  it("refuses a tampered rootfs", async () => {
    const fixture = await makeFixture({ key });
    await writeFile(join(fixture.directory, "bocal.erofs"), Buffer.from("tampered"));
    await expect(
      loadThirdPartyImage(
        fixture.directory,
        fixture.manifestSha256,
        join(fixture.directory, "manifest.json"),
        fixture.trustKeysJson,
        "demo",
      ),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });

  it("refuses a manifest digest mismatch", async () => {
    const fixture = await makeFixture({ key });
    await expect(
      loadThirdPartyImage(
        fixture.directory,
        "f".repeat(64),
        join(fixture.directory, "manifest.json"),
        fixture.trustKeysJson,
        "demo",
      ),
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });
});
