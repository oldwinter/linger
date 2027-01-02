package herdr

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"
)

// AttachMode describes how an AttachClient is currently streaming a terminal.
type AttachMode string

const (
	AttachModeDisconnected AttachMode = "disconnected"
	AttachModeWebSocket    AttachMode = "websocket"
	AttachModePolling      AttachMode = "polling"
)

// AttachOptions configures a live terminal attach session.
type AttachOptions struct {
	Cols                 int
	Rows                 int
	Observe              bool
	Resumed              bool
	PollInterval         time.Duration
	ReconnectInitialWait time.Duration
	ReadLines            int
}

// AttachOutput represents either a full screen snapshot (Replace=true) or an incremental chunk.
type AttachOutput struct {
	Data    []byte
	Text    string
	Replace bool
	// RepaintRows is the viewport height of an hc screen repaint after attach.
	RepaintRows int
	Complete    bool
	How         string
	Why         string
}

// AttachCallbacks receives live output, status changes, transport mode changes, and errors.
type AttachCallbacks struct {
	OnOutput      func(out AttachOutput)
	OnStatus      func(status OSCStatus)
	OnModeChanged func(mode AttachMode)
	OnExit        func(exitCode *int, reason string)
	OnError       func(err error)
}

type preferredSize struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

// ControlFrame represents a JSON control message sent over the live attach WebSocket.
type ControlFrame struct {
	Size *preferredSize `json:"size,omitempty"`

	Type    string   `json:"type"`
	Text    string   `json:"text,omitempty"`
	Keys    []string `json:"keys,omitempty"`
	Cols    int      `json:"cols,omitempty"`
	Rows    int      `json:"rows,omitempty"`
	Observe *bool    `json:"observe,omitempty"`
}

// AttachClient streams raw output and control frames over /herdr-core/attach,
// automatically falling back to periodic terminal/read polling when WS attach is unavailable
// and upgrading back to WebSocket after transient mid-session disconnects.
type AttachClient struct {
	client    *Client
	address   string
	opts      AttachOptions
	cb        AttachCallbacks
	paintRows int // owned by the WebSocket read loop

	// beforeCommitHook is a nil-by-default test hook invoked right before
	// acquiring the final commit lock in Connect.
	beforeCommitHook func(AttachMode)

	mu                    sync.Mutex
	sizeControl           bool
	mode                  AttachMode
	ws                    *wsConn
	cancel                context.CancelFunc
	done                  chan struct{}
	pollWake              chan struct{}
	lastPolled            string
	pendingObserve        *bool
	observeBeforePending  bool
	lastUnmatchedAttached *bool
	modeReady             chan struct{}
	modeResult            chan error
	terminalClosed        bool
	closed                bool
}

// NewAttachClient creates an AttachClient bound to client and terminal address.
func (c *Client) NewAttachClient(address string, opts AttachOptions, cb AttachCallbacks) *AttachClient {
	if opts.Cols <= 0 {
		opts.Cols = 80
	}
	if opts.Rows <= 0 {
		opts.Rows = 24
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = 1500 * time.Millisecond
	}
	if opts.ReconnectInitialWait <= 0 {
		opts.ReconnectInitialWait = 3 * time.Second
	}
	if opts.ReadLines <= 0 {
		opts.ReadLines = DefaultReadLines
	}
	return &AttachClient{
		client:   c,
		address:  strings.TrimSpace(address),
		opts:     opts,
		cb:       cb,
		mode:     AttachModeDisconnected,
		pollWake: make(chan struct{}, 1),
	}
}

// Mode returns the active transport mode (websocket, polling, or disconnected).
func (a *AttachClient) Mode() AttachMode {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.mode
}

// Observe reports whether the live attach session is currently in read-only observe mode.
func (a *AttachClient) Observe() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.opts.Observe
}

