//go:build unix

package artifact

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestLocalStoreRejectsSymlinkAndFIFOObjectPaths(t *testing.T) {
	outsideDir := t.TempDir()
	secretPath := filepath.Join(outsideDir, "secret.txt")
	secretContent := []byte("outside-root-secret")
	if err := os.WriteFile(secretPath, secretContent, 0o600); err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	store, err := NewLocalStore(root, 1024)
	if err != nil {
		t.Fatal(err)
	}

	symlinkKey := "object_11111111111111111111111111111111"
	if err := os.Symlink(secretPath, filepath.Join(root, symlinkKey)); err != nil {
		t.Fatal(err)
	}
	if file, err := store.Open(t.Context(), symlinkKey); !errors.Is(err, ErrInvalidObjectKey) {
		if file != nil {
			_ = file.Close()
		}
		t.Fatalf("Open(symlink) err=%v, want ErrInvalidObjectKey", err)
	}
	if file, err := store.OpenRange(t.Context(), symlinkKey, 0, 4); !errors.Is(err, ErrInvalidObjectKey) {
		if file != nil {
			_ = file.Close()
		}
		t.Fatalf("OpenRange(symlink) err=%v, want ErrInvalidObjectKey", err)
	}
	if _, err := store.Head(t.Context(), symlinkKey); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("Head(symlink) err=%v, want ErrInvalidObjectKey", err)
	}
	if _, _, err := store.PutIfAbsent(t.Context(), symlinkKey, bytes.NewReader(secretContent), int64(len(secretContent)), sha256.Sum256(secretContent)); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("PutIfAbsent on symlink err=%v, want ErrInvalidObjectKey", err)
	}

	// Verify opening a FIFO does not block and is rejected as a non-regular file.
	fifoKey := "object_22222222222222222222222222222222"
	fifoPath := filepath.Join(root, fifoKey)
	if err := unix.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		file, openErr := store.Open(t.Context(), fifoKey)
		if file != nil {
			_ = file.Close()
		}
		done <- openErr
	}()
	select {
	case openErr := <-done:
		if !errors.Is(openErr, ErrInvalidObjectKey) {
			t.Fatalf("Open(fifo) err=%v, want ErrInvalidObjectKey", openErr)
		}
	case <-time.After(time.Second):
		t.Fatal("Open(fifo) blocked on named pipe")
	}
}
