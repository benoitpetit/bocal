process.on("message", (request) => {
  if (request?.type !== "request") return;
  if (request.op === "boot") {
    process.send?.({
      v: 1,
      type: "response",
      request_id: request.request_id,
      generation: request.generation,
      op: "boot",
      ok: true,
      payload: {
        guest_daemon_ready: true,
        guest_info: {
          guest_protocol: "GSP/0.2",
          arch: "aarch64",
          image_id: process.env.TMPDIR ?? "env-missing",
          image_digest: "a".repeat(64),
          capabilities: ["shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list", "network.none"],
        },
      },
    });
  } else if (request.op === "destroy") {
    process.send?.(
      {
        v: 1,
        type: "response",
        request_id: request.request_id,
        generation: request.generation,
        op: "destroy",
        ok: true,
        payload: {},
      },
      () => process.disconnect?.(),
    );
  }
});