// Connect opens the WebSocket attach stream and starts reading in the background.
// When WebSocket attach is unavailable (HTTP 404/405/426/501/503 or upgrade failure),
// it automatically falls back to terminal/read polling and returns nil.
func (a *AttachClient) Connect(ctx context.Context) error {
	if a.client == nil || a.address == "" {
		return ErrNotConnected
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	a.mu.Lock()
	opts := a.opts
	if a.closed {
		a.mu.Unlock()
		return errors.New("herdr: attach client already closed")
	}
	if a.done != nil {
		a.mu.Unlock()
		return errors.New("herdr: attach client already connecting or connected")
	}
	a.mu.Unlock()

	if _, err := a.client.AttachURL(a.address, opts); err != nil {
		return err
	}

	runCtx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		cancel()
		return errors.New("herdr: attach client already closed")
	}
	if a.done != nil {
		a.mu.Unlock()
		cancel()
		return errors.New("herdr: attach client already connecting or connected")
	}
	if err := ctx.Err(); err != nil {
		a.mu.Unlock()
		cancel()
		return err
	}
	a.cancel = cancel
	a.done = done
	a.mu.Unlock()

	releaseConnectLocked := func() {
		if a.done == done {
			a.cancel = nil
			if !a.closed {
				a.done = nil
			}
		}
	}

	dialCtx, dialCancel := context.WithTimeout(runCtx, 10*time.Second)
	stopParent := context.AfterFunc(ctx, dialCancel)
	ws, dialErr := a.dialWSWithCompanionFallback(dialCtx, opts)
	stopParent()
	dialCancel()

	if dialErr == nil {
		if hook := a.beforeCommitHook; hook != nil {
			hook(AttachModeWebSocket)
		}
		a.mu.Lock()
		if a.closed {
			releaseConnectLocked()
			a.mu.Unlock()
			_ = ws.Close()
			cancel()
			close(done)
			return nil
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			a.mu.Unlock()
			_ = ws.Close()
			a.mu.Lock()
			releaseConnectLocked()
			a.mu.Unlock()
			cancel()
			close(done)
			return ctxErr
		}
		a.ws = ws
		a.mode = AttachModeWebSocket
		a.resolvePendingModeLocked(nil, nil)
		a.mu.Unlock()
		a.emitMode(AttachModeWebSocket)
		go a.runSessionLoop(runCtx, ws, true)
		return nil
	}

	// Only hard-fail on explicit auth or plain-HTTP policy rejections; fall back to read polling otherwise.
	var authErr error
	var upErr *wsUpgradeError
	hasUpErr := errors.As(dialErr, &upErr)
	if hasUpErr && upErr.StatusCode == 401 {
		authErr = &ClientError{StatusCode: 401, Sentinel: ErrUnauthorized, Message: upErr.Error(), Cause: dialErr}
	} else if errors.Is(dialErr, ErrUnauthorized) {
		authErr = dialErr
	}

	canUpgradeWS := true
	if hasUpErr && (upErr.StatusCode == 404 || upErr.StatusCode == 405 || upErr.StatusCode == 426 || upErr.StatusCode == 501) {
		canUpgradeWS = false
	}

	if authErr == nil {
		if hook := a.beforeCommitHook; hook != nil {
			hook(AttachModePolling)
		}
	}

	a.mu.Lock()
	if a.closed {
		releaseConnectLocked()
		a.mu.Unlock()
		cancel()
		close(done)
		return nil
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		releaseConnectLocked()
		a.mu.Unlock()
		cancel()
		close(done)
		return ctxErr
	}
	if authErr != nil {
		releaseConnectLocked()
		a.mu.Unlock()
		cancel()
		close(done)
		return authErr
	}
	a.mode = AttachModePolling
	a.mu.Unlock()
	a.emitMode(AttachModePolling)

	go a.runSessionLoop(runCtx, nil, canUpgradeWS)
	return nil
}

func (a *AttachClient) dialWSWithCompanionFallback(ctx context.Context, opts AttachOptions) (*wsConn, error) {
	prefix, err := a.client.basePrefix()
	if err != nil {
		return nil, err
	}
	wsURL, err := a.client.attachURLWithPrefix(prefix, a.address, opts)
	if err != nil {
		return nil, err
	}
	ws, dialErr := dialWebSocket(ctx, wsURL, a.client.API())
	if dialErr == nil || ctx.Err() != nil {
		return ws, dialErr
	}
	var upErr *wsUpgradeError
	if errors.As(dialErr, &upErr) && upErr.StatusCode == 404 {
		if altPrefix, hasAlt := a.client.alternatePrefix(prefix); hasAlt {
			if altURL, urlErr := a.client.attachURLWithPrefix(altPrefix, a.address, opts); urlErr == nil {
				altWS, altErr := dialWebSocket(ctx, altURL, a.client.API())
				if altErr == nil {
					a.client.setPreferLegacyPath(altPrefix != companionHerdrBasePath)
					return altWS, nil
				}
				var altUp *wsUpgradeError
				if errors.As(altErr, &altUp) && altUp.StatusCode != 404 {
					return nil, altErr
				}
			}
		}
	}
	return nil, dialErr
}

