# Pinned image re-pin checklist (gated)

Adding non-test Go sources under `guest/agent` changes
`computeUnkernelImageDigest()` (`scripts/unkernel-image-identity.mjs`), so the
pinned-image checks are **expected red** until this checklist is executed.
Do not run it without the product owner's validation: it rebuilds the guest
binaries and the pinned image and changes the trust roots.

## Order

1. Build the arm64 guest binaries with the relay source:
   `pnpm build:guest:arm64` (writes `.build/unkernel-image/bocal-guestd` and `bocal-net`).
2. Rebuild the pinned image: `pnpm build:image:unkernel`. The builder refuses
   to silently overwrite a non-sentinel manifest — the digest assertion is
   the gate.
3. Verify the image: `pnpm test:image:unkernel` and
   `node --test scripts/check-unkernel-image-manifest.test.mjs`.
4. Record the identity in every checked-in trust root, with matching SHA-256:
   - `images/unkernel-aarch64-v1/manifest.json` (image_digest, rootfs sha256/size, guest component)
   - `packages/cli/resources/bocal-unkernel-aarch64-v1/manifest.json` (byte-identical copy)
   - `packages/protocol/src/constants.ts` (`IMAGE_MANIFEST_SHA256`)
   - `images/unkernel-aarch64-v1/alpine-packages.lock.json`, `alpine-source-inputs.lock.json`, `distro/pins.sh` (only if the recipe changed)
   - `docs/licenses/unkernel/THIRD-PARTY.md`, `NOTICE`
5. Regenerate the guest SBOM: `pnpm sbom:record-guest` → `docs/sbom/bocal-guest.cdx.json`, then `pnpm licenses:check-image-source-lock` and `pnpm licenses:check-image-source-inputs`.
6. Run the full automatic and manual test phase (dedicated plan in `docs/superpowers/plans/`); the try-it vendoring must be re-synced from the new image (`BOCAL_ROOT=… pnpm tryit:sync` in `bocal-website/website`).
7. Only then publish/release (`pnpm test:release-readiness` first).

## Currently expected red

- `scripts/check-unkernel-image-manifest.mjs` / its node test: image identity mismatch vs the old pinned manifest.
- Guest boot of a published image does not include the new relay until step 2; `guest/agent` unit tests are green now (test files are excluded from identity).