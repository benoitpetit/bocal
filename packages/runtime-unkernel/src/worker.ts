import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  type ErrorCode,
  GSP_V02_VERSION,
  GspV02HelloResponsePayloadSchema,
  UNKERNEL_CAPABILITIES,
} from "@bocal/protocol";
import {
  createKernel,
  type KernelHandle,
  type Pty,
  type PtyEnd,
  type VsockConnection,
  type VsockListener,
} from "unkernel/node";
import { DEFAULT_IMAGE_DIRECTORY, loadThirdPartyImage, loadVerifiedImage } from "./assets.js";
import { GspClient } from "./gsp/client.js";
import { encodeGspFrame, GspFrameDecoder } from "./gsp/frame.js";
import {
  type IpcRequest,
  MAX_TERMINAL_CHUNK_BYTES,
  parseIpcMessage,
  type TerminalEnd,
  type TerminalShell,
} from "./ipc.js";
import { splitTerminalChunk } from "./terminal-chunks.js";

const BOOT_TIMEOUT_MS = 90_000;
const MAX_PENDING_GSP_REQUESTS = 64;
const MAX_TERMINAL_QUEUE_BYTES = 65_536;
const MAX_TERMINAL_SESSIONS = 4;
const TERMINAL_IDLE_TIMEOUT_MS = 300_000;
const TERMINAL_PROFILES: Record<TerminalShell, { file: string; args: string[] }> = {
  bash: { file: "/bin/bash", args: ["--login"] },
  sh: { file: "/bin/sh", args: ["-i"] },
  ash: { file: "/bin/ash", args: ["-i"] },
};

interface TerminalReadResult {
  data: Uint8Array;
  ended: TerminalEnd | false;
}

interface TerminalSession {
  pty: Pty;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  queue: Uint8Array[];
  queuedBytes: number;
  pendingRead: ((result: TerminalReadResult) => void) | undefined;
  pendingReadRequestId?: string;
  ended: TerminalEnd | undefined;
  reading: boolean;
  closed: boolean;
  idleTimer: ReturnType<typeof setTimeout>;
}

type WorkerPhase = "new" | "booting" | "ready" | "destroying" | "closed";

let phase: WorkerPhase = "new";
let generation: number | undefined;
let bootRequest: Extract<IpcRequest, { op: "boot" }> | undefined;
let kernel: KernelHandle | undefined;
let listener: VsockListener | undefined;
let connection: VsockConnection | undefined;
let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let temporaryImageDirectory: string | undefined;
let handshakeClient: GspClient | undefined;
let shutdownCompleted = false;
let consoleOutputBytes = 0;
let pendingIpcWrites = 0;
let exitHandling: Promise<void> | undefined;
let bootDeadline = 0;
let disconnectStarted = false;
const pendingGspRequests = new Map<string, { requestId: string; op: string }>();
const terminals = new Map<string, TerminalSession>();
const pendingReads = new Map<
  string,
  { terminalId: string; resolve: (result: TerminalReadResult) => void }
>();
const decoder = new GspFrameDecoder();

function disconnectWorker(): void {
  if (disconnectStarted || !process.connected) return;
  disconnectStarted = true;
  process.disconnect?.();
}

function responseBase(request: IpcRequest) {
  return {
    v: 1 as const,
    type: "response" as const,
    request_id: request.request_id,
    generation: request.generation,
    op: request.op,
  };
}

function sendIpc(message: unknown): Promise<void> {
  if (!process.connected) return Promise.reject(new Error("Worker IPC channel is closed."));
  if (!process.send) return Promise.reject(new Error("Worker IPC sender is unavailable."));
  const send = process.send.bind(process);
  if (pendingIpcWrites >= MAX_PENDING_GSP_REQUESTS) {
    return Promise.reject(new Error("Worker IPC write queue is full."));
  }
  pendingIpcWrites += 1;
  return new Promise<void>((resolvePromise, rejectPromise) => {
    send(message, (error) => {
      pendingIpcWrites -= 1;
      if (error) rejectPromise(error);
      else resolvePromise();
    });
  });
}