func (a *AttachClient) resolvePendingModeLocked(err error, newObserve *bool) {
	if newObserve != nil {
		a.opts.Observe = *newObserve
	}
	a.pendingObserve = nil
	a.lastUnmatchedAttached = nil
	if a.modeReady != nil {
		close(a.modeReady)
		a.modeReady = nil
	}
	if a.modeResult != nil {
		select {
		case a.modeResult <- err:
		default:
		}
		a.modeResult = nil
	}
}

func (a *AttachClient) waitModeSwitch(ctx context.Context) {
	a.mu.Lock()
	var ready chan struct{}
	if a.pendingObserve != nil && !*a.pendingObserve && a.modeReady != nil {
		ready = a.modeReady
	}
	a.mu.Unlock()
	if ready == nil {
		return
	}
	timer := time.NewTimer(1500 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ready:
	case <-ctx.Done():
	case <-timer.C:
	}
}

// SendRaw writes raw PTY bytes directly as a binary WebSocket frame when interactive WS is attached.
func (a *AttachClient) SendRaw(data []byte) error {
	if len(data) == 0 {
		return nil
	}
	a.waitModeSwitch(context.Background())
	a.mu.Lock()
	mode := a.mode
	ws := a.ws
	observe := a.opts.Observe
	a.mu.Unlock()

	if mode != AttachModeWebSocket || ws == nil {
		return ErrNotConnected
	}
	if observe {
		return &ClientError{Code: "OBSERVE_ONLY", Message: "Terminal is in observe mode; switch to interactive mode to type."}
	}
	return ws.WriteBinary(data)
}

// Send transmits a prompt line over interactive WS as a binary PTY frame (matching herdr-core's
// local-bridge binary stdin protocol), or delegates to HTTP terminal/send in polling or observe mode.
func (a *AttachClient) Send(ctx context.Context, text string) error {
	a.waitModeSwitch(ctx)
	a.mu.Lock()
	mode := a.mode
	ws := a.ws
	observe := a.opts.Observe
	a.mu.Unlock()

	if mode == AttachModeWebSocket && ws != nil && !observe {
		payload := text
		if payload != "" && !strings.HasSuffix(payload, "\r") && !strings.HasSuffix(payload, "\n") {
			payload += "\r"
		}
		return ws.WriteBinary([]byte(payload))
	}
	_, err := a.client.Send(ctx, SendRequest{Address: a.address, Text: text})
	if err == nil {
		a.triggerPollNow()
	}
	return err
}

// Keys transmits named keystrokes over interactive WS as binary PTY escape sequences when all
// key names are known, falling back to HTTP terminal/keys in polling mode or for custom key names.
func (a *AttachClient) Keys(ctx context.Context, keys ...string) error {
	if len(keys) == 0 {
		return nil
	}
	a.waitModeSwitch(ctx)
	a.mu.Lock()
	mode := a.mode
	ws := a.ws
	observe := a.opts.Observe
	a.mu.Unlock()

	if mode == AttachModeWebSocket && ws != nil && !observe {
		if raw, ok := encodePTYKeys(keys); ok {
			return ws.WriteBinary(raw)
		}
	}
	_, err := a.client.Keys(ctx, KeysRequest{Address: a.address, Keys: keys})
	if err == nil {
		a.triggerPollNow()
	}
	return err
}

