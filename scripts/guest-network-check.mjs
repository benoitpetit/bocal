export function assertGuestEgressDenied({ termination, exit_code, output, tcp_connections }) {
  if (termination !== "normal" || exit_code !== 1) {
    throw new Error(
      `guest HTTP probe did not fail normally (termination=${termination}, exit=${exit_code})`,
    );
  }
  if (!/socket: function not implemented/i.test(output)) {
    throw new Error("guest HTTP probe did not observe the required socket creation failure");
  }
  if (tcp_connections !== 0) {
    throw new Error(`guest HTTP probe created ${tcp_connections} TCP connection(s)`);
  }
}

export function endpointBindFailure(error, required) {
  const reason = `could not bind controlled host endpoint: ${error?.message ?? error}`;
  if (required) throw new Error(`required guest egress test ${reason}`);
  return { status: "not_run", reason };
}
