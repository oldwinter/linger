//go:build !windows

package workspace

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestExecutableDigestUnixFIFOFailsClosedWithoutBlocking(t *testing.T) {
	t.Parallel()
	fifo := filepath.Join(t.TempDir(), "agy")
	if err := unix.Mkfifo(fifo, 0o600); err != nil {
		t.Fatalf("unix.Mkfifo: %v", err)
	}

	digestDone := make(chan error, 1)
	go func() {
		_, err := DigestRegularExecutable(fifo)
		digestDone <- err
	}()
	select {
	case err := <-digestDone:
		if !errors.Is(err, ErrNotRegularExecutable) {
			t.Fatalf("DigestRegularExecutable(FIFO) err = %v, want ErrNotRegularExecutable", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("DigestRegularExecutable blocked on FIFO")
	}

	inspectDone := make(chan AntigravityExecutableInspection, 1)
	go func() {
		inspectDone <- InspectAntigravityExecutable(fifo, "")
	}()
	select {
	case got := <-inspectDone:
		if got.RegularFile || got.NotExist || got.Fingerprint != "" || got.CustomWrapper {
			t.Fatalf("FIFO must fail closed as non-regular, got %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("InspectAntigravityExecutable blocked on FIFO")
	}

	wrapperDone := make(chan bool, 1)
	go func() {
		wrapperDone <- IsCustomAntigravityWrapperPath(fifo, "")
	}()
	select {
	case isWrapper := <-wrapperDone:
		if isWrapper {
			t.Fatal("FIFO must not be classified as a custom wrapper")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("IsCustomAntigravityWrapperPath blocked on FIFO")
	}
}
