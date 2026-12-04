import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  ed25519Sign,
  ed25519Verify,
  ThirdPartyImageManifestSchema,
  verifySignedImageManifest,
} from "../src/index.js";

const UNKERNEL_RUNTIME_VERSION = "0.2.0-261128-df6d726";

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privateDer: privateKey.export({ format: "der", type: "pkcs8" }) as Buffer,
    publicDer: publicKey.export({ format: "der", type: "spki" }) as Buffer,
  };
}

function manifestBytes(signer = "demo-key") {
  const rootfs = Buffer.from("rootfs bytes");
  const manifest = {
    id: "demo",
    arch: "aarch64",
    runtime: "unkernel",
    runtime_version: UNKERNEL_RUNTIME_VERSION,
    guest_protocol: "GSP/0.2",
    rootfs: {
      file: "bocal.erofs",
      size_bytes: rootfs.length,
      sha256: createHash("sha256").update(rootfs).digest("hex"),
      source: "fixture",
      version: "1.0.0",
      license: "MIT",
    },
    limits_hints: { memory_mib: 512 },
    signer,
    signature: "",
  };
  const canonical = canonicalJson({ ...manifest, signature: undefined });
  return {
    manifest,
    bytes: Buffer.from(
      JSON.stringify({
        ...manifest,
        signature: Buffer.from(ed25519Sign(Buffer.from(canonical), keyPair().privateDer)).toString(
          "base64",
        ),
      }),
      "utf8",
    ),
    canonical,
  };
}

describe("signed third-party image manifests", () => {
  it("signs and verifies a v1 manifest", () => {
    const keys = keyPair();
    const manifest = {
      id: "demo",
      arch: "aarch64" as const,
      runtime: "unkernel" as const,
      runtime_version: UNKERNEL_RUNTIME_VERSION,
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "bocal.erofs",
        size_bytes: 12,
        sha256: "a".repeat(64),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    const canonical = canonicalJson(manifest);
    const signature = ed25519Sign(Buffer.from(canonical), keys.privateDer);
    expect(ed25519Verify(Buffer.from(canonical), signature, keys.publicDer)).toBe(true);
  });

  it("detects a flipped manifest byte", () => {
    const keys = keyPair();
    const manifest = {
      id: "demo",
      arch: "aarch64" as const,
      runtime: "unkernel" as const,
      runtime_version: UNKERNEL_RUNTIME_VERSION,
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "bocal.erofs",
        size_bytes: 1,
        sha256: "a".repeat(64),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    const canonical = canonicalJson(manifest);
    const signature = ed25519Sign(Buffer.from(canonical), keys.privateDer);
    const tampered = Buffer.from(canonical.replace('"unkernel"', '"unkernelX"'));
    expect(ed25519Verify(tampered, signature, keys.publicDer)).toBe(false);
  });

  it("reports unknown signer and empty trust keys distinctly", () => {
    const keys = keyPair();
    const manifest = {
      id: "demo",
      arch: "aarch64" as const,
      runtime: "unkernel" as const,
      runtime_version: UNKERNEL_RUNTIME_VERSION,
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "bocal.erofs",
        size_bytes: 1,
        sha256: "a".repeat(64),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    const canonical = canonicalJson(manifest);
    const signature = Buffer.from(ed25519Sign(Buffer.from(canonical), keys.privateDer)).toString(
      "base64",
    );
    const bytes = Buffer.from(JSON.stringify({ ...manifest, signature }), "utf8");

    expect(verifySignedImageManifest(bytes, [])).toEqual({ ok: false, reason: "unknown-signer" });
    expect(
      verifySignedImageManifest(bytes, [{ name: "other-key", publicKeyDer: keys.publicDer }]),
    ).toEqual({ ok: false, reason: "unknown-signer" });
    // wrong signature under the right name
    const forged = Buffer.from(JSON.stringify({ ...manifest, signature: "AAAA" }), "utf8");
    expect(
      verifySignedImageManifest(forged, [{ name: "demo-key", publicKeyDer: keys.publicDer }]),
    ).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("canonicalJson is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ z: { y: 1, x: [3, { w: 2, v: 1 }] } })).toBe(
      canonicalJson({ z: { x: [3, { v: 1, w: 2 }], y: 1 } }),
    );
  });

  it("pins runtime_version and refuses unknown fields", () => {
    const base = {
      id: "demo",
      arch: "aarch64",
      runtime: "unkernel",
      guest_protocol: "GSP/0.2",
      image_digest: "e".repeat(64),
      rootfs: {
        file: "bocal.erofs",
        size_bytes: 1,
        sha256: "a".repeat(64),
        source: "fixture",
        version: "1.0.0",
        license: "MIT",
      },
      signer: "demo-key",
      signature: "",
    };
    expect(() =>
      ThirdPartyImageManifestSchema.parse({ ...base, runtime_version: "9.9.9-other" }),
    ).toThrow();
    expect(() =>
      ThirdPartyImageManifestSchema.parse({
        ...base,
        runtime_version: UNKERNEL_RUNTIME_VERSION,
        sneaky: 1,
      }),
    ).toThrow();
    expect(
      ThirdPartyImageManifestSchema.parse({ ...base, runtime_version: UNKERNEL_RUNTIME_VERSION })
        .id,
    ).toBe("demo");
  });
});
