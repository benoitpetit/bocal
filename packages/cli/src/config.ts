import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { BOCAL_CAPABILITIES, CapabilitySchema, Sha256Schema } from "@bocal/protocol";
import { z } from "zod";
import { IMAGE_ID } from "./trusted-manifest.js";

const MAX_CONFIG_BYTES = 64 * 1024;
const OFFICIAL_IMAGE_SOURCE = `https://github.com/benoitpetit/bocal/releases/download/${IMAGE_ID}/`;

function isCanonicalHttpsOrigin(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.origin === value &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

function isHttpsDirectoryUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      url.pathname.endsWith("/")
    );
  } catch {
    return false;
  }
}

const OperatorConfigSchema = z
  .strictObject({
    data_directory: z.string().min(1).max(4096).optional(),
    default_runtime: z.literal("unkernel").default("unkernel"),
    allowed_images: z
      .array(
        z.string().regex(/^(bocal-unkernel-aarch64-v1|[a-z0-9][a-z0-9-]{0,63}(@[a-f0-9]{64})?)$/),
      )
      .min(1)
      .max(8)
      .default([IMAGE_ID]),
    image_trust_keys: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[a-z0-9-]{1,64}$/),
          public_key: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
        }),
      )
      .max(8)
      .default([]),
    network: z.enum(["none", "allowlist"]).default("none"),
    network_allowlist: z
      .array(z.string().max(2048).refine(isCanonicalHttpsOrigin))
      .max(32)
      .default([]),
    host_isolation: z.enum(["best-effort", "required", "disabled"]).default("best-effort"),
    max_sandboxes: z.number().int().min(1).max(8).default(2),
    max_concurrent_jobs: z.number().int().min(1).max(2).default(1),
    memory_mib_max: z.number().int().min(1).max(256).default(256),
    ttl_ms_max: z.number().int().min(1).max(3_600_000).default(900_000),
    max_exec_ms: z.number().int().min(1).max(60_000).default(10_000),
    max_output_bytes: z.number().int().min(1).max(262_144).default(65_536),
    max_file_bytes: z.number().int().min(1).max(4_194_304).default(1_048_576),
    allow_agent_terminal: z.boolean().default(false),
    allow_snapshots: z.boolean().default(false),
    allow_browser_workers: z.boolean().default(false),
    allow_packages: z.boolean().default(false),
    package_sources: z.array(z.string().max(2048).refine(isHttpsDirectoryUrl)).max(32).default([]),
    package_pins: z
      .array(
        z.strictObject({
          name: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/),
          version: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/),
          sha256: Sha256Schema,
        }),
      )
      .max(32)
      .default([]),
    allow_guest_root: z.boolean().default(false),
    warm_sandboxes: z.number().int().min(0).max(2).default(0),
    allow_repo_apply: z.boolean().default(false),
    allow_ports: z.boolean().default(false),
    max_published_ports: z.number().int().min(1).max(4).default(1),
    port_byte_budget: z.number().int().min(1024).max(8_388_608).default(1_048_576),
    port_idle_ms: z.number().int().min(1_000).max(300_000).default(30_000),
    repo_sources: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[a-z0-9-]{1,64}$/),
          path: z
            .string()
            .refine((value) => isAbsolute(value) && Buffer.byteLength(value, "utf8") <= 1024),
        }),
      )
      .max(8)
      .default([]),
    repo_max_files: z.number().int().min(1).max(8192).default(4000),
    repo_max_bytes: z.number().int().min(1_048_576).max(67_108_864).default(33_554_432),
    repo_diff_max_bytes: z.number().int().min(1024).max(1_048_576).default(262_144),
    repo_apply_max_bytes: z.number().int().min(1_048_576).max(33_554_432).default(8_388_608),
    audit: z
      .strictObject({
        enabled: z.boolean().default(true),
        record_commands: z.boolean().default(false),
        max_bytes: z.number().int().min(1_048_576).max(67_108_864).default(8_388_608),
      })
      .default({ enabled: true, record_commands: false, max_bytes: 8_388_608 }),
    allow_tunnel: z.boolean().default(false),
    tunnel_allowlist: z
      .array(z.string().max(2048).refine(isCanonicalHttpsOrigin))
      .max(32)
      .default([]),
    tunnel_max_requests: z.number().int().min(1).max(600).default(60),
    allowed_capabilities: z
      .array(CapabilitySchema)
      .max(16)
      .default([...BOCAL_CAPABILITIES]),
    allowed_origins: z
      .array(z.string().max(512).refine(isCanonicalHttpsOrigin))
      .max(32)
      .default(["https://github.com"]),
    image_sources: z
      .record(z.string().max(128), z.string().max(2048).refine(isHttpsDirectoryUrl))
      .default({ [IMAGE_ID]: OFFICIAL_IMAGE_SOURCE }),
  })
  .superRefine((config, context) => {
    if (config.network === "allowlist" && config.network_allowlist.length === 0) {
      context.addIssue({
        code: "custom",
        message: "network: allowlist requires at least one HTTPS origin.",
        path: ["network_allowlist"],
      });
    }
    if (config.network === "none" && config.network_allowlist.length > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "network_allowlist requires network: allowlist",
        path: ["network_allowlist"],
      });
    }
    if (config.allow_packages && config.package_sources.length === 0) {
      context.addIssue({
        code: "custom",
        message: "allow_packages requires at least one HTTPS package directory URL.",
        path: ["package_sources"],
      });
    }
    if (!config.allow_packages && config.package_sources.length > 0) {
      context.addIssue({
        code: "custom",
        message: "package_sources requires allow_packages: true.",
        path: ["package_sources"],
      });
    }
    if (!config.allow_packages && config.package_pins.length > 0) {
      context.addIssue({
        code: "custom",
        message: "package_pins requires allow_packages: true.",
        path: ["package_pins"],
      });
    }
    if (new Set(config.package_pins.map((pin) => pin.name)).size !== config.package_pins.length) {
      context.addIssue({
        code: "custom",
        message: "Package pins must use unique names.",
        path: ["package_pins"],
      });
    }
    if (config.allow_tunnel && config.tunnel_allowlist.length === 0) {
      context.addIssue({
        code: "custom",
        message: "allow_tunnel requires at least one HTTPS tunnel origin.",
        path: ["tunnel_allowlist"],
      });
    }
    if (!config.allow_tunnel && config.tunnel_allowlist.length > 0) {
      context.addIssue({
        code: "custom",
        message: "tunnel_allowlist requires allow_tunnel: true.",
        path: ["tunnel_allowlist"],
      });
    }
    const privilegedFlagByCapability: Record<string, keyof typeof config> = {
      "package.install": "allow_packages",
      "shell.root": "allow_guest_root",
      "network.tunnel": "allow_tunnel",
      "repo.apply": "allow_repo_apply",
      "port.publish": "allow_ports",
    };
    for (const capability of config.allowed_capabilities) {
      const flag = privilegedFlagByCapability[capability];
      if (flag !== undefined && config[flag] !== true) {
        context.addIssue({
          code: "custom",
          message: `Capability ${capability} requires ${flag}: true.`,
          path: ["allowed_capabilities"],
        });
      }
    }
    if (config.data_directory !== undefined && !isAbsolute(config.data_directory)) {
      context.addIssue({
        code: "custom",
        message: "The configured data directory must be absolute.",
        path: ["data_directory"],
      });
    }
    const allowlist = new Set<string>(config.allowed_images);
    for (const imageId of Object.keys(config.image_sources)) {
      if (!allowlist.has(imageId)) {
        context.addIssue({
          code: "custom",
          message: "Image sources may only name operator-allowlisted images.",
          path: ["image_sources", imageId],
        });
      }
    }
    if (new Set(config.allowed_origins).size !== config.allowed_origins.length) {
      context.addIssue({
        code: "custom",
        message: "Allowed origins must be unique.",
        path: ["allowed_origins"],
      });
    }
  });

