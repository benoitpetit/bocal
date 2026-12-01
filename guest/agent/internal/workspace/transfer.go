//go:build linux

package workspace

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const MaxChunkBytes = 16_384

type Transfer struct {
	root           *Root
	file           *os.File
	parentFD       int
	targetName     string
	stagingName    string
	expectedSize   int64
	expectedDigest string
	overwrite      bool
	written        int64
	nextSequence   uint32
	digest         hash.Hash
	mu             sync.Mutex
	finished       bool
}

// BeginWriteAppend stages the existing file plus the incoming chunks and
// commits atomically. sizeBytes and expectedDigest describe the FINAL file.
func (r *Root) BeginWriteAppend(path string, sizeBytes int64, expectedDigest string) (*Transfer, error) {
	return r.beginWrite(path, true, true, sizeBytes, expectedDigest)
}

func (r *Root) BeginWrite(path string, overwrite bool, sizeBytes int64, expectedDigest string) (*Transfer, error) {
	return r.beginWrite(path, overwrite, false, sizeBytes, expectedDigest)
}

func (r *Root) beginWrite(path string, overwrite bool, appendMode bool, sizeBytes int64, expectedDigest string) (*Transfer, error) {
	parts, err := validatedPath(path, false)
	if err != nil {
		return nil, err
	}
	if sizeBytes < 0 || sizeBytes > MaxFileBytes || !validSHA256(expectedDigest) {
		return nil, ErrInvalidArgument
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return nil, ErrPathDenied
	}
	if r.active != nil {
		return nil, ErrTransferActive
	}

	parentFD, targetName, err := openParent(r.rootFD, parts)
	if err != nil {
		return nil, err
	}
	parentStat := &syscall.Stat_t{}
	if err := syscall.Fstat(parentFD, parentStat); err != nil || parentStat.Dev != r.rootDev {
		_ = syscall.Close(parentFD)
		return nil, ErrPathDenied
	}

	var prefix []byte
	existingFD, openErr := syscall.Openat(parentFD, targetName, linuxOPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if openErr == nil {
		existing := &syscall.Stat_t{}
		statErr := syscall.Fstat(existingFD, existing)
		if statErr != nil || existing.Mode&syscall.S_IFMT != syscall.S_IFREG ||
			existing.Nlink != 1 || existing.Uid != uint32(r.ownerUID) {
			_ = syscall.Close(existingFD)
			_ = syscall.Close(parentFD)
			return nil, ErrPathDenied
		}
		if appendMode {
			if existing.Size > MaxFileBytes || sizeBytes < existing.Size ||
				sizeBytes > MaxFileBytes {
				_ = syscall.Close(existingFD)
				_ = syscall.Close(parentFD)
				return nil, ErrTooLarge
			}
			prefix = make([]byte, existing.Size)
			contentFD, openContentErr := syscall.Openat(parentFD, targetName, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
			if openContentErr != nil {
				_ = syscall.Close(existingFD)
				_ = syscall.Close(parentFD)
				return nil, mapPathError(openContentErr)
			}
			if err := readAllFD(contentFD, prefix); err != nil {
				_ = syscall.Close(contentFD)
				_ = syscall.Close(existingFD)
				_ = syscall.Close(parentFD)
				return nil, err
			}
			_ = syscall.Close(contentFD)
		}
		_ = syscall.Close(existingFD)
		if !overwrite {
			_ = syscall.Close(parentFD)
			return nil, ErrFileExists
		}
	} else if appendMode {
		_ = syscall.Close(parentFD)
		return nil, ErrFileNotFound
	} else if !errors.Is(openErr, syscall.ENOENT) {
		_ = syscall.Close(parentFD)
		return nil, mapPathError(openErr)
	}

	stagingName, err := randomStagingName()
	if err != nil {
		_ = syscall.Close(parentFD)
		return nil, err
	}
	fd, err := syscall.Openat(r.stagingFD, stagingName, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		_ = syscall.Close(parentFD)
		return nil, err
	}
	cleanup := func() {
		_ = syscall.Close(fd)
		_ = syscall.Unlinkat(r.stagingFD, stagingName)
		_ = syscall.Close(parentFD)
	}
	if err := syscall.Fchown(fd, r.ownerUID, r.ownerGID); err != nil {
		cleanup()
		return nil, err
	}
	if err := syscall.Fchmod(fd, 0o600); err != nil {
		cleanup()
		return nil, err
	}
	stat := &syscall.Stat_t{}
	if err := syscall.Fstat(fd, stat); err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG || stat.Nlink != 1 {
		cleanup()
		return nil, ErrPathDenied
	}

	transfer := &Transfer{
		root:           r,
		file:           os.NewFile(uintptr(fd), "workspace-staging"),
		parentFD:       parentFD,
		targetName:     targetName,
		stagingName:    stagingName,
		expectedSize:   sizeBytes,
		expectedDigest: expectedDigest,
		overwrite:      overwrite,
		digest:         sha256.New(),
	}
	if len(prefix) > 0 {
		if err := writeAll(transfer.file, prefix); err != nil {
			cleanup()
			return nil, err
		}
		_, _ = transfer.digest.Write(prefix)
		transfer.written = int64(len(prefix))
	}
	r.active = transfer
	return transfer, nil
}

func readAllFD(fd int, destination []byte) error {
	offset := 0
	for offset < len(destination) {
		count, err := syscall.Pread(fd, destination[offset:], int64(offset))
		if err != nil {
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			return err
		}
		if count == 0 {
			return io.ErrUnexpectedEOF
		}
		offset += count
	}
	return nil
}

func (t *Transfer) WriteChunk(sequence uint32, data []byte) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.finished {
		return ErrTransferClosed
	}
	if sequence != t.nextSequence {
		return ErrChunkSequence
	}
	if len(data) > MaxChunkBytes {
		return ErrChunkTooLarge
	}
	if int64(len(data)) > t.expectedSize-t.written {
		return ErrTooLarge
	}
	if err := writeAll(t.file, data); err != nil {
		return err
	}
	_, _ = t.digest.Write(data)
	t.written += int64(len(data))
	t.nextSequence++
	return nil
}

func (t *Transfer) Commit() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.finished {
		return ErrTransferClosed
	}
	if t.written != t.expectedSize {
		return ErrIncompleteTransfer
	}
	actualDigest := hex.EncodeToString(t.digest.Sum(nil))
	if actualDigest != t.expectedDigest {
		return errors.Join(ErrDigestMismatch, t.cleanupLocked())
	}
	if err := t.file.Sync(); err != nil {
		return errors.Join(err, t.cleanupLocked())
	}
	if err := t.file.Close(); err != nil {
		t.file = nil
		return errors.Join(err, t.cleanupLocked())
	}
	t.file = nil

	if t.overwrite {
		if err := syscall.Renameat(t.root.stagingFD, t.stagingName, t.parentFD, t.targetName); err != nil {
			return errors.Join(mapPathError(err), t.cleanupLocked())
		}
	} else {
		if err := linkAt(t.root.stagingFD, t.stagingName, t.parentFD, t.targetName); err != nil {
			if errors.Is(err, syscall.EEXIST) {
				err = ErrFileExists
			}
			return errors.Join(err, t.cleanupLocked())
		}
		if err := syscall.Unlinkat(t.root.stagingFD, t.stagingName); err != nil {
			return errors.Join(err, t.cleanupLocked())
		}
	}
	t.finished = true
	return t.closeParentAndRelease()
}

