//go:build linux

package workspace

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"sync"
	"syscall"
	"unicode/utf8"
)

const (
	MaxFileBytes   = 4_194_304
	MaxListEntries = 4_096
	MaxPathBytes   = 1_024
	MaxEntryName   = 255
	linuxOPath     = 0x200000
	controlDirName = ".bocal-control"
	stagingDirName = "staging"
)

var (
	ErrPathDenied         = errors.New("workspace path denied")
	ErrFileNotFound       = errors.New("workspace file not found")
	ErrFileExists         = errors.New("workspace file already exists")
	ErrInvalidArgument    = errors.New("invalid workspace argument")
	ErrTooLarge           = errors.New("workspace file exceeds limit")
	ErrTooManyEntries     = errors.New("workspace listing exceeds limit")
	ErrConflict           = errors.New("workspace changed during operation")
	ErrTransferActive     = errors.New("workspace transfer already active")
	ErrChunkSequence      = errors.New("workspace chunk sequence is invalid")
	ErrChunkTooLarge      = errors.New("workspace chunk exceeds limit")
	ErrIncompleteTransfer = errors.New("workspace transfer is incomplete")
	ErrDigestMismatch     = errors.New("workspace transfer digest mismatch")
	ErrTransferClosed     = errors.New("workspace transfer is closed")
)

type Entry struct {
	Name      string `json:"name"`
	Type      string `json:"type"`
	SizeBytes int64  `json:"size_bytes"`
}

type Root struct {
	rootFD     int
	stagingFD  int
	rootDev    uint64
	ownerUID   int
	ownerGID   int
	mu         sync.RWMutex
	active     *Transfer
	closed     bool
	closeOnce  sync.Once
	closeError error
}

// NewRoot opens a trusted workspace directory and its private control staging
// directory. Guest paths passed to this package are relative to the workspace
// root; the GSP layer validates and strips the public /workspace prefix.
func NewRoot(rootPath string, ownerUID, ownerGID int) (*Root, error) {
	if rootPath == "" || ownerUID < 0 || ownerGID < 0 {
		return nil, ErrInvalidArgument
	}
	rootFD, err := syscall.Open(rootPath, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, ErrPathDenied
	}
	rootStat := &syscall.Stat_t{}
	if err := syscall.Fstat(rootFD, rootStat); err != nil || rootStat.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		_ = syscall.Close(rootFD)
		return nil, ErrPathDenied
	}

	controlFD, err := openDirectoryAt(rootFD, controlDirName)
	if err != nil {
		_ = syscall.Close(rootFD)
		return nil, ErrPathDenied
	}
	controlStat := &syscall.Stat_t{}
	if err := syscall.Fstat(controlFD, controlStat); err != nil ||
		controlStat.Mode&syscall.S_IFMT != syscall.S_IFDIR ||
		controlStat.Uid != uint32(syscall.Geteuid()) || controlStat.Mode&0o077 != 0 {
		_ = syscall.Close(controlFD)
		_ = syscall.Close(rootFD)
		return nil, ErrPathDenied
	}

	stagingFD, err := openDirectoryAt(controlFD, stagingDirName)
	_ = syscall.Close(controlFD)
	if err != nil {
		_ = syscall.Close(rootFD)
		return nil, ErrPathDenied
	}
	stagingStat := &syscall.Stat_t{}
	if err := syscall.Fstat(stagingFD, stagingStat); err != nil ||
		stagingStat.Mode&syscall.S_IFMT != syscall.S_IFDIR ||
		stagingStat.Uid != uint32(syscall.Geteuid()) || stagingStat.Mode&0o077 != 0 ||
		stagingStat.Dev != rootStat.Dev {
		_ = syscall.Close(stagingFD)
		_ = syscall.Close(rootFD)
		return nil, ErrPathDenied
	}

	return &Root{
		rootFD:    rootFD,
		stagingFD: stagingFD,
		rootDev:   rootStat.Dev,
		ownerUID:  ownerUID,
		ownerGID:  ownerGID,
	}, nil
}

func (r *Root) Close() error {
	r.closeOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		active := r.active
		r.mu.Unlock()
		if active != nil {
			r.closeError = active.Abort()
		}
		if err := syscall.Close(r.stagingFD); err != nil && r.closeError == nil {
			r.closeError = err
		}
		if err := syscall.Close(r.rootFD); err != nil && r.closeError == nil {
			r.closeError = err
		}
	})
	return r.closeError
}

