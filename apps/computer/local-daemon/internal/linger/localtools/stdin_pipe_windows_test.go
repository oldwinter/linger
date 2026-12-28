//go:build windows

package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"golang.org/x/sys/windows"
)

var procPeekNamedPipe = windows.NewLazySystemDLL("kernel32.dll").NewProc("PeekNamedPipe")

func peekNamedPipeAvail(f *os.File) (uint32, error) {
	raw, err := f.SyscallConn()
	if err != nil {
		return 0, err
	}
	var avail uint32
	var peekErr error
	if err := raw.Control(func(fd uintptr) {
		r1, _, callErr := procPeekNamedPipe.Call(
			fd,
			0,
			0,
			0,
			uintptr(unsafe.Pointer(&avail)),
			0,
		)
		if r1 == 0 {
			peekErr = callErr
		}
	}); err != nil {
		return 0, err
	}
	return avail, peekErr
}

func waitPeekNamedPipeAvail(t *testing.T, f *os.File, minBytes uint32, timeout time.Duration) uint32 {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		avail, err := peekNamedPipeAvail(f)
		if err != nil {
			t.Fatalf("PeekNamedPipe: %v", err)
		}
		if avail >= minBytes {
			return avail
		}
		if time.Now().After(deadline) {
			t.Fatalf("PeekNamedPipe avail = %d after %v, want >= %d", avail, timeout, minBytes)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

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

		// A payload strictly larger than the 64 KiB outbound pipe buffer delivers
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

		// Reading 1 byte from stdinR plus checking PeekNamedPipe deterministically
		// proves Write entered the kernel pipe and delivered bytes while the
		// remainder is pending in-flight — no blind sleep required.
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
		if one[0] != 'w' {
			t.Fatalf("first delivered byte = %q, want 'w'", one[0])
		}
		waitPeekNamedPipeAvail(t, stdinR, 1, 2*time.Second)

		if err := stdinW.SetWriteDeadline(time.Unix(1, 0)); err != nil {
			t.Fatalf("SetWriteDeadline(interrupt) = %v, want nil", err)
		}
		select {
		case res := <-writeDone:
			// On Windows, CancelIoEx can return (0, os.ErrDeadlineExceeded) even
			// after prefix bytes were delivered; do not require res.n > 0.
			if !errors.Is(res.err, os.ErrDeadlineExceeded) {
				t.Fatalf("interrupted oversized Write = (%d, %v), want os.ErrDeadlineExceeded", res.n, res.err)
			}
			if res.n < 0 || res.n > len(bigPayload) {
				t.Fatalf("interrupted oversized Write byte count = %d, want 0 <= n <= %d", res.n, len(bigPayload))
			}
		case <-time.After(5 * time.Second):
			t.Fatal("in-flight oversized Windows pipe write did not unblock on SetWriteDeadline")
		}
	})

	t.Run("mcp_client_interrupted_oversized_write_fails_closed", func(t *testing.T) {
		t.Parallel()
		stdinW, stdinR, err := newInterruptibleWindowsStdinPipe()
		if err != nil {
			t.Fatalf("newInterruptibleWindowsStdinPipe: %v", err)
		}
		stdoutR, stdoutW, err := os.Pipe()
		if err != nil {
			_ = stdinW.Close()
			_ = stdinR.Close()
			t.Fatal(err)
		}
		exited := make(chan struct{})
		var exitOnce sync.Once
		var stopCalled atomic.Bool
		client := &mcpClient{
			pending:   map[uint64]chan rpcReply{},
			stdin:     stdinW,
			stdout:    stdoutR,
			writeSlot: make(chan struct{}, 1),
			done:      make(chan struct{}),
			exited:    exited,
			stop: func() {
				stopCalled.Store(true)
				_ = stdinR.Close()
				_ = stdoutW.Close()
				exitOnce.Do(func() { close(exited) })
			},
		}
		go client.read()
		t.Cleanup(func() {
			_ = client.close()
			_ = stdinW.Close()
			_ = stdinR.Close()
			_ = stdoutR.Close()
			_ = stdoutW.Close()
			exitOnce.Do(func() { close(exited) })
			select {
			case <-client.done:
			case <-time.After(5 * time.Second):
				t.Error("client.read did not exit during cleanup")
			}
		})

		journal, err := openJournal(filepath.Join(t.TempDir(), "action.json"))
		if err != nil {
			t.Fatal(err)
		}
		m := &Manager{journal: journal, operations: map[*operation]bool{}}
		op := &operation{manager: m, spec: provider.OperationSpec{AgentID: "a"}, identity: mcpproxy.OperationIdentity{OperationID: "op"}}
		c := &cuaSession{
			op:           op,
			client:       client,
			label:        "win-ambiguous-cancel",
			permitted:    true,
			started:      true,
			desktopCheck: func() error { return nil },
		}
		op.cua = c

		// Oversized click payload exceeds the 64 KiB pipe buffer so a prefix is
		// delivered and WriteFile blocks in-flight.
		bigArgs := json.RawMessage(fmt.Sprintf(`{"text":%q}`, strings.Repeat("x", mcpStdinPipeBufferSize*4)))
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		callDone := make(chan error, 1)
		go func() {
			_, callErr := c.call(ctx, "click", bigArgs)
			callDone <- callErr
		}()

		var one [1]byte
		readOneDone := make(chan error, 1)
		go func() {
			_, rerr := io.ReadFull(stdinR, one[:])
			readOneDone <- rerr
		}()
		select {
		case rerr := <-readOneDone:
			if rerr != nil {
				t.Fatalf("read first byte of Windows click frame: %v", rerr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("Windows click frame did not deliver first byte")
		}
		waitPeekNamedPipeAvail(t, stdinR, 1, 2*time.Second)

		cancel()
		select {
		case callErr := <-callDone:
			if !errors.Is(callErr, errOutcomeUnknown) || !errors.Is(callErr, context.Canceled) || !errors.Is(callErr, os.ErrDeadlineExceeded) {
				t.Fatalf("Windows interrupted write err = %v, want errOutcomeUnknown + Canceled + os.ErrDeadlineExceeded", callErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("Windows interrupted click did not return")
		}

		// Even if GetOverlappedResult returned n == 0, mcpClient must fail closed:
		// mark stream corrupted, refuse pooling, reject the next frame, and
		// reclaim the client in drain() while keeping the journal blocked.
		if !client.isWriteCorrupted() || client.reusable() {
			t.Fatalf("Windows interrupted write left client clean: corrupted=%v reusable=%v", client.isWriteCorrupted(), client.reusable())
		}
		if !journal.blocked() {
			t.Fatal("Windows interrupted write falsely cleared action journal")
		}
		followCtx, followCancel := context.WithTimeout(t.Context(), 5*time.Second)
		_, followErr := client.request(followCtx, "tools/call", map[string]any{"name": "end_session", "arguments": map[string]string{"session": c.label}})
		followCancel()
		if !errors.Is(followErr, io.ErrClosedPipe) {
			t.Fatalf("follow-up request on corrupted Windows pipe err = %v, want io.ErrClosedPipe", followErr)
		}

		drainErr := c.drain()
		if !errors.Is(drainErr, mcpproxy.ErrCleanupUnconfirmed) {
			t.Fatalf("drain err = %v, want ErrCleanupUnconfirmed", drainErr)
		}
		if !stopCalled.Load() || !client.isClosing() {
			t.Fatalf("drain did not reclaim corrupted Windows client: stop=%v closing=%v", stopCalled.Load(), client.isClosing())
		}
		if !journal.blocked() || c.ended {
			t.Fatalf("drain cleared unconfirmed state: blocked=%v ended=%v", journal.blocked(), c.ended)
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
		// written < len(chunk), then top off single bytes until 0 free bytes remain.
		const fillDeadline = 250 * time.Millisecond
		chunk := bytes.Repeat([]byte("a"), 4096)
		filled := 0
		chunkFull := false
		for i := 0; i < (mcpStdinPipeBufferSize*32)/len(chunk); i++ {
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

		// Verify via kernel PeekNamedPipe that the pipe actually holds the
		// buffered bytes (proving the fill loop genuinely filled the pipe rather
		// than timing out early on a slow runner).
		beforeAvail := waitPeekNamedPipeAvail(t, stdinR, uint32(filled), 2*time.Second)

		// Arm a bounded future write deadline synchronously before Write so
		// WriteFile enters the kernel on the full pipe, blocks until the poller
		// deadline expires, and cancels cleanly with zero goroutine scheduling
		// race.
		if err := stdinW.SetWriteDeadline(time.Now().Add(150 * time.Millisecond)); err != nil {
			t.Fatalf("SetWriteDeadline(future): %v", err)
		}
		wn, werr := stdinW.Write([]byte("blocked-frame\n"))
		if wn != 0 || !errors.Is(werr, os.ErrDeadlineExceeded) {
			t.Fatalf("full-pipe deadline Write = (%d, %v), want (0, os.ErrDeadlineExceeded)", wn, werr)
		}
		afterAvail, err := peekNamedPipeAvail(stdinR)
		if err != nil {
			t.Fatalf("PeekNamedPipe(after): %v", err)
		}
		if afterAvail != beforeAvail {
			t.Fatalf("PeekNamedPipe avail changed across zero-byte blocked write: got %d, want %d", afterAvail, beforeAvail)
		}

		// Reset deadline, drain the buffered bytes, verify pipe is empty via
		// PeekNamedPipe, and verify a follow-up write round-trips cleanly.
		if err := stdinW.SetWriteDeadline(time.Time{}); err != nil {
			t.Fatalf("SetWriteDeadline(clear after interrupt) = %v, want nil", err)
		}
		drainDone := make(chan error, 1)
		go func() {
			drainBuf := make([]byte, int(beforeAvail))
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
		emptyAvail, err := peekNamedPipeAvail(stdinR)
		if err != nil {
			t.Fatalf("PeekNamedPipe(empty): %v", err)
		}
		if emptyAvail != 0 {
			t.Fatalf("PeekNamedPipe avail after drain = %d, want 0", emptyAvail)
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

	t.Run("close_interrupts_in_flight_write_and_is_idempotent", func(t *testing.T) {
		t.Parallel()
		stdinW, stdinR, err := newInterruptibleWindowsStdinPipe()
		if err != nil {
			t.Fatalf("newInterruptibleWindowsStdinPipe: %v", err)
		}
		t.Cleanup(func() {
			_ = stdinW.Close()
			_ = stdinR.Close()
		})

		bigPayload := bytes.Repeat([]byte("c"), mcpStdinPipeBufferSize*4)
		type writeOutcome struct {
			n   int
			err error
		}
		writeDone := make(chan writeOutcome, 1)
		go func() {
			wn, werr := stdinW.Write(bigPayload)
			writeDone <- writeOutcome{n: wn, err: werr}
		}()

		var one [1]byte
		readOneDone := make(chan error, 1)
		go func() {
			_, rerr := io.ReadFull(stdinR, one[:])
			readOneDone <- rerr
		}()
		select {
		case rerr := <-readOneDone:
			if rerr != nil {
				t.Fatalf("read 1 byte before Close: %v", rerr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("oversized write did not deliver first byte before Close")
		}
		waitPeekNamedPipeAvail(t, stdinR, 1, 2*time.Second)

		if err := stdinW.Close(); err != nil {
			t.Fatalf("first Close() = %v, want nil", err)
		}
		select {
		case res := <-writeDone:
			if !errors.Is(res.err, os.ErrClosed) {
				t.Fatalf("Write interrupted by Close() = (%d, %v), want os.ErrClosed", res.n, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("in-flight Windows overlapped pipe write did not unblock on Close()")
		}

		if err := stdinW.Close(); err != nil {
			t.Fatalf("second Close() = %v, want nil", err)
		}
		if err := stdinW.SetWriteDeadline(time.Time{}); !errors.Is(err, os.ErrClosed) {
			t.Fatalf("SetWriteDeadline after Close = %v, want os.ErrClosed", err)
		}
		if n, err := stdinW.Write([]byte("after-close\n")); n != 0 || !errors.Is(err, os.ErrClosed) {
			t.Fatalf("Write after Close = (%d, %v), want (0, os.ErrClosed)", n, err)
		}
	})

	t.Run("shortening_active_deadline_wakes_blocked_write_immediately", func(t *testing.T) {
		t.Parallel()
		stdinW, stdinR, err := newInterruptibleWindowsStdinPipe()
		if err != nil {
			t.Fatalf("newInterruptibleWindowsStdinPipe: %v", err)
		}
		t.Cleanup(func() {
			_ = stdinW.Close()
			_ = stdinR.Close()
		})

		// Set a long future deadline so Write blocks in WaitForMultipleObjects,
		// then verify SetWriteDeadline(past) wakes it immediately via wakeEvent.
		if err := stdinW.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil {
			t.Fatalf("SetWriteDeadline(30s) = %v, want nil", err)
		}
		bigPayload := bytes.Repeat([]byte("d"), mcpStdinPipeBufferSize*4)
		type writeOutcome struct {
			n   int
			err error
		}
		writeDone := make(chan writeOutcome, 1)
		go func() {
			wn, werr := stdinW.Write(bigPayload)
			writeDone <- writeOutcome{n: wn, err: werr}
		}()

		var one [1]byte
		readOneDone := make(chan error, 1)
		go func() {
			_, rerr := io.ReadFull(stdinR, one[:])
			readOneDone <- rerr
		}()
		select {
		case rerr := <-readOneDone:
			if rerr != nil {
				t.Fatalf("read 1 byte under 30s deadline: %v", rerr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("oversized write did not deliver first byte under 30s deadline")
		}
		waitPeekNamedPipeAvail(t, stdinR, 1, 2*time.Second)

		interruptAt := time.Now()
		if err := stdinW.SetWriteDeadline(time.Unix(1, 0)); err != nil {
			t.Fatalf("SetWriteDeadline(past) = %v, want nil", err)
		}
		select {
		case res := <-writeDone:
			if !errors.Is(res.err, os.ErrDeadlineExceeded) {
				t.Fatalf("shortened-deadline Write = (%d, %v), want os.ErrDeadlineExceeded", res.n, res.err)
			}
			if elapsed := time.Since(interruptAt); elapsed >= 2*time.Second {
				t.Fatalf("shortened deadline took %v to wake blocked write, want immediate wake", elapsed)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("shortening active deadline did not wake blocked Windows pipe write")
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
	if !isZeroByteDeadlineWriteAmbiguous(stdinW) {
		t.Fatal("Windows overlapped stdin pipe must report zero-byte deadline writes ambiguous")
	}

	// Closing the child read end (twice, proving idempotency) breaks the pipe
	// immediately because no duplicate read handle remains open.
	closeChildRead()
	closeChildRead()
	if _, err := stdinW.Write([]byte("after-close\n")); err == nil {
		t.Fatal("Write succeeded after child read end closed, want error")
	}
}
