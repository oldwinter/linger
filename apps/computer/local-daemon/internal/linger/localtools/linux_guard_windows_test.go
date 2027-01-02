//go:build windows

package localtools

import (
	"errors"
	"io"
	"os"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
)

// windowsLinuxPipeWriter wraps a real Windows *os.File pipe write end and maps
// only Windows's closed-reader anonymous pipe kernel errors (ERROR_NO_DATA,
// "The pipe is being closed.", and ERROR_BROKEN_PIPE) to *os.PathError{Err:
// syscall.EPIPE}. This lets Linux-host respawn tests exercise real os.Pipe()
// failures on Windows without modifying production Linux disconnect detection.
type windowsLinuxPipeWriter struct {
	*os.File
}

func (w *windowsLinuxPipeWriter) zeroByteDeadlineWriteAmbiguous() bool {
	return true
}

func translateWindowsPipeClosedToEPIPE(path string, err error) error {
	if err != nil && (errors.Is(err, windows.ERROR_NO_DATA) || errors.Is(err, windows.ERROR_BROKEN_PIPE)) {
		return &os.PathError{Op: "write", Path: path, Err: syscall.EPIPE}
	}
	return err
}

func (w *windowsLinuxPipeWriter) Write(p []byte) (int, error) {
	n, err := w.File.Write(p)
	return n, translateWindowsPipeClosedToEPIPE(w.File.Name(), err)
}

func wrapBrokenOSPipeWriterForLinuxTest(w *os.File) io.WriteCloser {
	return &windowsLinuxPipeWriter{File: w}
}

func TestWindowsLinuxPipeWriterTranslatesOnlyClosedPipeErrors(t *testing.T) {
	// Positive control: real Windows os.Pipe() with closed reader returns
	// ERROR_NO_DATA and translates to syscall.EPIPE.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = r.Close()
		_ = w.Close()
	})
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	wrapped := wrapBrokenOSPipeWriterForLinuxTest(w)
	if _, writeErr := wrapped.Write([]byte("x")); !errors.Is(writeErr, syscall.EPIPE) {
		t.Fatalf("closed-reader pipe write err = %v, want syscall.EPIPE", writeErr)
	}

	// Preserves os.ErrClosed when writer itself is closed.
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if _, writeErr := wrapped.Write([]byte("x")); !errors.Is(writeErr, os.ErrClosed) || errors.Is(writeErr, syscall.EPIPE) {
		t.Fatalf("closed-writer pipe write err = %v, want os.ErrClosed (not EPIPE)", writeErr)
	}

	// Negative control: unrelated Windows/generic errors are never translated.
	for _, unrelated := range []error{
		windows.ERROR_ACCESS_DENIED,
		errors.New("unrelated transport failure"),
	} {
		got := translateWindowsPipeClosedToEPIPE("|1", unrelated)
		if errors.Is(got, syscall.EPIPE) || !errors.Is(got, unrelated) {
			t.Fatalf("translateWindowsPipeClosedToEPIPE(%v) = %v, want unchanged unrelated error", unrelated, got)
		}
	}
}
