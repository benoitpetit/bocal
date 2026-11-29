const terminalId = "b8a7f1c2-3d4e-4f5a-8b6c-7d8e9f0a1b2c";
let readCount = 0;

function reply(request, payload) {
  process.send?.({
    v: 1,
    type: "response",
    request_id: request.request_id,
    generation: request.generation,
    op: request.op,
    ok: true,
    payload,
  });
}

function fail(request, code, message) {
  process.send?.({
    v: 1,
    type: "response",
    request_id: request.request_id,
    generation: request.generation,
    op: request.op,
    ok: false,
    error: { code, message, retryable: false },
  });
}

process.on("message", (request) => {
  if (request?.type !== "request") return;
  if (request.op === "boot") {
    reply(request, {
      guest_daemon_ready: true,
      guest_info: {
        guest_protocol: "GSP/0.2",
        arch: "aarch64",
        image_id: "bocal-unkernel-aarch64-v1",
        image_digest: "a".repeat(64),
        capabilities: [
          "shell.exec",
          "shell.cancel",
          "fs.read",
          "fs.write",
          "fs.list",
          "network.none",
        ],
      },
    });
    return;
  }
  if (request.op === "terminal.open") {
    if (request.payload.shell !== "bash") {
      fail(request, "INVALID_ARGUMENT", "fixture only accepts bash");
      return;
    }
    reply(request, { terminal_id: terminalId, shell: "bash", cols: 80, rows: 24 });
    return;
  }
  if (request.op === "terminal.write") {
    if (request.payload.terminal_id !== terminalId) {
      fail(request, "NOT_FOUND", "unknown terminal");
      return;
    }
    reply(request, { accepted: true });
    return;
  }
  if (request.op === "terminal.read") {
    if (request.payload.terminal_id !== terminalId) {
      fail(request, "NOT_FOUND", "unknown terminal");
      return;
    }
    readCount += 1;
    if (readCount === 1) reply(request, { data_b64: "aGVsbG8=", ended: false });
    else reply(request, { data_b64: "", ended: { type: "exit", code: 0 } });
    return;
  }
  if (request.op === "terminal.resize") {
    reply(request, { resized: true });
    return;
  }
  if (request.op === "terminal.close") {
    reply(request, { closed: true });
    return;
  }
  if (request.op === "destroy") {
    reply(request, {}, () => process.disconnect?.());
  }
});
