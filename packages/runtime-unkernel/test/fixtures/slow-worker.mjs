process.on("message", (request) => {
  if (request?.type !== "request" || request.op !== "destroy") return;
  process.send?.({
    v: 1,
    type: "response",
    request_id: request.request_id,
    generation: request.generation,
    op: "destroy",
    ok: true,
    payload: {},
  }, () => process.disconnect?.());
});
