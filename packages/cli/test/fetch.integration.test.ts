import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { Agent, createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { inspectDoctor } from "../src/doctor.js";
import { fetchImage, verifyImage } from "../src/images.js";

const workspace = new URL("../../../", import.meta.url);
const workspacePath = fileURLToPath(workspace);
const unkernelDistro = resolve(workspacePath, ".build/unkernel-image/distro");
const sourceFiles = new Map([["bocal.erofs", resolve(unkernelDistro, "bocal.erofs")]]);
const actualAssets = new Map();
for (const [name, url] of sourceFiles) {
  try {
    actualAssets.set(name, await readFile(url));
  } catch {
    // The real transfer suite is skipped in clean checkouts without a locally built image.
  }
}
const testCertificate = readFileSync(new URL("./fixtures/local-origin.pem", import.meta.url));
const testPrivateKey = readFileSync(new URL("./fixtures/local-origin-key.pem", import.meta.url));
const cliEntrypoint = fileURLToPath(new URL("packages/cli/dist/index.js", workspace));
const scratchDirectories = [];

afterEach(async () => {
  await Promise.all(
    scratchDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function scratch(prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  scratchDirectories.push(directory);
  return directory;
}

async function startOrigin(handler) {
  const requests = [];
  let origin = "";
  const server = createServer(
    { key: testPrivateKey, cert: testCertificate },
    (request, response) => {
      const pathname = new URL(request.url ?? "/", origin).pathname;
      requests.push(pathname);
      handler({ pathname, origin, requests, request, response });
    },
  );
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("No TLS address."));
      origin = `https://127.0.0.1:${address.port}`;
      resolve(undefined);
    });
  });
  return {
    origin,
    requests,
    agent: new Agent({ ca: testCertificate }),
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve(undefined))),
      ),
  };
}

function actualAssetOrigin() {
  return startOrigin(({ pathname, response }) => {
    const name = pathname.split("/").at(-1) ?? "";
    const bytes = actualAssets.get(name);
    if (!bytes) return response.writeHead(404).end();
    response.writeHead(200, { "content-length": bytes.byteLength });
    response.end(bytes);
  });
}

async function fetchFrom(origin, dataDirectory, allowedOrigins = [origin.origin]) {
  return fetchImage({
    imageId: "bocal-unkernel-aarch64-v1",
    dataDirectory,
    imageSources: {
      "bocal-unkernel-aarch64-v1": `${origin.origin}/files/bocal-unkernel-aarch64-v1/`,
    },
    allowedOrigins,
    requestAgent: origin.agent,
  });
}

async function expectNoInstalledImage(dataDirectory) {
  await expect(
    access(join(dataDirectory, "images", "bocal-unkernel-aarch64-v1")),
  ).rejects.toThrow();
}

function runBocal(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntrypoint, ...args], {
      cwd: workspacePath,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code !== 0) return reject(new Error(`bocal exited with ${code ?? signal}: ${stderr}`));
      resolve({ stdout, stderr });
    });
  });
}

