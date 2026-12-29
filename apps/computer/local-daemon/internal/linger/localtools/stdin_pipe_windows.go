//go:build windows

package localtools

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"runtime"
	"sync"
	"time"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const (
	mcpStdinPipeBufferSize = 64 * 1024
	maxWindowsWriteChunk   = 1 << 30 // 1 GiB cap per WriteFile call (matches Go internal/poll)
)

// attachMCPStdinPipe attaches an overlapped outbound Windows named pipe to
// cmd.Stdin so the parent write handle supports interruptible deadlines across
// all Go versions without relying on os.NewFile's IOCP association (which
// rejects outbound NPFS pipes in Go 1.27+), while the child inherits a standard
// synchronous read handle.
func attachMCPStdinPipe(cmd *exec.Cmd) (io.WriteCloser, func(), error) {
	if cmd.Stdin != nil {
		return nil, nil, errors.New("exec: Stdin already set")
	}
	if cmd.Process != nil {
		return nil, nil, errors.New("exec: StdinPipe after process started")
	}
	stdinW, stdinR, err := newInterruptibleWindowsStdinPipe()
	if err != nil {
		return nil, nil, err
	}
	cmd.Stdin = stdinR
	var closeOnce sync.Once
	closeChildRead := func() {
		closeOnce.Do(func() {
			_ = stdinR.Close()
		})
	}
	return stdinW, closeChildRead, nil
}

// windowsOverlappedPipeWriter wraps a FILE_FLAG_OVERLAPPED Windows named pipe
// write handle with Go-version-independent SetWriteDeadline and Close
// cancellation via WaitForMultipleObjects + CancelIoEx + GetOverlappedResult.
//
// Lock ordering is strictly acyclic: writeMu -> mu.
// Close() signals wakeEvent under mu, cancels any pending I/O via CancelIoEx
// outside mu, and acquires writeMu -> mu before closing the OS handles so no
// active Write or SetWriteDeadline can ever race with handle teardown.
type windowsOverlappedPipeWriter struct {
	writeMu      sync.Mutex
	mu           sync.Mutex
	handle       windows.Handle
	ioEvent      windows.Handle
	wakeEvent    windows.Handle
	waitHandles  [2]windows.Handle
	deadline     time.Time
	closed       bool
	closeOnce    sync.Once
	closeErr     error
	name         string
	onBeforeWait func(waitMs uint32)
	waitFn       func([]windows.Handle, bool, uint32) (uint32, error)
}

var _ interface {
	io.WriteCloser
	writeDeadliner
	zeroByteDeadlineAmbiguity
} = (*windowsOverlappedPipeWriter)(nil)

func newWindowsOverlappedPipeWriter(handle windows.Handle, name string) (*windowsOverlappedPipeWriter, error) {
	ioEvent, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, fmt.Errorf("create MCP stdin pipe I/O event: %w", err)
	}
	wakeEvent, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CloseHandle(ioEvent)
		return nil, fmt.Errorf("create MCP stdin pipe wake event: %w", err)
	}
	return &windowsOverlappedPipeWriter{
		handle:      handle,
		ioEvent:     ioEvent,
		wakeEvent:   wakeEvent,
		waitHandles: [2]windows.Handle{ioEvent, wakeEvent},
		name:        name,
	}, nil
}

func (w *windowsOverlappedPipeWriter) setOnBeforeWait(fn func(waitMs uint32)) {
	w.mu.Lock()
	w.onBeforeWait = fn
	w.mu.Unlock()
}

func (w *windowsOverlappedPipeWriter) setWaitFn(fn func([]windows.Handle, bool, uint32) (uint32, error)) {
	w.mu.Lock()
	w.waitFn = fn
	w.mu.Unlock()
}

// zeroByteDeadlineWriteAmbiguous reports true because cancelling an overlapped
// Windows WriteFile via CancelIoEx (SetWriteDeadline or Close) can return
// (0, os.ErrDeadlineExceeded/os.ErrClosed) even after a prefix of the frame
// was already delivered into the named pipe.
func (w *windowsOverlappedPipeWriter) zeroByteDeadlineWriteAmbiguous() bool {
	return true
}

