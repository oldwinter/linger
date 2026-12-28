//go:build windows

package localtools

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const mcpStdinPipeBufferSize = 64 * 1024

// attachMCPStdinPipe attaches an overlapped outbound Windows named pipe to
// cmd.Stdin so the parent write handle joins Go's IOCP netpoller and supports
// SetWriteDeadline (unlike exec.Cmd.StdinPipe's non-overlapped anonymous pipe),
// while the child inherits a standard synchronous read handle.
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

func newInterruptibleWindowsStdinPipe() (stdinW *os.File, stdinR *os.File, err error) {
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
	if err != nil {
		return nil, nil, fmt.Errorf("create MCP stdin named pipe: %w", err)
	}
	defer func() {
		if server != windows.InvalidHandle {
			_ = windows.CloseHandle(server)
		}
	}()

	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, nil, fmt.Errorf("create MCP stdin pipe connect event: %w", err)
	}
	defer func() {
		_ = windows.CloseHandle(ev)
	}()

	var ov windows.Overlapped
	ov.HEvent = ev
	connErr := windows.ConnectNamedPipe(server, &ov)
	if connErr != nil && !errors.Is(connErr, windows.ERROR_IO_PENDING) {
		return nil, nil, fmt.Errorf("listen on MCP stdin named pipe: %w", connErr)
	}

	// Open the synchronous client read end immediately while the single-instance
	// pipe is listening. Keep bInheritHandle=0; Go's syscall.StartProcess
	// duplicates cmd.Stdin into PROC_THREAD_ATTRIBUTE_HANDLE_LIST for the child.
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
		if errors.Is(connErr, windows.ERROR_IO_PENDING) {
			_ = windows.CancelIoEx(server, &ov)
			var ignored uint32
			_ = windows.GetOverlappedResult(server, &ov, &ignored, true)
		}
		return nil, nil, fmt.Errorf("connect MCP stdin named pipe client: %w", err)
	}
	defer func() {
		if client != windows.InvalidHandle {
			_ = windows.CloseHandle(client)
		}
	}()

	if errors.Is(connErr, windows.ERROR_IO_PENDING) {
		var ignored uint32
		if err := windows.GetOverlappedResult(server, &ov, &ignored, true); err != nil {
			return nil, nil, fmt.Errorf("complete MCP stdin named pipe connect: %w", err)
		}
	}

	// Only wrap server in os.NewFile after ConnectNamedPipe completes so no
	// overlapped IRP is pending when os.NewFile associates server with IOCP.
	w := os.NewFile(uintptr(server), pipeName)
	server = windows.InvalidHandle
	r := os.NewFile(uintptr(client), pipeName)
	client = windows.InvalidHandle
	if err := w.SetWriteDeadline(time.Time{}); err != nil {
		_ = w.Close()
		_ = r.Close()
		return nil, nil, fmt.Errorf("enable deadline on MCP stdin named pipe: %w", err)
	}
	return w, r, nil
}
