import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  configFingerprint,
  defaultDataDirectory,
  defaultOperatorConfig,
  ensurePrivateDirectory,
  ensureWorkerTempDirectory,
  loadOperatorConfig,
  parseOperatorConfig,
  resolveDataDirectory,
} from "../src/config.js";

const scratchDirectories: string[] = [];

async function scratch() {
  const directory = await mkdtemp(join(tmpdir(), "bocal-cli-config-"));
  scratchDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    scratchDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const operatorConfig = {
  default_runtime: "unkernel",
  allowed_images: ["bocal-unkernel-aarch64-v1"],
  network: "none",
  max_sandboxes: 1,
  memory_mib_max: 256,
  ttl_ms_max: 3_600_000,
  max_exec_ms: 60_000,
  max_output_bytes: 262_144,
  max_file_bytes: 4_194_304,
  allow_snapshots: false,
  allowed_origins: [],
  image_sources: {},
};

describe("worker scratch directory", () => {
  it("creates a private directory under the data directory", async () => {
    const dataDirectory = await scratch();
    const directory = await ensureWorkerTempDirectory(dataDirectory);
    expect(directory).toBe(join(dataDirectory, "tmp"));
    const info = await import("node:fs/promises").then((fs) => fs.lstat(directory));
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o777).toBe(0o700);
  });
});

