import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/index.js";
import { type CliOutput, writeCliDiagnostic, writeCliOutput } from "../src/output.js";

describe("CLI output modes", () => {
  it("shows readable checks by default and preserves the payload with --json", () => {
    const report = {
      ready: true,
      checks: [{ name: "host_isolation", status: "ok" as const, detail: "Worker active." }],
    };
    const lines: string[] = [];

    writeCliOutput((line) => lines.push(line), false, { kind: "doctor", data: report });
    expect(lines[0]).toContain("Bocal: ready");
    expect(lines[0]).toContain("host isolation");
    expect(lines[0]).not.toContain('"checks"');

    writeCliOutput((line) => lines.push(line), true, { kind: "doctor", data: report });
    expect(JSON.parse(lines[1] ?? "")).toEqual(report);
  });

  it("renders a list as a table and decodes text file contents", () => {
    const lines: string[] = [];
    writeCliOutput((line) => lines.push(line), false, {
      kind: "image-list",
      data: [
        {
          id: "bocal-unkernel-aarch64-v1",
          arch: "aarch64",
          runtime: "unkernel",
          status: "verified",
        },
      ],
    });
    expect(lines[0]).toContain("ID  ");
    expect(lines[0]).toContain("bocal-unkernel-aarch64-v1");

    const file = {
      path: "/workspace/hello.txt",
      data_b64: Buffer.from("hello\n").toString("base64"),
      size_bytes: 6,
      sha256: "a".repeat(64),
    };
    writeCliOutput((line) => lines.push(line), false, { kind: "sandbox-file-read", data: file });
    expect(lines[1]).toContain("Content:\nhello\n");
    expect(lines[1]).not.toContain(file.data_b64);
    writeCliOutput((line) => lines.push(line), true, { kind: "sandbox-file-read", data: file });
    expect(JSON.parse(lines[2] ?? "")).toEqual(file);
  });

  it("uses human diagnostics unless --json is selected", () => {
    const lines: string[] = [];
    const diagnostic = {
      event: "cli.error" as const,
      command: "image doctor",
      code: "INVALID_ARGUMENT",
      detail: "Unknown image action: doctor.",
    };
    writeCliDiagnostic((line) => lines.push(line), false, diagnostic);
    writeCliDiagnostic((line) => lines.push(line), true, diagnostic);
    expect(lines[0]).toBe("bocal: Unknown image action: doctor. [INVALID_ARGUMENT]");
    expect(JSON.parse(lines[1] ?? "")).toEqual(diagnostic);
  });

  it("identifies an invalid command in a JSON diagnostic", async () => {
    const effectiveUid = vi.spyOn(process, "geteuid").mockReturnValue(1000);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(runCli(["image", "doctor", "--json"])).resolves.toBe(1);
      expect(JSON.parse(String(stderrWrite.mock.calls.at(-1)?.[0]))).toMatchObject({
        event: "cli.error",
        command: "image doctor",
        code: "INVALID_ARGUMENT",
      });
    } finally {
      effectiveUid.mockRestore();
      stderrWrite.mockRestore();
    }
  });
});

