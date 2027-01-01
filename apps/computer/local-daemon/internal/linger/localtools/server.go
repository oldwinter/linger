package localtools

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

type responseHeartbeatKey struct{}

// A runtime may close an idle HTTP connection before the Human notices a
// pending request. JSON whitespace keeps one reply alive without exposing
// intermediate results. Only the handler goroutine writes this response.
func responseHeartbeat(w http.ResponseWriter) func() error {
	return func() error {
		w.Header().Set("Content-Type", "application/json")
		if _, err := w.Write([]byte("\n")); err != nil {
			return err
		}
		return http.NewResponseController(w).Flush()
	}
}

type toolServer struct {
	server    *http.Server
	url       string
	path      string
	tools     []tool
	identity  mcpproxy.OperationIdentity
	ctx       context.Context
	call      func(context.Context, string, json.RawMessage) (json.RawMessage, error)
	ready     chan struct{}
	readyOnce sync.Once
	slots     chan struct{}
	callsMu   sync.Mutex
	calls     map[string]context.CancelFunc
	timeout   time.Duration
	pauseGate *pauseGate
	guard     *toolOutputGuard
	scrub     func([]byte) []byte
	scrubErr  func(string) string
}

func openToolServer(ctx context.Context, identity mcpproxy.OperationIdentity, tools []tool, call func(context.Context, string, json.RawMessage) (json.RawMessage, error), timeout time.Duration) (*toolServer, error) {
	return openToolServerWithOptions(ctx, identity, tools, call, timeout, nil, nil)
}

func openToolServerWithPauseGate(ctx context.Context, identity mcpproxy.OperationIdentity, tools []tool, call func(context.Context, string, json.RawMessage) (json.RawMessage, error), timeout time.Duration, gate *pauseGate) (*toolServer, error) {
	return openToolServerWithOptions(ctx, identity, tools, call, timeout, gate, nil)
}

func openToolServerWithOptions(ctx context.Context, identity mcpproxy.OperationIdentity, tools []tool, call func(context.Context, string, json.RawMessage) (json.RawMessage, error), timeout time.Duration, gate *pauseGate, guard *toolOutputGuard) (*toolServer, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	s := &toolServer{path: "/mcp/" + rand.Text(), tools: tools, identity: identity, ctx: ctx, call: call, ready: make(chan struct{}), slots: make(chan struct{}, 16), calls: make(map[string]context.CancelFunc), timeout: timeout, pauseGate: gate, guard: guard}
	s.url = "http://" + listener.Addr().String() + s.path
	s.server = &http.Server{Handler: http.HandlerFunc(s.handle), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = s.server.Serve(listener) }()
	return s, nil
}

func (s *toolServer) waitReady(ctx context.Context) error {
	select {
	case <-s.ready:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-s.ctx.Done():
		return context.Cause(s.ctx)
	}
}

