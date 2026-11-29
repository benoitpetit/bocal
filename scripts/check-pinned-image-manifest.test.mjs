import assert from "node:assert/strict";
import test from "node:test";
import { checkPinnedImageManifest } from "./check-pinned-image-manifest.mjs";

test("the CLI trust root exactly matches the pinned Unkernel AArch64 image manifest", async () => {
  const result = await checkPinnedImageManifest();
  assert.equal(result.id, "bocal-unkernel-aarch64-v1");
  assert.equal(result.arch, "aarch64");
  assert.equal(result.runtime, "unkernel");
  assert.equal(result.matchesRepositoryManifest, true);
  assert.equal(result.runtimeTrustRootMatches, true);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
});