// encodePTYKeys converts standard herdr-core named keys into raw PTY input bytes
// for binary WebSocket transmission over /herdr-core/attach.
func encodePTYKeys(keys []string) ([]byte, bool) {
	var out []byte
	for _, k := range keys {
		norm := strings.ToLower(strings.TrimSpace(k))
		switch norm {
		case "enter", "return":
			out = append(out, '\r')
		case "esc", "escape":
			out = append(out, 0x1b)
		case "tab":
			out = append(out, '\t')
		case "space":
			out = append(out, ' ')
		case "backspace", "bspace":
			out = append(out, 0x7f)
		case "up":
			out = append(out, 0x1b, '[', 'A')
		case "down":
			out = append(out, 0x1b, '[', 'B')
		case "right":
			out = append(out, 0x1b, '[', 'C')
		case "left":
			out = append(out, 0x1b, '[', 'D')
		case "ctrl+c", "c-c":
			out = append(out, 0x03)
		case "ctrl+d", "c-d":
			out = append(out, 0x04)
		case "ctrl+l", "c-l":
			out = append(out, 0x0c)
		case "ctrl+z", "c-z":
			out = append(out, 0x1a)
		default:
			if len(k) == 1 && k[0] >= 0x20 && k[0] <= 0x7e {
				out = append(out, k[0])
			} else {
				return nil, false
			}
		}
	}
	return out, len(out) > 0
}

// Resize sends a terminal dimension resize control frame over WS.
func (a *AttachClient) Resize(_ context.Context, cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return nil
	}
	a.mu.Lock()
	a.opts.Cols = cols
	a.opts.Rows = rows
	negotiated := a.sizeControl
	mode := a.mode
	ws := a.ws
	a.mu.Unlock()

	if mode == AttachModeWebSocket && ws != nil {
		if negotiated {
			return a.writeControl(ws, ControlFrame{Type: "facts", Size: &preferredSize{Cols: cols, Rows: rows}})
		}
		return a.writeControl(ws, ControlFrame{Type: "resize", Cols: cols, Rows: rows})
	}
	return nil
}

// SetMode switches observe-only vs interactive attach mode via a control frame over WS.
// State is only updated after the control frame write succeeds and the server confirms
// (via an attached frame) or rejects (via an error frame) the switch.
func (a *AttachClient) SetMode(ctx context.Context, observe bool) error {
	a.mu.Lock()
	mode := a.mode
	ws := a.ws
	cols := a.opts.Cols
	rows := a.opts.Rows
	if mode != AttachModeWebSocket || ws == nil {
		a.opts.Observe = observe
		a.resolvePendingModeLocked(nil, nil)
		a.mu.Unlock()
		return nil
	}
	prevObserve := a.opts.Observe
	if a.pendingObserve != nil {
		a.resolvePendingModeLocked(nil, nil)
	}
	desired := observe
	ready := make(chan struct{})
	resCh := make(chan error, 1)
	a.pendingObserve = &desired
	a.observeBeforePending = prevObserve
	a.modeReady = ready
	a.modeResult = resCh
	a.mu.Unlock()

	obs := observe
	if err := a.writeControl(ws, ControlFrame{Type: "mode", Observe: &obs, Cols: cols, Rows: rows}); err != nil {
		a.mu.Lock()
		if a.pendingObserve == &desired {
			a.resolvePendingModeLocked(err, nil)
		}
		a.mu.Unlock()
		return err
	}

	waitTimer := time.NewTimer(1500 * time.Millisecond)
	defer waitTimer.Stop()
	select {
	case resErr := <-resCh:
		return resErr
	case <-ctx.Done():
		a.mu.Lock()
		if a.pendingObserve == &desired {
			a.resolvePendingModeLocked(ctx.Err(), nil)
		}
		a.mu.Unlock()
		return ctx.Err()
	case <-waitTimer.C:
		a.mu.Lock()
		if a.pendingObserve == &desired {
			confirmed := observe
			if a.lastUnmatchedAttached != nil {
				confirmed = *a.lastUnmatchedAttached
			}
			a.resolvePendingModeLocked(nil, &confirmed)
		}
		a.mu.Unlock()
		return nil
	}
}