func (w *windowsOverlappedPipeWriter) SetWriteDeadline(t time.Time) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return &os.PathError{Op: "setdeadline", Path: w.name, Err: os.ErrClosed}
	}
	w.deadline = t
	_ = windows.SetEvent(w.wakeEvent)
	return nil
}

func (w *windowsOverlappedPipeWriter) Close() error {
	w.closeOnce.Do(func() {
		w.mu.Lock()
		w.closed = true
		_ = windows.SetEvent(w.wakeEvent)
		h := w.handle
		w.mu.Unlock()

		// Interrupt any in-flight overlapped WriteFile before waiting on writeMu.
		// Only closeOnce.Do ever closes handle, so h remains valid here.
		if h != 0 && h != windows.InvalidHandle {
			_ = windows.CancelIoEx(h, nil)
		}

		// Wait until any in-flight Write (and SetWriteDeadline) has completely
		// finished and unpinned its OVERLAPPED/buffer before closing OS handles.
		w.writeMu.Lock()
		w.mu.Lock()
		var firstErr error
		closeHandle := func(hp *windows.Handle) {
			if *hp != 0 && *hp != windows.InvalidHandle {
				if err := windows.CloseHandle(*hp); err != nil && firstErr == nil {
					firstErr = err
				}
				*hp = windows.InvalidHandle
			}
		}
		closeHandle(&w.handle)
		closeHandle(&w.ioEvent)
		closeHandle(&w.wakeEvent)
		w.waitHandles = [2]windows.Handle{windows.InvalidHandle, windows.InvalidHandle}
		w.mu.Unlock()
		w.writeMu.Unlock()

		if firstErr != nil {
			w.closeErr = &os.PathError{Op: "close", Path: w.name, Err: firstErr}
		}
	})
	return w.closeErr
}

func (w *windowsOverlappedPipeWriter) Write(p []byte) (int, error) {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()

	if len(p) == 0 {
		w.mu.Lock()
		isClosed := w.closed
		dl := w.deadline
		w.mu.Unlock()
		if isClosed {
			return 0, &os.PathError{Op: "write", Path: w.name, Err: os.ErrClosed}
		}
		if !dl.IsZero() && !time.Now().Before(dl) {
			return 0, &os.PathError{Op: "write", Path: w.name, Err: os.ErrDeadlineExceeded}
		}
		return 0, nil
	}

	total := 0
	for total < len(p) {
		end := len(p)
		if end-total > maxWindowsWriteChunk {
			end = total + maxWindowsWriteChunk
		}
		n, err := w.writeChunkLocked(p[total:end], end == len(p))
		total += n
		if err != nil {
			return total, err
		}
		if n == 0 {
			return total, io.ErrShortWrite
		}
	}
	return total, nil
}

