//go:build linux

package jobs

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"bocal/guest/agent/internal/gsp"
	"bocal/guest/agent/internal/workspace"
)

const (
	cgroup2SuperMagic  = 0x63677270
	cgroupRemoveDir    = 0x200
	cgroupPollInterval = 10 * time.Millisecond
	stopTimeout        = 2 * time.Second
	processWaitTimeout = 500 * time.Millisecond
	commandWaitDelay   = 250 * time.Millisecond
)

type Request = gsp.ExecStartPayload

func execCredential(root bool) syscall.Credential {
	if root {
		return syscall.Credential{Uid: 0, Gid: 0}
	}
	return syscall.Credential{Uid: uint32(commandUID), Gid: uint32(commandGID)}
}

type ChunkEvent struct {
	JobID  string `json:"job_id"`
	Stream string `json:"stream"`
	Seq    uint32 `json:"seq"`
	Data   []byte `json:"data_b64"`
}

type JobResult struct {
	JobID           string      `json:"job_id"`
	ExitCode        *int        `json:"exit_code"`
	Signal          *int        `json:"signal"`
	DurationMS      int64       `json:"duration_ms"`
	Termination     Termination `json:"termination"`
	StdoutBytes     int64       `json:"stdout_bytes"`
	StderrBytes     int64       `json:"stderr_bytes"`
	StdoutTruncated bool        `json:"stdout_truncated"`
	StderrTruncated bool        `json:"stderr_truncated"`
}

type Handle struct {
	Events <-chan ChunkEvent
	Result <-chan JobResult
}

type Manager struct {
	mu        sync.Mutex
	cgroups   *cgroupManager
	workspace *workspace.Root
	active    *runningJob
	poisoned  bool
	closed    bool
}

type runningJob struct {
	request  Request
	arbiter  *stopArbiter
	events   chan ChunkEvent
	result   chan JobResult
	done     chan struct{}
	started  time.Time
	deadline time.Time
}

type processWait struct {
	err         error
	termination Termination
}

type cgroupStopper interface {
	kill(context.Context) error
	waitEmpty(context.Context) error
}

type cgroupManager struct {
	mu     sync.Mutex
	rootFD int
	closed bool
}

type cgroupGroup struct {
	rootFD int
	dirFD  int
	name   string
	mu     sync.Mutex
	closed bool
}

func NewManager(workspaceRoot *workspace.Root, cgroupJobsPath string) (*Manager, error) {
	if workspaceRoot == nil {
		return nil, ErrInvalidRequest
	}
	cgroups, err := openCgroupManager(cgroupJobsPath)
	if err != nil {
		return nil, err
	}
	return &Manager{cgroups: cgroups, workspace: workspaceRoot}, nil
}

