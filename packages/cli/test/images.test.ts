import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fetchImage,
  isTrustedGithubAssetRedirect,
  listImages,
  validateAssetFilename,
  verifyImage,
} from "../src/images.js";

const scratchDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    scratchDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("image commands", () => {
  it("lists only the pinned image and reports a missing local cache", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-images-"));
    scratchDirectories.push(directory);
    const imagesDirectory = join(directory, "images");
    await mkdir(imagesDirectory, { mode: 0o700 });
    await mkdir(join(imagesDirectory, "bocal-unkernel-aarch64-v1.invalid-backup"), {
      mode: 0o700,
    });

    await expect(listImages({ dataDirectory: directory })).resolves.toEqual([
      {
        id: "bocal-unkernel-aarch64-v1",
        arch: "aarch64",
        runtime: "unkernel",
        status: "missing",
      },
    ]);
  });

  it("does not claim an absent or invalid image is verified", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-verify-"));
    scratchDirectories.push(directory);

    await expect(
      verifyImage({ imageId: "bocal-unkernel-aarch64-v1", dataDirectory: directory }),
    ).rejects.toThrow();
    await expect(
      verifyImage({ imageId: "not-allowlisted", dataDirectory: directory }),
    ).rejects.toThrow();
  });

  it("accepts only fixed basenames and rejects traversal or separator names", () => {
    expect(validateAssetFilename("bocal.erofs")).toBe("bocal.erofs");
    expect(() => validateAssetFilename("../outside")).toThrow();
    expect(() => validateAssetFilename("nested/file")).toThrow();
    expect(() => validateAssetFilename("C:\\outside")).toThrow();
  });

  it("follows only GitHub's HTTPS asset redirect for the pinned official release", () => {
    const official = new URL(
      "https://github.com/benoitpetit/bocal/releases/download/bocal-unkernel-aarch64-v1/",
    );
    expect(
      isTrustedGithubAssetRedirect(
        official,
        "https://release-assets.githubusercontent.com/github-production-release-asset/signed?jwt=token",
      ),
    ).toBe(true);
    expect(isTrustedGithubAssetRedirect(official, "https://attacker.example/payload")).toBe(false);
    expect(
      isTrustedGithubAssetRedirect(
        new URL("https://github.com/someone/else/releases/download/v1/"),
        "https://release-assets.githubusercontent.com/payload",
      ),
    ).toBe(false);
    expect(
      isTrustedGithubAssetRedirect(official, "http://release-assets.githubusercontent.com/payload"),
    ).toBe(false);
  });

  it("refuses a stale or concurrent fetch lock before making a request", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-lock-"));
    scratchDirectories.push(directory);
    const imagesDirectory = join(directory, "images");
    await mkdir(imagesDirectory, { mode: 0o700 });
    const lockPath = join(imagesDirectory, ".bocal-unkernel-aarch64-v1.fetch.lock");
    await writeFile(lockPath, "operator review required", { mode: 0o600 });

    await expect(
      fetchImage({
        imageId: "bocal-unkernel-aarch64-v1",
        dataDirectory: directory,
        imageSources: {
          "bocal-unkernel-aarch64-v1": "https://images.example.invalid/bocal-unkernel-aarch64-v1/",
        },
        allowedOrigins: ["https://images.example.invalid"],
      }),
    ).rejects.toThrow(/fetch is active|lock/i);
    await expect(readFile(lockPath, "utf8")).resolves.toBe("operator review required");
  });

  it("does not treat an incomplete installed image as a missing cache", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bocal-cli-corrupt-cache-"));
    scratchDirectories.push(directory);
    const imagesDirectory = join(directory, "images");
    await mkdir(imagesDirectory, { mode: 0o700 });
    await mkdir(join(imagesDirectory, "bocal-unkernel-aarch64-v1"), { mode: 0o700 });
    await writeFile(join(imagesDirectory, ".bocal-unkernel-aarch64-v1.fetch.lock"), "held", {
      mode: 0o600,
    });

    await expect(
      fetchImage({
        imageId: "bocal-unkernel-aarch64-v1",
        dataDirectory: directory,
        imageSources: {
          "bocal-unkernel-aarch64-v1": "https://images.example.invalid/bocal-unkernel-aarch64-v1/",
        },
        allowedOrigins: ["https://images.example.invalid"],
      }),
    ).rejects.toThrow(/fetch is active|lock/i);
    await expect(
      verifyImage({ imageId: "bocal-unkernel-aarch64-v1", dataDirectory: directory }),
    ).rejects.toThrow();
  });
});