func (s *toolServer) handle(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	if r.URL.EscapedPath() != s.path || r.Header.Get("Origin") != "" {
		http.Error(w, "Invalid local tool authority", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if s.ctx.Err() != nil {
		http.Error(w, "Operation is no longer active", http.StatusGone)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1024*1024+1))
	if err != nil || len(body) > 1024*1024 {
		http.Error(w, "Invalid local tool request", http.StatusBadRequest)
		return
	}
	var request struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if json.Unmarshal(body, &request) != nil || request.JSONRPC != "2.0" {
		http.Error(w, "Invalid MCP envelope", http.StatusBadRequest)
		return
	}
	if len(request.ID) == 0 {
		if request.Method == "notifications/cancelled" {
			var params struct {
				RequestID json.RawMessage `json:"requestId"`
			}
			if json.Unmarshal(request.Params, &params) == nil {
				s.callsMu.Lock()
				cancel := s.calls[string(bytes.TrimSpace(params.RequestID))]
				s.callsMu.Unlock()
				if cancel != nil {
					cancel()
				}
			}
		}
		w.WriteHeader(http.StatusAccepted)
		return
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		http.Error(w, "Too many local tool requests", http.StatusTooManyRequests)
		return
	}
	var result any
	startedTool := false
	if request.Method == "tools/read_spill" && s.identity.BeforeToolCall != nil {
		if err = s.identity.BeforeToolCall(); err != nil {
			writeToolRPCError(w, request.ID, err.Error())
			return
		}
	}
	switch request.Method {
	case "initialize":
		result = map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{"tools": map[string]any{"listChanged": false}}, "serverInfo": map[string]string{"name": "linger-local-tools", "version": transport.ReleaseVersion}}
	case "ping":
		result = map[string]any{}
	case "tools/list":
		result = map[string]any{"tools": s.tools}
	// tools/read_spill is a local LingerX control RPC. It is dispatched by the
	// runtime tool layer, omitted from upstream tools/list, and uses the same
	// BeforeToolCall permission boundary as tools/call.
	case "tools/read_spill":
		var params struct {
			SpillID  string `json:"spill_id"`
			Offset   int    `json:"offset"`
			MaxBytes *int   `json:"max_bytes"`
		}
		if s.guard == nil || json.Unmarshal(request.Params, &params) != nil {
			err = errors.New("Invalid spill continuation request")
			break
		}
		maxBytes := s.guard.maxBytes
		if params.MaxBytes != nil {
			maxBytes = *params.MaxBytes
		}
		chunk, readErr := s.guard.ReadSpill(params.SpillID, params.Offset, maxBytes)
		if readErr != nil {
			err = errors.New("Spill continuation is unavailable")
			break
		}
		result = map[string]any{
			"content": []any{map[string]any{"type": "text", "text": string(chunk.Data)}},
			"structuredContent": map[string]any{
				"spill_id": chunk.SpillID, "offset": chunk.Offset, "next_offset": chunk.NextOffset,
				"total_bytes": chunk.TotalBytes, "shown_bytes": len(chunk.Data), "eof": chunk.EOF,
			},
		}
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if json.Unmarshal(request.Params, &params) != nil {
			err = errors.New("Invalid local tool arguments")
			break
		}
		if len(params.Arguments) == 0 {
			params.Arguments = json.RawMessage(`{}`)
		}
		var argumentObject map[string]json.RawMessage
		if json.Unmarshal(params.Arguments, &argumentObject) != nil || argumentObject == nil {
			err = errors.New("Local tool arguments must be an object")
			break
		}
		known := false
		for _, t := range s.tools {
			if t.Name == params.Name {
				known = true
				break
			}
		}
		if !known {
			err = errors.New("Local tool is not authorized")
			break
		}
		if s.identity.BeforeToolCall != nil {
			err = s.identity.BeforeToolCall()
			if err != nil {
				break
			}
		}
		budget, budgetErr := toolCallBudget(r, s.timeout)
		if budgetErr != nil {
			err = budgetErr
			break
		}
		var (
			ctx    context.Context
			cancel context.CancelFunc
		)
		if s.pauseGate != nil {
			ctx, cancel = pauseAwareBudgetContext(s.ctx, budget, defaultMaxPauseBudget, s.pauseGate)
		} else {
			ctx, cancel = context.WithDeadline(s.ctx, started.Add(budget))
		}
		defer cancel()
		scheduling, stopScheduling := context.WithCancel(ctx)
		defer stopScheduling()
		stopRequest := context.AfterFunc(r.Context(), stopScheduling)
		defer stopRequest()
		if r.Context().Err() != nil {
			stopScheduling()
		}
		key := string(bytes.TrimSpace(request.ID))
		s.callsMu.Lock()
		if _, duplicate := s.calls[key]; duplicate {
			s.callsMu.Unlock()
			err = errors.New("Local tool request ID is already active")
			break
		}
		s.calls[key] = stopScheduling
		s.callsMu.Unlock()
		defer func() { s.callsMu.Lock(); delete(s.calls, key); s.callsMu.Unlock() }()
		ctx = context.WithValue(ctx, toolSchedulingKey{}, scheduling)
		if s.identity.BeforeRequest != nil {
			err = s.identity.BeforeRequest(scheduling)
			if err != nil {
				break
			}
		}
		if err = schedulingError(ctx); err != nil {
			break
		}
		startedTool = true
		if params.Name == "ui_exec" && s.timeout > unifiedToolTimeout {
			ctx = context.WithValue(ctx, responseHeartbeatKey{}, responseHeartbeat(w))
		}
		var rawResult json.RawMessage
		rawResult, err = s.call(ctx, params.Name, params.Arguments)
		if err == nil && s.scrub != nil {
			rawResult = s.scrub(rawResult)
		}
		if err == nil && s.guard != nil {
			rawResult = s.guard.MaskResult(params.Name, rawResult)
		}
		if err == nil && s.scrub != nil {
			rawResult = s.scrub(rawResult)
		}
		result = rawResult
	default:
		err = errors.New("MCP method is unavailable")
	}
	if err != nil {
		if s.scrubErr != nil {
			scrubbedMsg := s.scrubErr(err.Error())
			if scrubbedMsg != err.Error() {
				err = errors.New(scrubbedMsg)
			}
		}
		result = toolError(err, startedTool)
	}
	encoded, encodeErr := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": request.ID, "result": result})
	if encodeErr != nil || len(encoded) > maxMCPBytes {
		http.Error(w, "Local tool output exceeds its limit", http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if _, writeErr := w.Write(encoded); writeErr == nil && request.Method == "tools/list" && err == nil {
		s.readyOnce.Do(func() { close(s.ready) })
	}
}

func wrapErrorCode(err error, code string) error {
	return uiruntime.WithErrorCode(err, code)
}

func codedError(code, msg string) error {
	return uiruntime.WithErrorCode(errors.New(code+": "+msg), code)
}

func codedErrorf(code, format string, args ...any) error {
	return uiruntime.WithErrorCode(fmt.Errorf(code+": "+format, args...), code)
}

func toolError(err error, startedTool bool) json.RawMessage {
	outcome := "failed"
	switch {
	case !startedTool:
		outcome = "not_dispatched"
	case errors.Is(err, errOutcomeUnknown), errors.Is(err, errDriverStopped), errors.Is(err, mcpproxy.ErrCleanupUnconfirmed):
		outcome = "unknown"
	case errors.Is(err, errNotSent):
		outcome = "not_dispatched"
	}
	structured := map[string]any{"outcome": outcome, "error": err.Error()}
	if code := uiruntime.ErrorCode(err); code != "" {
		structured["code"] = code
	} else if outcome == "not_dispatched" && errors.Is(err, errBrowserRouteHumanlike) {
		structured["code"] = "COMPUTER_ROUTE_HUMANLIKE"
	}
	if errors.Is(err, uiruntime.ErrFrontWindowBlocked) {
		structured["error_reason"] = "front_window_blocked"
	} else if errors.Is(err, errUIReviewDenied) {
		structured["error_reason"] = "review_denied"
	}
	if hint := escalationHintFromError(err); hint != nil {
		structured["escalation_hint"] = hint
		if hint.RetryAfterMS > 0 {
			structured["retry_after_ms"] = hint.RetryAfterMS
		}
	}
	data, _ := json.Marshal(map[string]any{
		"isError":           true,
		"content":           []any{map[string]string{"type": "text", "text": err.Error()}},
		"structuredContent": structured,
	})
	return data
}

// Leave time for result serialization and transport before the Runtime gives up.
const toolResponseMargin = 5 * time.Second

type toolSchedulingKey struct{}

func writeToolRPCError(w http.ResponseWriter, id json.RawMessage, message string) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(mustToolJSON(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32001, "message": message}}))
}