func (m *Manager) Start(request Request) (*Handle, error) {
	if m == nil || m.workspace == nil || m.cgroups == nil {
		return nil, ErrCgroupUnavailable
	}
	if err := validExecRequest(request); err != nil {
		return nil, err
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, ErrManagerClosed
	}
	if m.poisoned {
		m.mu.Unlock()
		return nil, ErrRuntimeLost
	}
	if m.active != nil {
		m.mu.Unlock()
		return nil, ErrJobActive
	}
	m.mu.Unlock()
	relativeCWD, err := relativeWorkspaceDirectory(request.CWD)
	if err != nil {
		return nil, err
	}
	cwd, err := m.workspace.OpenDirectory(relativeCWD)
	if err != nil {
		return nil, err
	}
	environment, err := buildEnvironment(request.CWD, request.Env)
	if err != nil {
		_ = cwd.Close()
		return nil, err
	}

	started := time.Now()
	job := &runningJob{
		request:  request,
		arbiter:  newStopArbiter(),
		events:   make(chan ChunkEvent, eventCapacity(request.MaxOutputBytes)),
		result:   make(chan JobResult, 1),
		done:     make(chan struct{}),
		started:  started,
		deadline: started.Add(time.Duration(request.TimeoutMS) * time.Millisecond),
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = cwd.Close()
		return nil, ErrManagerClosed
	}
	if m.poisoned {
		m.mu.Unlock()
		_ = cwd.Close()
		return nil, ErrRuntimeLost
	}
	if m.active != nil {
		m.mu.Unlock()
		_ = cwd.Close()
		return nil, ErrJobActive
	}
	m.active = job
	m.mu.Unlock()

	group, err := m.cgroups.create(request.JobID, maxProcesses)
	if err != nil {
		m.finishStart(job, false)
		_ = cwd.Close()
		return nil, err
	}

	stdout := newBoundedCapture(request.MaxOutputBytes)
	stderr := newBoundedCapture(request.MaxOutputBytes)
	stdout.setEvents(request.JobID, "stdout", job.events)
	stderr.setEvents(request.JobID, "stderr", job.events)
	command := exec.Command("/bin/sh", "-c", request.Command)
	command.Dir = fmt.Sprintf("/proc/self/fd/%d", cwd.Fd())
	command.Env = environment
	command.Stdout = stdout
	command.Stderr = stderr
	command.WaitDelay = commandWaitDelay
	credential := execCredential(request.Root)
	command.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
		Credential: &credential,
		UseCgroupFD: true,
		CgroupFD:    group.fd(),
	}
	startErr := command.Start()
	closeCWDErr := cwd.Close()
	if startErr != nil {
		cleanupErr := cleanupCgroup(group, stopTimeout)
		m.finishStart(job, cleanupErr != nil)
		return nil, errors.Join(startErr, closeCWDErr, cleanupErr)
	}
	if closeCWDErr != nil {
		job.arbiter.requestStop(TerminationCancelled)
	}
	go m.run(job, command, group, stdout, stderr, closeCWDErr)

	return &Handle{Events: job.events, Result: job.result}, nil
}

func (m *Manager) Cancel(jobID string) (bool, error) {
	if m == nil {
		return false, ErrManagerClosed
	}
	m.mu.Lock()
	job := m.active
	if job == nil || job.request.JobID != jobID {
		m.mu.Unlock()
		return false, ErrJobNotFound
	}
	m.mu.Unlock()
	return job.arbiter.requestStop(TerminationCancelled), nil
}

func (m *Manager) Busy() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.active != nil || m.poisoned
}

func (m *Manager) Close(ctx context.Context) error {
	m.mu.Lock()
	m.closed = true
	job := m.active
	m.mu.Unlock()
	if job != nil {
		job.arbiter.requestStop(TerminationCancelled)
		select {
		case <-job.done:
		case <-ctx.Done():
			return errors.Join(ErrStopUnconfirmed, ctx.Err())
		}
	}
	m.mu.Lock()
	poisoned := m.poisoned
	m.mu.Unlock()
	if poisoned {
		return ErrRuntimeLost
	}
	return m.cgroups.close()
}

func (m *Manager) run(job *runningJob, command *exec.Cmd, group *cgroupGroup, stdout, stderr *boundedCapture, startWarning error) {
	waited := make(chan processWait, 1)
	go func() {
		err := command.Wait()
		if time.Now().After(job.deadline) {
			job.arbiter.requestStop(TerminationTimeout)
		}
		waited <- processWait{err: err, termination: job.arbiter.finish()}
	}()
	timeout := time.AfterFunc(time.Until(job.deadline), func() {
		job.arbiter.requestStop(TerminationTimeout)
	})

	var process processWait
	processReady := false
	select {
	case process = <-waited:
		processReady = true
	case <-job.arbiter.stopSignal():
		process.termination = job.arbiter.finish()
	}
	timeout.Stop()

	cleanupErr := cleanupCgroup(group, stopTimeout)
	if !processReady {
		processReady = receiveProcessWait(waited, processWaitTimeout, &process)
	}
	if !processReady && command.Process != nil {
		_ = command.Process.Kill()
		processReady = receiveProcessWait(waited, commandWaitDelay, &process)
	}
	if startWarning != nil {
		cleanupErr = errors.Join(cleanupErr, startWarning)
	}
	if !processReady {
		cleanupErr = errors.Join(cleanupErr, ErrStopUnconfirmed)
	}
	if processReady {
		cleanupErr = errors.Join(cleanupErr, reapOrphanedChildren())
	}
	poisoned := cleanupErr != nil
	stdout.closeOutput()
	stderr.closeOutput()
	stdoutResult := stdout.snapshot()
	stderrResult := stderr.snapshot()
	result := makeJobResult(job, command, process, cleanupErr, stdoutResult, stderrResult)
	close(job.events)
	job.result <- result
	close(job.result)
	m.finishStart(job, poisoned)
	close(job.done)
}