describe("operator configuration", () => {
  it("keeps the checked-in example within the current fail-closed config schema", async () => {
    const example = JSON.parse(
      await readFile(new URL("../../../examples/bocal.config.json", import.meta.url), "utf8"),
    );
    const config = parseOperatorConfig(example);

    expect(config).toMatchObject({
      default_runtime: "unkernel",
      allowed_images: ["bocal-unkernel-aarch64-v1"],
      network: "none",
      allow_snapshots: false,
      allowed_origins: ["https://images.example.invalid"],
      image_sources: {
        "bocal-unkernel-aarch64-v1":
          "https://images.example.invalid/bocal/bocal-unkernel-aarch64-v1/",
      },
    });
  });

  it("accepts and defaults the operator host isolation mode", () => {
    expect(defaultOperatorConfig().host_isolation).toBe("best-effort");
    expect(parseOperatorConfig({ ...operatorConfig, host_isolation: "required" })).toMatchObject({
      host_isolation: "required",
    });
    expect(parseOperatorConfig({ ...operatorConfig, host_isolation: "disabled" })).toMatchObject({
      host_isolation: "disabled",
    });
    expect(() => parseOperatorConfig({ ...operatorConfig, host_isolation: "strict" })).toThrow();
  });

  it("defaults to the bounded Unkernel profile and rejects v86 or unknown fields", () => {
    expect(parseOperatorConfig(operatorConfig)).toMatchObject({
      default_runtime: "unkernel",
      allowed_images: ["bocal-unkernel-aarch64-v1"],
      network: "none",
      max_sandboxes: 1,
    });
    expect(defaultOperatorConfig()).toMatchObject({
      default_runtime: "unkernel",
      allowed_images: ["bocal-unkernel-aarch64-v1"],
      allowed_origins: ["https://github.com"],
      image_sources: {
        "bocal-unkernel-aarch64-v1":
          "https://github.com/benoitpetit/bocal/releases/download/bocal-unkernel-aarch64-v1/",
      },
    });
    expect(() =>
      parseOperatorConfig({
        ...operatorConfig,
        default_runtime: "v86",
        allowed_images: ["buildroot-i686-v1"],
      }),
    ).toThrow();
    expect(() => parseOperatorConfig({ ...operatorConfig, api_key: "secret" })).toThrow();
    expect(() => parseOperatorConfig({ ...operatorConfig, network: "bad" })).toThrow();
  });

  it("requires allowlist mode before setting a network allowlist", () => {
    expect(defaultOperatorConfig().network).toBe("none");
    expect(
      parseOperatorConfig({
        ...operatorConfig,
        network: "allowlist",
        network_allowlist: ["https://example.com"],
      }).network_allowlist,
    ).toEqual(["https://example.com"]);
    expect(() =>
      parseOperatorConfig({ ...operatorConfig, network_allowlist: ["https://example.com"] }),
    ).toThrow();
  });

  it("keeps agent terminal access disabled by default", () => {
    expect(defaultOperatorConfig().allow_agent_terminal).toBe(false);
    expect(
      parseOperatorConfig({ ...operatorConfig, allow_agent_terminal: true }).allow_agent_terminal,
    ).toBe(true);
  });

  it("keeps snapshots disabled by default and rejects the removed browser worker setting", () => {
    expect(defaultOperatorConfig().allow_snapshots).toBe(false);
    expect(defaultOperatorConfig()).not.toHaveProperty("allow_browser_workers");
    expect(
      parseOperatorConfig({
        ...operatorConfig,
        allow_snapshots: true,
      }),
    ).toMatchObject({ allow_snapshots: true });
    expect(() =>
      parseOperatorConfig({ ...operatorConfig, allow_browser_workers: false }),
    ).toThrow();
    expect(() =>
      parseOperatorConfig({ ...operatorConfig, allow_browser_workers: true }),
    ).toThrow();
    expect(() => parseOperatorConfig({ ...operatorConfig, allow_snapshots: "yes" })).toThrow();
  });

  it("keeps privileged access modes disabled by default", () => {
    const config = defaultOperatorConfig();
    expect(config).toMatchObject({
      allow_packages: false,
      package_sources: [],
      package_pins: [],
      allow_guest_root: false,
      allow_tunnel: false,
      tunnel_allowlist: [],
      tunnel_max_requests: 60,
    });
    expect(config.allowed_capabilities).not.toContain("package.install");
    expect(config.allowed_capabilities).not.toContain("shell.root");
    expect(config.allowed_capabilities).not.toContain("network.tunnel");
  });

  it("requires an explicit allowlist for each enabled privileged mode", () => {
    expect(() => parseOperatorConfig({ ...operatorConfig, allow_tunnel: true })).toThrow(
      /tunnel_allowlist/,
    );
    expect(() => parseOperatorConfig({ ...operatorConfig, allow_packages: true })).toThrow(
      /package_sources/,
    );
    expect(
      parseOperatorConfig({
        ...operatorConfig,
        allow_tunnel: true,
        tunnel_allowlist: ["https://example.com"],
        tunnel_max_requests: 10,
      }),
    ).toMatchObject({ allow_tunnel: true, tunnel_max_requests: 10 });
    expect(
      parseOperatorConfig({
        ...operatorConfig,
        allow_packages: true,
        package_sources: ["https://packages.example.invalid/alpine/v3.24/main/aarch64/"],
        package_pins: [
          {
            name: "htop",
            version: "3.5.3-r0",
            sha256: "e439d40c8fc0bcbe5ccefc7f031e775979596c1a092200faa23136c1cb4c7116",
          },
        ],
      }),
    ).toMatchObject({ allow_packages: true });
    expect(() =>
      parseOperatorConfig({ ...operatorConfig, tunnel_allowlist: ["https://example.com"] }),
    ).toThrow();
    expect(() =>
      parseOperatorConfig({
        ...operatorConfig,
        package_sources: ["https://example.invalid/pkgs/"],
      }),
    ).toThrow();
  });

  it("refuses a privileged capability in the allowlist without its flag", () => {
    expect(() =>
      parseOperatorConfig({
        ...operatorConfig,
        allowed_capabilities: ["shell.exec", "shell.root"],
      }),
    ).toThrow(/allow_guest_root/);
    expect(
      parseOperatorConfig({
        ...operatorConfig,
        allow_guest_root: true,
        allowed_capabilities: ["shell.exec", "shell.root"],
      }).allowed_capabilities,
    ).toContain("shell.root");
  });

  it("fingerprints the effective operator config", async () => {
    const first = await configFingerprint();
    expect(await configFingerprint()).toBe(first);

    const directory = await scratch();
    const path = join(directory, "operator.json");
    await writeFile(path, JSON.stringify({ ...operatorConfig, network: "none" }), { mode: 0o600 });
    const withFile = await configFingerprint(path);
    expect(withFile).toMatch(/^[a-f0-9]{64}$/);
    await writeFile(path, JSON.stringify({ ...operatorConfig, max_sandboxes: 2 }), { mode: 0o600 });
    expect(await configFingerprint(path)).not.toBe(withFile);
  });

  it("accepts a bounded concurrent job limit", () => {
    expect(defaultOperatorConfig().max_concurrent_jobs).toBe(1);
    expect(
      parseOperatorConfig({ ...operatorConfig, max_concurrent_jobs: 2 }).max_concurrent_jobs,
    ).toBe(2);
    expect(() => parseOperatorConfig({ ...operatorConfig, max_concurrent_jobs: 3 })).toThrow();
  });

  it("uses per-platform private data directory defaults", () => {
    expect(defaultDataDirectory({ platform: "linux", homeDirectory: "/home/ben", env: {} })).toBe(
      "/home/ben/.local/share/bocal",
    );
    expect(
      defaultDataDirectory({
        platform: "linux",
        homeDirectory: "/home/ben",
        env: { XDG_DATA_HOME: "/srv/private-data" },
      }),
    ).toBe("/srv/private-data/bocal");
    expect(defaultDataDirectory({ platform: "darwin", homeDirectory: "/Users/ben", env: {} })).toBe(
      "/Users/ben/Library/Application Support/Bocal",
    );
    expect(
      defaultDataDirectory({
        platform: "win32",
        homeDirectory: "C:\\Users\\ben",
        env: { LOCALAPPDATA: "C:\\Users\\ben\\AppData\\Local" },
      }),
    ).toBe("C:\\Users\\ben\\AppData\\Local\\Bocal");
  });

  it("loads bounded JSON without following a config symlink", async () => {
    const directory = await scratch();
    const target = join(directory, "operator.json");
    const link = join(directory, "config-link.json");
    await writeFile(target, JSON.stringify(operatorConfig), { mode: 0o600 });
    await symlink(target, link);

    await expect(loadOperatorConfig(target)).resolves.toMatchObject({
      default_runtime: "unkernel",
    });
    await expect(loadOperatorConfig(link)).rejects.toThrow();
  });

  it("rejects a config larger than the bounded read size", async () => {
    const directory = await scratch();
    const path = join(directory, "large.json");
    await writeFile(path, `${JSON.stringify(operatorConfig)}${" ".repeat(65 * 1024)}`, {
      mode: 0o600,
    });
    await expect(loadOperatorConfig(path)).rejects.toThrow(/bounded|size limit/i);
  });

  it("lets an explicit CLI data directory override the config value", () => {
    expect(
      resolveDataDirectory({
        configuredDataDirectory: "/config/data",
        cliDataDirectory: "/cli/data",
        defaultDirectory: "/default/data",
      }),
    ).toBe("/cli/data");
  });

  it("creates owner-only data directories and refuses a symlink directory", async () => {
    const directory = await scratch();
    const privatePath = join(directory, "private-data");
    await expect(ensurePrivateDirectory(privatePath)).resolves.toBe(privatePath);
    const info = await (await import("node:fs/promises")).stat(privatePath);
    expect(info.mode & 0o777).toBe(0o700);

    const linkPath = join(directory, "directory-link");
    await symlink(privatePath, linkPath);
    await expect(ensurePrivateDirectory(linkPath)).rejects.toThrow();
  });
});