// Close shuts down the WebSocket connection or polling loop and waits for cleanup.
func (a *AttachClient) Close() error {
	a.mu.Lock()
	if a.closed {
		done := a.done
		a.mu.Unlock()
		if done != nil {
			<-done
		}
		return nil
	}
	a.closed = true
	prevMode := a.mode
	cancel := a.cancel
	ws := a.ws
	a.ws = nil
	a.mode = AttachModeDisconnected
	a.resolvePendingModeLocked(ErrNotConnected, nil)
	done := a.done
	a.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if ws != nil {
		_ = ws.Close()
	}
	if done != nil {
		<-done
	}
	if prevMode != AttachModeDisconnected {
		a.emitMode(AttachModeDisconnected)
	}
	return nil
}

func (a *AttachClient) writeControl(ws *wsConn, frame ControlFrame) error {
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return ws.WriteText(payload)
}

func (a *AttachClient) runSessionLoop(ctx context.Context, initialWS *wsConn, canUpgradeWS bool) {
	defer func() {
		a.mu.Lock()
		ws := a.ws
		a.ws = nil
		a.resolvePendingModeLocked(ErrNotConnected, nil)
		shouldEmitDisconnected := !a.closed && a.mode != AttachModeDisconnected
		if shouldEmitDisconnected {
			a.mode = AttachModeDisconnected
		}
		done := a.done
		a.mu.Unlock()
		if ws != nil {
			_ = ws.Close()
		}
		if shouldEmitDisconnected {
			a.emitMode(AttachModeDisconnected)
		}
		if done != nil {
			close(done)
		}
	}()

	ws := initialWS
	for {
		if ws != nil {
			a.readWebSocketOnce(ctx, ws)
			ws = nil
			a.mu.Lock()
			closed := a.closed || a.terminalClosed
			a.mu.Unlock()
			if closed || ctx.Err() != nil {
				return
			}
		}

		// Fall back to terminal/read polling and, if WS previously succeeded, periodically
		// attempt to re-upgrade back to live WebSocket streaming with resumed=true.
		reconnected := a.runPollingLoop(ctx, canUpgradeWS)
		if reconnected == nil {
			return
		}
		ws = reconnected
	}
}

func (a *AttachClient) readWebSocketOnce(ctx context.Context, ws *wsConn) {
	a.paintRows = 0
	defer func() {
		_ = ws.Close()
		a.mu.Lock()
		if a.ws == ws {
			a.sizeControl = false
			a.ws = nil
		}
		a.resolvePendingModeLocked(ErrNotConnected, nil)
		a.mu.Unlock()
	}()

	stopWatch := context.AfterFunc(ctx, func() {
		_ = ws.Close()
	})
	defer stopWatch()

	for {
		op, payload, err := ws.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			a.mu.Lock()
			closed := a.closed || a.terminalClosed
			a.mu.Unlock()
			if !closed && a.cb.OnError != nil {
				a.cb.OnError(err)
			}
			return
		}
		if op == wsOpBinary {
			out := AttachOutput{Data: append([]byte(nil), payload...), Text: string(payload)}
			// hc starts a channel with CAN, DECSTR, mode resets, home and erase display.
			// Ordinary PTY output, including repeated lines, remains incremental.
			if a.paintRows > 0 && bytes.HasPrefix(payload, []byte("\x18\x1b[!p")) && bytes.Contains(payload, []byte("\x1b[H\x1b[2J")) {
				out.RepaintRows = a.paintRows
			}
			a.paintRows = 0
			a.emitOutput(out)
			continue
		}
		if a.handleTextFrame(payload) {
			return
		}
	}
}