func makeJobResult(job *runningJob, command *exec.Cmd, process processWait, cleanupErr error, stdout, stderr capturedOutput) JobResult {
	result := JobResult{
		JobID:           job.request.JobID,
		DurationMS:      time.Since(job.started).Milliseconds(),
		Termination:     process.termination,
		StdoutBytes:     stdout.totalBytes,
		StderrBytes:     stderr.totalBytes,
		StdoutTruncated: stdout.truncated,
		StderrTruncated: stderr.truncated,
	}
	if cleanupErr != nil {
		result.Termination = TerminationRuntimeLost
		return result
	}
	if command.ProcessState == nil {
		result.Termination = TerminationRuntimeLost
		return result
	}
	exitCode, signal, ok := processStatus(command)
	if !ok {
		result.Termination = TerminationRuntimeLost
		return result
	}
	if result.Termination == TerminationNormal {
		if signal != nil {
			result.Termination = TerminationSignal
			result.Signal = signal
		} else {
			result.ExitCode = &exitCode
		}
	} else if signal != nil {
		result.Signal = signal
	}
	_ = process.err // A non-zero shell exit is a normal, structured result.
	return result
}

func eventCapacity(maxBytes int64) int {
	perStream := int((maxBytes + outputChunkBytes - 1) / outputChunkBytes)
	return perStream * 2
}

func receiveProcessWait(waited <-chan processWait, timeout time.Duration, result *processWait) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case *result = <-waited:
		return true
	case <-timer.C:
		return false
	}
}

func (m *Manager) finishStart(job *runningJob, poisoned bool) {
	m.mu.Lock()
	if m.active == job {
		m.active = nil
	}
	if poisoned {
		m.poisoned = true
	}
	m.mu.Unlock()
}

func openCgroupManager(path string) (*cgroupManager, error) {
	if path == "" {
		return nil, ErrCgroupUnavailable
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, errors.Join(ErrCgroupUnavailable, err)
	}
	stat := &syscall.Stat_t{}
	var filesystem syscall.Statfs_t
	if syscall.Fstat(fd, stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFDIR || stat.Uid != 0 || stat.Mode&0o077 != 0 ||
		syscall.Fstatfs(fd, &filesystem) != nil || uint64(filesystem.Type) != cgroup2SuperMagic {
		_ = syscall.Close(fd)
		return nil, ErrCgroupUnavailable
	}
	controllers, err := readFileAt(fd, "cgroup.controllers", 4_096)
	if err != nil || !containsField(string(controllers), "pids") {
		_ = syscall.Close(fd)
		return nil, ErrCgroupUnavailable
	}
	enabled, err := readFileAt(fd, "cgroup.subtree_control", 4_096)
	if err != nil || !containsField(string(enabled), "pids") {
		_ = syscall.Close(fd)
		return nil, ErrCgroupUnavailable
	}
	return &cgroupManager{rootFD: fd}, nil
}

func (m *cgroupManager) create(name string, processLimit int) (*cgroupGroup, error) {
	if !validJobID(name) || processLimit < 1 || processLimit > 64 {
		return nil, ErrInvalidRequest
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, ErrCgroupUnavailable
	}
	if err := syscall.Mkdirat(m.rootFD, name, 0o700); err != nil {
		return nil, errors.Join(ErrCgroupUnavailable, err)
	}
	dirFD, err := syscall.Openat(m.rootFD, name, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		_ = unlinkAtDir(m.rootFD, name)
		return nil, errors.Join(ErrCgroupUnavailable, err)
	}
	group := &cgroupGroup{rootFD: m.rootFD, dirFD: dirFD, name: name}
	if err := writeFileAt(dirFD, "pids.max", strconv.Itoa(processLimit)); err != nil {
		_ = group.close(true)
		return nil, errors.Join(ErrCgroupUnavailable, err)
	}
	if err := verifyCgroupControls(dirFD); err != nil {
		_ = group.close(true)
		return nil, errors.Join(ErrCgroupUnavailable, err)
	}
	return group, nil
}

func (m *cgroupManager) close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil
	}
	m.closed = true
	return syscall.Close(m.rootFD)
}

