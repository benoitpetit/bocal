import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createKernel, fetchDistro } from "unkernel/node";

process.env.UNKERNEL_CACHE_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.build/unkernel-smoke-cache",
);

test(
  "pinned Unkernel boots AArch64 without host egress and exchanges bytes over vsock",
  { timeout: 120_000 },
  async () => {
    let hostRequests = 0;
    const canary = createServer((_request, response) => {
      hostRequests += 1;
      response.end("unexpected host network access");
    });
    canary.listen(0, "127.0.0.1");
    await once(canary, "listening");
    const address = canary.address();
    assert.ok(address && typeof address === "object");

    let vm;
    let listener;
    let connection;
    try {
      vm = await createKernel({ distro: await fetchDistro("alpine") });

      const interfaces = await vm.exec("cat", ["/proc/net/dev"]);
      assert.equal(interfaces.exitCode, 0);
      const interfaceNames = [...interfaces.stdout.matchAll(/^\s*([^\s:]+):/gm)].map(
        ([, name]) => name,
      );
      assert.deepEqual(interfaceNames, ["lo", "dummy0"]);
      assert.equal(interfaceNames.includes("eth0"), false);

      const dummyState = await vm.exec("cat", ["/sys/class/net/dummy0/operstate"]);
      assert.equal(dummyState.exitCode, 0);
      assert.equal(dummyState.stdout.trim(), "down");

      const routes = await vm.exec("ip", ["route"]);
      assert.equal(routes.exitCode, 0);
      assert.equal(routes.stdout.trim(), "");

      const egressAttempt = await vm.exec("wget", [
        "-T",
        "2",
        "-O",
        "/dev/null",
        `http://10.0.2.2:${address.port}/canary`,
      ]);
      assert.notEqual(egressAttempt.exitCode, 0);
      assert.match(`${egressAttempt.stdout}${egressAttempt.stderr}`, /Network unreachable/);
      assert.equal(hostRequests, 0);

      const architecture = await vm.exec("uname", ["-m"]);
      assert.equal(architecture.exitCode, 0);
      assert.match(architecture.stdout, /^aarch64\s*$/);

      listener = vm.vsock.listen(5000);
      const accepted = listener.accept();
      const guest = vm.exec("kwbox", ["vsock", "connect", "5000"], {
        input: "bocal-ping\n",
      });
      connection = await accepted;
      assert.ok(connection);
      const request = await new Response(connection.readable).text();
      assert.equal(request, "bocal-ping\n");
      await new Response("bocal-pong\n").body.pipeTo(connection.writable);
      const reply = await guest;
      assert.equal(reply.exitCode, 0);
      assert.equal(reply.stdout, "bocal-pong\n");
      assert.equal(hostRequests, 0);
    } finally {
      const canaryClosed = once(canary, "close");
      canary.close();
      await canaryClosed;
      if (vm) {
        connection?.close();
        listener?.close();
        await vm.exec("poweroff", [], { user: "root" }).catch(() => undefined);
        let exitTimer;
        const exit = await Promise.race([
          vm.exited,
          new Promise((_, reject) => {
            exitTimer = setTimeout(
              () => reject(new Error("Unkernel did not exit after guest poweroff.")),
              10_000,
            );
          }),
        ]).finally(() => clearTimeout(exitTimer));
        assert.equal(exit.code, 0);
        assert.equal(exit.kind, "halt");
      }
    }
  },
);
