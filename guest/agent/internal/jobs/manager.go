//go:build linux

package jobs

import (
	"errors"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	commandUID            = 1000
	commandGID            = 1000
	maxProcesses          = 32
	maxEnvironmentEntries = 32
	maxEnvironmentBytes   = 16_384
	maxEnvironmentValue   = 4_096
	maxCommandBytes       = 16_384
	maxOutputBytes        = 262_144
	maxPathBytes          = 1_024
	outputChunkBytes      = 16_384
)

var (
	ErrInvalidRequest     = errors.New("invalid guest job request")
	ErrInvalidEnvironment = errors.New("invalid guest job environment")
	ErrJobActive          = errors.New("a guest job is already active")
	ErrJobNotFound        = errors.New("guest job not found")
	ErrManagerClosed      = errors.New("guest job manager is closed")
	ErrRuntimeLost        = errors.New("guest job runtime is no longer trustworthy")
	ErrCgroupUnavailable  = errors.New("required cgroup v2 controls are unavailable")
	ErrStopUnconfirmed    = errors.New("guest job stop could not be confirmed")
)

type Termination string

const (
	TerminationNormal      Termination = "normal"
	TerminationSignal      Termination = "signal"
	TerminationCancelled   Termination = "cancelled"
	TerminationTimeout     Termination = "timeout"
	TerminationRuntimeLost Termination = "runtime_lost"
)

var environmentNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

var reservedEnvironmentNames = map[string]struct{}{
	"PATH": {}, "HOME": {}, "SHELL": {}, "TMPDIR": {}, "PWD": {}, "OLDPWD": {}, "IFS": {},
	"ENV": {}, "BASH_ENV": {}, "BASHOPTS": {}, "SHELLOPTS": {}, "BASH_XTRACEFD": {},
	"CDPATH": {}, "GLOBIGNORE": {}, "PROMPT_COMMAND": {}, "LD_PRELOAD": {}, "LD_LIBRARY_PATH": {},
	"LD_AUDIT": {}, "LD_DEBUG": {}, "LD_BIND_NOW": {}, "LD_ORIGIN_PATH": {}, "GCONV_PATH": {},
	"NODE_OPTIONS": {}, "NODE_PATH": {}, "PYTHONPATH": {}, "PYTHONHOME": {}, "LANG": {},
	"LC_ALL": {}, "LC_CTYPE": {}, "LC_MESSAGES": {}, "TZ": {},
}

type capturedOutput struct {
	data       []byte
	totalBytes int64
	truncated  bool
}

type boundedCapture struct {
	mu      sync.Mutex
	limit   int64
	data    []byte
	total   int64
	jobID   string
	stream  string
	events  chan<- ChunkEvent
	pending []byte
	nextSeq uint32
	closed  bool
}

func newBoundedCapture(limit int64) *boundedCapture {
	if limit < 0 {
		limit = 0
	}
	if limit > maxOutputBytes {
		limit = maxOutputBytes
	}
	return &boundedCapture{limit: limit, data: make([]byte, 0, int(limit))}
}

func (c *boundedCapture) Write(data []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return len(data), nil
	}
	if int64(len(data)) > math.MaxInt64-c.total {
		c.total = math.MaxInt64
	} else {
		c.total += int64(len(data))
	}
	remaining := c.limit - int64(len(c.data))
	if remaining > 0 {
		retained := len(data)
		if int64(retained) > remaining {
			retained = int(remaining)
		}
		c.data = append(c.data, data[:retained]...)
		if c.events != nil {
			c.pending = append(c.pending, data[:retained]...)
			for len(c.pending) >= outputChunkBytes {
				c.writeChunk(c.pending[:outputChunkBytes])
				c.pending = c.pending[outputChunkBytes:]
			}
		}
	}
	return len(data), nil
}

func (c *boundedCapture) setEvents(jobID, stream string, events chan<- ChunkEvent) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.jobID = jobID
	c.stream = stream
	c.events = events
}

func (c *boundedCapture) closeOutput() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	if len(c.pending) > 0 {
		c.writeChunk(c.pending)
		c.pending = nil
	}
	c.closed = true
}

func (c *boundedCapture) writeChunk(data []byte) {
	c.events <- ChunkEvent{
		JobID:  c.jobID,
		Stream: c.stream,
		Seq:    c.nextSeq,
		Data:   append([]byte(nil), data...),
	}
	c.nextSeq++
}