function sendError(request: IpcRequest, code: ErrorCode, message: string, retryable: boolean) {
  return sendIpc({
    ...responseBase(request),
    ok: false,
    error: { code, message, retryable },
  });
}

function sendSuccess(request: IpcRequest, payload: Record<string, unknown>) {
  return sendIpc({ ...responseBase(request), ok: true, payload });
}

function decodeTerminalData(value: string): Uint8Array | undefined {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || bytes.byteLength > MAX_TERMINAL_CHUNK_BYTES) {
    return undefined;
  }
  return Uint8Array.from(bytes);
}

function endResult(end: PtyEnd): TerminalEnd {
  return end.type === "exit"
    ? { type: "exit", code: end.code }
    : end.type === "signal"
      ? { type: "signal", signal: end.signal, coreDumped: end.coreDumped }
      : { type: end.type };
}

function resolveTerminalRead(session: TerminalSession, result: TerminalReadResult): void {
  const pending = session.pendingRead;
  if (!pending) return;
  session.pendingRead = undefined;
  if (session.pendingReadRequestId) pendingReads.delete(session.pendingReadRequestId);
  delete session.pendingReadRequestId;
  pending(result);
}

function touchTerminal(session: TerminalSession): void {
  session.idleTimer.refresh();
}

function pumpTerminal(session: TerminalSession): void {
  if (session.reading || session.closed || session.ended) return;
  session.reading = true;
  void (async () => {
    try {
      while (!session.closed && !session.ended && session.queuedBytes < MAX_TERMINAL_QUEUE_BYTES) {
        const { done, value } = await session.reader.read();
        if (done) {
          const end = await withDeadline(session.pty.ended, 1_000, "terminal end").catch(
            (): PtyEnd => ({ type: "lost" }),
          );
          session.ended = endResult(end);
          resolveTerminalRead(session, { data: new Uint8Array(0), ended: session.ended });
          break;
        }
        if (!value || value.byteLength === 0) continue;
        const chunks = splitTerminalChunk(Uint8Array.from(value));
        if (session.pendingRead) {
          const [first, ...rest] = chunks;
          if (!first) return;
          resolveTerminalRead(session, { data: first, ended: false });
          for (const chunk of rest) {
            session.queue.push(chunk);
            session.queuedBytes += chunk.byteLength;
          }
        } else {
          for (const chunk of chunks) {
            session.queue.push(chunk);
            session.queuedBytes += chunk.byteLength;
          }
        }
      }
    } catch {
      if (!session.closed && !session.ended) {
        session.ended = { type: "lost" };
        resolveTerminalRead(session, { data: new Uint8Array(0), ended: session.ended });
      }
    } finally {
      session.reading = false;
    }
  })();
}

async function closeTerminalSession(session: TerminalSession, end: TerminalEnd): Promise<void> {
  clearTimeout(session.idleTimer);
  session.ended = end;
  resolveTerminalRead(session, { data: new Uint8Array(0), ended: end });
  session.closed = true;
  await session.pty.close().catch(() => undefined);
  await session.reader.cancel().catch(() => undefined);
}

function remainingMs(): number {
  return Math.max(1, bootDeadline - performance.now());
}

async function withDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function materializeVerifiedImage(imageBytes: Buffer): Promise<string> {
  temporaryImageDirectory = await mkdtemp(join(tmpdir(), "bocal-unkernel-image-"));
  await chmod(temporaryImageDirectory, 0o700);
  const imagePath = join(temporaryImageDirectory, "bocal.erofs");
  const file = await open(imagePath, "wx", 0o600);
  try {
    await file.writeFile(imageBytes);
    await file.sync();
  } finally {
    await file.close();
  }
  return imagePath;
}