describe("verified image HTTPS transfers", () => {
  it.skipIf(actualAssets.size !== sourceFiles.size)(
    "runs the built CLI fetch, list, verify, and real Linux doctor commands",
    async () => {
      const directory = await scratch("bocal-cli-command-real-");
      const origin = await actualAssetOrigin();
      const configPath = join(directory, "operator.json");
      const config = {
        data_directory: join(directory, "data"),
        allowed_origins: [origin.origin],
        image_sources: {
          "bocal-unkernel-aarch64-v1": `${origin.origin}/files/bocal-unkernel-aarch64-v1/`,
        },
      };
      await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
      const args = ["--config", configPath];
      const env = {
        NODE_EXTRA_CA_CERTS: fileURLToPath(new URL("./fixtures/local-origin.pem", import.meta.url)),
      };
      try {
        const fetched = await runBocal(
          ["image", "fetch", "bocal-unkernel-aarch64-v1", "--json", ...args],
          env,
        );
        expect(JSON.parse(fetched.stdout)).toMatchObject({
          verified: true,
          id: "bocal-unkernel-aarch64-v1",
        });
        expect(fetched.stderr).toBe("");

        const listed = await runBocal(["image", "list", "--json", ...args], env);
        expect(JSON.parse(listed.stdout)).toEqual([
          {
            id: "bocal-unkernel-aarch64-v1",
            arch: "aarch64",
            runtime: "unkernel",
            status: "verified",
          },
        ]);
        const listedHuman = await runBocal(["image", "list", ...args], env);
        expect(listedHuman.stdout).toMatch(/^ID\s+ARCH\s+RUNTIME\s+STATUS/m);
        expect(listedHuman.stdout).toContain("verified");
        const verified = await runBocal(
          ["image", "verify", "bocal-unkernel-aarch64-v1", "--json", ...args],
          env,
        );
        expect(JSON.parse(verified.stdout)).toMatchObject({
          verified: true,
          id: "bocal-unkernel-aarch64-v1",
        });

        const diagnosed = await runBocal(["doctor", "--json", ...args], env);
        const report = JSON.parse(diagnosed.stdout);
        expect(report.ready).toBe(true);
        expect(report.checks.find((check) => check.name === "guest_boot")).toMatchObject({
          status: "ok",
        });
        expect(diagnosed.stderr).toBe("");
        expect(origin.requests).toHaveLength(sourceFiles.size);
      } finally {
        origin.agent.destroy();
        await origin.close();
      }
    },
    120_000,
  );

  it.skipIf(actualAssets.size !== sourceFiles.size)(
    "replaces an invalid cached image instead of blocking the upgrade",
    async () => {
      const directory = await scratch("bocal-cli-fetch-invalid-");
      const cache = join(directory, "images", "bocal-unkernel-aarch64-v1");
      await mkdir(cache, { recursive: true, mode: 0o700 });
      await writeFile(join(cache, "manifest.json"), "not-a-manifest", { mode: 0o600 });
      const origin = await actualAssetOrigin();
      try {
        const result = await fetchFrom(origin, directory);
        expect(result.verified).toBe(true);
      } finally {
        origin.agent.destroy();
        await origin.close();
      }
    },
    120_000,
  );

  it.skipIf(actualAssets.size !== sourceFiles.size)(
    "transfers the actual built image over trusted HTTPS and verifies the private install",
    async () => {
      const directory = await scratch("bocal-cli-fetch-real-");
      const origin = await actualAssetOrigin();
      try {
        const result = await fetchFrom(origin, directory);
        expect(result.id).toBe("bocal-unkernel-aarch64-v1");
        await expect(
          verifyImage({ imageId: "bocal-unkernel-aarch64-v1", dataDirectory: directory }),
        ).resolves.toMatchObject({ verified: true });
        await expect(
          (await import("node:fs/promises")).stat(directory).then((stat) => stat.mode & 0o777),
        ).resolves.toBe(0o700);
        for (const [name, bytes] of actualAssets) {
          await expect(readFile(join(result.directory, name))).resolves.toEqual(bytes);
        }
        expect(origin.requests).toHaveLength(sourceFiles.size);
        const doctor = await inspectDoctor({ dataDirectory: directory });
        expect(doctor.checks.find((check) => check.name === "guest_boot")).toMatchObject({
          status: "ok",
        });
        expect(doctor.ready).toBe(true);
      } finally {
        origin.agent.destroy();
        await origin.close();
      }
    },
    120_000,
  );

  it.skipIf(actualAssets.size !== sourceFiles.size)(
    "refuses an origin outside the operator allowlist",
    async () => {
      const directory = await scratch("bocal-cli-fetch-origin-");
      const origin = await actualAssetOrigin();
      try {
        await expect(fetchFrom(origin, directory, ["https://example.invalid"])).rejects.toThrow(
          /origin/i,
        );
        expect(origin.requests).toEqual([]);
        await expectNoInstalledImage(directory);
      } finally {
        origin.agent.destroy();
        await origin.close();
      }
    },
  );

  it.skipIf(actualAssets.size !== sourceFiles.size)(
    "rejects redirects without following them",
    async () => {
      const directory = await scratch("bocal-cli-fetch-redirect-");
      const origin = await startOrigin(({ origin: base, response }) => {
        response.writeHead(302, { location: `${base}/redirect-target` }).end();
      });
      try {
        await expect(fetchFrom(origin, directory)).rejects.toThrow(/redirect|status/i);
        expect(origin.requests).not.toContain("/redirect-target");
        await expectNoInstalledImage(directory);
      } finally {
        origin.agent.destroy();
        await origin.close();
      }
    },
  );

  it.skipIf(actualAssets.size !== sourceFiles.size)(
    "rejects oversized, mismatched, and interrupted transfers without installing partial files",
    async () => {
      const rootfs = actualAssets.get("bocal.erofs");
      if (!rootfs) throw new Error("The locally built Unkernel rootfs fixture is missing.");
      const cases = [
        {
          prefix: "oversize",
          handler: ({ pathname, response }) => {
            if (!pathname.endsWith("bocal.erofs")) return response.writeHead(404).end();
            const bytes = Buffer.concat([rootfs, Buffer.from([0])]);
            response.writeHead(200, { "content-length": bytes.byteLength }).end(bytes);
          },
        },
        {
          prefix: "digest",
          handler: ({ pathname, response }) => {
            if (!pathname.endsWith("bocal.erofs")) return response.writeHead(404).end();
            const changed = Buffer.from(rootfs);
            changed[0] ^= 0xff;
            response.writeHead(200, { "content-length": changed.byteLength }).end(changed);
          },
        },
        {
          prefix: "interrupted",
          handler: ({ pathname, response }) => {
            if (!pathname.endsWith("bocal.erofs")) return response.writeHead(404).end();
            response.writeHead(200, { "content-length": rootfs.byteLength });
            response.write(rootfs.subarray(0, Math.floor(rootfs.byteLength / 2)));
            setTimeout(() => response.destroy(), 10);
          },
        },
      ];

      for (const item of cases) {
        const directory = await scratch(`bocal-cli-fetch-${item.prefix}-`);
        const origin = await startOrigin(item.handler);
        try {
          await expect(fetchFrom(origin, directory)).rejects.toThrow();
          await expectNoInstalledImage(directory);
          expect(origin.requests).toEqual(["/files/bocal-unkernel-aarch64-v1/bocal.erofs"]);
        } finally {
          origin.agent.destroy();
          await origin.close();
        }
      }
    },
  );

  it.skipIf(actualAssets.size !== sourceFiles.size)(
    "detects symlinked and multiply linked cache assets",
    async () => {
      const directory = await scratch("bocal-cli-fetch-links-");
      const origin = await actualAssetOrigin();
      try {
        const result = await fetchFrom(origin, directory);
        const asset = join(result.directory, "bocal.erofs");
        await rm(asset);
        await symlink(sourceFiles.get("bocal.erofs")?.toString() ?? "", asset);
        await expect(
          verifyImage({ imageId: "bocal-unkernel-aarch64-v1", dataDirectory: directory }),
        ).rejects.toThrow();
        await rm(asset);
        await writeFile(asset, actualAssets.get("bocal.erofs"), { mode: 0o600 });
        await link(asset, join(directory, "hardlink.bin"));
        await expect(
          verifyImage({ imageId: "bocal-unkernel-aarch64-v1", dataDirectory: directory }),
        ).rejects.toThrow();
      } finally {
        origin.agent.destroy();
        await origin.close();
      }
    },
  );
});
