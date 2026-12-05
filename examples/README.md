# Bocal examples

These examples assume Bocal is installed, the official guest image is fetched,
and `bocal doctor` reports that the installation is ready:

```sh
npm install --global bocal
bocal image fetch bocal-unkernel-aarch64-v1
bocal doctor
```

## CLI discovery

Help is available at each command level. These commands do not start the
daemon:

```sh
bocal --help
bocal sandbox --help
bocal sandbox exec --help
bocal sandbox repo --help
bocal audit list --help
```

## Create, run, and destroy a sandbox

`sandbox create` returns an ID while the guest boots. Wait for `ready` before
running commands. Replace `<sandbox-id>` with the UUID from the create output:

```sh
bocal sandbox create
bocal sandbox status <sandbox-id>
bocal sandbox exec <sandbox-id> 'printf "hello from Bocal\n"' --wait
bocal sandbox destroy <sandbox-id>
```

Use `bocal sandbox job <sandbox-id> status <job-id>` to inspect a command
started without `--wait`. `bocal sandbox shell <sandbox-id>` opens a PTY; exit
the shell to return to the host terminal.

## Operator configuration

`bocal.config.json` is a template, not a ready-to-use configuration. Replace
its example image origin and paths with values controlled by the operator
before passing it to the CLI:

```sh
bocal --config /absolute/path/to/bocal.config.json doctor
bocal --config /absolute/path/to/bocal.config.json image fetch bocal-unkernel-aarch64-v1
```

Privileged options such as package installation, guest root, network tunnels,
repository apply, and port publishing remain disabled unless the operator
explicitly enables the matching policy and capability. Never copy secrets into
example files.

## MCP client

Configure a local client to start the stdio transport:

```json
{
  "mcpServers": {
    "bocal": {
      "command": "bocal",
      "args": ["serve", "--stdio"]
    }
  }
}
```

The MCP tool schemas define the accepted inputs and outputs. Tool descriptions
summarize the operation and important policy gates; see
[`../docs/capabilities.md`](../docs/capabilities.md) for the full reference.
