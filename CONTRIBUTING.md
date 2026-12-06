# Contributing to Bocal

Bocal is an experimental local MCP sandbox. Changes should preserve the
security limits in [`SECURITY.md`](SECURITY.md) and keep runtime behavior
consistent with the user-facing instructions in [`README.md`](README.md).

## Development environment

- Linux x86_64 for real guest tests and image builds.
- Node.js 24 or newer.
- pnpm 11.29.0.
- Go 1.27.4 for guest-agent unit tests.

Install dependencies and run the main checks:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm test:guest:unit
```

Real guest checks need Linux process access and a built image. Do not report a
mocked run as real guest evidence. Useful end-to-end checks include:

```sh
pnpm test:guest:unkernel:real
pnpm test:conformance:unkernel
pnpm test:mcp
pnpm test:security
pnpm test:third-party
```

## Changes and review

- Keep changes focused and add regression coverage for behavior changes.
- Do not weaken security assertions to make a test pass.
- Do not add guest network access, host filesystem sharing, inherited secrets,
  host command execution, or release automation without review.
- Preserve immutable GitHub Action pins and read-only token permissions.
- Keep generated images, caches, credentials, and private test data out of Git.

## Release preparation

`pnpm release:prepare` builds and checks the image release assets and prepares
the npm tarball. It does not publish anything. A maintainer publishes npm
locally with `npm publish .build/npm/bocal-0.3.4.tgz` when choosing to deploy;
GitHub Actions must not publish npm packages. Before publishing, also run
`pnpm test:ci-policy` and `pnpm check:package-edges`; CI enforces these gates
on every pull request and on `main`.

Every npm release needs a dated `CHANGELOG.md` section for the version in the
root `package.json`, with at least one categorized release note.
`pnpm release:npm:prepare` runs `pnpm test:release-readiness` before packing
and refuses to prepare a tarball when that entry is missing or empty.

## Dependencies and security reports

Pin dependency versions and source digests. Current package notices are in
[`docs/licenses/npm/THIRD-PARTY.md`](docs/licenses/npm/THIRD-PARTY.md) and
[`docs/licenses/unkernel/THIRD-PARTY.md`](docs/licenses/unkernel/THIRD-PARTY.md).
Do not post sensitive vulnerability details in a public issue. Use private
GitHub vulnerability reporting when it is enabled for the repository.
