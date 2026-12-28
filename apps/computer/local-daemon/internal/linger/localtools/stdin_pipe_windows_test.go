//go:build windows

package localtools

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestWindowsInterruptibleStdinPipeDeadlines(t *testing.T) {
	t.Parallel()

	stdinW, stdinR, err := newInterruptibleWindowsStdinPipe()
	if err != nil {
		t.Fatalf("newInterruptibleWindowsStdinPipe: %v", err)
	}
	t.Cleanup(func() {
		_ = stdinW.Close()
		_ = stdinR.Close()
	})

	if err := stdinW.SetWriteDeadline(time.Time{}); err != nil {
		t.Fatalf("SetWriteDeadline(zero) = %v, want nil", err)
	}

	// Pre-write past deadline must fail with 0 bytes written.
	if err := stdinW.SetWriteDeadline(time.Unix(1, 0)); err != nil {
		t.Fatalf("SetWriteDeadline(past) = %v, want nil", err)
	}
	n, err := stdinW.Write([]byte("never-sent\n"))
	if n != 0 || !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("past-deadline Write = (%d, %v), want (0, os.ErrDeadlineExceeded)", n, err)
	}

	// Resetting the deadline restores normal writes.
	if err := stdinW.SetWriteDeadline(time.Time{}); err != nil {
		t.Fatalf("SetWriteDeadline(reset) = %v, want nil", err)
	}
	want := []byte("hello-mcp\n")
	if n, err := stdinW.Write(want); err != nil || n != len(want) {
		t.Fatalf("normal Write = (%d, %v), want (%d, nil)", n, err, len(want))
	}
	got := make([]byte, len(want))
	if _, err := io.ReadFull(stdinR, got); err != nil {
		t.Fatalf("ReadFull: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("read %q, want %q", got, want)
	}

	// Fill the outbound pipe buffer until a write blocks, then unblock it via
	// SetWriteDeadline(past).
	chunk := bytes.Repeat([]byte("a"), 16*1024)
	filled := 0
	for {
		if err := stdinW.SetWriteDeadline(time.Now().Add(20 * time.Millisecond)); err != nil {
			t.Fatalf("SetWriteDeadline(fill) = %v", err)
		}
		written, fillErr := stdinW.Write(chunk)
		filled += written
		if errors.Is(fillErr, os.ErrDeadlineExceeded) {
			break
		}
		if fillErr != nil {
			t.Fatalf("fill pipe err = %v", fillErr)
		}
	}
	if err := stdinW.SetWriteDeadline(time.Time{}); err != nil {
		t.Fatalf("SetWriteDeadline(clear after fill) = %v", err)
	}

	writeDone := make(chan struct {
		n   int
		err error
	}, 1)
	go func() {
		wn, werr := stdinW.Write([]byte("blocked-frame\n"))
		writeDone <- struct {
			n   int
			err error
		}{n: wn, err: werr}
	}()

	time.Sleep(25 * time.Millisecond)
	if err := stdinW.SetWriteDeadline(time.Unix(1, 0)); err != nil {
		t.Fatalf("SetWriteDeadline(interrupt) = %v", err)
	}

	select {
	case res := <-writeDone:
		if res.n != 0 || !errors.Is(res.err, os.ErrDeadlineExceeded) {
			t.Fatalf("interrupted Write = (%d, %v), want (0, os.ErrDeadlineExceeded)", res.n, res.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("blocked Windows overlapped pipe write did not unblock on SetWriteDeadline")
	}

	if err := stdinW.SetWriteDeadline(time.Time{}); err != nil {
		t.Fatalf("SetWriteDeadline(clear after interrupt) = %v", err)
	}
	drainBuf := make([]byte, filled)
	if _, err := io.ReadFull(stdinR, drainBuf); err != nil {
		t.Fatalf("drain filled pipe: %v", err)
	}
	after := []byte("after-reset\n")
	if n, err := stdinW.Write(after); err != nil || n != len(after) {
		t.Fatalf("post-reset Write = (%d, %v), want (%d, nil)", n, err, len(after))
	}
	gotAfter := make([]byte, len(after))
	if _, err := io.ReadFull(stdinR, gotAfter); err != nil {
		t.Fatalf("ReadFull(after): %v", err)
	}
	if !bytes.Equal(gotAfter, after) {
		t.Fatalf("post-reset read %q, want %q", gotAfter, after)
	}
}

func TestAttachMCPStdinPipeWindowsSetsStdinAndClosesChildRead(t *testing.T) {
	t.Parallel()

	cmd := exec.Command("cmd.exe", "/c", "exit", "0")
	stdinW, closeChildRead, err := attachMCPStdinPipe(cmd)
	if err != nil {
		t.Fatalf("attachMCPStdinPipe: %v", err)
	}
	defer func() {
		closeChildRead()
		_ = stdinW.Close()
	}()

	if _, ok := cmd.Stdin.(*os.File); !ok {
		t.Fatalf("cmd.Stdin type = %T, want *os.File", cmd.Stdin)
	}
	wd, ok := stdinW.(writeDeadliner)
	if !ok {
		t.Fatalf("stdinW type = %T, want writeDeadliner", stdinW)
	}
	if err := wd.SetWriteDeadline(time.Time{}); err != nil {
		t.Fatalf("SetWriteDeadline(zero) = %v, want nil", err)
	}

	// Closing the child read end (twice, proving idempotency) breaks the pipe
	// immediately because no duplicate read handle remains open.
	closeChildRead()
	closeChildRead()
	if _, err := stdinW.Write([]byte("after-close\n")); err == nil {
		t.Fatal("Write succeeded after child read end closed, want error")
	}
}
