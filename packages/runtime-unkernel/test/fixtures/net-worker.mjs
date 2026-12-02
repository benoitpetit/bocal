// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Bocal contributors

let bootRequest;
let observed;

process.on("message", (request) => {
  if (request?.type !== "request") return;
  if (request.op === "boot") {
    bootRequest = request;
    process.send?.({
      v: 1,
      type: "event",
      request_id: "11111111-2222-4333-8444-555555555555",
      generation: request.generation,
      event: "net.request",
      payload: {
        gsp_id: "99999999-2222-4333-8444-555555555555",
        url: "https://example.com/",
        method: "GET",
        timeout_ms: 10_000,
      },
    });
    return;
  }
  if (request.op === "net.respond") {
    observed = request.payload;
    process.send?.({
      v: 1,
      type: "response",
      request_id: request.request_id,
      generation: request.generation,
      op: "net.respond",
      ok: true,
      payload: { accepted: true },
    });
    process.send?.({
      v: 1,
      type: "response",
      request_id: bootRequest.request_id,
      generation: bootRequest.generation,
      op: "boot",
      ok: true,
      payload: {
        guest_daemon_ready: true,
        guest_info: {
          guest_protocol: "GSP/0.2",
          arch: "aarch64",
          image_id: "bocal-unkernel-aarch64-v1",
          image_digest: "a".repeat(64),
          capabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list", "network.none"],
        },
      },
    });
    return;
  }
  if (request.op === "destroy") {
    process.send?.({
      v: 1,
      type: "response",
      request_id: request.request_id,
      generation: request.generation,
      op: "destroy",
      ok: true,
      payload: {},
    }, () => process.disconnect?.());
  }
});

process.on("disconnect", () => {
  if (observed && process.env.BOCAL_TEST_HOME) {
    void import("node:fs/promises").then((fs) =>
      fs.writeFile(`${process.env.BOCAL_TEST_HOME}/net-observed.json`, JSON.stringify(observed)),
    );
  }
});