describe("audit configuration", () => {
  it("defaults to enabled lifecycle-only audit at 8 MiB", () => {
    expect(parseOperatorConfig({}).audit).toEqual({
      enabled: true,
      record_commands: false,
      max_bytes: 8_388_608,
    });
  });

  it("parses an explicit audit block", () => {
    const config = parseOperatorConfig({
      audit: { record_commands: true, max_bytes: 33_554_432 },
    });
    expect(config.audit).toEqual({
      enabled: true,
      record_commands: true,
      max_bytes: 33_554_432,
    });
  });

  it("rejects out-of-bounds and mistyped audit keys", () => {
    expect(() => parseOperatorConfig({ audit: { max_bytes: 1 } })).toThrow();
    expect(() => parseOperatorConfig({ audit: { enabled: "yes" } })).toThrow();
    expect(() => parseOperatorConfig({ audit: { sneaky: 1 } })).toThrow();
  });
});

describe("repository configuration", () => {
  it("defaults to a closed, sourceless repository surface", () => {
    const config = parseOperatorConfig({});
    expect(config.allow_repo_apply).toBe(false);
    expect(config.repo_sources).toEqual([]);
    expect(config.repo_max_files).toBe(4000);
    expect(config.repo_max_bytes).toBe(33_554_432);
    expect(config.repo_diff_max_bytes).toBe(262_144);
    expect(config.repo_apply_max_bytes).toBe(8_388_608);
  });

  it("parses explicit repository bounds and sources", () => {
    const config = parseOperatorConfig({
      allow_repo_apply: true,
      allowed_capabilities: ["repo.apply"],
      repo_sources: [{ name: "demo", path: "/home/operator/demo" }],
      repo_max_files: 8000,
      repo_max_bytes: 67_108_864,
      repo_diff_max_bytes: 1_048_576,
      repo_apply_max_bytes: 33_554_432,
    });
    expect(config.repo_sources).toEqual([{ name: "demo", path: "/home/operator/demo" }]);
  });

  it("rejects out-of-bounds or malformed repository config", () => {
    expect(() => parseOperatorConfig({ repo_max_files: 9999 })).toThrow();
    expect(() => parseOperatorConfig({ repo_max_bytes: 1 })).toThrow();
    expect(() =>
      parseOperatorConfig({ repo_sources: [{ name: "Demo", path: "/tmp/x" }] }),
    ).toThrow();
    expect(() =>
      parseOperatorConfig({ repo_sources: [{ name: "demo", path: "relative/path" }] }),
    ).toThrow();
    expect(() => parseOperatorConfig({ allowed_capabilities: ["repo.apply"] })).toThrow();
  });
});

