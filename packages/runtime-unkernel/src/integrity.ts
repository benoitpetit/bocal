import { createHash } from "node:crypto";
import { Sha256Schema } from "@bocal/protocol";

export function sha256Bytes(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function matchesFileIntegrity(
  data: Uint8Array,
  declaredSize: number,
  declaredDigest: string,
): boolean {
  return (
    Number.isSafeInteger(declaredSize) &&
    declaredSize === data.byteLength &&
    Sha256Schema.safeParse(declaredDigest).success &&
    sha256Bytes(data) === declaredDigest
  );
}
