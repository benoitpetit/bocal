import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";

/**
 * Canonical JSON: object keys sorted recursively, exactly the encoding the
 * audit chain uses. The signature covers the fetched manifest bytes as they
 * are — the canonical form is the file itself.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Ed25519 one-shot over SHA-256-less pure Ed25519 (RFC 8032). */
export function ed25519Sign(data: Uint8Array, privateKeyDer: Uint8Array): Uint8Array {
  const key = createPrivateKey({ key: Buffer.from(privateKeyDer), format: "der", type: "pkcs8" });
  return cryptoSign(null, data, key);
}

export function ed25519Verify(
  data: Uint8Array,
  signature: Uint8Array,
  publicKeyDer: Uint8Array,
): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyDer), format: "der", type: "spki" });
    return cryptoVerify(null, data, key, signature);
  } catch {
    return false;
  }
}

import { z } from "zod";
import { canonicalBase64Schema, ThirdPartyImageManifestSchema } from "./common.js";

export interface ImageTrustKeyInput {
  name: string;
  publicKeyDer: Uint8Array;
}

export type SignedManifestVerdict =
  | { ok: true; signer: string }
  | { ok: false; reason: "unsigned" | "unknown-signer" | "bad-signature" };

export function verifySignedImageManifest(
  manifestBytes: Uint8Array,
  trustKeys: ReadonlyArray<ImageTrustKeyInput>,
): SignedManifestVerdict {
  let parsed: { signer: string; signature: string };
  try {
    const raw: unknown = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
    const checked = z
      .object({ signer: z.string(), signature: canonicalBase64Schema(128) })
      .safeParse(raw);
    if (!checked.success) return { ok: false, reason: "unsigned" };
    const full = ThirdPartyImageManifestSchema.safeParse(raw);
    if (!full.success) return { ok: false, reason: "unsigned" };
    parsed = { signer: full.data.signer, signature: full.data.signature };
  } catch {
    return { ok: false, reason: "unsigned" };
  }
  const key = trustKeys.find((entry) => entry.name === parsed.signer);
  if (key === undefined) return { ok: false, reason: "unknown-signer" };
  const manifestWithoutSignature = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
  delete (manifestWithoutSignature as Record<string, unknown>).signature;
  const canonical = Buffer.from(canonicalJson(manifestWithoutSignature), "utf8");
  const signature = Buffer.from(parsed.signature, "base64");
  if (!ed25519Verify(canonical, signature, key.publicKeyDer)) {
    return { ok: false, reason: "bad-signature" };
  }
  return { ok: true, signer: parsed.signer };
}
