import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  buildSeccompFilter,
  probeSetprivSeccompSupport,
  setprivPath,
  systemdManagerEnvironment,
} from "../dist/index.js";

if (process.platform !== "linux" || process.arch !== "x64") {
  process.stdout.write("NOT_RUN seccomp: requires Linux x86_64.\n");
} else {
  const setpriv = setprivPath();
  if (!setpriv) {
    process.stdout.write("NOT_RUN seccomp: setpriv is unavailable.\n");
  } else if (
    !(await probeSetprivSeccompSupport(setpriv, systemdManagerEnvironment(process.env)))
  ) {
    process.stdout.write("NOT_RUN seccomp: setpriv lacks --seccomp-filter support.\n");
  } else {
    const filter = join(tmpdir(), `bocal-seccomp-real-${randomUUID()}.bpf`);
    writeFileSync(filter, buildSeccompFilter("x64"), { mode: 0o600 });
    try {
      const allowed = spawnSync(setpriv, ["--nnp", "--seccomp-filter", filter, "--", "/usr/bin/true"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(allowed.status, 0, allowed.stderr);

      const threads = spawnSync(
        setpriv,
        ["--nnp", "--seccomp-filter", filter, "--", process.execPath, "-e", "console.log('threads-ok')"],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(threads.status, 0, threads.stderr);
      assert.match(threads.stdout, /threads-ok/);

      const blocked = spawnSync(
        setpriv,
        ["--nnp", "--seccomp-filter", filter, "--", "/usr/bin/unshare", "--user", "--", "/usr/bin/true"],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(blocked.signal, "SIGSYS", `blocked syscall was not killed: ${blocked.stderr}`);
      process.stdout.write("SECCOMP_ACTIVE allowed=observed clone3=compatible unshare=SIGSYS\n");
    } finally {
      rmSync(filter, { force: true });
    }
  }
}
