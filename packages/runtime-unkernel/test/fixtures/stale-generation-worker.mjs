process.on("message", (request) => {
  if (request?.type !== "request") return;
  if (request.op === "boot") {
    process.send?.({
      v: 1,
      type: "response",
      request_id: request.request_id,
      generation: request.generation + 1,
      op: "boot",
      ok: false,
      error: { code: "RUNTIME_LOST", message: "stale", retryable: false },
    });
  }
  if (request.op === "destroy") process.disconnect?.();
});
