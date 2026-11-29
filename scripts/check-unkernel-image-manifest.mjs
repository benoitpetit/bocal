import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UnkernelImageManifestSchema } from "../packages/protocol/dist/index.js";
import {
  computeUnkernelImageDigest,
  UNKERNEL_IMAGE_ID,
  UNKERNEL_SOURCE_COMMIT,
} from "./unkernel-image-identity.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const UNKERNEL_MANIFEST_PATH = resolve(repoRoot, "images/unkernel-aarch64-v1/manifest.json");
export const UNKERNEL_IMAGE_PATH = resolve(repoRoot, ".build/unkernel-image/distro/bocal.erofs");
const expectedRecipe =
  "images/unkernel-aarch64-v1/distro/build.sh; scripts/build-unkernel-image.sh";
const expectedDependencies = [
  {
    name: "unkernel",
    version: "0.2.0-261128-df6d726",
    sha256: "0ebeec77c56961336cf2714de33e24566aaf940d55ea3b19fa4b08f642c16dfd",
    license: "MIT AND GPL-2.0-only",
  },
  {
    name: "Alpine minirootfs",
    version: "3.24.4-aarch64",
    sha256: "4b14c18f7e90a063b61462ea1462a5732c154bf6adad594974fe6487cd98a8de",
    license: "Mixed; see docs/licenses/unkernel/THIRD-PARTY.md",
  },
  {
    name: "Alpine APK bash",
    version: "5.3.9-r1-aarch64",
    sha256: "95f4f976bdf2f4ca18ff41c32916eb6d7b12a0dae12504d55d04427460d6542f",
    license: "GPL-3.0-or-later",
  },
  {
    name: "Alpine APK readline",
    version: "8.3.3-r1-aarch64",
    sha256: "9f0ae0923c02b0d6aba62e9173542b65396ba3f0efefcbf087ea32f1120e7b34",
    license: "GPL-3.0-or-later",
  },
  {
    name: "Alpine APK libncursesw",
    version: "6.6_p20260516-r0-aarch64",
    sha256: "51a7aa4b3ec40b144d0801c0544e0a9f62e2a41d04b6067bb5e95786040741c6",
    license: "X11",
  },
  {
    name: "Alpine APK ncurses-terminfo-base",
    version: "6.6_p20260516-r0-aarch64",
    sha256: "e0c546b9461bdce206a90bc720cb69aa4628b5a5b8d908c3e5084e00f28f6a9d",
    license: "X11",
  },
  {
    name: "Zig",
    version: "0.16.0-x86_64-linux",
    sha256: "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
    license: "MIT",
  },
  {
    name: "erofs-utils",
    version: "1.9.4",
    sha256: "7d135aa2550326a5acf20f53c518aea5a8900015ce50700044e40f818c31dd80",
    license: "GPL-2.0-or-later",
  },
  {
    name: "lz4",
    version: "1.10.0",
    sha256: "537512904744b35e232912055ccf8ec66d768639ff3abe5788d90d792ec5f48b",
    license: "BSD-2-Clause",
  },
  {
    name: "zstd",
    version: "1.5.7",
    sha256: "eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3",
    license: "BSD-3-Clause OR GPL-2.0-or-later",
  },
  {
    name: "Go",
    version: "1.27.4-linux-amd64",
    sha256: "7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840",
    license: "BSD-3-Clause",
  },
  {
    name: "github.com/mdlayher/vsock",
    version: "v1.4.0",
    sha256: "2c89d044052e63b6ace069117ee884f2a6523cc3321d3a7f8144e2d3df0b28b7",
    license: "MIT",
  },
  {
    name: "github.com/mdlayher/socket",
    version: "v0.8.0",
    sha256: "6e13014a2a6704f8b216b55071ce565415b90d44234b4b2c63be3ed057242efb",
    license: "MIT",
  },
  {
    name: "golang.org/x/sys",
    version: "v0.49.0",
    sha256: "e73a06591ca0d7016ce3ccb45c36a8ed7128468aecc1a357f94d815c760c6b31",
    license: "BSD-3-Clause",
  },
  {
    name: "golang.org/x/net",
    version: "v0.62.0",
    sha256: "50e869800f4921e910eb6550369f937c7187d130a7f7f78a26ef9b589a7071a6",
    license: "BSD-3-Clause",
  },
  {
    name: "golang.org/x/sync",
    version: "v0.24.0",
    sha256: "ca3fcf3ea8259e75891f7947e1a816a5b89402c542d45d8bbbd9e061b0c58019",
    license: "BSD-3-Clause",
  },
];
const maximumRootfsBytes = 64 * 1024 * 1024;

async function readManifest(manifestPath) {
  let raw;
  let handle;
  try {
    handle = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    raw = JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    throw new Error(`Unable to read trusted Unkernel manifest: ${error.message}`, { cause: error });
  } finally {
    await handle?.close().catch(() => undefined);
  }
  const parsed = UnkernelImageManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid Unkernel image manifest: ${parsed.error.message}`);
  }
  return parsed.data;
}

export async function checkUnkernelImageManifest(options = {}) {
  const manifestPath = resolve(options.manifestPath ?? UNKERNEL_MANIFEST_PATH);
  const imagePath = resolve(options.imagePath ?? UNKERNEL_IMAGE_PATH);
  const manifest = await readManifest(manifestPath);

  if (
    manifest.id !== UNKERNEL_IMAGE_ID ||
    manifest.source_commits.length !== 1 ||
    manifest.source_commits[0] !== UNKERNEL_SOURCE_COMMIT ||
    manifest.rootfs.file !== "bocal.erofs" ||
    manifest.rootfs.source !==
      "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/alpine-minirootfs-3.24.4-aarch64.tar.gz" ||
    manifest.recipe !== expectedRecipe
  ) {
    throw new Error("Unkernel image manifest does not match the pinned Bocal image identity.");
  }
  if (JSON.stringify(manifest.dependencies) !== JSON.stringify(expectedDependencies)) {
    throw new Error("Unkernel image dependencies do not match the pinned build inputs.");
  }
  const expectedDigest = await computeUnkernelImageDigest({ repoRoot: options.repoRoot });
  if (manifest.image_digest !== expectedDigest) {
    throw new Error("Unkernel image build identity does not match its pinned recipe inputs.");
  }

  let handle;
  try {
    if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_NONBLOCK !== "number") {
      throw new Error("This host cannot safely open the Unkernel image without following links.");
    }
    handle = await open(
      imagePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maximumRootfsBytes) {
      throw new Error("Trusted Unkernel rootfs is not one bounded regular file.");
    }
    if (stat.size !== manifest.rootfs.size_bytes) {
      throw new Error("Unkernel rootfs size mismatch with the trusted manifest.");
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength !== stat.size) {
      throw new Error("Unkernel rootfs changed while it was being checked.");
    }
    const rootfsSha256 = createHash("sha256").update(bytes).digest("hex");
    if (rootfsSha256 !== manifest.rootfs.sha256) {
      throw new Error("Unkernel rootfs SHA-256 mismatch with the trusted manifest.");
    }
    return {
      image_id: manifest.id,
      image_digest: manifest.image_digest,
      rootfs_bytes: stat.size,
      rootfs_sha256: rootfsSha256,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Trusted Unkernel")) throw error;
    if (error instanceof Error && error.message.startsWith("Unkernel rootfs")) throw error;
    if (error instanceof Error && error.message.startsWith("This host")) throw error;
    throw new Error(
      `Unable to verify trusted Unkernel rootfs as a regular file: ${error.message}`,
      {
        cause: error,
      },
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await checkUnkernelImageManifest())}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
