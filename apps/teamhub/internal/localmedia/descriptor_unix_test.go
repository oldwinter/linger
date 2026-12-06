//go:build unix

package localmedia

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestReadDescriptorFileDoesNotBlockOnFIFO(t *testing.T) {
	fifoPath := filepath.Join(t.TempDir(), "gateway.json")
	if err := unix.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := readDescriptorFile(fifoPath, MaxDescriptorBytes)
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, errDescriptorInsecure) {
			t.Fatalf("readDescriptorFile(fifo) err = %v, want errDescriptorInsecure", err)
		}
	case <-time.After(time.Second):
		t.Fatal("readDescriptorFile blocked on named pipe")
	}
}
