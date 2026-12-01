package workspace

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestListSnapshotSupportsMoreThanOnePageAndDetectsDirectoryChanges(t *testing.T) {
	root, path := testRoot(t)
	for index := 0; index < 101; index++ {
		name := fmt.Sprintf("entry-%03d", index)
		if err := os.WriteFile(filepath.Join(path, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	entries, generation, err := root.ListSnapshot("", MaxListEntries)
	if err != nil {
		t.Fatalf("ListSnapshot() for 101 entries: %v", err)
	}
	if len(entries) != 101 || entries[0].Name != "entry-000" || entries[100].Name != "entry-100" {
		t.Fatalf("ListSnapshot() returned %d entries in unexpected order", len(entries))
	}

	_, repeatedGeneration, err := root.ListSnapshot("", MaxListEntries)
	if err != nil {
		t.Fatalf("repeated ListSnapshot(): %v", err)
	}
	if generation != repeatedGeneration {
		t.Fatalf("generation changed without a directory mutation: %q != %q", generation, repeatedGeneration)
	}

	if err := os.WriteFile(filepath.Join(path, "entry-new"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, changedGeneration, err := root.ListSnapshot("", MaxListEntries)
	if err != nil {
		t.Fatalf("ListSnapshot() after mutation: %v", err)
	}
	if generation == changedGeneration {
		t.Fatal("generation did not change after adding a directory entry")
	}
}

func TestBeginWriteAppendStagesExistingContentAndFinalDigest(t *testing.T) {
	root, path := testRoot(t)
	if err := os.WriteFile(filepath.Join(path, "note"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	final := []byte("helloWORLD")
	digest := sha256.Sum256(final)
	transfer, err := root.BeginWriteAppend("note", int64(len(final)), hex.EncodeToString(digest[:]))
	if err != nil {
		t.Fatalf("BeginWriteAppend(): %v", err)
	}
	if err := transfer.WriteChunk(0, []byte("WORLD")); err != nil {
		t.Fatalf("WriteChunk(): %v", err)
	}
	if err := transfer.Commit(); err != nil {
		t.Fatalf("Commit(): %v", err)
	}
	got, err := root.Read("note", MaxFileBytes)
	if err != nil || !bytes.Equal(got, final) {
		t.Fatalf("append result = %q, %v", got, err)
	}
}

func TestBeginWriteAppendRefusesToShrinkTheFile(t *testing.T) {
	root, path := testRoot(t)
	if err := os.WriteFile(filepath.Join(path, "note"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte("x"))
	if _, err := root.BeginWriteAppend("note", 1, hex.EncodeToString(digest[:])); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("BeginWriteAppend() error = %v, want ErrTooLarge", err)
	}
}

func testRoot(t *testing.T) (*Root, string) {
	t.Helper()
	path, err := os.MkdirTemp(os.TempDir(), "bocal-workspace-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(path) })
	control := filepath.Join(path, ".bocal-control")
	if err := os.Mkdir(control, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(control, "staging"), 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := NewRoot(path, os.Getuid(), os.Getgid())
	if err != nil {
		t.Fatalf("NewRoot(): %v", err)
	}
	t.Cleanup(func() { _ = root.Close() })
	return root, path
}

func digestOf(data []byte) string {
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}

func putFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func beginWrite(t *testing.T, root *Root, path string, data []byte, overwrite bool) *Transfer {
	t.Helper()
	transfer, err := root.BeginWrite(path, overwrite, int64(len(data)), digestOf(data))
	if err != nil {
		t.Fatalf("BeginWrite(%q): %v", path, err)
	}
	t.Cleanup(func() { _ = transfer.Abort() })
	return transfer
}

func writeAndCommit(t *testing.T, root *Root, path string, data []byte, overwrite bool) error {
	t.Helper()
	transfer := beginWrite(t, root, path, data, overwrite)
	if len(data) > 0 {
		if err := transfer.WriteChunk(0, data); err != nil {
			return err
		}
	}
	return transfer.Commit()
}

func TestPathValidationRejectsTraversalAbsoluteEmptyAndControlPaths(t *testing.T) {
	root, _ := testRoot(t)
	for _, path := range []string{"", "../outside", "a/../outside", "./file", "a//file", "/etc/passwd", `.bocal-control/staging/private`} {
		if _, err := root.Read(path, 1024); !errors.Is(err, ErrPathDenied) {
			t.Errorf("Read(%q) error = %v; want %v", path, err, ErrPathDenied)
		}
	}
}

func TestReadRejectsFinalAndIntermediateSymlinks(t *testing.T) {
	root, path := testRoot(t)
	outside := t.TempDir()
	putFile(t, filepath.Join(outside, "secret"), []byte("outside"))
	if err := os.Symlink(filepath.Join(outside, "secret"), filepath.Join(path, "final-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(path, "middle-link")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"final-link", "middle-link/secret"} {
		if _, err := root.Read(name, 1024); !errors.Is(err, ErrPathDenied) {
			t.Errorf("Read(%q) error = %v; want %v", name, err, ErrPathDenied)
		}
	}
}

func TestReadDoesNotFollowFinalSymlinkReplacement(t *testing.T) {
	root, path := testRoot(t)
	entry := filepath.Join(path, "swap")
	putFile(t, entry, []byte("inside"))
	outside := t.TempDir()
	putFile(t, filepath.Join(outside, "secret"), []byte("outside"))

	mutatorDone := make(chan error, 1)
	go func() {
		for range 250 {
			link := filepath.Join(path, "swap-link")
			if err := os.Symlink(filepath.Join(outside, "secret"), link); err != nil {
				mutatorDone <- err
				return
			}
			if err := os.Rename(link, entry); err != nil {
				mutatorDone <- err
				return
			}
			regular := filepath.Join(path, "swap-file")
			if err := os.WriteFile(regular, []byte("inside"), 0o600); err != nil {
				mutatorDone <- err
				return
			}
			if err := os.Rename(regular, entry); err != nil {
				mutatorDone <- err
				return
			}
		}
		mutatorDone <- nil
	}()

	for range 500 {
		data, err := root.Read("swap", 1024)
		if err == nil && !bytes.Equal(data, []byte("inside")) {
			t.Fatalf("Read() returned bytes outside the workspace: %q", data)
		}
		if err != nil && !errors.Is(err, ErrPathDenied) && !errors.Is(err, ErrFileNotFound) && !errors.Is(err, ErrConflict) {
			t.Fatalf("Read() during replacement error = %v", err)
		}
	}
	if err := <-mutatorDone; err != nil {
		t.Fatalf("path replacement: %v", err)
	}
}

func TestReadRejectsHardlinksDirectoriesAndDevices(t *testing.T) {
	root, path := testRoot(t)
	putFile(t, filepath.Join(path, "original"), []byte("linked"))
	if err := os.Link(filepath.Join(path, "original"), filepath.Join(path, "hardlink")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(path, "directory"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(path, "fifo"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"hardlink", "directory", "fifo"} {
		result := make(chan error, 1)
		go func() {
			_, err := root.Read(name, 1024)
			result <- err
		}()
		select {
		case err := <-result:
			if err == nil {
				t.Errorf("Read(%q) unexpectedly succeeded", name)
			}
		case <-time.After(250 * time.Millisecond):
			t.Errorf("Read(%q) blocked on a special file", name)
		}
	}
}

func TestListIsSortedBoundedAndDoesNotFollowLinks(t *testing.T) {
	root, path := testRoot(t)
	putFile(t, filepath.Join(path, "b"), []byte("two"))
	putFile(t, filepath.Join(path, "a"), []byte("one"))
	if err := os.Mkdir(filepath.Join(path, "dir"), 0o700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(path, "link")); err != nil {
		t.Fatal(err)
	}
	entries, err := root.List("", 4)
	if err != nil {
		t.Fatalf("List(): %v", err)
	}
	wantNames := []string{"a", "b", "dir", "link"}
	if len(entries) != len(wantNames) {
		t.Fatalf("List() returned %d entries; want %d", len(entries), len(wantNames))
	}
	for index, entry := range entries {
		if entry.Name != wantNames[index] {
			t.Errorf("entries[%d].Name = %q; want %q", index, entry.Name, wantNames[index])
		}
	}
	if entries[0].Type != "file" || entries[2].Type != "dir" || entries[3].Type != "other" {
		t.Fatalf("unexpected entry types: %#v", entries)
	}
	if _, err := root.List("", 3); !errors.Is(err, ErrTooManyEntries) {
		t.Fatalf("List() over the limit error = %v; want %v", err, ErrTooManyEntries)
	}
}

func TestOpenDirectoryPinsWorkspaceCWDWithoutFollowingLinks(t *testing.T) {
	root, path := testRoot(t)
	if err := os.Mkdir(filepath.Join(path, "cwd"), 0o700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(path, "cwd-link")); err != nil {
		t.Fatal(err)
	}
	directory, err := root.OpenDirectory("cwd")
	if err != nil {
		t.Fatalf("OpenDirectory(cwd): %v", err)
	}
	defer directory.Close()
	stat, err := directory.Stat()
	if err != nil || !stat.IsDir() {
		t.Fatalf("OpenDirectory(cwd).Stat() = %v, %v; want directory", stat, err)
	}
	if _, err := root.OpenDirectory("cwd-link"); !errors.Is(err, ErrPathDenied) {
		t.Fatalf("OpenDirectory(cwd-link) error = %v; want %v", err, ErrPathDenied)
	}
}

func TestBeginWriteRequiresExistingParentAndRejectsNoOverwrite(t *testing.T) {
	root, path := testRoot(t)
	if _, err := root.BeginWrite("missing/file", false, 1, digestOf([]byte("x"))); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("BeginWrite(missing parent) error = %v; want %v", err, ErrFileNotFound)
	}
	putFile(t, filepath.Join(path, "exists"), []byte("old"))
	if _, err := root.BeginWrite("exists", false, 3, digestOf([]byte("new"))); !errors.Is(err, ErrFileExists) {
		t.Fatalf("BeginWrite(no overwrite) error = %v; want %v", err, ErrFileExists)
	}
}

func TestBeginWriteRejectsSymlinksAndHardlinks(t *testing.T) {
	root, path := testRoot(t)
	outside := t.TempDir()
	putFile(t, filepath.Join(outside, "secret"), []byte("secret"))
	if err := os.Symlink(outside, filepath.Join(path, "middle-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret"), filepath.Join(path, "final-link")); err != nil {
		t.Fatal(err)
	}
	putFile(t, filepath.Join(path, "original"), []byte("linked"))
	if err := os.Link(filepath.Join(path, "original"), filepath.Join(path, "hardlink")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"middle-link/new", "final-link", "hardlink"} {
		if _, err := root.BeginWrite(name, true, 1, digestOf([]byte("x"))); !errors.Is(err, ErrPathDenied) {
			t.Errorf("BeginWrite(%q) error = %v; want %v", name, err, ErrPathDenied)
		}
	}
}

func TestBeginWriteAndCommitAtomicallyWithoutOverwrite(t *testing.T) {
	root, path := testRoot(t)
	transfer := beginWrite(t, root, "target", []byte("new"), false)
	if err := transfer.WriteChunk(0, []byte("new")); err != nil {
		t.Fatal(err)
	}
	putFile(t, filepath.Join(path, "target"), []byte("racer"))
	if err := transfer.Commit(); !errors.Is(err, ErrFileExists) {
		t.Fatalf("Commit() race error = %v; want %v", err, ErrFileExists)
	}
	actual, err := os.ReadFile(filepath.Join(path, "target"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(actual, []byte("racer")) {
		t.Fatalf("target = %q; want racer", actual)
	}
}

func TestOverwriteCommitReplacesOnlyRegularSingleLinkFiles(t *testing.T) {
	root, path := testRoot(t)
	target := filepath.Join(path, "target")
	putFile(t, target, []byte("old"))
	if err := writeAndCommit(t, root, "target", []byte("new bytes"), true); err != nil {
		t.Fatalf("overwrite commit: %v", err)
	}
	actual, err := root.Read("target", 1024)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(actual, []byte("new bytes")) {
		t.Fatalf("Read() = %q; want %q", actual, "new bytes")
	}

	if err := os.Link(target, filepath.Join(path, "hardlink")); err != nil {
		t.Fatal(err)
	}
	if _, err := root.BeginWrite("hardlink", true, 3, digestOf([]byte("new"))); !errors.Is(err, ErrPathDenied) {
		t.Fatalf("overwrite hardlink error = %v; want %v", err, ErrPathDenied)
	}
}

func TestCommitRejectsDigestMismatchAndRemovesStagingFile(t *testing.T) {
	root, path := testRoot(t)
	transfer, err := root.BeginWrite("target", false, 5, digestOf([]byte("right")))
	if err != nil {
		t.Fatal(err)
	}
	if err := transfer.WriteChunk(0, []byte("wrong")); err != nil {
		t.Fatal(err)
	}
	if err := transfer.Commit(); !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("Commit() error = %v; want %v", err, ErrDigestMismatch)
	}
	if _, err := os.Lstat(filepath.Join(path, "target")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("target exists after digest mismatch: %v", err)
	}
	staged, err := os.ReadDir(filepath.Join(path, ".bocal-control", "staging"))
	if err != nil {
		t.Fatal(err)
	}
	if len(staged) != 0 {
		t.Fatalf("staging contains %d files after digest mismatch", len(staged))
	}
}

func TestTransferRejectsWrongSequenceAndOversizedChunks(t *testing.T) {
	root, _ := testRoot(t)
	transfer := beginWrite(t, root, "target", []byte("abc"), false)
	if err := transfer.WriteChunk(1, []byte("a")); !errors.Is(err, ErrChunkSequence) {
		t.Fatalf("wrong sequence error = %v; want %v", err, ErrChunkSequence)
	}
	if err := transfer.WriteChunk(0, make([]byte, 16_385)); !errors.Is(err, ErrChunkTooLarge) {
		t.Fatalf("oversized chunk error = %v; want %v", err, ErrChunkTooLarge)
	}
	if err := transfer.WriteChunk(0, []byte("abc")); err != nil {
		t.Fatalf("valid chunk after rejected writes: %v", err)
	}
	if err := transfer.Commit(); err != nil {
		t.Fatalf("Commit(): %v", err)
	}
}

func TestTransferAbortIsIdempotentAndCleansStaging(t *testing.T) {
	root, path := testRoot(t)
	transfer := beginWrite(t, root, "target", []byte("data"), false)
	if err := transfer.WriteChunk(0, []byte("da")); err != nil {
		t.Fatal(err)
	}
	if err := transfer.Abort(); err != nil {
		t.Fatalf("Abort(): %v", err)
	}
	if err := transfer.Abort(); err != nil {
		t.Fatalf("second Abort(): %v", err)
	}
	if _, err := os.Lstat(filepath.Join(path, "target")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("target exists after abort: %v", err)
	}
	staged, err := os.ReadDir(filepath.Join(path, ".bocal-control", "staging"))
	if err != nil {
		t.Fatal(err)
	}
	if len(staged) != 0 {
		t.Fatalf("staging contains %d files after abort", len(staged))
	}
}