function validateGuestHello(
  payload: unknown,
  challenge: string,
  manifest: Awaited<ReturnType<typeof loadVerifiedImage>>["manifest"],
) {
  const guest = GspV02HelloResponsePayloadSchema.parse(payload);
  if (
    guest.guest_protocol !== GSP_V02_VERSION ||
    guest.host_challenge !== challenge ||
    guest.runtime !== "unkernel" ||
    guest.guest_arch !== "aarch64" ||
    guest.image_id !== manifest.id ||
    guest.image_digest !== manifest.image_digest ||
    new Set(guest.capabilities).size !== guest.capabilities.length
  )
    throw new Error("Guest GSP/0.2 identity did not match the verified image.");
  const allowed = new Set<string>(UNKERNEL_CAPABILITIES);
  if (guest.capabilities.some((value) => !allowed.has(value))) {
    throw new Error("Guest advertised a capability outside the Unkernel profile.");
  }
  return {
    guest_protocol: GSP_V02_VERSION,
    arch: "aarch64" as const,
    image_id: manifest.id,
    image_digest: manifest.image_digest,
    capabilities: guest.capabilities,
  };
}

async function writeGsp(request: Parameters<typeof encodeGspFrame>[0]): Promise<void> {
  const currentWriter = writer;
  if (!currentWriter) throw new Error("Guest vsock connection is unavailable.");
  await currentWriter.ready;
  await currentWriter.write(encodeGspFrame(request));
}

async function readGuestFrames(): Promise<void> {
  const currentReader = reader;
  if (!currentReader) return;
  try {
    while (phase === "booting" || phase === "ready") {
      const { done, value } = await currentReader.read();
      if (done) {
        if (phase === "booting" || phase === "ready")
          throw new Error("Guest closed its vsock stream unexpectedly.");
        return;
      }
      for (const message of decoder.push(value)) {
        if (phase === "booting") handshakeClient?.accept(message);
        else if (phase === "ready") await forwardGuestMessage(message);
        else throw new Error("Guest sent GSP data outside boot or ready state.");
      }
    }
  } catch (error) {
    if (phase === "booting" || phase === "ready") await failWorker(error);
  }
}

async function forwardGuestMessage(
  message: import("@bocal/protocol").GspV02Message,
): Promise<void> {
  if (message.type === "request") throw new Error("Guest sent a host-only GSP request over vsock.");
  if (message.type === "event" && message.op === "net.request" && generation !== undefined) {
    await sendIpc({
      v: 1,
      type: "event",
      request_id: randomUUID(),
      generation,
      event: "net.request",
      payload: {
        gsp_id: message.id,
        url: message.payload.url,
        method: message.payload.method,
        timeout_ms: message.payload.timeout_ms,
      },
    });
    return;
  }
  if (message.type === "event" && message.op === "port.data" && generation !== undefined) {
    await sendIpc({
      v: 1,
      type: "event",
      request_id: randomUUID(),
      generation,
      event: "port.data",
      payload: {
        relay_id: message.payload.relay_id,
        seq: message.payload.seq,
        data_b64: message.payload.data_b64,
      },
    });
    return;
  }
  const pending = pendingGspRequests.get(message.id);
  if (!pending || generation === undefined) {
    throw new Error("Guest sent a GSP frame without a pending IPC request.");
  }
  await sendIpc({
    v: 1,
    type: "event",
    request_id: pending.requestId,
    generation,
    event: "gsp.message",
    payload: { message },
  });
  if (message.type === "response") {
    if (pending.op === "runtime.shutdown" && message.ok) shutdownCompleted = true;
    pendingGspRequests.delete(message.id);
  }
}

