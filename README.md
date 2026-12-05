<h1 align="center">
  <img src="assets/bocal-logo.png" alt="Bocal" width="360">
</h1>

<p align="center">
<picture><source media="(prefers-color-scheme: light)" srcset="https://benoitpetit.github.io/tuile/badges/typescript-chip-light.svg"><img src="https://benoitpetit.github.io/tuile/badges/typescript-chip-dark.svg" alt="TypeScript" style="display:inline-block;vertical-align:middle;border:0;height:auto"></picture> <picture><source media="(prefers-color-scheme: light)" srcset="https://benoitpetit.github.io/tuile/badges/go-flat-light.svg"><img src="https://benoitpetit.github.io/tuile/badges/go-flat-dark.svg" alt="Go" style="display:inline-block;vertical-align:middle;border:0;height:auto"></picture> <picture><source media="(prefers-color-scheme: light)" srcset="https://benoitpetit.github.io/tuile/badges/mcp-outline-light.svg"><img src="https://benoitpetit.github.io/tuile/badges/mcp-outline-dark.svg" alt="MCP" style="display:inline-block;vertical-align:middle;border:0;height:auto"></picture> <a href="https://github.com/benoitpetit/bocal?tab=MIT-1-ov-file" style="display:inline-block;text-decoration:none;line-height:0"><picture><source media="(prefers-color-scheme: light)" srcset="https://tuile-svg.devbyben.workers.dev/status?type=license&amp;user=benoitpetit&amp;repo=bocal&amp;theme=light"><img src="https://tuile-svg.devbyben.workers.dev/status?type=license&amp;user=benoitpetit&amp;repo=bocal&amp;theme=dark" alt="License" style="display:inline-block;vertical-align:middle;border:0;height:auto"></picture></a> <a href="https://github.com/benoitpetit/bocal/stargazers" style="display:inline-block;text-decoration:none;line-height:0"><picture><source media="(prefers-color-scheme: light)" srcset="https://tuile-svg.devbyben.workers.dev/status?type=stars&amp;user=benoitpetit&amp;repo=bocal&amp;theme=light"><img src="https://tuile-svg.devbyben.workers.dev/status?type=stars&amp;user=benoitpetit&amp;repo=bocal&amp;theme=dark" alt="Stars" style="display:inline-block;vertical-align:middle;border:0;height:auto"></picture></a> <a href="https://github.com/benoitpetit/bocal/issues" style="display:inline-block;text-decoration:none;line-height:0"><picture><source media="(prefers-color-scheme: light)" srcset="https://tuile-svg.devbyben.workers.dev/status?type=issues&amp;user=benoitpetit&amp;repo=bocal&amp;theme=light"><img src="https://tuile-svg.devbyben.workers.dev/status?type=issues&amp;user=benoitpetit&amp;repo=bocal&amp;theme=dark" alt="Issues" style="display:inline-block;vertical-align:middle;border:0;height:auto"></picture></a>
</p>

Bocal gives MCP clients disposable Linux workspaces on your own machine, with
the `bocal` CLI or an MCP client over stdio. No Docker, KVM, cloud account or
API key.

The guest is Alpine Linux AArch64 on Unkernel. Linux x86_64 is the verified
reference host; macOS arm64 is supported with degraded host isolation, as
verified by CI.

## Install

```sh
npm install --global bocal
bocal image fetch bocal-unkernel-aarch64-v1
bocal doctor
```

The image is fetched explicitly from the
[guest image release](https://github.com/benoitpetit/bocal/releases/tag/bocal-unkernel-aarch64-v1).
From a checkout, use `pnpm setup:local` instead.

## First sandbox

```sh
bocal daemon start
bocal sandbox create
bocal sandbox exec <sandbox-id> 'echo hello' --wait
bocal sandbox destroy <sandbox-id>
```

Poll `bocal sandbox status <sandbox-id>` until it is `ready`. To connect an MCP
client, launch `bocal serve --stdio`.

Bocal is experimental and single-user, not a boundary for hostile workloads.
See the [security policy](SECURITY.md).

## Documentation

- [User guide](docs/README.md) — installation, workflow, configuration.
- [CLI reference](docs/cli.md) — every command and option.
- [Capabilities](docs/capabilities.md) — tools, limits, privileged modes.
- [Security](SECURITY.md) and [changelog](CHANGELOG.md).

Bocal-authored code is MIT; third-party notices are in
[`docs/licenses/`](docs/licenses/).
