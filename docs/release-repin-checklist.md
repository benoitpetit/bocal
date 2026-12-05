# Pinned image re-pin checklist (gated)

Use this gated checklist only when a release changes included guest-agent
sources or image recipe inputs. Adding non-test Go sources under `guest/agent`
changes `computeUnkernelImageDigest()` (`scripts/unkernel-image-identity.mjs`),
so the pinned-image checks will fail until the image and trust roots are
updated. Host-only TypeScript changes do not require a re-pin.

Do not rebuild or update trust roots without the product owner's validation.

## Order

1. Build the arm64 guest binaries:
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
6. Run the automated and manual tests that cover the changed guest sources.
7. Only then publish/release (`pnpm test:release-readiness` first).

## When no re-pin is needed

If included guest sources and image recipe inputs have not changed, keep the
current image and trust roots. Verify their consistency with
`node scripts/check-pinned-image-manifest.mjs` and
`pnpm test:release-readiness`. The `pnpm release:prepare` workflow still runs
its configured image build and release checks.
