// Package localtools binds trusted local desktop tools to the existing
// Operation lifecycle. It is a tool transport, not a Runtime executor.
package localtools

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const maxMCPBytes = 24 * 1024 * 1024

var (
	errOutcomeUnknown      = errors.New("local tool outcome is unknown")
	errWriteBlockedTimeout = errors.New("local tool stdin write blocked until deadline")
	clientCloseTimeout     = 10 * time.Second
)

type rpcReply struct {
	ID     uint64          `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  json.RawMessage `json:"error"`
}

type mcpClient struct {
	mu              sync.Mutex
	next            uint64
	pending         map[uint64]chan rpcReply
	stdin           io.WriteCloser
	stdout          io.ReadCloser
	writeSlot       chan struct{}
	done            chan struct{}
	exited          chan struct{}
	stop            context.CancelFunc
	closeOnce       sync.Once
	closeDone       chan struct{}
	closing         atomic.Bool
	err             error
	onClose         func()
	rejectReason    string
	relayClosed     atomic.Bool
	nextWriteID     uint64
	inFlightWriteID uint64
	writeAbandoned  bool
	writeCorrupted  bool
	beforeWrite     func()
	afterWriteAdmit func()
	onWriteSlotWait func()
	// observe, when set, sees every completed tool call and its result.
	observe func(params any, result json.RawMessage)
}

func (c *mcpClient) setRelayClosed() {
	if c == nil {
		return
	}
	c.relayClosed.Store(true)
}

func (c *mcpClient) isRelayClosed() bool {
	if c == nil {
		return false
	}
	return c.relayClosed.Load()
}

func (c *mcpClient) setRejectionReason(reason string) {
	if c == nil || reason == "" {
		return
	}
	c.mu.Lock()
	if c.rejectReason == "" {
		c.rejectReason = reason
	}
	c.mu.Unlock()
}

func (c *mcpClient) rejectionReason() string {
	if c == nil {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.rejectReason
}

func (c *mcpClient) setOnClose(fn func()) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.onClose = fn
	c.mu.Unlock()
}

func (c *mcpClient) setObserve(fn func(params any, result json.RawMessage)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.observe = fn
	c.mu.Unlock()
}

func (c *mcpClient) getObserve() func(params any, result json.RawMessage) {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.observe
}

func (c *mcpClient) setBeforeWrite(fn func()) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.beforeWrite = fn
	c.mu.Unlock()
}

func (c *mcpClient) getBeforeWrite() func() {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.beforeWrite
}

func (c *mcpClient) setAfterWriteAdmit(fn func()) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.afterWriteAdmit = fn
	c.mu.Unlock()
}

func (c *mcpClient) getAfterWriteAdmit() func() {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.afterWriteAdmit
}

func (c *mcpClient) setOnWriteSlotWait(fn func()) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.onWriteSlotWait = fn
	c.mu.Unlock()
}

func (c *mcpClient) getOnWriteSlotWait() func() {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.onWriteSlotWait
}

func (c *mcpClient) isClosing() bool {
	if c == nil {
		return true
	}
	return c.closing.Load()
}

func (c *mcpClient) isWriteCorrupted() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.writeCorrupted
}

// activeWriteID returns the non-zero ID of a write currently executing inside
// stdin.Write, or 0 when no write is in-flight.
func (c *mcpClient) activeWriteID() uint64 {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inFlightWriteID
}

// reusable reports whether this client is open and has no in-flight,
// abandoned, or stream-corrupted write, so it may safely enter an idle pool.
func (c *mcpClient) reusable() bool {
	if c == nil || c.closed() || c.closing.Load() {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inFlightWriteID == 0 && !c.writeAbandoned && !c.writeCorrupted
}

func startClient(ctx context.Context, command string, args []string, cwd string, env []string) (*mcpClient, error) {
	return startClientWith(ctx, process.Run, command, args, cwd, env)
}

// startClientWith owns the child through run; the user's Chrome relay owns
// only its direct child, so a Chrome it starts outlives the task.
func startClientWith(ctx context.Context, run func(context.Context, *exec.Cmd, time.Duration) error, command string, args []string, cwd string, env []string) (*mcpClient, error) {
	processCtx, stop := context.WithCancel(context.Background())
	cmd := exec.Command(command, args...)
	cmd.Dir, cmd.Env = cwd, env
	stdin, closeChildStdin, err := attachMCPStdinPipe(cmd)
	if err != nil {
		stop()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stop()
		closeChildStdin()
		_ = stdin.Close()
		return nil, err
	}
	// Tool stderr can contain private URLs, headers, and application contents.
	// Diagnostics report the executable identity and protocol failure instead.
	cmd.Stderr = io.Discard
	c := &mcpClient{pending: map[uint64]chan rpcReply{}, stdin: stdin, stdout: stdout,
		writeSlot: make(chan struct{}, 1), done: make(chan struct{}), exited: make(chan struct{}), stop: stop}
	go c.read()
	go func() {
		defer closeChildStdin()
		err := run(processCtx, cmd, time.Second)
		c.mu.Lock()
		c.err = err
		c.mu.Unlock()
		_ = stdin.Close()
		_ = stdout.Close()
		close(c.exited)
	}()
	initialized, err := c.request(ctx, "initialize", map[string]any{
		"protocolVersion": "2025-03-26", "capabilities": map[string]any{},
		"clientInfo": map[string]string{"name": "linger-computer", "version": transport.ReleaseVersion},
	})
	if err == nil {
		// Once the child has replied to initialize, cmd.Start has already
		// duplicated the stdin read handle into the child; release the parent
		// copy immediately (no-op on Unix where exec.Cmd.StdinPipe owns it).
		closeChildStdin()
		var result struct {
			ProtocolVersion string          `json:"protocolVersion"`
			Capabilities    json.RawMessage `json:"capabilities"`
		}
		if json.Unmarshal(initialized, &result) != nil || result.ProtocolVersion == "" || len(result.Capabilities) == 0 {
			err = errors.New("invalid local MCP initialization")
		}
	}
	if err == nil {
		err = c.notify(ctx, "notifications/initialized", nil)
	}
	if err != nil {
		// The caller must retain the original child when cleanup is unknown,
		// including failures before an MCP initialization receipt exists.
		if cleanupErr := c.close(); cleanupErr != nil {
			return c, errors.Join(err, cleanupErr)
		}
		return nil, err
	}
	return c, nil
}

func (c *mcpClient) read() {
	defer close(c.done)
	scanner := bufio.NewScanner(c.stdout)
	scanner.Buffer(make([]byte, 64*1024), maxMCPBytes)
	for scanner.Scan() {
		var envelope struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &envelope) != nil {
			return
		}
		if envelope.Method != "" {
			// Server requests cannot grant permissions or select another root.
			if len(envelope.ID) > 0 {
				response, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": envelope.ID, "error": map[string]any{"code": -32601, "message": "Client request is unavailable"}})
				go func() {
					ctx, cancel := context.WithTimeout(context.Background(), time.Second)
					defer cancel()
					_ = c.write(ctx, response)
				}()
			}
			continue
		}
		var response rpcReply
		if json.Unmarshal(scanner.Bytes(), &response) != nil || response.ID == 0 {
			return
		}
		c.mu.Lock()
		reply := c.pending[response.ID]
		delete(c.pending, response.ID)
		c.mu.Unlock()
		if reply != nil {
			reply <- response
		}
	}
}

type mcpPreWriteCheckKey struct{}

// withMCPPreWriteCheck attaches a non-blocking pre-stdio gate evaluated AFTER
// acquiring writeSlot and immediately BEFORE stdin.Write so requests queued
// behind an earlier write can never escape during a human-takeover pause or
// replay stale post-resume arguments without a fresh observation.
func withMCPPreWriteCheck(ctx context.Context, check func(method string, params any) error) context.Context {
	if check == nil {
		return ctx
	}
	return context.WithValue(ctx, mcpPreWriteCheckKey{}, check)
}

func mcpPreWriteCheckFromContext(ctx context.Context) func(method string, params any) error {
	if ctx == nil {
		return nil
	}
	fn, _ := ctx.Value(mcpPreWriteCheckKey{}).(func(method string, params any) error)
	return fn
}

func mcpToolCallName(params any) string {
	m, ok := params.(map[string]any)
	if !ok {
		return ""
	}
	name, _ := m["name"].(string)
	return name
}

func (c *mcpClient) write(ctx context.Context, data []byte) error {
	return c.writeWithPreCheck(ctx, "", nil, data)
}

type writeDeadliner interface {
	SetWriteDeadline(time.Time) error
}

type zeroByteDeadlineAmbiguity interface {
	zeroByteDeadlineWriteAmbiguous() bool
}

func isZeroByteDeadlineWriteAmbiguous(w io.Writer) bool {
	if a, ok := w.(zeroByteDeadlineAmbiguity); ok {
		return a.zeroByteDeadlineWriteAmbiguous()
	}
	return platformZeroByteDeadlineWriteAmbiguous(w)
}

type writeResult struct {
	n       int
	err     error
	aborted bool
}

// ctxCancelErr returns ctx's cancellation cause while always preserving the
// standard ctx.Err() sentinel (context.Canceled / context.DeadlineExceeded),
// even when context.WithCancelCause was given a custom error that does not
// wrap ctx.Err().
func ctxCancelErr(ctx context.Context) error {
	if ctx == nil {
		return nil
	}
	err := ctx.Err()
	if err == nil {
		return nil
	}
	cause := context.Cause(ctx)
	if cause == nil {
		return err
	}
	if errors.Is(cause, err) {
		return cause
	}
	return errors.Join(cause, err)
}

func (c *mcpClient) closedErr(ctx context.Context) error {
	if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
		return errors.Join(cancelErr, io.ErrClosedPipe)
	}
	return io.ErrClosedPipe
}

func classifyWriteResult(ctx context.Context, res writeResult) error {
	if res.aborted {
		if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
			return cancelErr
		}
		return io.ErrClosedPipe
	}
	if res.err == nil {
		return nil
	}
	if res.n > 0 {
		if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
			return errors.Join(errOutcomeUnknown, cancelErr, res.err)
		}
		return errors.Join(errOutcomeUnknown, res.err)
	}
	if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
		return errors.Join(cancelErr, res.err)
	}
	return res.err
}

func classifyCancelledWriteResult(ctx context.Context, res writeResult) error {
	cancelErr := ctxCancelErr(ctx)
	if res.aborted {
		return cancelErr
	}
	if res.err == nil {
		return nil
	}
	if res.n > 0 {
		return errors.Join(errOutcomeUnknown, cancelErr, res.err)
	}
	return errors.Join(cancelErr, res.err)
}

func classifyClosedWriteResult(ctx context.Context, res writeResult) error {
	cancelErr := ctxCancelErr(ctx)
	if res.aborted {
		if cancelErr != nil {
			return errors.Join(cancelErr, io.ErrClosedPipe)
		}
		return io.ErrClosedPipe
	}
	if res.err == nil {
		return nil
	}
	if res.n > 0 {
		if cancelErr != nil {
			if errors.Is(res.err, io.ErrClosedPipe) {
				return errors.Join(errOutcomeUnknown, cancelErr, res.err)
			}
			return errors.Join(errOutcomeUnknown, cancelErr, io.ErrClosedPipe, res.err)
		}
		if errors.Is(res.err, io.ErrClosedPipe) {
			return errors.Join(errOutcomeUnknown, res.err)
		}
		return errors.Join(errOutcomeUnknown, io.ErrClosedPipe, res.err)
	}
	if cancelErr != nil {
		if errors.Is(res.err, io.ErrClosedPipe) {
			return errors.Join(cancelErr, res.err)
		}
		return errors.Join(cancelErr, io.ErrClosedPipe, res.err)
	}
	if errors.Is(res.err, io.ErrClosedPipe) {
		return res.err
	}
	return errors.Join(io.ErrClosedPipe, res.err)
}

// writeSyncWithDeadline performs a synchronous, deadline-interruptible write on
// pollable writers (Linux/macOS os.Pipe from exec.Cmd.StdinPipe, Windows
// overlapped named pipe from attachMCPStdinPipe, and net.Pipe).
// Because Write runs synchronously on the caller goroutine, cancellation is
// re-checked at admission immediately before stdin.Write, and Go's poller
// checks the write deadline before writing, cancellation cannot return before
// Write has settled and cannot trigger a first Write after cancel returns.
func (c *mcpClient) writeSyncWithDeadline(ctx context.Context, wd writeDeadliner, payload []byte) (handled bool, err error) {
	if probeErr := wd.SetWriteDeadline(time.Time{}); probeErr != nil {
		if errors.Is(probeErr, os.ErrClosed) || errors.Is(probeErr, io.ErrClosedPipe) {
			return true, c.closedErr(ctx)
		}
		return false, nil
	}
	var dlMu sync.Mutex
	var writeDone bool
	expire := func() {
		dlMu.Lock()
		if !writeDone {
			_ = wd.SetWriteDeadline(time.Unix(1, 0))
		}
		dlMu.Unlock()
	}
	stopCtx := context.AfterFunc(ctx, expire)
	var stopDone, doneExited chan struct{}
	if c.done != nil {
		stopDone = make(chan struct{})
		doneExited = make(chan struct{})
		go func() {
			defer close(doneExited)
			select {
			case <-c.done:
				expire()
			case <-stopDone:
			}
		}()
	}
	cleanupWatchers := func() {
		dlMu.Lock()
		writeDone = true
		_ = wd.SetWriteDeadline(time.Time{})
		dlMu.Unlock()
		stopCtx()
		if stopDone != nil {
			close(stopDone)
			<-doneExited
		}
	}

	if hook := c.getBeforeWrite(); hook != nil {
		hook()
	}
	if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
		cleanupWatchers()
		return true, cancelErr
	}
	if c.closed() || c.closing.Load() || c.isWriteCorrupted() {
		cleanupWatchers()
		return true, c.closedErr(ctx)
	}
	if hook := c.getAfterWriteAdmit(); hook != nil {
		hook()
	}

	// Re-check cancellation and transport health at actual write admission
	// (after all hooks and after deadline watchers are registered) so an
	// already-cancelled context never races ahead of AfterFunc into Write.
	c.mu.Lock()
	if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
		c.mu.Unlock()
		cleanupWatchers()
		return true, cancelErr
	}
	if c.closed() || c.closing.Load() || c.writeCorrupted {
		c.mu.Unlock()
		cleanupWatchers()
		return true, c.closedErr(ctx)
	}
	c.nextWriteID++
	writeID := c.nextWriteID
	c.inFlightWriteID = writeID
	c.mu.Unlock()

	n, writeErr := c.stdin.Write(payload)
	if writeErr == nil && n < len(payload) {
		writeErr = io.ErrShortWrite
	}

	cleanupWatchers()

	ambiguousDelivery := writeErr != nil && (n > 0 || (isZeroByteDeadlineWriteAmbiguous(c.stdin) && (errors.Is(writeErr, os.ErrDeadlineExceeded) || errors.Is(writeErr, os.ErrClosed))))

	c.mu.Lock()
	if c.inFlightWriteID == writeID {
		c.inFlightWriteID = 0
	}
	if ambiguousDelivery {
		c.writeCorrupted = true
	} else if writeErr != nil && errors.Is(writeErr, os.ErrDeadlineExceeded) {
		c.writeAbandoned = true
	}
	c.mu.Unlock()

	if writeErr == nil {
		return true, nil
	}
	cancelErr := ctxCancelErr(ctx)
	if ambiguousDelivery {
		if errors.Is(writeErr, os.ErrDeadlineExceeded) {
			if cancelErr != nil && (c.closed() || c.closing.Load()) {
				return true, errors.Join(errOutcomeUnknown, cancelErr, io.ErrClosedPipe, writeErr)
			}
			if cancelErr != nil {
				return true, errors.Join(errOutcomeUnknown, cancelErr, writeErr)
			}
			return true, errors.Join(errOutcomeUnknown, io.ErrClosedPipe, writeErr)
		}
		if cancelErr != nil {
			return true, errors.Join(errOutcomeUnknown, cancelErr, writeErr)
		}
		return true, errors.Join(errOutcomeUnknown, writeErr)
	}
	if errors.Is(writeErr, os.ErrDeadlineExceeded) {
		if cancelErr != nil && (c.closed() || c.closing.Load()) {
			if errors.Is(cancelErr, context.DeadlineExceeded) {
				return true, errors.Join(cancelErr, io.ErrClosedPipe, errWriteBlockedTimeout)
			}
			return true, errors.Join(cancelErr, io.ErrClosedPipe)
		}
		if cancelErr != nil {
			if errors.Is(cancelErr, context.DeadlineExceeded) {
				return true, errors.Join(cancelErr, errWriteBlockedTimeout)
			}
			return true, cancelErr
		}
		return true, io.ErrClosedPipe
	}
	if cancelErr != nil {
		return true, errors.Join(cancelErr, writeErr)
	}
	return true, writeErr
}

func (c *mcpClient) writeWithPreCheck(ctx context.Context, method string, params any, data []byte) error {
	if len(data) > 1024*1024 {
		return errors.New("local MCP request is too large")
	}
	if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
		return cancelErr
	}
	if c.closed() || c.closing.Load() || c.isWriteCorrupted() {
		return c.closedErr(ctx)
	}
	select {
	case c.writeSlot <- struct{}{}:
	default:
		if hook := c.getOnWriteSlotWait(); hook != nil {
			hook()
		}
		select {
		case c.writeSlot <- struct{}{}:
		case <-ctx.Done():
			return ctxCancelErr(ctx)
		case <-c.done:
			return c.closedErr(ctx)
		}
	}
	slotOwnedByWriter := false
	defer func() {
		if !slotOwnedByWriter {
			<-c.writeSlot
		}
	}()
	if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
		return cancelErr
	}
	if c.closed() || c.closing.Load() || c.isWriteCorrupted() {
		return c.closedErr(ctx)
	}
	if method != "" {
		if check := mcpPreWriteCheckFromContext(ctx); check != nil {
			if err := check(method, params); err != nil {
				return err
			}
		}
	}
	payload := make([]byte, len(data)+1)
	copy(payload, data)
	payload[len(data)] = '\n'

	// Prefer synchronous deadline-interruptible writes on pollable pipes
	// (Linux/macOS os.Pipe, Windows overlapped named pipe, and net.Pipe),
	// eliminating goroutine-spawn and post-unlock gaps completely while keeping
	// the transport alive on cancel.
	if wd, ok := c.stdin.(writeDeadliner); ok {
		if handled, err := c.writeSyncWithDeadline(ctx, wd, payload); handled {
			return err
		}
	}

	// Fallback for non-pollable writers (custom non-deadline io.WriteCloser
	// implementations): coordinate writer admission and completion publication
	// atomically under c.mu, transferring writeSlot ownership to the writer
	// goroutine so frames cannot interleave.
	finished := make(chan writeResult, 1)
	var started, aborted bool
	slotOwnedByWriter = true
	go func() {
		var writeID uint64
		released := false
		defer func() {
			if writeID != 0 || !released {
				c.mu.Lock()
				if writeID != 0 && c.inFlightWriteID == writeID {
					c.inFlightWriteID = 0
					writeID = 0
				}
				if !released {
					released = true
					<-c.writeSlot
				}
				c.mu.Unlock()
			}
		}()
		if hook := c.getBeforeWrite(); hook != nil {
			hook()
		}
		c.mu.Lock()
		if aborted || ctx.Err() != nil || c.closed() || c.closing.Load() || c.writeCorrupted {
			aborted = true
			if !released {
				released = true
				<-c.writeSlot
			}
			finished <- writeResult{aborted: true}
			c.mu.Unlock()
			return
		}
		started = true
		c.nextWriteID++
		writeID = c.nextWriteID
		c.inFlightWriteID = writeID
		c.mu.Unlock()

		n, err := c.stdin.Write(payload)
		if err == nil && n < len(payload) {
			err = io.ErrShortWrite
		}

		// Publish completion atomically under c.mu together with clearing
		// inFlightWriteID, recording partial-write corruption, and releasing
		// writeSlot (non-blocking: writer owns the sole token; finished has cap 1).
		c.mu.Lock()
		if c.inFlightWriteID == writeID {
			c.inFlightWriteID = 0
		}
		writeID = 0
		if err != nil && n > 0 {
			c.writeCorrupted = true
		}
		if !released {
			released = true
			<-c.writeSlot
		}
		finished <- writeResult{n: n, err: err}
		c.mu.Unlock()
	}()
	select {
	case res := <-finished:
		return classifyWriteResult(ctx, res)
	case <-ctx.Done():
		c.mu.Lock()
		if !started {
			aborted = true
			c.mu.Unlock()
			return ctxCancelErr(ctx)
		}
		select {
		case res := <-finished:
			c.mu.Unlock()
			return classifyCancelledWriteResult(ctx, res)
		default:
			c.writeAbandoned = true
			c.mu.Unlock()
			return errors.Join(errOutcomeUnknown, ctxCancelErr(ctx))
		}
	case <-c.done:
		c.mu.Lock()
		if !started {
			aborted = true
			c.mu.Unlock()
			return c.closedErr(ctx)
		}
		select {
		case res := <-finished:
			c.mu.Unlock()
			return classifyClosedWriteResult(ctx, res)
		default:
			c.writeAbandoned = true
			c.mu.Unlock()
			if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
				return errors.Join(errOutcomeUnknown, cancelErr, io.ErrClosedPipe)
			}
			return errors.Join(errOutcomeUnknown, io.ErrClosedPipe)
		}
	}
}

func (c *mcpClient) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	return c.requestWithObserve(ctx, method, params, true)
}

func (c *mcpClient) requestUnobserved(ctx context.Context, method string, params any) (json.RawMessage, error) {
	return c.requestWithObserve(ctx, method, params, false)
}

func (c *mcpClient) requestWithObserve(ctx context.Context, method string, params any, runObserve bool) (json.RawMessage, error) {
	if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
		return nil, cancelErr
	}
	c.mu.Lock()
	c.next++
	id := c.next
	reply := make(chan rpcReply, 1)
	c.pending[id] = reply
	c.mu.Unlock()
	data, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	if err == nil {
		err = c.writeWithPreCheck(ctx, method, params, data)
	}
	if err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, err
	}
	handleReply := func(response rpcReply, ok bool, transportEOF bool) (json.RawMessage, error) {
		var baseErr error
		switch {
		case !ok:
			baseErr = errors.Join(errOutcomeUnknown, io.ErrClosedPipe)
		case len(response.Error) > 0 && string(response.Error) != "null":
			if method == "tools/call" {
				baseErr = errors.Join(errOutcomeUnknown, errors.New("local MCP server failed without a tool completion receipt"))
			} else {
				baseErr = errors.New("local MCP server rejected the request")
			}
		case len(response.Result) == 0:
			baseErr = errors.Join(errOutcomeUnknown, errors.New("missing local MCP response"))
		default:
			if runObserve && method == "tools/call" {
				if observe := c.getObserve(); observe != nil {
					observe(params, response.Result)
				}
			}
			return response.Result, nil
		}
		if transportEOF {
			baseErr = errors.Join(baseErr, io.ErrUnexpectedEOF)
		}
		if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
			return nil, errors.Join(baseErr, cancelErr)
		}
		return nil, baseErr
	}
	select {
	case response, ok := <-reply:
		return handleReply(response, ok, false)
	case <-ctx.Done():
		return nil, errors.Join(errOutcomeUnknown, ctxCancelErr(ctx))
	case <-c.done:
		select {
		case response, ok := <-reply:
			return handleReply(response, ok, true)
		default:
		}
		if cancelErr := ctxCancelErr(ctx); cancelErr != nil {
			return nil, errors.Join(errOutcomeUnknown, cancelErr, io.ErrUnexpectedEOF)
		}
		return nil, errors.Join(errOutcomeUnknown, io.ErrUnexpectedEOF)
	}
}

// closed reports whether the child's output has ended.
func (c *mcpClient) closed() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

func (c *mcpClient) notify(ctx context.Context, method string, params any) error {
	data, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
	if err != nil {
		return err
	}
	return c.write(ctx, data)
}

func (c *mcpClient) confirmExited() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	// process.Run joins cleanup failures when WaitEmpty fails. Only
	// cancellation or a bare exit error from an intentionally stopped
	// child confirms cleanup; a joined or other error remains unknown.
	if c.err != nil && c.err != context.Canceled { //nolint:errorlint // A wrapped cause may also contain a cleanup failure.
		if _, ok := c.err.(*exec.ExitError); !ok { //nolint:errorlint // Only a bare exit error confirms cleanup.
			return errors.Join(mcpproxy.ErrCleanupUnconfirmed, fmt.Errorf("local MCP child cleanup failed: %w", c.err))
		}
	}
	return nil
}

func (c *mcpClient) close() error {
	if c == nil {
		return nil
	}
	c.closeOnce.Do(func() {
		c.closing.Store(true)
		c.closeDone = make(chan struct{})
		c.mu.Lock()
		onClose := c.onClose
		c.mu.Unlock()
		if onClose != nil {
			onClose()
		}
		if c.stop != nil {
			c.stop()
		}
		if c.stdin != nil {
			_ = c.stdin.Close()
		}
		// Start one shared close wait/deadline so overlapping callers wake
		// together and subsequent retries return immediately without starting
		// another clientCloseTimeout timer.
		select {
		case <-c.exited:
			close(c.closeDone)
		default:
			timeout := clientCloseTimeout
			go func(done chan struct{}, exited <-chan struct{}, wait time.Duration) {
				defer close(done)
				timer := time.NewTimer(wait)
				defer timer.Stop()
				select {
				case <-exited:
				case <-timer.C:
				}
			}(c.closeDone, c.exited, timeout)
		}
	})
	<-c.closeDone
	select {
	case <-c.exited:
		return c.confirmExited()
	default:
		return errors.Join(mcpproxy.ErrCleanupUnconfirmed, errors.New("local MCP child did not stop"))
	}
}

type tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema"`
	Annotations json.RawMessage `json:"annotations,omitempty"`
}

func (c *mcpClient) tools(ctx context.Context) ([]tool, error) {
	var tools []tool
	cursor := ""
	seen := map[string]bool{}
	for page := 0; page < 8; page++ {
		params := map[string]string{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		data, err := c.request(ctx, "tools/list", params)
		if err != nil {
			return nil, err
		}
		var result struct {
			Tools []tool `json:"tools"`
			Next  string `json:"nextCursor"`
		}
		if json.Unmarshal(data, &result) != nil {
			return nil, errors.New("invalid local tool catalog")
		}
		for _, item := range result.Tools {
			if item.Name == "" || seen[item.Name] || !json.Valid(item.InputSchema) {
				return nil, errors.New("invalid or duplicate local tool")
			}
			seen[item.Name] = true
			tools = append(tools, item)
		}
		if result.Next == "" {
			return tools, nil
		}
		if result.Next == cursor {
			return nil, errors.New("local tool catalog cursor repeated")
		}
		cursor = result.Next
	}
	return nil, errors.New("local tool catalog has too many pages")
}