describe("sandbox ceiling configuration", () => {
  it("defaults to two sandboxes and allows eight", () => {
    expect(parseOperatorConfig({}).max_sandboxes).toBe(2);
    expect(parseOperatorConfig({ max_sandboxes: 8 }).max_sandboxes).toBe(8);
    expect(() => parseOperatorConfig({ max_sandboxes: 9 })).toThrow();
  });

  it("parses the warm pool size", () => {
    expect(parseOperatorConfig({}).warm_sandboxes).toBe(0);
    expect(parseOperatorConfig({ warm_sandboxes: 2 }).warm_sandboxes).toBe(2);
    expect(() => parseOperatorConfig({ warm_sandboxes: 3 })).toThrow();
  });
});

describe("port publishing configuration", () => {
  it("defaults closed and bounds the relay", () => {
    const config = parseOperatorConfig({});
    expect(config.allow_ports).toBe(false);
    expect(config.max_published_ports).toBe(1);
    expect(() => parseOperatorConfig({ allowed_capabilities: ["port.publish"] })).toThrow();
    const enabled = parseOperatorConfig({
      allow_ports: true,
      allowed_capabilities: ["port.publish"],
      max_published_ports: 4,
    });
    expect(enabled.max_published_ports).toBe(4);
    expect(() => parseOperatorConfig({ max_published_ports: 5 })).toThrow();
  });
});