func mustToolJSON(v any) []byte { b, _ := json.Marshal(v); return b }

// schedulingContext stops new work on a caller cancellation. The supplied
// context still bounds already dispatched work by the Operation and deadline.
func schedulingContext(ctx context.Context) (context.Context, context.CancelFunc) {
	wait, cancel := context.WithCancel(ctx)
	if signal, ok := ctx.Value(toolSchedulingKey{}).(context.Context); ok {
		stop := context.AfterFunc(signal, cancel)
		if signal.Err() != nil {
			cancel()
		}
		return wait, func() { stop(); cancel() }
	}
	return wait, cancel
}

func schedulingError(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if signal, ok := ctx.Value(toolSchedulingKey{}).(context.Context); ok {
		return signal.Err()
	}
	return nil
}

func toolCallBudget(request *http.Request, budget time.Duration) (time.Duration, error) {
	if values := request.Header.Values("X-Linger-Tool-Budget-Ms"); len(values) > 0 {
		if len(values) != 1 {
			return 0, errors.New("Invalid local tool time budget")
		}
		milliseconds, err := strconv.ParseInt(values[0], 10, 64)
		if err != nil || milliseconds <= 0 {
			return 0, errors.New("Invalid local tool time budget")
		}
		budget = time.Duration(min(milliseconds, budget.Milliseconds())) * time.Millisecond
	}
	if budget <= toolResponseMargin {
		return 0, errors.New("Insufficient local tool response budget")
	}
	return budget - toolResponseMargin, nil
}