func (c *boundedCapture) snapshot() capturedOutput {
	c.mu.Lock()
	defer c.mu.Unlock()
	data := append([]byte(nil), c.data...)
	return capturedOutput{data: data, totalBytes: c.total, truncated: c.total > int64(len(c.data))}
}

func buildEnvironment(cwd string, supplied map[string]string) ([]string, error) {
	if !validGuestWorkingDirectory(cwd) || len(supplied) > maxEnvironmentEntries {
		return nil, ErrInvalidEnvironment
	}

	names := make([]string, 0, len(supplied))
	totalBytes := 0
	for name, value := range supplied {
		if !environmentNamePattern.MatchString(name) || !utf8.ValidString(value) || len(value) > maxEnvironmentValue ||
			strings.ContainsRune(value, '\x00') {
			return nil, ErrInvalidEnvironment
		}
		if _, reserved := reservedEnvironmentNames[name]; reserved {
			return nil, ErrInvalidEnvironment
		}
		totalBytes += len(name) + 1 + len(value)
		if totalBytes > maxEnvironmentBytes {
			return nil, ErrInvalidEnvironment
		}
		names = append(names, name)
	}
	sort.Strings(names)

	environment := []string{
		"PATH=/bin:/usr/bin",
		"HOME=/tmp/bocal-home",
		"SHELL=/bin/sh",
		"TMPDIR=/tmp",
		"LANG=C",
		"LC_ALL=C",
		"TZ=UTC",
		"PWD=" + cwd,
	}
	for _, name := range names {
		environment = append(environment, name+"="+supplied[name])
	}
	return environment, nil
}

func validGuestWorkingDirectory(value string) bool {
	if !utf8.ValidString(value) || len(value) > maxPathBytes || strings.ContainsAny(value, "\x00\\") {
		return false
	}
	if value == "/workspace" {
		return true
	}
	if !strings.HasPrefix(value, "/workspace/") {
		return false
	}
	for _, component := range strings.Split(value[len("/workspace/"):], "/") {
		if component == "" || component == "." || component == ".." {
			return false
		}
	}
	return true
}

func relativeWorkspaceDirectory(value string) (string, error) {
	if !validGuestWorkingDirectory(value) {
		return "", ErrInvalidRequest
	}
	if value == "/workspace" {
		return "", nil
	}
	return strings.TrimPrefix(value, "/workspace/"), nil
}

func validExecRequest(request Request) error {
	if !validJobID(request.JobID) || !utf8.ValidString(request.Command) || len(request.Command) > maxCommandBytes ||
		strings.ContainsRune(request.Command, '\x00') || !validGuestWorkingDirectory(request.CWD) || request.TimeoutMS < 1 || request.TimeoutMS > 60_000 ||
		request.MaxOutputBytes < 1 || request.MaxOutputBytes > maxOutputBytes {
		return ErrInvalidRequest
	}
	// Guest root must never read Bocal's private control state, even though it
	// can otherwise reach every guest path.
	if request.Root && (strings.Contains(request.Command, ".bocal-control") ||
		strings.HasPrefix(strings.TrimPrefix(request.CWD, "/workspace/"), ".bocal-control")) {
		return ErrInvalidRequest
	}
	if _, err := buildEnvironment(request.CWD, request.Env); err != nil {
		return err
	}
	return nil
}

func validJobID(value string) bool {
	if len(value) != 36 {
		return false
	}
	for index, char := range value {
		switch index {
		case 8, 13, 18, 23:
			if char != '-' {
				return false
			}
		default:
			if !(char >= '0' && char <= '9') && !(char >= 'a' && char <= 'f') && !(char >= 'A' && char <= 'F') {
				return false
			}
		}
	}
	return true
}

type stopArbiter struct {
	mu      sync.Mutex
	reason  Termination
	done    bool
	stopped chan struct{}
}

func newStopArbiter() *stopArbiter {
	return &stopArbiter{stopped: make(chan struct{})}
}

func (a *stopArbiter) requestStop(reason Termination) bool {
	if reason != TerminationCancelled && reason != TerminationTimeout {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.done || a.reason != "" {
		return false
	}
	a.reason = reason
	close(a.stopped)
	return true
}

func (a *stopArbiter) finish() Termination {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.done = true
	if a.reason == "" {
		a.reason = TerminationNormal
	}
	return a.reason
}

func (a *stopArbiter) stopSignal() <-chan struct{} {
	return a.stopped
}
