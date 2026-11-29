import assert from "node:assert/strict";
import test from "node:test";
import { assertGuestEgressDenied, endpointBindFailure } from "./guest-network-check.mjs";

test("egress probe requires the kernel's socket creation failure and zero TCP connections", () => {
  assert.doesNotThrow(() =>
    assertGuestEgressDenied({
      termination: "normal",
      exit_code: 1,
      output: "wget: socket: Function not implemented",
      tcp_connections: 0,
    }),
  );
  assert.throws(
    () =>
      assertGuestEgressDenied({
        termination: "normal",
        exit_code: 1,
        output: "wget: can't connect: Connection refused",
        tcp_connections: 0,
      }),
    /socket creation failure/,
  );
  assert.throws(
    () =>
      assertGuestEgressDenied({
        termination: "normal",
        exit_code: 1,
        output: "wget: socket: Function not implemented",
        tcp_connections: 1,
      }),
    /TCP connection/,
  );
});

test("controlled endpoint bind failure is not_run locally but fails required CI", () => {
  const local = endpointBindFailure(new Error("EADDRNOTAVAIL"), false);
  assert.equal(local.status, "not_run");
  assert.match(local.reason, /EADDRNOTAVAIL/);
  assert.throws(() => endpointBindFailure(new Error("EADDRNOTAVAIL"), true), /required.*bind/i);
});