it("renders every structured command result as text and preserves JSON data", () => {
  const sandbox = {
    sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
    runtime: "unkernel",
    image: "bocal-unkernel-aarch64-v1",
    arch: "aarch64",
    state: "ready" as const,
    capabilities: [],
    created_at: "2026-12-01T00:00:00Z",
    expires_at: "2026-12-01T00:15:00Z",
    limits: {
      memory_mib: 128,
      ttl_ms: 900_000,
      max_exec_ms: 10_000,
      max_output_bytes: 262_144,
      max_file_bytes: 4_194_304,
      workspace_bytes: 67_108_864,
      max_processes: 64,
    },
  };
  const image = {
    verified: true as const,
    id: sandbox.image,
    arch: sandbox.arch,
    runtime: sandbox.runtime,
    imageDigest: "a".repeat(64),
    manifestSha256: "b".repeat(64),
    directory: "/tmp/bocal/images",
    assets: [{ file: "bocal.erofs", sizeBytes: 123, sha256: "c".repeat(64) }],
  };
  const file = {
    path: "/workspace/a.txt",
    size_bytes: 5,
    sha256: "d".repeat(64),
  };
  const jobId = "4ce96a0f-d5bc-4d8d-81d4-077b2b93ef6b";
  const cases: Array<{ output: CliOutput; marker: string }> = [
    { output: { kind: "doctor", data: { ready: true, checks: [] } }, marker: "Bocal: ready" },
    { output: { kind: "image-list", data: [] }, marker: "No cached images." },
    { output: { kind: "image-fetched", data: image }, marker: "fetched and verified" },
    { output: { kind: "image-verified", data: image }, marker: "Image verified" },
    { output: { kind: "daemon", data: { active: true, pid: 123 } }, marker: "Daemon: running" },
    { output: { kind: "sandbox-create", data: { sandbox } }, marker: "Created\nSandbox" },
    {
      output: { kind: "sandbox-list", data: { sandboxes: [sandbox], next_cursor: null } },
      marker: "STATE",
    },
    {
      output: {
        kind: "sandbox-status",
        data: { sandbox, active_job_id: null, last_error: null },
      },
      marker: "State: ready",
    },
    {
      output: {
        kind: "sandbox-destroy",
        data: { sandbox_id: sandbox.sandbox_id, state: "destroyed" },
      },
      marker: "destroyed",
    },
    { output: { kind: "sandbox-exec", data: { job_id: jobId, state: "queued" } }, marker: "Job" },
    {
      output: {
        kind: "sandbox-job-status",
        data: {
          job_id: jobId,
          state: "succeeded",
          result: {
            job_id: jobId,
            state: "succeeded",
            exit_code: 0,
            signal: null,
            duration_ms: 10,
            stdout_b64: Buffer.from("hello\n").toString("base64"),
            stderr_b64: "",
            stdout_bytes: 6,
            stderr_bytes: 0,
            stdout_truncated: false,
            stderr_truncated: false,
            termination: "normal",
          },
          error: null,
        },
      },
      marker: "Stdout:\nhello",
    },
    {
      output: {
        kind: "sandbox-job-cancel",
        data: { job_id: jobId, state: "cancelled", cancel_requested: true },
      },
      marker: "cancellation requested",
    },
    {
      output: {
        kind: "sandbox-file-read",
        data: { ...file, data_b64: Buffer.from("hello").toString("base64") },
      },
      marker: "Content:\nhello",
    },
    { output: { kind: "sandbox-file-write", data: file }, marker: "Wrote /workspace/a.txt" },
    {
      output: {
        kind: "sandbox-file-list",
        data: { entries: [{ name: "a.txt", type: "file", size_bytes: 5 }], next_cursor: null },
      },
      marker: "NAME",
    },
  ];

  expect(cases).toHaveLength(15);
  for (const { output, marker } of cases) {
    const lines: string[] = [];
    writeCliOutput((line) => lines.push(line), false, output);
    writeCliOutput((line) => lines.push(line), true, output);
    expect(lines[0], output.kind).toContain(marker);
    expect(lines[0], output.kind).not.toMatch(/^\s*[[{]/);
    expect(JSON.parse(lines[1] ?? ""), output.kind).toEqual(output.data);
  }
});

describe("repository output kinds", () => {
  it("renders repo open, diff and apply in human and JSON modes", () => {
    const write = vi.fn();
    writeCliOutput(write, false, {
      kind: "sandbox-repo-open",
      data: {
        sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        source: "demo",
        repo_digest: "ab".repeat(32),
        files: 2,
        bytes: 9,
        skipped: [{ path: "/workspace/.git", reason: "ignored" }],
        skipped_truncated: false,
        elapsed_ms: 12,
      },
    });
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining("demo"),
    );
    expect(write).toHaveBeenCalledWith(expect.stringContaining(".git (ignored)"));

    write.mockClear();
    writeCliOutput(write, false, {
      kind: "sandbox-repo-diff",
      data: {
        sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        repo_digest: "ab".repeat(32),
        workspace_digest: "cd".repeat(32),
        changes: [{ path: "/workspace/notes.md", kind: "modified" }],
        truncated: false,
        diff_bytes: 42,
      },
    });
    expect(write).toHaveBeenCalledWith(expect.stringContaining("modified /workspace/notes.md"));

    write.mockClear();
    writeCliOutput(write, true, {
      kind: "sandbox-repo-apply",
      data: {
        sandbox_id: "6bf622f0-a9c1-4b38-81b0-9b5c124a43cb",
        written: 1,
        deleted: 0,
        bytes: 4,
        relative_paths: ["notes.md"],
        truncated: false,
      },
    });
    expect(write).toHaveBeenCalledWith(expect.stringContaining('"written":1'));
  });
});
