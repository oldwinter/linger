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

	t.Run("pre_write_deadline_and_roundtrip", func(t *testing.T) {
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
		readDone := make(chan error, 1)
		got := make([]byte, len(want))
		go func() {
			_, rerr := io.ReadFull(stdinR, got)
			readDone <- rerr
		}()
		select {
		case rerr := <-readDone:
			if rerr != nil {
				t.Fatalf("ReadFull: %v", rerr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("ReadFull timed out")
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("read %q, want %q", got, want)
		}
	})

	t.Run("interrupt_in_flight_oversized_write", func(t *testing.T) {
		t.Parallel()
		stdinW, stdinR, err := newInterruptibleWindowsStdinPipe()
		if err != nil {
			t.Fatalf("newInterruptibleWindowsStdinPipe: %v", err)
		}
		t.Cleanup(func() {
			_ = stdinW.Close()
			_ = stdinR.Close()
		})

		// A payload strictly larger than the 64 KiB outbound pipe buffer writes
		// a prefix into the pipe and then blocks in overlapped WriteFile.
		bigPayload := bytes.Repeat([]byte("w"), mcpStdinPipeBufferSize*4)
		type writeOutcome struct {
			n   int
			err error
		}
		writeDone := make(chan writeOutcome, 1)
		go func() {
			wn, werr := stdinW.Write(bigPayload)
			writeDone <- writeOutcome{n: wn, err: werr}
		}()

		// Reading 1 byte from stdinR deterministically proves Write has already
		// entered the kernel pipe and buffered bytes while the remainder is
		// pending in-flight — no blind sleep required.
		var one [1]byte
		readOneDone := make(chan error, 1)
		go func() {
			_, rerr := io.ReadFull(stdinR, one[:])
			readOneDone <- rerr
		}()
		select {
		case rerr := <-readOneDone:
			if rerr != nil {
				t.Fatalf("read 1 byte from Windows named pipe: %v", rerr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("oversized write did not deliver first byte to Windows named pipe")
		}

		if err := stdinW.SetWriteDeadline(time.Unix(1, 0)); err != nil {
			t.Fatalf("SetWriteDeadline(interrupt) = %v, want nil", err)
		}
		select {
		case res := <-writeDone:
			if !errors.Is(res.err, os.ErrDeadlineExceeded) {
				t.Fatalf("interrupted oversized Write = (%d, %v), want os.ErrDeadlineExceeded", res.n, res.err)
			}
			if res.n <= 0 || res.n >= len(bigPayload) {
				t.Fatalf("interrupted oversized Write byte count = %d, want 0 < n < %d", res.n, len(bigPayload))
			}
		case <-time.After(5 * time.Second):
			t.Fatal("in-flight oversized Windows pipe write did not unblock on SetWriteDeadline")
		}
	})

	t.Run("full_pipe_zero_byte_interrupt_and_recovery", func(t *testing.T) {
		t.Parallel()
		stdinW, stdinR, err := newInterruptibleWindowsStdinPipe()
		if err != nil {
			t.Fatalf("newInterruptibleWindowsStdinPipe: %v", err)
		}
		t.Cleanup(func() {
			_ = stdinW.Close()
			_ = stdinR.Close()
		})

		// Deterministically fill the pipe buffer in bounded chunks with generous
		// per-write deadlines until a chunk hits os.ErrDeadlineExceeded with
		// written < len(chunk) (proving the buffer is full), then top off single
		// bytes until 0 free bytes remain.
		const fillDeadline = 250 * time.Millisecond
		chunk := bytes.Repeat([]byte("a"), 4096)
		filled := 0
		chunkFull := false
		for i := 0; i < (mcpStdinPipeBufferSize*8)/len(chunk); i++ {
			if err := stdinW.SetWriteDeadline(time.Now().Add(fillDeadline)); err != nil {
				t.Fatalf("SetWriteDeadline(fill): %v", err)
			}
			written, fillErr := stdinW.Write(chunk)
			filled += written
			if errors.Is(fillErr, os.ErrDeadlineExceeded) && written < len(chunk) {
				chunkFull = true
				break
			}
			if fillErr != nil {
				t.Fatalf("fill pipe err = %v", fillErr)
			}
		}
		if !chunkFull || filled == 0 {
			t.Fatalf("failed to fill Windows pipe buffer deterministically: chunkFull=%v filled=%d", chunkFull, filled)
		}
		oneByte := []byte{'b'}
		for i := 0; i < len(chunk); i++ {
			if err := stdinW.SetWriteDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
				t.Fatalf("SetWriteDeadline(fill 1B): %v", err)
			}
			written, fillErr := stdinW.Write(oneByte)
			filled += written
			if errors.Is(fillErr, os.ErrDeadlineExceeded) && written == 0 {
				break
			}
			if fillErr != nil {
				t.Fatalf("fill pipe 1B err = %v", fillErr)
			}
		}
		if err := stdinW.SetWriteDeadline(time.Time{}); err != nil {
			t.Fatalf("SetWriteDeadline(clear after fill) = %v, want nil", err)
		}

		// Start a zero-progress blocked write on the full pipe; verify it does
		// not complete early before interrupting it via SetWriteDeadline(past).
		type writeOutcome struct {
			n   int
			err error
		}
		writeStarting := make(chan struct{})
		writeDone := make(chan writeOutcome, 1)
		go func() {
			close(writeStarting)
			wn, werr := stdinW.Write([]byte("blocked-frame\n"))
			writeDone <- writeOutcome{n: wn, err: werr}
		}()

		select {
		case <-writeStarting:
		case <-time.After(5 * time.Second):
			t.Fatal("blocked write goroutine did not start")
		}
		select {
		case res := <-writeDone:
			t.Fatalf("write on full pipe returned before SetWriteDeadline: (%d, %v)", res.n, res.err)
		case <-time.After(100 * time.Millisecond):
		}

		if err := stdinW.SetWriteDeadline(time.Unix(1, 0)); err != nil {
			t.Fatalf("SetWriteDeadline(interrupt) = %v, want nil", err)
		}
		select {
		case res := <-writeDone:
			if res.n != 0 || !errors.Is(res.err, os.ErrDeadlineExceeded) {
				t.Fatalf("interrupted full-pipe Write = (%d, %v), want (0, os.ErrDeadlineExceeded)", res.n, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("blocked Windows overlapped pipe write did not unblock on SetWriteDeadline")
		}

		// Reset deadline, drain the buffered bytes, and verify a follow-up write
		// round-trips cleanly.
		if err := stdinW.SetWriteDeadline(time.Time{}); err != nil {
			t.Fatalf("SetWriteDeadline(clear after interrupt) = %v, want nil", err)
		}
		drainDone := make(chan error, 1)
		go func() {
			drainBuf := make([]byte, filled)
			_, rerr := io.ReadFull(stdinR, drainBuf)
			drainDone <- rerr
		}()
		select {
		case rerr := <-drainDone:
			if rerr != nil {
				t.Fatalf("drain filled pipe: %v", rerr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("draining filled pipe timed out")
		}

		after := []byte("after-reset\n")
		if n, err := stdinW.Write(after); err != nil || n != len(after) {
			t.Fatalf("post-reset Write = (%d, %v), want (%d, nil)", n, err, len(after))
		}
		gotAfter := make([]byte, len(after))
		readAfterDone := make(chan error, 1)
		go func() {
			_, rerr := io.ReadFull(stdinR, gotAfter)
			readAfterDone <- rerr
		}()
		select {
		case rerr := <-readAfterDone:
			if rerr != nil {
				t.Fatalf("ReadFull(after): %v", rerr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("ReadFull(after) timed out")
		}
		if !bytes.Equal(gotAfter, after) {
			t.Fatalf("post-reset read %q, want %q", gotAfter, after)
		}
	})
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
