import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SandboxSchema, UuidSchema } from "@bocal/protocol";
import { z } from "zod";

const FILE_NAME = "sandboxes.json";
const MAX_FILE_BYTES = 1_048_576;

export const RecoveryRecordSchema = z.strictObject({
  ownerId: UuidSchema,
  sandbox: SandboxSchema,
});
export const RecoveryFileSchema = z.strictObject({
  records: z.array(RecoveryRecordSchema).max(128),
});
export type RecoveryRecord = z.infer<typeof RecoveryRecordSchema>;

export interface SandboxRecoveryStore {
  load(): Promise<RecoveryRecord[]>;
  save(record: RecoveryRecord): Promise<void>;
  delete(sandboxId: string): Promise<void>;
}

function parseRecoveryFile(bytes: Uint8Array): RecoveryRecord[] {
  if (bytes.byteLength > MAX_FILE_BYTES) {
    throw new Error("Bocal recovery file exceeds its bounded size.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error("Bocal recovery file is not valid JSON.");
  }
  const parsed = RecoveryFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Bocal recovery file failed schema validation.");
  return parsed.data.records;
}

async function readPrivateFile(path: string): Promise<Uint8Array | undefined> {
  if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_NONBLOCK !== "number") {
    throw new Error("This host cannot safely read the Bocal recovery file.");
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE_BYTES) {
      throw new Error("Bocal recovery file must be one bounded private regular file.");
    }
    return await handle.readFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

export function createFileRecoveryStore(directory: string): SandboxRecoveryStore {
  const root = resolve(directory);
  const path = join(root, FILE_NAME);

  async function write(records: RecoveryRecord[]): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const bytes = Buffer.from(`${JSON.stringify(RecoveryFileSchema.parse({ records }))}\n`, "utf8");
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Bocal recovery file is too large.");
    const temporary = join(root, `.${FILE_NAME}.${randomUUID()}`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  }

  return {
    async load() {
      const bytes = await readPrivateFile(path);
      if (!bytes) return [];
      return parseRecoveryFile(bytes);
    },
    async save(record) {
      const records = await this.load();
      const index = records.findIndex(
        (entry) => entry.sandbox.sandbox_id === record.sandbox.sandbox_id,
      );
      const next = [...records];
      if (index >= 0) next[index] = record;
      else next.push(record);
      await write(next);
    },
    async delete(sandboxId) {
      const records = await this.load();
      const next = records.filter((entry) => entry.sandbox.sandbox_id !== sandboxId);
      if (next.length === records.length) return;
      await write(next);
    },
  };
}

export async function recoveryFileStatus(
  directory: string,
): Promise<"absent" | "private" | "invalid"> {
  const path = join(resolve(directory), FILE_NAME);
  try {
    const info = await stat(path);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600) return "invalid";
    await createFileRecoveryStore(directory).load();
    return "private";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    return "invalid";
  }
}