func (r *Root) Read(path string, maxBytes int64) ([]byte, error) {
	if maxBytes < 1 || maxBytes > MaxFileBytes {
		return nil, ErrInvalidArgument
	}
	parts, err := validatedPath(path, false)
	if err != nil {
		return nil, err
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.closed {
		return nil, ErrPathDenied
	}

	parentFD, leaf, err := openParent(r.rootFD, parts)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(parentFD)

	pathFD, err := syscall.Openat(parentFD, leaf, linuxOPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, mapPathError(err)
	}
	defer syscall.Close(pathFD)

	before := &syscall.Stat_t{}
	if err := syscall.Fstat(pathFD, before); err != nil {
		return nil, ErrPathDenied
	}
	if before.Mode&syscall.S_IFMT != syscall.S_IFREG || before.Nlink != 1 || before.Uid != uint32(r.ownerUID) {
		return nil, ErrPathDenied
	}
	if before.Size < 0 || before.Size > maxBytes || before.Size > MaxFileBytes {
		return nil, ErrTooLarge
	}

	readFD, err := syscall.Open(fmt.Sprintf("/proc/self/fd/%d", pathFD), syscall.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, ErrPathDenied
	}
	file := os.NewFile(uintptr(readFD), "workspace-file")
	defer file.Close()

	opened := &syscall.Stat_t{}
	if err := syscall.Fstat(readFD, opened); err != nil || !sameFile(before, opened) {
		return nil, ErrConflict
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrTooLarge
	}
	after := &syscall.Stat_t{}
	if err := syscall.Fstat(readFD, after); err != nil || !sameFile(before, after) ||
		before.Size != after.Size || before.Mtim != after.Mtim || before.Ctim != after.Ctim ||
		int64(len(data)) != before.Size {
		return nil, ErrConflict
	}
	return data, nil
}

// OpenDirectory resolves a workspace-relative directory without following
// symlinks and returns a descriptor pinned to that directory. The caller owns
// and must close the returned file.
func (r *Root) OpenDirectory(path string) (*os.File, error) {
	parts, err := validatedPath(path, true)
	if err != nil {
		return nil, err
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.closed {
		return nil, ErrPathDenied
	}

	fd, err := openDirectoryPath(r.rootFD, parts)
	if err != nil {
		return nil, err
	}
	stat := &syscall.Stat_t{}
	if err := syscall.Fstat(fd, stat); err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFDIR || stat.Dev != r.rootDev {
		_ = syscall.Close(fd)
		return nil, ErrPathDenied
	}
	return os.NewFile(uintptr(fd), "workspace-directory"), nil
}

func (r *Root) List(path string, maxEntries int) ([]Entry, error) {
	entries, _, err := r.ListSnapshot(path, maxEntries)
	return entries, err
}

// ListSnapshot returns a bounded, sorted directory listing and a stable
// generation for cursor validation by the host runtime.
func (r *Root) ListSnapshot(path string, maxEntries int) ([]Entry, string, error) {
	if maxEntries < 1 || maxEntries > MaxListEntries {
		return nil, "", ErrInvalidArgument
	}
	parts, err := validatedPath(path, true)
	if err != nil {
		return nil, "", err
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.closed {
		return nil, "", ErrPathDenied
	}

	dirFD, err := openDirectoryPath(r.rootFD, parts)
	if err != nil {
		return nil, "", err
	}
	directory := os.NewFile(uintptr(dirFD), "workspace-directory")
	defer directory.Close()
	before := &syscall.Stat_t{}
	if err := syscall.Fstat(dirFD, before); err != nil {
		return nil, "", ErrConflict
	}

	entries := make([]Entry, 0, maxEntries)
	for {
		remaining := maxEntries - len(entries) + 1
		children, readErr := directory.ReadDir(remaining)
		for _, child := range children {
			name := child.Name()
			if len(parts) == 0 && name == controlDirName {
				continue
			}
			if !utf8.ValidString(name) || len(name) == 0 || len(name) > MaxEntryName ||
				strings.ContainsAny(name, "/\x00") {
				return nil, "", ErrPathDenied
			}
			if len(entries) == maxEntries {
				return nil, "", ErrTooManyEntries
			}
			entry, err := inspectEntry(dirFD, name, r.ownerUID)
			if err != nil {
				return nil, "", err
			}
			entries = append(entries, entry)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return nil, "", readErr
		}
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
	after := &syscall.Stat_t{}
	if err := syscall.Fstat(dirFD, after); err != nil || !sameDirectoryVersion(before, after) {
		return nil, "", ErrConflict
	}
	return entries, directoryGeneration(before, entries), nil
}

func sameDirectoryVersion(left, right *syscall.Stat_t) bool {
	return left.Dev == right.Dev && left.Ino == right.Ino &&
		left.Mtim == right.Mtim && left.Ctim == right.Ctim
}

func directoryGeneration(stat *syscall.Stat_t, entries []Entry) string {
	hash := sha256.New()
	var number [8]byte
	writeNumber := func(value uint64) {
		binary.BigEndian.PutUint64(number[:], value)
		_, _ = hash.Write(number[:])
	}
	writeNumber(stat.Dev)
	writeNumber(stat.Ino)
	writeNumber(uint64(stat.Mtim.Sec))
	writeNumber(uint64(stat.Mtim.Nsec))
	writeNumber(uint64(stat.Ctim.Sec))
	writeNumber(uint64(stat.Ctim.Nsec))
	for _, entry := range entries {
		binary.BigEndian.PutUint64(number[:], uint64(len(entry.Name)))
		_, _ = hash.Write(number[:])
		_, _ = hash.Write([]byte(entry.Name))
		_, _ = hash.Write([]byte(entry.Type))
		writeNumber(uint64(entry.SizeBytes))
	}
	return hex.EncodeToString(hash.Sum(nil))
}

func inspectEntry(dirFD int, name string, ownerUID int) (Entry, error) {
	fd, err := syscall.Openat(dirFD, name, linuxOPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return Entry{}, mapPathError(err)
	}
	defer syscall.Close(fd)
	stat := &syscall.Stat_t{}
	if err := syscall.Fstat(fd, stat); err != nil {
		return Entry{}, ErrConflict
	}
	entry := Entry{Name: name, Type: "other"}
	switch stat.Mode & syscall.S_IFMT {
	case syscall.S_IFDIR:
		entry.Type = "dir"
	case syscall.S_IFREG:
		if stat.Uid == uint32(ownerUID) && stat.Nlink == 1 {
			entry.Type = "file"
			entry.SizeBytes = stat.Size
		}
	}
	return entry, nil
}

func validatedPath(path string, allowRoot bool) ([]string, error) {
	if !utf8.ValidString(path) || len(path) > MaxPathBytes || strings.ContainsAny(path, "\x00\\") {
		return nil, ErrPathDenied
	}
	if allowRoot && path == "" {
		return nil, nil
	}
	if path == "" || strings.HasPrefix(path, "/") {
		return nil, ErrPathDenied
	}
	parts := strings.Split(path, "/")
	for index, part := range parts {
		if part == "" || part == "." || part == ".." {
			return nil, ErrPathDenied
		}
		if index == 0 && part == controlDirName {
			return nil, ErrPathDenied
		}
	}
	return parts, nil
}

func openParent(rootFD int, parts []string) (int, string, error) {
	if len(parts) == 0 {
		return -1, "", ErrPathDenied
	}
	parentFD, err := openDirectoryPath(rootFD, parts[:len(parts)-1])
	if err != nil {
		return -1, "", err
	}
	return parentFD, parts[len(parts)-1], nil
}

func openDirectoryPath(rootFD int, parts []string) (int, error) {
	// Open " . " relative to the pinned root instead of duping rootFD. dup
	// would share the directory stream offset, so successive List calls on
	// the workspace root could observe an already-consumed stream.
	currentFD, err := syscall.Openat(rootFD, ".", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return -1, ErrPathDenied
	}
	syscall.CloseOnExec(currentFD)
	for _, part := range parts {
		nextFD, openErr := openDirectoryAt(currentFD, part)
		_ = syscall.Close(currentFD)
		if openErr != nil {
			return -1, mapPathError(openErr)
		}
		currentFD = nextFD
	}
	return currentFD, nil
}

func openDirectoryAt(dirFD int, name string) (int, error) {
	return syscall.Openat(dirFD, name, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
}

func mapPathError(err error) error {
	switch {
	case errors.Is(err, syscall.ENOENT):
		return ErrFileNotFound
	case errors.Is(err, syscall.ELOOP), errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.EXDEV):
		return ErrPathDenied
	default:
		return err
	}
}

func sameFile(left, right *syscall.Stat_t) bool {
	return left.Dev == right.Dev && left.Ino == right.Ino && right.Mode&syscall.S_IFMT == syscall.S_IFREG &&
		right.Nlink == 1 && right.Uid == left.Uid
}
