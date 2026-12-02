package jobs

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestExecCredentialUsesGuestRootOnlyWhenRequested(t *testing.T) {
	unprivileged := execCredential(false)
	if unprivileged.Uid != commandUID || unprivileged.Gid != commandGID {
		t.Fatalf("unprivileged credential = %#v; want %d/%d", unprivileged, commandUID, commandGID)
	}
	privileged := execCredential(true)
	if privileged.Uid != 0 || privileged.Gid != 0 {
		t.Fatalf("root credential = %#v; want 0/0", privileged)
	}
}

func TestValidExecRequestDeniesRootAccessToBocalControl(t *testing.T) {
	base := Request{
		JobID:          "0ec63b83-9b29-4f2b-8dd7-7b4e0ed4b4aa",
		Command:        "id -u",
		CWD:            "/workspace",
		Env:            map[string]string{},
		TimeoutMS:      10_000,
		MaxOutputBytes: 65_536,
		Root:           true,
	}
	if err := validExecRequest(base); err != nil {
		t.Fatalf("validExecRequest(root) error = %v", err)
	}
	denied := base
	denied.Command = "cat /workspace/.bocal-control/staging/token"
	if err := validExecRequest(denied); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("validExecRequest(control path) error = %v; want ErrInvalidRequest", err)
	}
	deniedCWD := base
	deniedCWD.CWD = "/workspace/.bocal-control"
	if err := validExecRequest(deniedCWD); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("validExecRequest(control cwd) error = %v; want ErrInvalidRequest", err)
	}
}

func TestBoundedCaptureCountsAllBytesAndKeepsBinaryPrefix(t *testing.T) {
	capture := newBoundedCapture(5)
	first := []byte{0x00, 0xff, 0x01, 0x02}
	second := []byte{0x03, 0x04, 0x05}
	if written, err := capture.Write(first); err != nil || written != len(first) {
		t.Fatalf("Write(first) = %d, %v; want %d, nil", written, err, len(first))
	}
	if written, err := capture.Write(second); err != nil || written != len(second) {
		t.Fatalf("Write(second) = %d, %v; want %d, nil", written, err, len(second))
	}

	result := capture.snapshot()
	if !bytes.Equal(result.data, []byte{0x00, 0xff, 0x01, 0x02, 0x03}) {
		t.Fatalf("captured prefix = %v", result.data)
	}
	if result.totalBytes != 7 || !result.truncated {
		t.Fatalf("capture counts = (%d, %v); want (7, true)", result.totalBytes, result.truncated)
	}
}

func TestBoundedCaptureStreamsChunksWithinTheProtocolLimit(t *testing.T) {
	data := bytes.Repeat([]byte{0xff}, outputChunkBytes)
	events := make(chan ChunkEvent, 2)
	capture := newBoundedCapture(outputChunkBytes + 1)
	capture.setEvents("c5b58e90-4c93-4a86-aac2-3639a20143d2", "stdout", events)
	if _, err := capture.Write(data); err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 {
		t.Fatalf("events before final flush = %d; want one full chunk", len(events))
	}
	if _, err := capture.Write([]byte{0x01, 0x02}); err != nil {
		t.Fatal(err)
	}
	capture.closeOutput()

	first := <-events
	second := <-events
	if first.Seq != 0 || len(first.Data) != outputChunkBytes || len(first.Data) > outputChunkBytes {
		t.Fatalf("first event seq/size = %d/%d", first.Seq, len(first.Data))
	}
	if second.Seq != 1 || !bytes.Equal(second.Data, []byte{0x01}) {
		t.Fatalf("second event = %#v; want seq 1 and retained byte 0x01", second)
	}
	result := capture.snapshot()
	if result.totalBytes != int64(outputChunkBytes+2) || !result.truncated || len(result.data) != outputChunkBytes+1 {
		t.Fatalf("capture result = (%d bytes, %d total, truncated=%v)", len(result.data), result.totalBytes, result.truncated)
	}
}

func TestEnvironmentIsExplicitAndRejectsReservedNames(t *testing.T) {
	environment, err := buildEnvironment("/workspace/project", map[string]string{"APP_MODE": "fast"})
	if err != nil {
		t.Fatalf("buildEnvironment(): %v", err)
	}
	joined := bytes.Join(stringBytes(environment), []byte("\n"))
	for _, fixed := range []string{"PATH=/bin:/usr/bin", "HOME=/tmp/bocal-home", "PWD=/workspace/project", "APP_MODE=fast"} {
		if !bytes.Contains(joined, []byte(fixed)) {
			t.Errorf("environment lacks %q: %q", fixed, joined)
		}
	}
	if bytes.Contains(joined, []byte("SECRET_FROM_HOST")) {
		t.Fatalf("environment unexpectedly inherits the host environment: %q", joined)
	}

	for _, key := range []string{
		"PATH", "HOME", "SHELL", "TMPDIR", "PWD", "OLDPWD", "IFS", "ENV", "BASH_ENV",
		"BASHOPTS", "SHELLOPTS", "BASH_XTRACEFD", "CDPATH", "GLOBIGNORE", "PROMPT_COMMAND",
		"LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "LD_DEBUG", "LD_BIND_NOW", "LD_ORIGIN_PATH",
		"GCONV_PATH", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "LANG", "LC_ALL",
		"LC_CTYPE", "LC_MESSAGES", "TZ",
	} {
		if _, err := buildEnvironment("/workspace", map[string]string{key: "attacker-value"}); !errors.Is(err, ErrInvalidEnvironment) {
			t.Errorf("buildEnvironment(%q) error = %v; want %v", key, err, ErrInvalidEnvironment)
		}
	}
	for _, invalid := range []map[string]string{
		{"1INVALID": "value"},
		{"APP": "contains\x00nul"},
		{string([]byte{0xff}): "invalid utf8"},
	} {
		if _, err := buildEnvironment("/workspace", invalid); !errors.Is(err, ErrInvalidEnvironment) {
			t.Errorf("buildEnvironment(%#v) error = %v; want %v", invalid, err, ErrInvalidEnvironment)
		}
	}
}

