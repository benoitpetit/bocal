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

      const clone3Script = [
        "import ctypes",
        "libc = ctypes.CDLL(None, use_errno=True)",
        "class CloneArgs(ctypes.Structure):",
        "    _fields_ = [('flags', ctypes.c_uint64), ('pidfd', ctypes.c_uint64), ('child_tid', ctypes.c_uint64), ('parent_tid', ctypes.c_uint64), ('exit_signal', ctypes.c_uint64), ('stack', ctypes.c_uint64), ('stack_size', ctypes.c_uint64), ('tls', ctypes.c_uint64), ('set_tid', ctypes.c_uint64), ('set_tid_size', ctypes.c_uint64), ('cgroup', ctypes.c_uint64)]",
        "a = CloneArgs()",
        "a.flags = 0x10000000 | 0x20000000",
        "libc.syscall.restype = ctypes.c_long",
        "res = libc.syscall(435, ctypes.byref(a), ctypes.sizeof(a))",
        "print('clone3', res, ctypes.get_errno())",
      ].join("\n");
      const clone3 = spawnSync(
        setpriv,
        ["--nnp", "--seccomp-filter", filter, "--", "python3", "-c", clone3Script],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.match(clone3.stdout, /clone3 -1 38/, `clone3 was not refused with ENOSYS: ${clone3.stdout} ${clone3.stderr}`);
      process.stdout.write("SECCOMP_ACTIVE allowed=observed clone3=ENOSYS unshare=SIGSYS\n");
    } finally {
      rmSync(filter, { force: true });
    }
  }
}