// writeChunkLocked writes one non-empty chunk while w.writeMu is held.
// Using a dedicated helper ensures any pending overlapped IRP is cancelled and
// reaped via GetOverlappedResult(..., true) strictly before runtime.Pinner.Unpin
// runs, even during panic unwinding.
func (w *windowsOverlappedPipeWriter) writeChunkLocked(chunk []byte, isLastChunk bool) (int, error) {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return 0, &os.PathError{Op: "write", Path: w.name, Err: os.ErrClosed}
	}
	if !w.deadline.IsZero() && !time.Now().Before(w.deadline) {
		w.mu.Unlock()
		return 0, &os.PathError{Op: "write", Path: w.name, Err: os.ErrDeadlineExceeded}
	}
	h := w.handle
	ioEvent := w.ioEvent
	wakeEvent := w.wakeEvent
	w.mu.Unlock()

	if err := windows.ResetEvent(ioEvent); err != nil {
		return 0, &os.PathError{Op: "write", Path: w.name, Err: err}
	}

	ov := new(windows.Overlapped)
	ov.HEvent = ioEvent

	var pinner runtime.Pinner
	pinner.Pin(ov)
	pinner.Pin(&chunk[0])
	pinner.Pin(&w.waitHandles[0])
	ioPending := false
	defer func() {
		if ioPending {
			_ = windows.CancelIoEx(h, ov)
			var ignored uint32
			_ = windows.GetOverlappedResult(h, ov, &ignored, true)
			ioPending = false
		}
		pinner.Unpin()
	}()

	var done uint32
	err := windows.WriteFile(h, chunk, &done, ov)
	if err == nil {
		// Synchronous completion: on overlapped handles, if WriteFile left done
		// unset, read the completed byte count from the OVERLAPPED result.
		if done == 0 {
			if gerr := windows.GetOverlappedResult(h, ov, &done, true); gerr != nil {
				return int(done), w.mapAbortedOrPathErr(gerr)
			}
		}
		if done == 0 {
			return 0, io.ErrShortWrite
		}
		return int(done), nil
	}
	if !errors.Is(err, windows.ERROR_IO_PENDING) {
		return 0, w.mapAbortedOrPathErr(err)
	}
	ioPending = true

	const maxWaitDuration = time.Duration(math.MaxInt32) * time.Millisecond

	for {
		// Reset wakeEvent and snapshot closed/deadline atomically under w.mu
		// so any concurrent Close or SetWriteDeadline that arrives after unlock
		// signals wakeEvent and wakes WaitForMultipleObjects with zero lost
		// wakeups.
		w.mu.Lock()
		_ = windows.ResetEvent(wakeEvent)
		isClosed := w.closed
		dl := w.deadline
		beforeWait := w.onBeforeWait
		waitFn := w.waitFn
		w.mu.Unlock()

		var waitMs uint32 = windows.INFINITE
		expired := false
		if !dl.IsZero() {
			remaining := time.Until(dl)
			if remaining <= 0 {
				expired = true
			} else if remaining >= maxWaitDuration {
				waitMs = math.MaxInt32
			} else {
				ms := (remaining + time.Millisecond - 1) / time.Millisecond
				if ms < 1 {
					ms = 1
				}
				waitMs = uint32(ms)
			}
		}

		if isClosed || expired {
			return w.cancelAndReapLocked(h, ov, isClosed, &ioPending)
		}

		if beforeWait != nil {
			beforeWait(waitMs)
		}
		if waitFn == nil {
			waitFn = windows.WaitForMultipleObjects
		}
		ev, werr := waitFn(w.waitHandles[:], false, waitMs)
		switch ev {
		case windows.WAIT_OBJECT_0:
			gerr := windows.GetOverlappedResult(h, ov, &done, true)
			ioPending = false
			if gerr == nil {
				if done == 0 {
					return 0, io.ErrShortWrite
				}
				return int(done), nil
			}
			return int(done), w.mapAbortedOrPathErr(gerr)
		case windows.WAIT_OBJECT_0 + 1, uint32(windows.WAIT_TIMEOUT):
			// Re-check closed/deadline at top of loop.
			continue
		default:
			_ = windows.CancelIoEx(h, ov)
			gerr := windows.GetOverlappedResult(h, ov, &done, true)
			ioPending = false
			if werr == nil {
				werr = fmt.Errorf("WaitForMultipleObjects returned unexpected status %#x", ev)
			}
			waitPathErr := &os.PathError{Op: "write", Path: w.name, Err: werr}
			w.mu.Lock()
			closedNow := w.closed
			w.mu.Unlock()
			sentinel := os.ErrDeadlineExceeded
			if closedNow {
				sentinel = os.ErrClosed
			}
			if gerr == nil {
				if int(done) == len(chunk) && isLastChunk {
					return int(done), nil
				}
				return int(done), errors.Join(sentinel, waitPathErr)
			}
			if errors.Is(gerr, windows.ERROR_OPERATION_ABORTED) {
				return int(done), errors.Join(sentinel, waitPathErr)
			}
			return int(done), errors.Join(sentinel, waitPathErr, &os.PathError{Op: "write", Path: w.name, Err: gerr})
		}
	}
}

func (w *windowsOverlappedPipeWriter) cancelAndReapLocked(h windows.Handle, ov *windows.Overlapped, closedHint bool, ioPending *bool) (int, error) {
	_ = windows.CancelIoEx(h, ov)
	var done uint32
	gerr := windows.GetOverlappedResult(h, ov, &done, true)
	*ioPending = false
	if gerr == nil {
		if done == 0 {
			return 0, io.ErrShortWrite
		}
		return int(done), nil
	}
	if errors.Is(gerr, windows.ERROR_OPERATION_ABORTED) {
		w.mu.Lock()
		isClosed := closedHint || w.closed
		w.mu.Unlock()
		if isClosed {
			return int(done), &os.PathError{Op: "write", Path: w.name, Err: os.ErrClosed}
		}
		return int(done), &os.PathError{Op: "write", Path: w.name, Err: os.ErrDeadlineExceeded}
	}
	return int(done), &os.PathError{Op: "write", Path: w.name, Err: gerr}
}