export type OperatorConfig = z.infer<typeof OperatorConfigSchema>;

export function defaultOperatorConfig(): OperatorConfig {
  return OperatorConfigSchema.parse({});
}

export function parseOperatorConfig(value: unknown): OperatorConfig {
  return OperatorConfigSchema.parse(value);
}

export interface DataDirectoryDefaults {
  platform: NodeJS.Platform;
  homeDirectory: string;
  env: Record<string, string | undefined>;
}

export function defaultDataDirectory({ platform, homeDirectory, env }: DataDirectoryDefaults) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || win32.join(homeDirectory, "AppData", "Local");
    return win32.join(base, "Bocal");
  }
  if (platform === "darwin")
    return resolve(homeDirectory, "Library", "Application Support", "Bocal");
  if (platform === "linux") {
    const xdg = env.XDG_DATA_HOME;
    const base = xdg && isAbsolute(xdg) ? xdg : resolve(homeDirectory, ".local", "share");
    return resolve(base, "bocal");
  }
  throw new Error("Bocal data directories are not configured for this operating system.");
}

export function resolveDataDirectory(options: {
  configuredDataDirectory?: string;
  cliDataDirectory?: string;
  defaultDirectory: string;
}) {
  const selected =
    options.cliDataDirectory ?? options.configuredDataDirectory ?? options.defaultDirectory;
  if (!isAbsolute(selected)) throw new Error("The Bocal data directory must be an absolute path.");
  return resolve(selected);
}