func (a *AttachClient) handleTextFrame(payload []byte) bool {
	var env struct {
		Type     string          `json:"type"`
		Data     string          `json:"data"`
		Text     string          `json:"text"`
		Encoding string          `json:"encoding"`
		Complete *bool           `json:"complete"`
		How      string          `json:"how"`
		Why      string          `json:"why"`
		Terminal *Terminal       `json:"terminal"`
		Cols     int             `json:"cols"`
		Rows     int             `json:"rows"`
		Observe  *bool           `json:"observe"`
		Status   json.RawMessage `json:"status"`
		State    string          `json:"state"`
		Kind     string          `json:"kind"`
		Msg      string          `json:"msg"`
		App      string          `json:"app"`
		Detail   string          `json:"detail"`
		Title    string          `json:"title"`
		Progress *float64        `json:"progress"`
		ExitCode *int            `json:"exit_code"`
		Reason   string          `json:"reason"`
		Code     string          `json:"code"`
		Message  string          `json:"message"`

		SizeControl bool `json:"size_control"`
	}
	if err := json.Unmarshal(payload, &env); err != nil || env.Type == "" {
		a.emitOutput(AttachOutput{
			Data: append([]byte(nil), payload...),
			Text: string(payload),
		})
		return false
	}

	switch strings.ToLower(strings.TrimSpace(env.Type)) {
	case "attached":
		a.mu.Lock()
		a.sizeControl = env.SizeControl
		if !env.SizeControl && env.Cols > 0 {
			a.opts.Cols = env.Cols
		}
		if !env.SizeControl && env.Rows > 0 {
			a.opts.Rows = env.Rows
		}
		a.paintRows = a.opts.Rows
		if env.Observe != nil {
			obs := *env.Observe
			if a.pendingObserve != nil {
				if obs == *a.pendingObserve {
					a.resolvePendingModeLocked(nil, &obs)
				} else {
					// Keep waiting for the matching attached or error response to our in-flight
					// mode switch, recording the unmatched observe value in case the server
					// authoritatively refused without sending an error frame.
					cp := obs
					a.lastUnmatchedAttached = &cp
				}
			} else {
				a.opts.Observe = obs
			}
		}
		a.mu.Unlock()
		if env.Terminal != nil && (env.Terminal.Status != nil || env.Terminal.OSCStatus != nil) && a.cb.OnStatus != nil {
			a.cb.OnStatus(env.Terminal.EffectiveStatus())
		}
	case "size_control":
		if env.Rows > 0 && env.Cols > 0 {
			// Preserve the phone's preferred grid for the next focus/reconnect.
			a.paintRows = env.Rows
		}
	case "resize":
		if env.Cols > 0 && env.Rows > 0 {
			a.mu.Lock()
			a.opts.Cols = env.Cols
			a.opts.Rows = env.Rows
			a.mu.Unlock()
		}
	case "pong":
		return false
	case "output", "data", "screen", "snapshot":
		a.paintRows = 0
		rawStr := env.Data
		if rawStr == "" {
			rawStr = env.Text
		}
		dataBytes := []byte(rawStr)
		if strings.EqualFold(env.Encoding, "base64") && rawStr != "" {
			if decoded, err := base64.StdEncoding.DecodeString(rawStr); err == nil {
				dataBytes = decoded
			}
		}
		replace := env.Type == "screen" || env.Type == "snapshot"
		complete := true
		if env.Complete != nil {
			complete = *env.Complete
		}
		a.emitOutput(AttachOutput{
			Data:     dataBytes,
			Text:     string(dataBytes),
			Replace:  replace,
			Complete: complete,
			How:      env.How,
			Why:      env.Why,
		})
	case "status":
		statusCleared := bytes.Equal(bytes.TrimSpace(env.Status), []byte("null"))
		st := OSCStatus{
			State:    strings.TrimSpace(env.State),
			Kind:     strings.TrimSpace(env.Kind),
			Msg:      env.Msg,
			App:      env.App,
			Detail:   env.Detail,
			Title:    env.Title,
			Progress: env.Progress,
		}
		if len(env.Status) > 0 && !statusCleared {
			var nested OSCStatus
			if json.Unmarshal(env.Status, &nested) == nil {
				if nested.State != "" {
					st.State = nested.State
				}
				if nested.Kind != "" {
					st.Kind = nested.Kind
				}
				if nested.Msg != "" {
					st.Msg = nested.Msg
				}
				if nested.App != "" {
					st.App = nested.App
				}
				if nested.Detail != "" {
					st.Detail = nested.Detail
				}
				if nested.Title != "" {
					st.Title = nested.Title
				}
				if nested.Progress != nil {
					st.Progress = nested.Progress
				}
			}
		}
		if a.cb.OnStatus != nil {
			if statusCleared && st.State == "" && st.Msg == "" && st.Progress == nil {
				a.cb.OnStatus(OSCStatus{})
			} else if st.State != "" || st.Msg != "" || st.Progress != nil {
				a.cb.OnStatus(st)
			}
		}
	case "exit", "closed":
		ended := strings.EqualFold(strings.TrimSpace(env.Reason), "terminal_closed") || strings.EqualFold(env.Type, "exit")
		if ended {
			a.mu.Lock()
			a.terminalClosed = true
			a.mu.Unlock()
			if a.cb.OnExit != nil {
				a.cb.OnExit(env.ExitCode, env.Reason)
			}
		}
		return true
	case "error":
		ce := &ClientError{
			Code:    env.Code,
			Message: env.Message,
		}
		a.mu.Lock()
		if a.pendingObserve != nil {
			prev := a.observeBeforePending
			a.resolvePendingModeLocked(ce, &prev)
		}
		a.mu.Unlock()
		if a.cb.OnError != nil {
			a.cb.OnError(ce)
		}
	}
	return false
}

