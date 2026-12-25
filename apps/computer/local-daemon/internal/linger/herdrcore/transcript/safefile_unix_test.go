//go:build !windows

package transcript

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestSafeFileRejectsSymlinkAndFIFOWithoutBlocking(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.txt")
	writeTestFixture(t, outside, []byte("secret"))

	link := filepath.Join(root, "link.jsonl")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if _, _, err := OpenRegularUnderRoot(root, "link.jsonl"); err == nil {
		t.Fatal("expected symlink rejection")
	}

	fifoPath := filepath.Join(root, "pipe.jsonl")
	if err := syscall.Mkfifo(fifoPath, 0600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, _, err := OpenRegularUnderRoot(root, "pipe.jsonl")
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("expected FIFO rejection")
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("OpenRegularUnderRoot blocked on FIFO!")
	}
}