func (w *windowsOverlappedPipeWriter) mapAbortedOrPathErr(err error) error {
	if errors.Is(err, windows.ERROR_OPERATION_ABORTED) {
		w.mu.Lock()
		isClosed := w.closed
		dl := w.deadline
		w.mu.Unlock()
		if isClosed {
			return &os.PathError{Op: "write", Path: w.name, Err: os.ErrClosed}
		}
		if !dl.IsZero() && !time.Now().Before(dl) {
			return &os.PathError{Op: "write", Path: w.name, Err: os.ErrDeadlineExceeded}
		}
	}
	return &os.PathError{Op: "write", Path: w.name, Err: err}
}

func newInterruptibleWindowsStdinPipe() (stdinW *windowsOverlappedPipeWriter, stdinR *os.File, err error) {
	var suffix [16]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		return nil, nil, fmt.Errorf("generate MCP stdin pipe name: %w", err)
	}
	pipeName := fmt.Sprintf(`\\.\pipe\linger-mcp-stdin-%d-%s`, os.Getpid(), hex.EncodeToString(suffix[:]))
	nameUTF16, err := windows.UTF16PtrFromString(pipeName)
	if err != nil {
		return nil, nil, err
	}
	sddl, err := privatefs.PipeSecurityDescriptor()
	if err != nil {
		return nil, nil, err
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, nil, err
	}
	sa := &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
	server, err := windows.CreateNamedPipe(
		nameUTF16,
		windows.PIPE_ACCESS_OUTBOUND|windows.FILE_FLAG_FIRST_PIPE_INSTANCE|windows.FILE_FLAG_OVERLAPPED,
		windows.PIPE_TYPE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
		1,
		mcpStdinPipeBufferSize,
		mcpStdinPipeBufferSize,
		0,
		sa,
	)
	runtime.KeepAlive(sd)
	if err != nil {
		return nil, nil, fmt.Errorf("create MCP stdin named pipe: %w", err)
	}
	defer func() {
		if server != windows.InvalidHandle {
			_ = windows.CloseHandle(server)
		}
	}()

	// A newly created single-instance named pipe is already in the listening
	// state, so opening the synchronous client read end transitions the server
	// handle directly to connected with no pending OVERLAPPED call. Keep
	// bInheritHandle=0; Go's syscall.StartProcess duplicates cmd.Stdin into
	// PROC_THREAD_ATTRIBUTE_HANDLE_LIST for the child.
	client, err := windows.CreateFile(
		nameUTF16,
		windows.GENERIC_READ,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.SECURITY_SQOS_PRESENT|windows.SECURITY_ANONYMOUS,
		0,
	)
	if err != nil {
		return nil, nil, fmt.Errorf("connect MCP stdin named pipe client: %w", err)
	}
	defer func() {
		if client != windows.InvalidHandle {
			_ = windows.CloseHandle(client)
		}
	}()

	w, err := newWindowsOverlappedPipeWriter(server, pipeName)
	if err != nil {
		return nil, nil, err
	}
	server = windows.InvalidHandle

	r := os.NewFile(uintptr(client), pipeName)
	if r == nil {
		_ = w.Close()
		return nil, nil, errors.New("wrap MCP stdin named pipe client handle")
	}
	client = windows.InvalidHandle

	if err := w.SetWriteDeadline(time.Time{}); err != nil {
		_ = w.Close()
		_ = r.Close()
		return nil, nil, fmt.Errorf("enable deadline on MCP stdin named pipe: %w", err)
	}
	return w, r, nil
}

// platformZeroByteDeadlineWriteAmbiguous reports true for *os.File on Windows
// because cancelling an overlapped WriteFile via CancelIoEx (SetWriteDeadline
// or Close) can return (0, os.ErrDeadlineExceeded/os.ErrClosed) even after a
// prefix of the frame was already delivered into the named pipe.
func platformZeroByteDeadlineWriteAmbiguous(w io.Writer) bool {
	_, ok := w.(*os.File)
	return ok
}