func TestEnvironmentBoundsEntryCountAndTotalBytes(t *testing.T) {
	tooMany := make(map[string]string, maxEnvironmentEntries+1)
	for index := range maxEnvironmentEntries + 1 {
		tooMany["APP_"+strconv.Itoa(index)] = "x"
	}
	if _, err := buildEnvironment("/workspace", tooMany); !errors.Is(err, ErrInvalidEnvironment) {
		t.Fatalf("too many environment entries error = %v; want %v", err, ErrInvalidEnvironment)
	}
	if _, err := buildEnvironment("/workspace", map[string]string{"APP": string(make([]byte, maxEnvironmentBytes))}); !errors.Is(err, ErrInvalidEnvironment) {
		t.Fatalf("oversized environment error = %v; want %v", err, ErrInvalidEnvironment)
	}
}

func TestExecRequestRejectsNULCommandAndNonCanonicalCWD(t *testing.T) {
	request := Request{
		JobID:          "c5b58e90-4c93-4a86-aac2-3639a20143d2",
		Command:        "true\x00false",
		CWD:            "/workspace",
		Env:            map[string]string{},
		TimeoutMS:      1000,
		MaxOutputBytes: 1024,
	}
	if err := validExecRequest(request); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("validExecRequest(NUL command) error = %v; want %v", err, ErrInvalidRequest)
	}
	request.Command = "true"
	request.CWD = "/workspace/../tmp"
	if err := validExecRequest(request); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("validExecRequest(unsafe cwd) error = %v; want %v", err, ErrInvalidRequest)
	}
}

func TestStopArbiterUsesFirstTerminalIntent(t *testing.T) {
	arbiter := newStopArbiter()
	if !arbiter.requestStop(TerminationTimeout) {
		t.Fatal("first timeout intent was rejected")
	}
	if arbiter.requestStop(TerminationCancelled) {
		t.Fatal("later cancellation replaced timeout intent")
	}
	if got := arbiter.finish(); got != TerminationTimeout {
		t.Fatalf("finish() = %q; want %q", got, TerminationTimeout)
	}
	if arbiter.requestStop(TerminationCancelled) {
		t.Fatal("stop intent after finish was accepted")
	}
}

func TestStopArbiterLetsNormalCompletionWin(t *testing.T) {
	arbiter := newStopArbiter()
	if got := arbiter.finish(); got != TerminationNormal {
		t.Fatalf("finish() = %q; want %q", got, TerminationNormal)
	}
	if arbiter.requestStop(TerminationTimeout) {
		t.Fatal("timeout replaced normal completion")
	}
}

func TestCgroupSetupRejectsAnOrdinaryDirectory(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "jobs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := openCgroupManager(filepath.Join(root, "jobs")); !errors.Is(err, ErrCgroupUnavailable) {
		t.Fatalf("openCgroupManager(ordinary directory) error = %v; want %v", err, ErrCgroupUnavailable)
	}
}

func TestCgroupCleanupRequiresConfirmedEmptyState(t *testing.T) {
	group := &fakeCgroupGroup{waitErr: errors.New("still populated")}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := stopAndConfirm(ctx, group); !errors.Is(err, ErrStopUnconfirmed) {
		t.Fatalf("stopAndConfirm() error = %v; want %v", err, ErrStopUnconfirmed)
	}
	if !group.killCalled || !group.waitCalled {
		t.Fatalf("stopAndConfirm() calls = kill:%v wait:%v; want both", group.killCalled, group.waitCalled)
	}
	job := &runningJob{
		request: Request{JobID: "c5b58e90-4c93-4a86-aac2-3639a20143d2"},
		started: time.Now(),
	}
	result := makeJobResult(job, &exec.Cmd{}, processWait{termination: TerminationNormal}, ErrStopUnconfirmed, capturedOutput{}, capturedOutput{})
	if result.Termination != TerminationRuntimeLost {
		t.Fatalf("unconfirmed cleanup termination = %q; want %q", result.Termination, TerminationRuntimeLost)
	}
}

func TestCgroupKillErrorIsAcceptedOnlyWhenEmptyStateIsConfirmed(t *testing.T) {
	group := &fakeCgroupGroup{killErr: errors.New("kill control unavailable")}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := stopAndConfirm(ctx, group); err != nil {
		t.Fatalf("stopAndConfirm(empty group) = %v; want nil", err)
	}
}

type fakeCgroupGroup struct {
	killErr    error
	waitErr    error
	killCalled bool
	waitCalled bool
}

func (g *fakeCgroupGroup) kill(context.Context) error {
	g.killCalled = true
	return g.killErr
}

func (g *fakeCgroupGroup) waitEmpty(context.Context) error {
	g.waitCalled = true
	return g.waitErr
}

func stringBytes(values []string) [][]byte {
	result := make([][]byte, len(values))
	for index, value := range values {
		result[index] = []byte(value)
	}
	return result
}