func (t *Transfer) Abort() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.finished {
		return nil
	}
	return t.cleanupLocked()
}

func (t *Transfer) cleanupLocked() error {
	if t.file != nil {
		_ = t.file.Close()
		t.file = nil
	}
	var cleanupErr error
	if err := syscall.Unlinkat(t.root.stagingFD, t.stagingName); err != nil && !errors.Is(err, syscall.ENOENT) {
		cleanupErr = err
	}
	t.finished = true
	if err := t.closeParentAndRelease(); err != nil && cleanupErr == nil {
		cleanupErr = err
	}
	return cleanupErr
}

func (t *Transfer) closeParentAndRelease() error {
	var closeErr error
	if t.parentFD >= 0 {
		closeErr = syscall.Close(t.parentFD)
		t.parentFD = -1
	}
	t.root.mu.Lock()
	if t.root.active == t {
		t.root.active = nil
	}
	t.root.mu.Unlock()
	return closeErr
}

func randomStagingName() (string, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(random[:]), nil
}

func validSHA256(value string) bool {
	if len(value) != sha256.Size*2 {
		return false
	}
	for _, char := range value {
		if !(char >= '0' && char <= '9') && !(char >= 'a' && char <= 'f') {
			return false
		}
	}
	return true
}

func writeAll(file *os.File, data []byte) error {
	for len(data) > 0 {
		written, err := file.Write(data)
		if written < 0 || written > len(data) {
			return io.ErrShortWrite
		}
		data = data[written:]
		if err != nil {
			return err
		}
		if written == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}

func linkAt(oldDirFD int, oldName string, newDirFD int, newName string) error {
	oldPath, err := syscall.BytePtrFromString(oldName)
	if err != nil {
		return err
	}
	newPath, err := syscall.BytePtrFromString(newName)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall6(
		syscall.SYS_LINKAT,
		uintptr(oldDirFD), uintptr(unsafe.Pointer(oldPath)),
		uintptr(newDirFD), uintptr(unsafe.Pointer(newPath)),
		0, 0,
	)
	runtime.KeepAlive(oldPath)
	runtime.KeepAlive(newPath)
	if errno != 0 {
		return fmt.Errorf("linkat: %w", errno)
	}
	return nil
}
