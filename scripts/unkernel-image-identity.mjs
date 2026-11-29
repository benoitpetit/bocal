import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const UNKERNEL_SOURCE_COMMIT = "df6d726178d9f37b141a8f3af5f355cc36590f67";
export const UNKERNEL_IMAGE_ID = "bocal-unkernel-aarch64-v1";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const identityFormat = "bocal-unkernel-image-identity-v1";
const fixedInputs = [
  "images/unkernel-aarch64-v1/distro/build.sh",
  "images/unkernel-aarch64-v1/distro/pins.sh",
  "images/unkernel-aarch64-v1/distro/rootfs/sbin/init",
  "images/unkernel-aarch64-v1/distro/rootfs/usr/bin/bocal-guestd.license",
  "scripts/build-unkernel-image.sh",
  "scripts/build-unkernel-image.mjs",
  "scripts/build-guest-arm64.mjs",
  "packages/runtime-unkernel/package.json",
  "guest/agent/go.mod",
  "guest/agent/go.sum",
];

async function collectAgentSources(root, directory, paths = []) {
  for (const item of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = resolve(directory, item.name);
    if (item.isDirectory()) {
      await collectAgentSources(root, path, paths);
    } else if (item.isFile() && item.name.endsWith(".go") && !item.name.endsWith("_test.go")) {
      paths.push(relative(root, path).split(sep).join("/"));
    }
  }
  return paths;
}

export async function computeUnkernelImageDigest(options = {}) {
  const root = resolve(options.repoRoot ?? repoRoot);
  const sourceCommit = options.sourceCommit ?? UNKERNEL_SOURCE_COMMIT;
  if (sourceCommit !== UNKERNEL_SOURCE_COMMIT) {
    throw new Error(`Unexpected Unkernel source commit: ${sourceCommit}`);
  }

  const paths = [
    ...fixedInputs,
    ...(await collectAgentSources(root, resolve(root, "guest/agent"))),
  ].sort();
  const inputs = await Promise.all(
    paths.map(async (path) => {
      const bytes = await readFile(resolve(root, path));
      return {
        path,
        size_bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    }),
  );
  const identity = JSON.stringify({ format: identityFormat, source_commit: sourceCommit, inputs });
  return createHash("sha256").update(identity, "utf8").digest("hex");
}
