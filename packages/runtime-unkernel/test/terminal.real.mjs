import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { UnkernelRuntimeAdapter } from "../dist/index.js";

const adapter = new UnkernelRuntimeAdapter({ hostResourceLimits: "disabled" });
const instance = await adapter.create(
  {
    sandbox_id: randomUUID(),
    runtime: "unkernel",
    image: "bocal-unkernel-aarch64-v1",
    memory_mib: 256,
    ttl_ms: 120_000,
    limits: adapter.describe().limits,
    generation: 1,
  },
  new AbortController().signal,
);

before(async () => {
  await instance.ready(new AbortController().signal);
});

after(async () => {
  await instance.destroy();
});

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out.`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readUntil(terminal, marker, occurrences = 1, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let text = "";
  const seen = () => text.split(marker).length - 1;
  while (seen() < occurrences) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for ${marker}; saw ${JSON.stringify(text)}`);
    const result = await withTimeout(terminal.read(), remaining, `read for ${marker}`);
    text += Buffer.from(result.data).toString("utf8");
    if (result.ended) {
      throw new Error(`Terminal ended before ${marker}: ${JSON.stringify(result.ended)}; saw ${JSON.stringify(text)}`);
    }
  }
  return text;
}

async function readToEnd(terminal, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let text = "";
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for terminal EOF; saw ${JSON.stringify(text)}`);
    const result = await withTimeout(terminal.read(), remaining, "terminal EOF");
    text += Buffer.from(result.data).toString("utf8");
    if (result.ended) return { text, ended: result.ended };
  }
}

test("real Unkernel PTY delivers more than 4 KiB in one burst without losing the sandbox", async () => {
  const terminal = await withTimeout(
    instance.openTerminal({ shell: "ash" }, new AbortController().signal),
    60_000,
    "large-output terminal open",
  );
  await terminal.write(
    Buffer.from("printf 'BOCAL_%s_%s\\n' BURST START; head -c 20000 /dev/zero | tr '\\000' 'x'; printf '\\nBOCAL_%s_%s\\n' BURST END\n"),
  );
  let text = "";
  const deadline = Date.now() + 60_000;
  while (!text.includes("BOCAL_BURST_END")) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out reading a large PTY burst; saw ${text.length} bytes`);
    const result = await withTimeout(terminal.read(), remaining, "large PTY burst read");
    text += Buffer.from(result.data).toString("utf8");
    if (result.ended) throw new Error(`Terminal ended during a large burst: ${JSON.stringify(result.ended)}`);
  }
  assert.ok((text.match(/x/g) ?? []).length >= 20_000);
  await terminal.write(Buffer.from("exit\n"));
  assert.equal((await readToEnd(terminal)).ended.type, "exit");
  assert.deepEqual(await instance.health(), { status: "healthy" });
});

test("real Unkernel Bash PTY reports a tty, UID 1000, resize and clean EOF", async () => {
  const terminal = await withTimeout(
    instance.openTerminal({ shell: "bash" }, new AbortController().signal),
    60_000,
    "terminal open",
  );
  assert.match(terminal.id, /^[a-f0-9-]{36}$/);

  await terminal.write(Buffer.from("printf 'BOCAL_TERMINAL_OK=%s:%s\\n' \"$(tty)\" \"$(id -u)\"\n"));
  const first = await readUntil(terminal, "BOCAL_TERMINAL_OK=/dev/pts/");
  assert.match(first, /BOCAL_TERMINAL_OK=\/dev\/pts\/\d+:1000/);

  await terminal.resize(120, 40);
  await terminal.write(Buffer.from("printf 'BOCAL_SIZE_OK=%s\\n' \"$(stty size)\"\n"));
  const resized = await readUntil(terminal, "BOCAL_SIZE_OK=40 120");

  await terminal.write(Buffer.from("exit\n"));
  const finished = await readToEnd(terminal);
  assert.deepEqual(finished.ended, { type: "exit", code: 0 });
  await assert.doesNotReject(terminal.ended);
  assert.deepEqual(await instance.health(), { status: "healthy" });

  const second = await withTimeout(
    instance.openTerminal({ shell: "sh" }, new AbortController().signal),
    60_000,
    "second terminal open",
  );
  await second.write(Buffer.from("printf 'BOCAL_SECOND_OK=%s\\n' \"$(id -u)\"\n"));
  const secondText = await readUntil(second, "BOCAL_SECOND_OK=1000");
  await second.write(Buffer.from("exit\n"));
  const secondEnd = await readToEnd(second);
  assert.deepEqual(secondEnd.ended, { type: "exit", code: 0 });
  assert.deepEqual(await instance.health(), { status: "healthy" });
});