async function disposeRuntime(stopKernel: boolean): Promise<void> {
  const currentKernel = kernel;
  phase = "destroying";
  handshakeClient?.close("Guest runtime is stopping.");
  handshakeClient = undefined;
  listener?.close();
  listener = undefined;
  connection?.close();
  connection = undefined;
  writer = undefined;
  if (reader) {
    await reader.cancel().catch(() => undefined);
    reader = undefined;
  }
  if (stopKernel && currentKernel)
    await currentKernel.stop({ code: 0, reason: "bocal worker shutdown" }).catch(() => undefined);
  if (temporaryImageDirectory) {
    const directory = temporaryImageDirectory;
    temporaryImageDirectory = undefined;
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
  kernel = undefined;
  const openTerminals = [...terminals.values()];
  terminals.clear();
  await Promise.all(
    openTerminals.map((session) => closeTerminalSession(session, { type: "closed" })),
  );
  pendingGspRequests.clear();
  phase = "closed";
}

async function finishKernelExit(result: Awaited<KernelHandle["exited"]>): Promise<void> {
  if (exitHandling) return exitHandling;
  exitHandling = (async () => {
    if (
      !(shutdownCompleted && result.kind === "halt" && result.code === 0) &&
      phase !== "destroying"
    ) {
      process.stderr.write(
        `bocal Unkernel guest exited unexpectedly (kind=${result.kind}, code=${result.code}, console_bytes=${consoleOutputBytes}).\n`,
      );
    }
    await disposeRuntime(false);
    disconnectWorker();
  })();
  return exitHandling;
}

async function handleBoot(request: Extract<IpcRequest, { op: "boot" }>): Promise<void> {
  if (phase !== "new") throw new Error("Worker boot can only run once.");
  phase = "booting";
  bootRequest = request;
  bootDeadline = performance.now() + BOOT_TIMEOUT_MS;
  try {
    const imageDirectory = process.env.BOCAL_IMAGE_DIRECTORY ?? DEFAULT_IMAGE_DIRECTORY;
    const expectedDigest = process.env.BOCAL_EXPECTED_IMAGE_MANIFEST_SHA256;
    const trustKeysJson = process.env.BOCAL_IMAGE_TRUST_KEYS;
    const image =
      trustKeysJson !== undefined && expectedDigest !== undefined
        ? await loadThirdPartyImage(
            imageDirectory,
            expectedDigest,
            process.env.BOCAL_TRUSTED_MANIFEST_PATH ?? join(imageDirectory, "manifest.json"),
            trustKeysJson,
          )
        : await loadVerifiedImage(
            imageDirectory,
            expectedDigest,
            process.env.BOCAL_TRUSTED_MANIFEST_PATH,
          );
    if (!process.connected) throw new Error("Worker boot was cancelled.");
    const imagePath = await materializeVerifiedImage(image.rootfsBytes);
    const vm = await withDeadline(
      createKernel({ distro: imagePath, memoryMiB: request.payload.memory_mib }),
      remainingMs(),
      "Unkernel kernel boot timed out.",
    );
    if (phase !== "booting" || !process.connected) {
      await vm.stop({ code: 0, reason: "startup cancelled" }).catch(() => undefined);
      return;
    }
    kernel = vm;
    vm.onOutput((bytes) => {
      consoleOutputBytes = Math.min(Number.MAX_SAFE_INTEGER, consoleOutputBytes + bytes.byteLength);
    });
    void vm.exited.then((exit) => finishKernelExit(exit));
    const vsock = vm.vsock;
    if (!vsock) throw new Error("Unkernel kernel has no vsock device.");
    const currentListener = vsock.listen(5000);
    listener = currentListener;
    const acceptedConnection = await withDeadline(
      currentListener.accept().then((accepted) => {
        if (!accepted) throw new Error("Unkernel vsock listener closed before guest handshake.");
        return accepted;
      }),
      remainingMs(),
      "Guest vsock connection timed out.",
    );
    currentListener.close();
    if (listener === currentListener) listener = undefined;
    connection = acceptedConnection;
    reader = acceptedConnection.readable.getReader();
    writer = acceptedConnection.writable.getWriter();
    const readTask = readGuestFrames();
    const challenge = randomUUID();
    const client = new GspClient(writeGsp);
    handshakeClient = client;
    const response = await client.request(
      "hello",
      {
        host_challenge: challenge,
        guest_protocol: GSP_V02_VERSION,
        image_id: image.manifest.id,
        image_digest: image.manifest.image_digest,
      },
      { timeoutMs: Math.min(5_000, remainingMs()) },
    );
    if (!response.ok) throw new Error("Guest rejected the GSP/0.2 hello challenge.");
    const guestInfo = validateGuestHello(response.payload, challenge, image.manifest);
    client.close("Boot handshake completed.");
    handshakeClient = undefined;
    if (phase !== "booting") throw new Error("Guest stopped before boot completed.");
    phase = "ready";
    await sendSuccess(request, { guest_daemon_ready: true, guest_info: guestInfo });
    void readTask;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown boot failure";
    await sendError(
      request,
      "RUNTIME_UNAVAILABLE",
      "The verified Unkernel guest failed to complete boot and GSP readiness.",
      true,
    ).catch(() => undefined);
    process.stderr.write(
      `bocal Unkernel boot failed: ${message}; console_bytes=${consoleOutputBytes}.\n`,
    );
    await disposeRuntime(true).catch(() => undefined);
    disconnectWorker();
  } finally {
    bootRequest = undefined;
  }
}

async function handleGspSend(request: Extract<IpcRequest, { op: "gsp.send" }>): Promise<void> {
  if (phase !== "ready" || !kernel || !writer || generation === undefined) {
    await sendError(request, "NOT_READY", "The Unkernel guest is not ready.", true);
    return;
  }
  const gspRequest = request.payload.message;
  if (pendingGspRequests.has(gspRequest.id)) {
    await sendError(request, "INVALID_ARGUMENT", "The GSP request ID is already pending.", false);
    return;
  }
  if (pendingGspRequests.size >= MAX_PENDING_GSP_REQUESTS) {
    await sendError(request, "QUOTA_EXCEEDED", "Too many GSP requests are pending.", true);
    return;
  }
  pendingGspRequests.set(gspRequest.id, { requestId: request.request_id, op: gspRequest.op });
  try {
    // Write before acknowledging: a failed vsock write must not produce two
    // responses for the same IPC request id.
    await writeGsp(gspRequest);
    await sendSuccess(request, { accepted: true });
  } catch (error) {
    pendingGspRequests.delete(gspRequest.id);
    await failWorker(error);
  }
}

async function handleDestroy(request: Extract<IpcRequest, { op: "destroy" }>): Promise<void> {
  if (phase === "closed") {
    await sendSuccess(request, {});
    disconnectWorker();
    return;
  }
  shutdownCompleted = false;
  await sendSuccess(request, {});
  await disposeRuntime(true);
  disconnectWorker();
}

async function handleTerminalOpen(
  request: Extract<IpcRequest, { op: "terminal.open" }>,
): Promise<void> {
  if (phase !== "ready" || !kernel) {
    await sendError(request, "NOT_READY", "The Unkernel guest is not ready.", true);
    return;
  }
  const profile = TERMINAL_PROFILES[request.payload.shell as TerminalShell];
  if (!profile) {
    await sendError(request, "INVALID_ARGUMENT", "Terminal shell profile is not allowed.", false);
    return;
  }
  if (terminals.size >= MAX_TERMINAL_SESSIONS) {
    await sendError(request, "QUOTA_EXCEEDED", "Too many terminal sessions are open.", false);
    return;
  }
  try {
    const pty = await withDeadline(
      kernel.spawn(profile.file, profile.args, {
        user: "bocal",
        env: { TERM: "xterm-256color" },
        cols: 80,
        rows: 24,
      }),
      30_000,
      "Unkernel terminal spawn timed out.",
    );
    const terminalId = randomUUID();
    const session: TerminalSession = {
      pty,
      reader: pty.output.getReader(),
      queue: [],
      queuedBytes: 0,
      pendingRead: undefined,
      ended: undefined,
      reading: false,
      closed: false,
      idleTimer: setTimeout(() => {
        if (!session.closed && !session.ended) {
          void closeTerminalSession(session, { type: "lost" });
        }
      }, TERMINAL_IDLE_TIMEOUT_MS),
    };
    session.idleTimer.unref?.();
    terminals.set(terminalId, session);
    void pty.ended.then(
      (end) => {
        if (session.ended || session.closed) return;
        session.ended = endResult(end);
        resolveTerminalRead(session, { data: new Uint8Array(0), ended: session.ended });
      },
      () => {
        if (session.ended || session.closed) return;
        session.ended = { type: "lost" };
        resolveTerminalRead(session, { data: new Uint8Array(0), ended: session.ended });
      },
    );
    pumpTerminal(session);
    await sendSuccess(request, {
      terminal_id: terminalId,
      shell: request.payload.shell,
      cols: 80,
      rows: 24,
    });
  } catch (error) {
    await sendError(
      request,
      "RUNTIME_UNAVAILABLE",
      `The guest terminal could not be opened: ${error instanceof Error ? error.message : "unknown error"}`,
      true,
    );
  }
}

async function handleTerminalWrite(
  request: Extract<IpcRequest, { op: "terminal.write" }>,
): Promise<void> {
  if (phase !== "ready") {
    await sendError(request, "NOT_READY", "The Unkernel guest is not ready.", true);
    return;
  }
  const session = terminals.get(request.payload.terminal_id);
  if (!session || session.closed) {
    await sendError(request, "NOT_FOUND", "The terminal session is not open.", false);
    return;
  }
  const data = decodeTerminalData(request.payload.data_b64);
  if (!data) {
    await sendError(
      request,
      "INVALID_ARGUMENT",
      "Terminal input is not a bounded base64 chunk.",
      false,
    );
    return;
  }
  touchTerminal(session);
  try {
    await session.pty.write(data);
    await sendSuccess(request, { accepted: true });
  } catch (error) {
    await sendError(
      request,
      "RUNTIME_LOST",
      `The guest terminal write failed: ${error instanceof Error ? error.message : "unknown error"}`,
      true,
    );
    await failWorker(error);
  }
}

async function handleTerminalRead(
  request: Extract<IpcRequest, { op: "terminal.read" }>,
): Promise<void> {
  if (phase !== "ready") {
    await sendError(request, "NOT_READY", "The Unkernel guest is not ready.", true);
    return;
  }
  const session = terminals.get(request.payload.terminal_id);
  if (!session) {
    await sendError(request, "NOT_FOUND", "The terminal session is not open.", false);
    return;
  }
  if (session.pendingRead) {
    await sendError(request, "BUSY", "A terminal read is already outstanding.", true);
    return;
  }
  const queued = session.queue.shift();
  if (queued) {
    session.queuedBytes -= queued.byteLength;
    pumpTerminal(session);
    await sendSuccess(request, {
      data_b64: Buffer.from(queued).toString("base64"),
      ended: false,
    });
    return;
  }
  if (session.ended) {
    await sendSuccess(request, { data_b64: "", ended: session.ended });
    return;
  }
  touchTerminal(session);
  const result = await new Promise<TerminalReadResult>((resolvePromise) => {
    const requestId = request.request_id;
    session.pendingRead = resolvePromise;
    session.pendingReadRequestId = requestId;
    pendingReads.set(requestId, {
      terminalId: request.payload.terminal_id,
      resolve: (value) => resolvePromise(value),
    });
  });
  await sendSuccess(request, {
    data_b64: Buffer.from(result.data).toString("base64"),
    ended: result.ended,
  });
}

async function handleTerminalReadCancel(
  request: Extract<IpcRequest, { op: "terminal.read.cancel" }>,
): Promise<void> {
  const pending = pendingReads.get(request.payload.read_request_id);
  if (!pending || pending.terminalId !== request.payload.terminal_id) return;
  const session = terminals.get(request.payload.terminal_id);
  if (session) resolveTerminalRead(session, { data: new Uint8Array(0), ended: { type: "lost" } });
  // No IPC response: the supervisor sends this as a fire-and-forget control
  // request after its read timed out, and an unsolicited response would
  // poison the supervisor's request correlation.
}

async function handleTerminalResize(
  request: Extract<IpcRequest, { op: "terminal.resize" }>,
): Promise<void> {
  if (phase !== "ready") {
    await sendError(request, "NOT_READY", "The Unkernel guest is not ready.", true);
    return;
  }
  const session = terminals.get(request.payload.terminal_id);
  if (!session || session.closed) {
    await sendError(request, "NOT_FOUND", "The terminal session is not open.", false);
    return;
  }
  try {
    session.pty.resize(request.payload.cols, request.payload.rows);
    await sendSuccess(request, { resized: true });
  } catch {
    await sendError(request, "INVALID_ARGUMENT", "Terminal resize was rejected.", false);
  }
}

async function handleTerminalClose(
  request: Extract<IpcRequest, { op: "terminal.close" }>,
): Promise<void> {
  const session = terminals.get(request.payload.terminal_id);
  if (!session) {
    await sendError(request, "NOT_FOUND", "The terminal session is not open.", false);
    return;
  }
  terminals.delete(request.payload.terminal_id);
  await closeTerminalSession(session, { type: "closed" });
  await sendSuccess(request, { closed: true });
}

async function handleMessage(value: unknown): Promise<void> {
  const parsed = parseIpcMessage(value, generation);
  if (parsed.type !== "request")
    throw new Error("Worker received a parent-only IPC response or event.");
  if (generation === undefined) {
    if (parsed.op !== "boot") throw new Error("Worker must receive boot before other requests.");
    generation = parsed.generation;
  }
  switch (parsed.op) {
    case "boot":
      await handleBoot(parsed);
      return;
    case "gsp.send":
      await handleGspSend(parsed);
      return;
    case "destroy":
      await handleDestroy(parsed);
      return;
    case "terminal.open":
      await handleTerminalOpen(parsed);
      return;
    case "terminal.write":
      await handleTerminalWrite(parsed);
      return;
    case "terminal.read":
      await handleTerminalRead(parsed);
      return;
    case "terminal.read.cancel":
      await handleTerminalReadCancel(parsed);
      return;
    case "terminal.resize":
      await handleTerminalResize(parsed);
      return;
    case "terminal.close":
      await handleTerminalClose(parsed);
      return;
    case "net.respond":
      await handleNetRespond(parsed);
      return;
  }
}

async function handleNetRespond(
  request: Extract<IpcRequest, { op: "net.respond" }>,
): Promise<void> {
  const payload = request.payload;
  if (payload.ok) {
    await writeGsp({
      v: 2,
      type: "response",
      id: payload.gsp_id,
      ok: true,
      payload: payload.response,
    });
    sendSuccess(request, { accepted: true });
    return;
  }
  await writeGsp({ v: 2, type: "response", id: payload.gsp_id, ok: false, error: payload.error });
  sendSuccess(request, { accepted: true });
}

async function failWorker(value: unknown): Promise<void> {
  const error = value instanceof Error ? value : new Error("Unkernel worker failed.");
  if (phase === "closed" || phase === "destroying") return;
  const request = bootRequest;
  if (request) {
    await sendError(
      request,
      "RUNTIME_UNAVAILABLE",
      "The Unkernel worker failed during guest startup.",
      true,
    ).catch(() => undefined);
  }
  process.stderr.write(
    `bocal Unkernel worker failed: ${error.message}; console_bytes=${consoleOutputBytes}.\n`,
  );
  await disposeRuntime(true).catch(() => undefined);
  process.exitCode = 1;
  disconnectWorker();
}

process.on("message", (value: unknown) => {
  void handleMessage(value).catch((error: unknown) => failWorker(error));
});

process.on("disconnect", () => {
  void failWorker(new Error("Parent IPC channel closed."));
});
