import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const protocol = await import("../src/index.js");

const EXPECTED_RESERVED_ENV_NAMES = [
  "PATH",
  "HOME",
  "SHELL",
  "TMPDIR",
  "PWD",
  "OLDPWD",
  "IFS",
  "ENV",
  "BASH_ENV",
  "BASHOPTS",
  "SHELLOPTS",
  "BASH_XTRACEFD",
  "CDPATH",
  "GLOBIGNORE",
  "PROMPT_COMMAND",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "LD_BIND_NOW",
  "LD_ORIGIN_PATH",
  "GCONV_PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONHOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
];

describe("protocol single source of truth", () => {
  it("publishes the agreed versions and release status", () => {
    expect(protocol.SPEC_VERSION).toBe("0.2.0");
    expect(protocol.PRODUCT_VERSION).toBe("0.2.2");
    expect(protocol.UNKERNEL_RUNTIME_VERSION).toBe("0.2.0-261128-df6d726");
    expect(protocol.KERNEL_DEPENDENCY_PIN).toBe("0.2.0-261128-df6d726");
    expect(protocol.BOCAL_IMAGE_ID).toBe("bocal-unkernel-aarch64-v1");
    expect(protocol.IMAGE_MANIFEST_SHA256).toBe(
      "fff97eb5eb86e7585a4993ee48d0012219b678e9f21b3c73a423d6debdf75034",
    );
    expect(protocol.RELEASE_STATUS).toBe("published");
  });

  it("owns the complete reserved environment list", () => {
    expect([...(protocol.RESERVED_ENV_NAMES as readonly string[])]).toEqual(
      EXPECTED_RESERVED_ENV_NAMES,
    );
  });

  it("stays in sync with the guest agent reserved environment list", () => {
    const source = readFileSync(
      new URL("../../../guest/agent/internal/gsp/messages.go", import.meta.url),
      "utf8",
    );
    const block = source.match(/reservedEnv\s*=\s*map\[string\]struct\{\}\{([\s\S]*?)\n\t\}/)?.[1];
    expect(block).toBeDefined();
    const guestNames = [...(block ?? "").matchAll(/"([A-Z][A-Z0-9_]*)":/g)].map(
      (match) => match[1],
    );
    expect([...guestNames].sort()).toEqual([...protocol.RESERVED_ENV_NAMES].sort());
  });

  it("exposes the declared capability sets", () => {
    expect([...protocol.BOCAL_CAPABILITIES]).toEqual([
      "shell.exec",
      "shell.cancel",
      "fs.read",
      "fs.write",
      "fs.list",
      "network.none",
      "snapshot",
      "terminal",
      "network.allowlist",
    ]);
    expect([...protocol.UNKERNEL_CAPABILITIES]).toEqual([
      "shell.exec",
      "shell.cancel",
      "fs.read",
      "fs.write",
      "fs.list",
      "network.none",
    ]);
    expect([...protocol.BROWSER_WORKER_CAPABILITIES]).toEqual(["shell.exec", "shell.cancel"]);
  });

  it("keeps privileged capabilities out of the default set", () => {
    expect([...protocol.PRIVILEGED_CAPABILITIES]).toEqual([
      "package.install",
      "shell.root",
      "network.tunnel",
      "repo.apply",
      "port.publish",
    ]);
    expect([...protocol.ALL_CAPABILITIES]).toHaveLength(14);
    expect([...protocol.ALL_CAPABILITIES]).toEqual([
      ...protocol.BOCAL_CAPABILITIES,
      ...protocol.PRIVILEGED_CAPABILITIES,
    ]);
    for (const capability of protocol.PRIVILEGED_CAPABILITIES) {
      expect(protocol.BOCAL_CAPABILITIES).not.toContain(capability);
    }
    for (const capability of protocol.PRIVILEGED_CAPABILITIES) {
      expect(protocol.CapabilitySchema.parse(capability)).toBe(capability);
    }
  });

  it("gates privileged capabilities behind their dedicated flag", () => {
    const adapterCapabilities = protocol.ALL_CAPABILITIES;
    const operatorAllowlist = protocol.ALL_CAPABILITIES;
    const baseFlags = {
      allowAgentTerminal: true,
      allowSnapshots: true,
      allowBrowserWorkers: true,
      allowPackages: false,
      allowGuestRoot: false,
      allowTunnel: false,
    };

    const withoutFlags = protocol.resolveCapabilities({
      adapterCapabilities,
      operatorAllowlist,
      flags: baseFlags,
      network: "none",
    });
    expect(
      withoutFlags.filter((capability) =>
        (protocol.PRIVILEGED_CAPABILITIES as readonly string[]).includes(capability),
      ),
    ).toEqual([]);
    expect(withoutFlags).toContain("network.none");

    const withPackages = protocol.resolveCapabilities({
      adapterCapabilities,
      operatorAllowlist,
      flags: { ...baseFlags, allowPackages: true },
      network: "none",
    });
    expect(withPackages).toContain("package.install");
    expect(withPackages).not.toContain("shell.root");
    expect(withPackages).not.toContain("network.tunnel");
    expect(withPackages).not.toContain("repo.apply");
    expect(withPackages).toContain("network.none");

    const withAllFlags = protocol.resolveCapabilities({
      adapterCapabilities,
      operatorAllowlist,
      flags: {
        ...baseFlags,
        allowPackages: true,
        allowGuestRoot: true,
        allowTunnel: true,
        allowRepoApply: true,
        allowPorts: true,
      },
      network: "none",
    });
    expect(withAllFlags).toEqual(
      protocol.ALL_CAPABILITIES.filter((capability) => capability !== "network.allowlist"),
    );
  });

  it("resolves capabilities as adapter intersect operator intersect flags and network", () => {
    expect(
      protocol.resolveCapabilities({
        adapterCapabilities: protocol.BOCAL_CAPABILITIES,
        flags: { allowAgentTerminal: false, allowSnapshots: false },
        network: "none",
      }),
    ).toEqual([...protocol.UNKERNEL_CAPABILITIES]);

    expect(
      protocol.resolveCapabilities({
        adapterCapabilities: protocol.BOCAL_CAPABILITIES,
        operatorAllowlist: ["shell.exec"],
        flags: { allowAgentTerminal: true, allowSnapshots: true },
        network: "allowlist",
      }),
    ).toEqual(["shell.exec"]);

    expect(
      protocol.resolveCapabilities({
        adapterCapabilities: protocol.BOCAL_CAPABILITIES,
        flags: { allowAgentTerminal: true, allowSnapshots: true },
        network: "allowlist",
      }),
    ).toEqual([
      "shell.exec",
      "shell.cancel",
      "fs.read",
      "fs.write",
      "fs.list",
      "snapshot",
      "terminal",
      "network.allowlist",
    ]);
  });
});