func (a *AttachClient) runPollingLoop(ctx context.Context, retryWS bool) *wsConn {
	a.mu.Lock()
	if a.closed || a.terminalClosed {
		a.mu.Unlock()
		return nil
	}
	prevMode := a.mode
	a.mode = AttachModePolling
	interval := a.opts.PollInterval
	readLines := a.opts.ReadLines
	reconnectDelay := a.opts.ReconnectInitialWait
	a.mu.Unlock()
	if prevMode != AttachModePolling {
		a.emitMode(AttachModePolling)
	}

	pollOnce := func() {
		reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		res, err := a.client.Read(reqCtx, a.address, readLines)
		cancel()
		if err != nil {
			if ctx.Err() == nil && a.cb.OnError != nil {
				a.cb.OnError(err)
			}
			return
		}
		a.mu.Lock()
		changed := res.Text != a.lastPolled || a.lastPolled == ""
		a.lastPolled = res.Text
		a.mu.Unlock()
		if changed {
			a.emitOutput(AttachOutput{
				Data:     []byte(res.Text),
				Text:     res.Text,
				Replace:  true,
				Complete: res.Complete,
				How:      res.How,
				Why:      res.Why,
			})
		}
	}

	pollOnce()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var reconnectTimer *time.Timer
	var reconnectCh <-chan time.Time
	if retryWS {
		reconnectTimer = time.NewTimer(reconnectDelay)
		reconnectCh = reconnectTimer.C
		defer reconnectTimer.Stop()
	}

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			pollOnce()
		case <-a.pollWake:
			pollOnce()
		case <-reconnectCh:
			a.mu.Lock()
			if a.closed || a.terminalClosed {
				a.mu.Unlock()
				return nil
			}
			opts := a.opts
			opts.Resumed = true
			a.mu.Unlock()

			dialCtx, dialCancel := context.WithTimeout(ctx, 8*time.Second)
			ws, dialErr := a.dialWSWithCompanionFallback(dialCtx, opts)
			dialCancel()
			if dialErr == nil {
				a.mu.Lock()
				if a.closed || a.terminalClosed {
					a.mu.Unlock()
					_ = ws.Close()
					return nil
				}
				a.ws = ws
				a.mode = AttachModeWebSocket
				a.resolvePendingModeLocked(nil, nil)
				a.mu.Unlock()
				a.emitMode(AttachModeWebSocket)
				return ws
			}
			var upErr *wsUpgradeError
			if errors.As(dialErr, &upErr) && (upErr.StatusCode == 401 || upErr.StatusCode == 404 || upErr.StatusCode == 405 || upErr.StatusCode == 501) {
				// Endpoint no longer supports WS or auth expired; stop retry loop.
				reconnectCh = nil
				continue
			}
			reconnectDelay *= 2
			if reconnectDelay > 30*time.Second {
				reconnectDelay = 30 * time.Second
			}
			reconnectTimer.Reset(reconnectDelay)
		}
	}
}

func (a *AttachClient) triggerPollNow() {
	select {
	case a.pollWake <- struct{}{}:
	default:
	}
}

func (a *AttachClient) emitOutput(out AttachOutput) {
	if a.cb.OnOutput != nil {
		a.cb.OnOutput(out)
	}
}

func (a *AttachClient) emitMode(mode AttachMode) {
	if a.cb.OnModeChanged != nil {
		a.cb.OnModeChanged(mode)
	}
}
