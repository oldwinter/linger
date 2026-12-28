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
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const maxMCPBytes = 24 * 1024 * 1024

var errOutcomeUnknown = errors.New("local tool outcome is unknown")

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
	closing         atomic.Bool
	err             error
	onClose         func()
	rejectReason    string
	relayClosed     atomic.Bool
	writeInFlight   bool
	writeAbandoned  bool
	writeCorrupted  bool
	beforeWrite     func()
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

func (c *mcpClient) isWriteCorrupted() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.writeCorrupted
}

// hasUnrecoverableWrite reports whether a writer goroutine is still blocked
// inside stdin.Write or a partial write already corrupted stdio framing.
func (c *mcpClient) hasUnrecoverableWrite() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.writeInFlight || c.writeCorrupted
}

// reusable reports whether this client is open and has no in-flight,
// abandoned, or stream-corrupted write, so it may safely enter an idle pool.
func (c *mcpClient) reusable() bool {
	if c == nil || c.closed() || c.closing.Load() {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.writeInFlight && !c.writeAbandoned && !c.writeCorrupted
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
	stdin, err := cmd.StdinPipe()
	if err != nil {
		stop()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stop()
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

type writeResult struct {
	n       int
	err     error
	aborted bool
}

func classifyWriteResult(ctx context.Context, res writeResult) error {
	if res.aborted {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		return io.ErrClosedPipe
	}
	if res.err == nil {
		return nil
	}
	if res.n > 0 {
		if ctx.Err() != nil {
			return errors.Join(errOutcomeUnknown, context.Cause(ctx), res.err)
		}
		return errors.Join(errOutcomeUnknown, res.err)
	}
	return res.err
}

func classifyCancelledWriteResult(ctx context.Context, res writeResult) error {
	if res.aborted {
		return context.Cause(ctx)
	}
	if res.err == nil {
		return nil
	}
	if res.n > 0 {
		return errors.Join(errOutcomeUnknown, context.Cause(ctx), res.err)
	}
	return errors.Join(context.Cause(ctx), res.err)
}

func classifyClosedWriteResult(res writeResult) error {
	if res.aborted {
		return io.ErrClosedPipe
	}
	if res.err == nil {
		return nil
	}
	if res.n > 0 {
		if errors.Is(res.err, io.ErrClosedPipe) {
			return errors.Join(errOutcomeUnknown, res.err)
		}
		return errors.Join(errOutcomeUnknown, io.ErrClosedPipe, res.err)
	}
	if errors.Is(res.err, io.ErrClosedPipe) {
		return res.err
	}
	return errors.Join(io.ErrClosedPipe, res.err)
}

func (c *mcpClient) writeWithPreCheck(ctx context.Context, method string, params any, data []byte) error {
	if len(data) > 1024*1024 {
		return errors.New("local MCP request is too large")
	}
	if c.closed() || c.closing.Load() || c.isWriteCorrupted() {
		return io.ErrClosedPipe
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
			return context.Cause(ctx)
		case <-c.done:
			return io.ErrClosedPipe
		}
	}
	slotOwnedByWriter := false
	defer func() {
		if !slotOwnedByWriter {
			<-c.writeSlot
		}
	}()
	if err := ctx.Err(); err != nil {
		return context.Cause(ctx)
	}
	if c.closed() || c.closing.Load() || c.isWriteCorrupted() {
		return io.ErrClosedPipe
	}
	if method != "" {
		if check := mcpPreWriteCheckFromContext(ctx); check != nil {
			if err := check(method, params); err != nil {
				return err
			}
		}
	}
	// Coordinate writer entry with caller cancellation under c.mu so cancel
	// racing the spawn can never write bytes after cancel returns, while once
	// stdin.Write starts the writer owns writeSlot and keeps the transport
	// alive so original-owner cleanup (such as CUA end_session) can drain.
	payload := make([]byte, len(data)+1)
	copy(payload, data)
	payload[len(data)] = '\n'
	finished := make(chan writeResult, 1)
	var started, aborted bool
	slotOwnedByWriter = true
	go func() {
		inFlight := false
		released := false
		release := func() {
			if inFlight {
				c.mu.Lock()
				c.writeInFlight = false
				c.mu.Unlock()
				inFlight = false
			}
			if !released {
				released = true
				<-c.writeSlot
			}
		}
		defer release()
		if hook := c.getBeforeWrite(); hook != nil {
			hook()
		}
		c.mu.Lock()
		if aborted || ctx.Err() != nil || c.closed() || c.closing.Load() || c.writeCorrupted {
			aborted = true
			c.mu.Unlock()
			release()
			finished <- writeResult{aborted: true}
			return
		}
		started = true
		c.writeInFlight = true
		inFlight = true
		c.mu.Unlock()

		n, err := c.stdin.Write(payload)
		if err == nil && n < len(payload) {
			err = io.ErrShortWrite
		}

		c.mu.Lock()
		c.writeInFlight = false
		inFlight = false
		if err != nil && n > 0 {
			c.writeCorrupted = true
		}
		c.mu.Unlock()
		release()
		finished <- writeResult{n: n, err: err}
	}()
	select {
	case res := <-finished:
		return classifyWriteResult(ctx, res)
	case <-ctx.Done():
		c.mu.Lock()
		if !started {
			aborted = true
			c.mu.Unlock()
			return context.Cause(ctx)
		}
		select {
		case res := <-finished:
			c.mu.Unlock()
			return classifyCancelledWriteResult(ctx, res)
		default:
			c.writeAbandoned = true
			c.mu.Unlock()
			return errors.Join(errOutcomeUnknown, context.Cause(ctx))
		}
	case <-c.done:
		c.mu.Lock()
		if !started {
			aborted = true
			c.mu.Unlock()
			return io.ErrClosedPipe
		}
		select {
		case res := <-finished:
			c.mu.Unlock()
			return classifyClosedWriteResult(res)
		default:
			c.writeAbandoned = true
			c.mu.Unlock()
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
	if err := ctx.Err(); err != nil {
		return nil, context.Cause(ctx)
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
	select {
	case response := <-reply:
		if len(response.Error) > 0 && string(response.Error) != "null" {
			if method == "tools/call" {
				return nil, errors.Join(errOutcomeUnknown, errors.New("local MCP server failed without a tool completion receipt"))
			}
			return nil, errors.New("local MCP server rejected the request")
		}
		if len(response.Result) == 0 {
			return nil, errors.Join(errOutcomeUnknown, errors.New("missing local MCP response"))
		}
		if runObserve && method == "tools/call" {
			if observe := c.getObserve(); observe != nil {
				observe(params, response.Result)
			}
		}
		return response.Result, nil
	case <-ctx.Done():
		return nil, errors.Join(errOutcomeUnknown, context.Cause(ctx))
	case <-c.done:
		select {
		case response := <-reply:
			if len(response.Result) > 0 {
				return response.Result, nil
			}
		default:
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

func (c *mcpClient) close() error {
	if c == nil {
		return nil
	}
	c.closeOnce.Do(func() {
		c.closing.Store(true)
		c.mu.Lock()
		onClose := c.onClose
		c.mu.Unlock()
		if onClose != nil {
			onClose()
		}
		c.stop()
		_ = c.stdin.Close()
	})
	select {
	case <-c.exited:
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
	case <-time.After(10 * time.Second):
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
