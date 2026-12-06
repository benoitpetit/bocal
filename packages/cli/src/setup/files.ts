import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export function mergeJsonConfig(
  source: string | undefined,
  section: string,
  key: string,
  value: Record<string, unknown>,
): string {
  const config: Record<string, unknown> = source === undefined ? {} : JSON.parse(source);
  const currentSection = config[section];
  if (
    currentSection !== undefined &&
    (typeof currentSection !== "object" || currentSection === null || Array.isArray(currentSection))
  ) {
    throw new Error(`Invalid ${section} configuration.`);
  }
  config[section] = { ...(currentSection ?? {}), [key]: value };
  return `${JSON.stringify(config, null, 2)}\n`;
}

export async function writeConfigAtomically(
  path: string,
  content: string,
  operations: { rename?: (from: string, to: string) => Promise<void> } = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile())
      throw new Error(`Refusing unsafe config destination: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    await (operations.rename ?? rename)(temporary, path);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
