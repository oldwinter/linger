//go:build !windows

package privatefs

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestAtomicOverwriteAndOverwriteExistingUnixFIFOFailClosedWithoutBlocking(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "state")
	if err := EnsureDir(dir); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(dir, "cache.json")
	if err := unix.Mkfifo(fifo, 0o600); err != nil {
		t.Fatalf("unix.Mkfifo: %v", err)
	}

	atomicDone := make(chan error, 1)
	go func() {
		atomicDone <- AtomicOverwriteFile(fifo, []byte("must-not-block"))
	}()
	select {
	case err := <-atomicDone:
		if err == nil {
			t.Fatal("expected AtomicOverwriteFile to reject FIFO target")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("AtomicOverwriteFile blocked on FIFO target")
	}

	overwriteDone := make(chan error, 1)
	go func() {
		overwriteDone <- OverwriteExistingFile(fifo, []byte("must-not-block"))
	}()
	select {
	case err := <-overwriteDone:
		if err == nil {
			t.Fatal("expected OverwriteExistingFile to reject FIFO target")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("OverwriteExistingFile blocked on FIFO target")
	}
}

func TestAtomicOverwriteAndOverwriteExistingUnixUnsafePermissionsFailClosed(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	dir := filepath.Join(root, "state")
	if err := EnsureDir(dir); err != nil {
		t.Fatal(err)
	}

	// Group/world-readable target fails closed on AtomicOverwriteFile.
	groupReadable := filepath.Join(dir, "group-readable.json")
	if err := os.WriteFile(groupReadable, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(groupReadable, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := AtomicOverwriteFile(groupReadable, []byte("new")); err == nil {
		t.Fatal("expected AtomicOverwriteFile to reject 0644 existing target")
	}

	// World-writable target fails closed on both AtomicOverwriteFile and OverwriteExistingFile.
	worldWritable := filepath.Join(dir, "world-writable.json")
	if err := os.WriteFile(worldWritable, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(worldWritable, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := AtomicOverwriteFile(worldWritable, []byte("new")); err == nil {
		t.Fatal("expected AtomicOverwriteFile to reject 0666 existing target")
	}
	if err := OverwriteExistingFile(worldWritable, []byte("new")); err == nil {
		t.Fatal("expected OverwriteExistingFile to reject 0666 existing target")
	}

	// Non-UPG group-writable target (when not a single-user Linux UPG) fails closed on OverwriteExistingFile.
	groupWritable := filepath.Join(dir, "group-writable.json")
	if err := os.WriteFile(groupWritable, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(groupWritable, 0o660); err != nil {
		t.Fatal(err)
	}
	gwInfo, err := os.Lstat(groupWritable)
	if err != nil {
		t.Fatal(err)
	}
	if !HasTrustedUnixWritePermissions(groupWritable, gwInfo) {
		if err := OverwriteExistingFile(groupWritable, []byte("new")); err == nil {
			t.Fatal("expected OverwriteExistingFile to reject untrusted group-writable target")
		}
	}

	// World-writable parent directory fails closed on AtomicOverwriteFile, OverwriteExistingFile, and ReadFileInValidatedParent.
	unsafeDir := filepath.Join(root, "unsafe-dir")
	if err := os.MkdirAll(unsafeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(unsafeDir, "cache.json")
	if err := os.WriteFile(child, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(unsafeDir, 0o777); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(unsafeDir, 0o700) })

	if err := AtomicOverwriteFile(child, []byte("new")); err == nil {
		t.Fatal("expected AtomicOverwriteFile to reject 0777 parent directory")
	}
	if err := OverwriteExistingFile(child, []byte("new")); err == nil {
		t.Fatal("expected OverwriteExistingFile to reject 0777 parent directory")
	}
	if _, err := ReadFileInValidatedParent(child, 4096); err == nil {
		t.Fatal("expected ReadFileInValidatedParent to reject 0777 parent directory")
	}
}

func TestReadFileInValidatedParentRejectsSymlinkParentAndUnsafeTargets(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	realDir := filepath.Join(root, "real-state")
	if err := EnsureDir(realDir); err != nil {
		t.Fatal(err)
	}
	realFile := filepath.Join(realDir, "cache.json")
	const payload = `{"schema_version":1,"entries":{}}`
	if err := os.WriteFile(realFile, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}

	// Valid private parent + regular 0600 file succeeds.
	got, err := ReadFileInValidatedParent(realFile, 4096)
	if err != nil || string(got) != payload {
		t.Fatalf("ReadFileInValidatedParent(valid) = (%q, %v), want %q", string(got), err, payload)
	}

	// Oversized file fails closed.
	if _, err := ReadFileInValidatedParent(realFile, 8); err == nil {
		t.Fatal("ReadFileInValidatedParent accepted file exceeding maximum bytes")
	}

	// Symlinked immediate parent directory must fail closed symmetrically with
	// RemoveFile, AtomicOverwriteFile, and OverwriteExistingFile.
	linkParent := filepath.Join(root, "symlink-state")
	if err := os.Symlink(realDir, linkParent); err != nil {
		t.Fatal(err)
	}
	symlinkChild := filepath.Join(linkParent, "cache.json")
	if err := RemoveFile(symlinkChild); err == nil {
		t.Fatal("expected RemoveFile to reject symlink parent directory")
	}
	if err := AtomicOverwriteFile(symlinkChild, []byte("x")); err == nil {
		t.Fatal("expected AtomicOverwriteFile to reject symlink parent directory")
	}
	if err := OverwriteExistingFile(symlinkChild, []byte("x")); err == nil {
		t.Fatal("expected OverwriteExistingFile to reject symlink parent directory")
	}
	if _, err := ReadFileInValidatedParent(symlinkChild, 4096); err == nil {
		t.Fatal("ReadFileInValidatedParent read through symlinked immediate parent directory")
	}

	// FIFO leaf fails closed without blocking.
	fifo := filepath.Join(realDir, "fifo.json")
	if err := unix.Mkfifo(fifo, 0o600); err != nil {
		t.Fatalf("unix.Mkfifo: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		_, readErr := ReadFileInValidatedParent(fifo, 4096)
		done <- readErr
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("ReadFileInValidatedParent accepted FIFO leaf")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ReadFileInValidatedParent blocked on FIFO leaf")
	}
}