export async function loadOperatorConfig(path?: string): Promise<OperatorConfig> {
  if (path === undefined) return defaultOperatorConfig();
  if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_NONBLOCK !== "number") {
    throw new Error("This host cannot safely open the operator config without following links.");
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > MAX_CONFIG_BYTES) {
      throw new Error("Operator config must be one bounded regular file.");
    }
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (bytesRead > MAX_CONFIG_BYTES) throw new Error("Operator config exceeds the size limit.");
    const text = bytes.subarray(0, bytesRead).toString("utf8");
    return parseOperatorConfig(JSON.parse(text));
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Stable digest of the effective operator configuration. Hashing the parsed
 * config (rather than raw bytes) keeps defaults deterministic and avoids
 * re-reading a symlinked config file outside the guarded loader.
 */
export async function configFingerprint(configPath?: string): Promise<string> {
  const selected = configPath ?? process.env.BOCAL_CONFIG_PATH;
  const config = await loadOperatorConfig(selected);
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

export async function ensurePrivateDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error("Private data directories must be absolute paths.");
  if (
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_DIRECTORY !== "number" ||
    typeof constants.O_NONBLOCK !== "number"
  ) {
    throw new Error(
      "This host cannot safely open private Bocal directories without following links.",
    );
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat();
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!info.isDirectory() || (currentUid !== undefined && info.uid !== currentUid)) {
      throw new Error(
        "The private Bocal data directory must be an owner-controlled real directory.",
      );
    }
    await handle.chmod(0o700);
    const verified = await handle.stat();
    if ((verified.mode & 0o777) !== 0o700) {
      throw new Error("The private Bocal data directory could not be restricted to mode 0700.");
    }
  } finally {
    await handle.close();
  }
  return resolve(path);
}

/**
 * Ensures the worker has a private scratch directory inside the Bocal data
 * directory. The worker process receives a minimal environment, so TMPDIR is
 * only usable when the CLI sets it explicitly.
 */
export async function ensureWorkerTempDirectory(dataDirectory: string): Promise<string> {
  const directory = join(resolve(dataDirectory), "tmp");
  await ensurePrivateDirectory(directory);
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("The Bocal worker temp directory must be a real private directory.");
  }
  return directory;
}

export function platformDefaultDataDirectory() {
  return defaultDataDirectory({
    platform: process.platform,
    homeDirectory: homedir(),
    env: process.env,
  });
}