func (g *cgroupGroup) fd() int { return g.dirFD }

func verifyCgroupControls(dirFD int) error {
	events, err := readFileAt(dirFD, "cgroup.events", 4_096)
	if err != nil {
		return err
	}
	populated, found := cgroupEventValue(string(events), "populated")
	if !found || populated != 0 {
		return ErrCgroupUnavailable
	}
	killFD, err := syscall.Openat(dirFD, "cgroup.kill", syscall.O_WRONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	return syscall.Close(killFD)
}

func (g *cgroupGroup) kill(context.Context) error {
	return writeFileAt(g.dirFD, "cgroup.kill", "1")
}

func (g *cgroupGroup) waitEmpty(ctx context.Context) error {
	for {
		events, err := readFileAt(g.dirFD, "cgroup.events", 4_096)
		if err != nil {
			return err
		}
		populated, found := cgroupEventValue(string(events), "populated")
		if !found {
			return ErrStopUnconfirmed
		}
		if populated == 0 {
			return nil
		}
		timer := time.NewTimer(cgroupPollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (g *cgroupGroup) close(remove bool) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return nil
	}
	g.closed = true
	closeErr := syscall.Close(g.dirFD)
	if remove {
		if err := unlinkAtDir(g.rootFD, g.name); err != nil {
			return errors.Join(closeErr, err)
		}
	}
	return closeErr
}

func cleanupCgroup(group *cgroupGroup, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	stopErr := stopAndConfirm(ctx, group)
	closeErr := group.close(stopErr == nil)
	return errors.Join(stopErr, closeErr)
}

func stopAndConfirm(ctx context.Context, group cgroupStopper) error {
	killErr := group.kill(ctx)
	waitErr := group.waitEmpty(ctx)
	if waitErr == nil {
		return nil
	}
	return errors.Join(ErrStopUnconfirmed, killErr, waitErr)
}

func writeFileAt(dirFD int, name, value string) error {
	fd, err := syscall.Openat(dirFD, name, syscall.O_WRONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(fd), name)
	data := []byte(value + "\n")
	var writeErr error
	for len(data) > 0 {
		written, err := file.Write(data)
		if written > 0 {
			data = data[written:]
		}
		if err != nil {
			writeErr = err
			break
		}
		if written == 0 {
			writeErr = io.ErrShortWrite
			break
		}
	}
	closeErr := file.Close()
	return errors.Join(writeErr, closeErr)
}

func readFileAt(dirFD int, name string, maxBytes int64) ([]byte, error) {
	fd, err := syscall.Openat(dirFD, name, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), name)
	data, readErr := io.ReadAll(io.LimitReader(file, maxBytes+1))
	closeErr := file.Close()
	if int64(len(data)) > maxBytes {
		return nil, errors.Join(readErr, closeErr, ErrCgroupUnavailable)
	}
	return data, errors.Join(readErr, closeErr)
}

func unlinkAtDir(dirFD int, name string) error {
	path, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall(syscall.SYS_UNLINKAT, uintptr(dirFD), uintptr(unsafe.Pointer(path)), cgroupRemoveDir)
	runtime.KeepAlive(path)
	if errno != 0 {
		return errno
	}
	return nil
}

func containsField(value, field string) bool {
	for _, candidate := range strings.Fields(value) {
		if candidate == field {
			return true
		}
	}
	return false
}

func cgroupEventValue(value, name string) (int, bool) {
	for _, line := range strings.Split(value, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || fields[0] != name {
			continue
		}
		parsed, err := strconv.Atoi(fields[1])
		return parsed, err == nil && parsed >= 0
	}
	return 0, false
}

func processStatus(command *exec.Cmd) (int, *int, bool) {
	if command.ProcessState == nil {
		return 0, nil, false
	}
	status, ok := command.ProcessState.Sys().(syscall.WaitStatus)
	if !ok {
		return 0, nil, false
	}
	if status.Signaled() {
		signal := int(status.Signal())
		return 0, &signal, true
	}
	if status.Exited() {
		return status.ExitStatus(), nil, true
	}
	return 0, nil, false
}

func reapOrphanedChildren() error {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if errors.Is(err, syscall.ECHILD) || (err == nil && pid == 0) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
