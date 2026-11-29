import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { UnkernelImageManifestSchema } from "@bocal/protocol";

export const IMAGE_ID = "bocal-unkernel-aarch64-v1";
export const PINNED_IMAGE_MANIFEST_SHA256 =
  "15f1970c0e0034945d9b121bd11afed5fa0649de8dedf59570b3aec6a2e2ac3a";

export const PINNED_IMAGE_MANIFEST_PATH = fileURLToPath(
  new URL("../resources/bocal-unkernel-aarch64-v1/manifest.json", import.meta.url),
);
const manifestBytes = readFileSync(PINNED_IMAGE_MANIFEST_PATH);
const manifestDigest = createHash("sha256").update(manifestBytes).digest("hex");
if (manifestDigest !== PINNED_IMAGE_MANIFEST_SHA256) {
  throw new Error("The bundled image trust root failed its pinned SHA-256 check.");
}

const parsedManifest = UnkernelImageManifestSchema.safeParse(
  JSON.parse(manifestBytes.toString("utf8")),
);
if (!parsedManifest.success || parsedManifest.data.id !== IMAGE_ID) {
  throw new Error("The bundled image trust root does not match the allowlisted image.");
}

export const PINNED_IMAGE_MANIFEST = parsedManifest.data;
export const PINNED_IMAGE_MANIFEST_BYTES = manifestBytes;
