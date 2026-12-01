const BPF_LD_W_ABS = 0x20;
const BPF_ALU_AND_K = 0x54;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;

export const SECCOMP_RET_KILL_PROCESS = 0x80000000;
export const SECCOMP_RET_ALLOW = 0x7fff0000;
export const SECCOMP_RET_ERRNO = 0x00050000;
export const ENOSYS = 38;

/**
 * Syscalls that must report ENOSYS rather than kill. glibc's clone3 wrapper
 * falls back to clone on ENOSYS, which keeps Node's threads working while
 * the clone filter still rejects namespace-creation flags.
 */
export const ERRNO_X64_SYSCALLS = [
  435, // clone3
] as const;

/** x86_64 syscall numbers blocked inside the hardened Node worker. */
export const BLOCKED_X64_SYSCALLS = [
  101, // ptrace
  135, // personality
  155, // pivot_root
  165, // mount
  166, // umount2
  169, // reboot
  172, // iopl
  173, // ioperm
  175, // init_module
  176, // delete_module
  248, // add_key
  249, // request_key
  250, // keyctl
  272, // unshare (already applied before the filter is loaded)
  298, // perf_event_open
  304, // open_by_handle_at
  308, // setns
  310, // process_vm_readv
  311, // process_vm_writev
  313, // finit_module
  317, // seccomp
  321, // bpf
  323, // userfaultfd
  429, // move_mount
  430, // fsopen
  431, // fsconfig
  432, // fsmount
  433, // fspick
  442, // mount_setattr
] as const;

const CLONE_NAMESPACE_FLAGS =
  0x00020000 | // CLONE_NEWNS
  0x02000000 | // CLONE_NEWCGROUP
  0x04000000 | // CLONE_NEWUTS
  0x08000000 | // CLONE_NEWIPC
  0x10000000 | // CLONE_NEWUSER
  0x20000000 | // CLONE_NEWPID
  0x40000000; // CLONE_NEWNET

export interface SeccompInstruction {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

export function decodeSeccompInstructions(bytes: Uint8Array): SeccompInstruction[] {
  if (bytes.byteLength % 8 !== 0) {
    throw new TypeError("A raw seccomp filter must contain whole BPF instructions.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const instructions: SeccompInstruction[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 8) {
    instructions.push({
      code: view.getUint16(offset, true),
      jt: view.getUint8(offset + 2),
      jf: view.getUint8(offset + 3),
      k: view.getUint32(offset + 4, true),
    });
  }
  return instructions;
}

function encodeSeccompInstructions(instructions: SeccompInstruction[]): Buffer {
  const bytes = Buffer.alloc(instructions.length * 8);
  instructions.forEach((instruction, index) => {
    const offset = index * 8;
    bytes.writeUInt16LE(instruction.code, offset);
    bytes.writeUInt8(instruction.jt, offset + 2);
    bytes.writeUInt8(instruction.jf, offset + 3);
    bytes.writeUInt32LE(instruction.k >>> 0, offset + 4);
  });
  return bytes;
}

/**
 * Builds a raw classic-BPF filter for `setpriv --seccomp-filter`.
 *
 * The filter is a denylist: everything not explicitly blocked is allowed,
 * which keeps compatibility with Node.js and the pinned Unkernel runtime.
 * `clone3` reports ENOSYS so glibc uses `clone` for threads; `clone` is
 * allowed only without namespace-creation flags.
 */
export function buildSeccompFilter(arch: string): Buffer {
  if (arch !== "x64") {
    throw new TypeError("The hardened seccomp filter supports x64 hosts only.");
  }
  const instructions: SeccompInstruction[] = [{ code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 0 }];
  for (const nr of BLOCKED_X64_SYSCALLS) {
    instructions.push({ code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: nr });
    instructions.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_PROCESS });
  }
  for (const nr of ERRNO_X64_SYSCALLS) {
    instructions.push({ code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: nr });
    instructions.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO | ENOSYS });
  }
  // clone(2): namespace flags are encoded in arg0, which lives at offset 16.
  instructions.push({ code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: 56 });
  instructions.push({ code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 16 });
  instructions.push({ code: BPF_ALU_AND_K, jt: 0, jf: 0, k: CLONE_NAMESPACE_FLAGS });
  instructions.push({ code: BPF_JMP_JEQ_K, jt: 1, jf: 0, k: 0 });
  instructions.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_PROCESS });
  instructions.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ALLOW });
  return encodeSeccompInstructions(instructions);
}
