package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

const serviceFeatureHerdrCoreViewer = "herdr_core_viewer_v1"

var viewerColor = regexp.MustCompile("^#[0-9a-fA-F]{6}$")

const (
	herdrCoreStreamMaxSessions     = 64
	herdrCoreStreamMaxFrameBytes   = 2 * 1024 * 1024
	herdrCoreStreamWriteTimeout    = 15 * time.Second
	herdrCoreStreamControlTimeout  = 15 * time.Second
	herdrCoreStreamMaxHistoryLines = 10000
	herdrCoreStreamMaxPutBase64Len = 1_500_000
)

// herdrCoreStreamCloseTimeout bounds best-effort close notices and WebSocket
// close control frames during teardown so a stalled peer cannot block shutdown.
var herdrCoreStreamCloseTimeout = 250 * time.Millisecond

type herdrCoreAttachRequest struct {
	Events              bool   `json:"events"`
	Conversation        bool   `json:"conversation"`
	FromOffset          int64  `json:"from_offset"`
	ClientCredit        bool   `json:"client_credit"`
	SizeControl         bool   `json:"size_control"`
	SessionID           string `json:"session_id"`
	StreamPath          string `json:"stream_path"`
	Address             string `json:"address"`
	Cols                int    `json:"cols"`
	Rows                int    `json:"rows"`
	Observe             bool   `json:"observe"`
	History             int    `json:"history"`
	Resumed             bool   `json:"resumed"`
	ResizeNotifications *bool  `json:"resize_notifications"`
}

type herdrCoreAttachBridge struct {
	sizeControl bool
	// Protected by mu. Zero epoch selects legacy credit on socket flush.
	creditEpoch         uint64
	outstanding         uint64
	daemon              *Daemon
	sessionID           string
	connectionEpoch     uint64
	address             string
	resizeNotifications bool
	ws                  *websocket.Conn
	ctx                 context.Context
	cancel              context.CancelFunc

	wsWriteSem  chan struct{}
	closing     chan struct{}
	closingOnce sync.Once
	closedSent  atomic.Bool
	mu          sync.Mutex
	attach      *herdrcore.AttachSession
	attachGate  chan struct{}
	observe     bool
	cols        uint16
	rows        uint16
	closed      bool
}

func (d *Daemon) attachHerdrCoreStream(connectionCtx, callCtx context.Context, connectionEpoch uint64, arguments json.RawMessage) map[string]any {
	var req herdrCoreAttachRequest
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid attach arguments"}
	}
	req.SessionID = strings.TrimSpace(req.SessionID)
	req.StreamPath = strings.TrimSpace(req.StreamPath)
	req.Address = strings.TrimSpace(req.Address)
	if req.SessionID == "" ||
		(req.Events && req.Conversation) ||
		(req.Events && (!req.Observe || req.Address != "")) ||
		(req.Conversation && (!req.Observe || req.Address == "" || req.FromOffset < 0)) ||
		(!req.Events && !req.Conversation && req.Address == "") {
		return map[string]any{"status": "invalid_arguments", "detail": "session_id and address are required"}
	}
	if !validHerdrCoreStreamPath(req.StreamPath) {
		return map[string]any{"status": "invalid_arguments", "detail": "stream_path must be a relative path"}
	}
	if req.Cols < 1 || req.Cols > herdrCoreMaxCols || req.Rows < 1 || req.Rows > herdrCoreMaxRows {
		return map[string]any{"status": "invalid_arguments", "detail": fmt.Sprintf("cols must be 1..%d and rows 1..%d", herdrCoreMaxCols, herdrCoreMaxRows)}
	}
	if req.History < 0 || req.History > herdrCoreStreamMaxHistoryLines {
		return map[string]any{"status": "invalid_arguments", "detail": "history out of range"}
	}
	streamURL, err := buildHerdrCoreStreamURL(d.herdrCoreStreamTarget.URL, req.StreamPath, req.SessionID, connectionEpoch)
	if err != nil {
		return map[string]any{"status": "unavailable", "detail": err.Error()}
	}
	if d.herdrCoreStreamTarget.BearerToken == "" {
		return map[string]any{"status": "unavailable", "detail": "Runner Gateway bearer token is unavailable"}
	}

	// Reserve the session_id slot up front so concurrent attach requests cannot
	// amplify upstream dials past herdrCoreStreamMaxSessions or race on the same
	// session_id. A nil value denotes an in-flight reservation.
	d.herdrCoreStreamsMu.Lock()
	if d.herdrCoreStreams == nil {
		d.herdrCoreStreams = make(map[string]*herdrCoreAttachBridge)
	}
	if len(d.herdrCoreStreams) >= herdrCoreStreamMaxSessions {
		d.herdrCoreStreamsMu.Unlock()
		return map[string]any{"status": "busy", "detail": "Maximum concurrent herdr-core attach sessions reached"}
	}
	if _, exists := d.herdrCoreStreams[req.SessionID]; exists {
		d.herdrCoreStreamsMu.Unlock()
		return map[string]any{"status": "conflict", "detail": "Attach session_id is already active"}
	}
	closeGen := d.herdrCoreStreamsCloseGen
	d.herdrCoreStreams[req.SessionID] = nil
	d.herdrCoreStreamsMu.Unlock()
	reserved := true
	defer func() {
		if reserved {
			d.releaseHerdrCoreStreamReservation(req.SessionID)
		}
	}()

	resizeNotifications := true
	if req.ResizeNotifications != nil {
		resizeNotifications = *req.ResizeNotifications
	}
	viewer := d.herdrCoreViewer.Load()
	attachParams := herdrcore.TerminalAttachParams{
		SizeControl:         viewer && req.SizeControl,
		Terminal:            req.Address,
		Cols:                uint16(req.Cols),
		Rows:                uint16(req.Rows),
		Observe:             req.Observe,
		History:             uint(req.History),
		Resumed:             req.Resumed,
		ResizeNotifications: resizeNotifications,
	}
	hcClient := d.resolveHerdrCoreClient(false)
	if hcClient == nil {
		return map[string]any{"status": herdrcore.AnswerUnavailable, "detail": "herdr-core is not installed on this Computer"}
	}
	var attachSession *herdrcore.AttachSession
	var events *herdrcore.EventStream
	if req.Events {
		client, ok := hcClient.(interface {
			EventsSubscribe(context.Context, herdrcore.EventsSubscribeParams) (*herdrcore.EventStream, error)
		})
		if !ok {
			return map[string]any{"status": "unsupported"}
		}
		events, err = client.EventsSubscribe(callCtx, herdrcore.EventsSubscribeParams{})
	} else if req.Conversation {
		// Verify terminal exists before opening the outbound WebSocket stream.
		_, err = hcClient.TerminalGet(callCtx, herdrcore.TerminalGetParams{Terminal: req.Address})
	} else {
		attachSession, err = hcClient.AttachWithOptions(callCtx, attachParams, herdrcore.AttachOptions{ManualCredit: true})
	}
	if err != nil {
		return herdrCoreErrorResult(err, false)
	}

	defer func() {
		if reserved {
			if events != nil {
				_ = events.Close()
			} else if attachSession != nil {
				_ = attachSession.Close()
			}
		}
	}()
	dialer := d.herdrCoreStreamTarget.Dialer
	if dialer == nil {
		dialer = websocket.DefaultDialer
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+d.herdrCoreStreamTarget.BearerToken)
	wsConn, resp, err := dialer.DialContext(callCtx, streamURL, header)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return map[string]any{"status": "error", "detail": fmt.Sprintf("Failed to open PTY stream WebSocket: %v", err)}
	}
	wsConn.SetReadLimit(herdrCoreStreamMaxFrameBytes)

	effectiveCols := uint16(req.Cols)
	effectiveRows := uint16(req.Rows)
	if attachSession != nil && attachSession.Result.Terminal.Cols > 0 {
		effectiveCols = attachSession.Result.Terminal.Cols
	}
	if attachSession != nil && attachSession.Result.Terminal.Rows > 0 {
		effectiveRows = attachSession.Result.Terminal.Rows
	}

	sessionCtx, sessionCancel := context.WithCancel(connectionCtx)
	bridge := &herdrCoreAttachBridge{
		sizeControl:         attachParams.SizeControl,
		daemon:              d,
		sessionID:           req.SessionID,
		connectionEpoch:     connectionEpoch,
		address:             req.Address,
		resizeNotifications: resizeNotifications,
		ws:                  wsConn,
		ctx:                 sessionCtx,
		cancel:              sessionCancel,
		wsWriteSem:          make(chan struct{}, 1),
		closing:             make(chan struct{}),
		attach:              attachSession,
		observe:             req.Observe,
		cols:                effectiveCols,
		rows:                effectiveRows,
	}

	if viewer && req.ClientCredit {
		bridge.creditEpoch = 1
	}

	// Hold admissionMu across the draining check and stream registration so a
	// bridge can never register after DrainWithReason runs closeHerdrCoreStreams
	// and strand WaitForOperations.
	d.admissionMu.Lock()
	if d.draining || connectionCtx.Err() != nil {
		d.admissionMu.Unlock()
		sessionCancel()
		_ = wsConn.Close()
		return map[string]any{"status": "unavailable", "detail": "Local Computer Daemon is draining or disconnected"}
	}
	d.herdrCoreStreamsMu.Lock()
	if d.herdrCoreStreamsCloseGen != closeGen {
		d.herdrCoreStreamsMu.Unlock()
		d.admissionMu.Unlock()
		sessionCancel()
		_ = wsConn.Close()
		return map[string]any{"status": "unavailable", "detail": "Runner Gateway connection epoch changed while attaching"}
	}
	d.herdrCoreStreams[req.SessionID] = bridge
	d.herdrCoreStreamsWG.Add(1)
	reserved = false
	d.herdrCoreStreamsMu.Unlock()
	d.admissionMu.Unlock()

	if events != nil {
		go bridge.runEvents(events)
		return map[string]any{"status": "accepted", "session_id": req.SessionID}
	}
	if req.Conversation {
		go bridge.runConversation(req.Address, req.FromOffset)
		return map[string]any{"status": "accepted", "session_id": req.SessionID}
	}
	if err := bridge.writeJSON(map[string]any{
		"type":                 "attached",
		"address":              req.Address,
		"terminal":             d.enrichHerdrCoreTerminalMap(attachSession.Result.Terminal, serializeHerdrCoreTerminal(attachSession.Result.Terminal)),
		"cols":                 effectiveCols,
		"rows":                 effectiveRows,
		"observe":              req.Observe,
		"resumed":              req.Resumed,
		"resize_notifications": attachSession.Result.ResizeNotifications,
		"automatic_input":      attachSession.Result.AutomaticInput,
		"credit_epoch":         bridge.creditEpoch,
		"size_control":         attachSession.Result.SizeControl,
	}); err != nil {
		bridge.teardown("ws_write_failed")
		d.unregisterHerdrCoreStream(req.SessionID, bridge)
		d.herdrCoreStreamsWG.Done()
		return map[string]any{"status": "error", "detail": fmt.Sprintf("Failed to send attached frame: %v", err)}
	}
	if attachSession.Result.Terminal.Status != nil {
		_ = bridge.writeJSON(map[string]any{
			"type":   "status",
			"status": serializeHerdrCoreStatus(attachSession.Result.Terminal.Status),
		})
	}

	d.onHerdrCoreViewerAttach(req.Address)
	go bridge.run()
	return map[string]any{"status": "accepted", "session_id": req.SessionID}
}

func (d *Daemon) releaseHerdrCoreStreamReservation(sessionID string) {
	d.herdrCoreStreamsMu.Lock()
	if bridge, exists := d.herdrCoreStreams[sessionID]; exists && bridge == nil {
		delete(d.herdrCoreStreams, sessionID)
	}
	d.herdrCoreStreamsMu.Unlock()
}

func (d *Daemon) unregisterHerdrCoreStream(sessionID string, bridge *herdrCoreAttachBridge) {
	d.herdrCoreStreamsMu.Lock()
	if d.herdrCoreStreams[sessionID] == bridge {
		delete(d.herdrCoreStreams, sessionID)
	}
	d.herdrCoreStreamsMu.Unlock()
}

// closeHerdrCoreStreams closes all active binary PTY attach bridges (for
// example on disconnect, connection epoch change, or daemon drain).
func (d *Daemon) closeHerdrCoreStreams(reason string) {
	d.herdrCoreStreamsMu.Lock()
	d.herdrCoreStreamsCloseGen++
	bridges := make([]*herdrCoreAttachBridge, 0, len(d.herdrCoreStreams))
	for _, bridge := range d.herdrCoreStreams {
		if bridge != nil {
			bridges = append(bridges, bridge)
		}
	}
	d.herdrCoreStreamsMu.Unlock()
	closeHerdrCoreBridgeList(bridges, reason)
}

// closeHerdrCoreStreamsForEpoch snapshots and closes active PTY attach bridges
// only if the Daemon is still in the matching reversible update-drain epoch.
func (d *Daemon) closeHerdrCoreStreamsForEpoch(epoch uint64, reason string) {
	d.admissionMu.Lock()
	if d.closing || !d.draining || d.updateDrainEpoch != epoch {
		d.admissionMu.Unlock()
		return
	}
	d.herdrCoreStreamsMu.Lock()
	d.herdrCoreStreamsCloseGen++
	bridges := make([]*herdrCoreAttachBridge, 0, len(d.herdrCoreStreams))
	for _, bridge := range d.herdrCoreStreams {
		if bridge != nil {
			bridges = append(bridges, bridge)
		}
	}
	d.herdrCoreStreamsMu.Unlock()
	d.admissionMu.Unlock()
	closeHerdrCoreBridgeList(bridges, reason)
}

func closeHerdrCoreBridgeList(bridges []*herdrCoreAttachBridge, reason string) {
	if len(bridges) == 0 {
		return
	}
	if len(bridges) == 1 {
		bridges[0].closeWithReason(reason)
		return
	}
	var closeWG sync.WaitGroup
	for _, bridge := range bridges {
		closeWG.Add(1)
		go func(b *herdrCoreAttachBridge) {
			defer closeWG.Done()
			b.closeWithReason(reason)
		}(bridge)
	}
	closeWG.Wait()
}

// ActiveHerdrCoreStreamCount reports how many outbound binary PTY attach
// tunnels are currently live on this Daemon.
func (d *Daemon) ActiveHerdrCoreStreamCount() int {
	d.herdrCoreStreamsMu.Lock()
	defer d.herdrCoreStreamsMu.Unlock()
	count := 0
	for _, bridge := range d.herdrCoreStreams {
		if bridge != nil {
			count++
		}
	}
	return count
}

// Conversation streams share the owner's bounded outbound stream lifecycle.
// They emit ordered transcript v2 frames (items, todos, queued, settings,
// subagents, session_changed, tick) and tear down immediately on disconnect.
func (b *herdrCoreAttachBridge) runConversation(address string, fromOffset int64) {
	defer b.daemon.herdrCoreStreamsWG.Done()
	defer b.daemon.unregisterHerdrCoreStream(b.sessionID, b)
	defer b.teardown("stream_ended")
	stop := context.AfterFunc(b.ctx, b.closeUnderlying)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer b.cancel()
		_, _, _ = b.ws.ReadMessage()
	}()
	defer func() { b.cancel(); <-done }()

	_ = b.daemon.StreamTerminalConversation(b.ctx, address, fromOffset, false, func(eventType string, data any) error {
		return b.writeJSON(map[string]any{
			"type": eventType,
			"data": data,
		})
	})
}

// Event subscriptions share the owner's bounded outbound stream lifecycle.
// There is no terminal attach or input path for this read-only channel.
func (b *herdrCoreAttachBridge) runEvents(events *herdrcore.EventStream) {
	defer b.daemon.herdrCoreStreamsWG.Done()
	defer b.daemon.unregisterHerdrCoreStream(b.sessionID, b)
	defer b.teardown("stream_ended")
	defer events.Close()
	stop := context.AfterFunc(b.ctx, b.closeUnderlying)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer b.cancel()
		_, _, _ = b.ws.ReadMessage()
	}()
	defer func() { b.cancel(); <-done }()
	snapshot := b.enrichEventSnapshot(events.Snapshot)
	if err := b.writeJSON(map[string]any{"type": "snapshot", "data": snapshot}); err != nil {
		return
	}
	for {
		msg, err := events.Next(b.ctx)
		if err != nil {
			return
		}
		var data any
		switch msg.Kind {
		case herdrcore.StreamMessageHeartbeat:
			data = struct{}{}
		case herdrcore.StreamMessageEvent:
			data = b.enrichEventNotification(msg.Event)
		case herdrcore.StreamMessageMissed:
			data = b.enrichMissedNotification(msg.Missed)
		default:
			continue
		}
		if err := b.writeJSON(map[string]any{"type": msg.Kind, "data": data}); err != nil {
			return
		}
	}
}

func (b *herdrCoreAttachBridge) enrichEventSnapshot(snapshot herdrcore.SubscribeResult) herdrcore.SubscribeResult {
	live := make(map[string]struct{}, len(snapshot.Terminals))
	for _, term := range snapshot.Terminals {
		if term.State == herdrcore.TerminalStateLive {
			live[term.Address] = struct{}{}
		}
	}
	// EventsSubscribe on the daemon bridge always subscribes unfiltered; prune
	// even when the authoritative snapshot is empty so dead entries are cleared.
	b.daemon.getHerdrCorePaneHealth().Prune(live)
	client := b.daemon.resolveHerdrCoreClient(false)
	if client == nil || len(snapshot.Terminals) == 0 {
		return snapshot
	}
	snapshot.Terminals = b.daemon.evaluateHerdrCoreTerminalsBatch(
		b.ctx,
		client,
		snapshot.Terminals,
		herdrCoreSnapshotHealthBudget,
	)
	return snapshot
}

func (b *herdrCoreAttachBridge) enrichMissedNotification(missed *herdrcore.MissedNotification) *herdrcore.MissedNotification {
	if missed == nil {
		return nil
	}
	live := make(map[string]struct{}, len(missed.Terminals))
	for _, term := range missed.Terminals {
		if term.State == herdrcore.TerminalStateLive {
			live[term.Address] = struct{}{}
		}
	}
	b.daemon.getHerdrCorePaneHealth().Prune(live)
	client := b.daemon.resolveHerdrCoreClient(false)
	if client == nil || len(missed.Terminals) == 0 {
		return missed
	}
	cloned := *missed
	cloned.Terminals = b.daemon.evaluateHerdrCoreTerminalsBatch(
		b.ctx,
		client,
		missed.Terminals,
		herdrCoreSnapshotHealthBudget,
	)
	return &cloned
}

func (b *herdrCoreAttachBridge) enrichEventNotification(ev *herdrcore.EventNotification) any {
	if ev == nil || ev.Terminal == "" {
		return ev
	}
	if ev.Type == "removed" || ev.Type == "finished" {
		b.daemon.getHerdrCorePaneHealth().Remove(ev.Terminal)
		return ev
	}
	if ev.Type != "status" && ev.Type != "turn" && ev.Type != "created" {
		return ev
	}
	client := b.daemon.resolveHerdrCoreClient(false)
	if client == nil {
		return ev
	}
	getCtx, cancel := context.WithTimeout(b.ctx, 2*time.Second)
	term, err := client.TerminalGet(getCtx, herdrcore.TerminalGetParams{Terminal: ev.Terminal})
	cancel()
	if err != nil {
		return ev
	}
	_, health := b.daemon.evaluateHerdrCoreTerminalHealth(b.ctx, client, term)
	var dataMap map[string]any
	if len(ev.Data) > 0 && json.Unmarshal(ev.Data, &dataMap) == nil && dataMap != nil {
		dataMap["health"] = health
		if encoded, err := json.Marshal(dataMap); err == nil {
			cloned := *ev
			cloned.Data = encoded
			return &cloned
		}
	}
	return ev
}

func (b *herdrCoreAttachBridge) run() {
	defer func() {
		b.mu.Lock()
		addr := b.address
		cols := b.cols
		rows := b.rows
		b.mu.Unlock()
		b.daemon.onHerdrCoreViewerDetach(addr, cols, rows, cols > 0 && cols <= 90)
	}()
	defer b.daemon.herdrCoreStreamsWG.Done()
	defer b.daemon.unregisterHerdrCoreStream(b.sessionID, b)
	defer b.teardown("stream_ended")

	watchDone := make(chan struct{})
	stopWatch := context.AfterFunc(b.ctx, func() {
		defer close(watchDone)
		b.closeUnderlying()
	})
	defer func() {
		if !stopWatch() {
			<-watchDone
		}
	}()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		defer b.cancel()
		b.pumpPTYToWS()
	}()
	go func() {
		defer wg.Done()
		defer b.cancel()
		b.pumpWSToPTY()
	}()
	wg.Wait()
}

func (b *herdrCoreAttachBridge) pumpPTYToWS() {
	for {
		sess, gate := b.currentAttachAndGate()
		if sess == nil {
			return
		}
		if gate != nil {
			select {
			case <-gate:
			case <-b.ctx.Done():
				return
			}
			// Re-read in case the session closed or switched again while waiting.
			continue
		}
		ev, err := sess.NextEvent(b.ctx)
		if err != nil {
			if b.ctx.Err() != nil {
				return
			}
			if b.isReplaced(sess) {
				continue
			}
			reason := "pty_closed"
			if !errors.Is(err, io.EOF) {
				reason = "pty_error"
			} else if ev.Kind == herdrcore.FrameClose {
				var frame struct {
					Reason string `json:"reason"`
				}
				if json.Unmarshal(ev.Data, &frame) == nil && frame.Reason == "size_control_lost" {
					reason = frame.Reason
				}
			}
			b.sendClosed(reason)
			return
		}
		switch ev.Kind {
		case herdrcore.FrameData:
			if len(ev.Data) == 0 {
				continue
			}
			if bytes.Contains(ev.Data, []byte("\x1b]7577;")) {
				b.mu.Lock()
				addr := b.address
				b.mu.Unlock()
				b.daemon.ObserveHerdrCoreOutput(addr, string(ev.Data))
			}
			if err := b.writeBinary(sess, ev.Data); err != nil {
				return
			}
		case herdrcore.FrameResize, herdrcore.FrameSizeControl:
			if err := b.writeGrid(sess, ev); err != nil {
				return
			}
		case herdrcore.FrameFacts:
			b.handleFactsFrame(ev.Data)
		}
	}
}

func (b *herdrCoreAttachBridge) pumpWSToPTY() {
	for {
		msgType, payload, err := b.ws.ReadMessage()
		if err != nil {
			return
		}
		switch msgType {
		case websocket.BinaryMessage:
			sess, observe := b.currentAttachAndObserve()
			if observe {
				_ = b.writeJSON(map[string]any{
					"type":    "error",
					"code":    "OBSERVE_ONLY",
					"message": "Attach session is in observe-only mode",
				})
				continue
			}
			if sess == nil || len(payload) == 0 {
				continue
			}
			if _, err := sess.Write(payload); err != nil && !b.isReplaced(sess) {
				b.sendClosed("pty_write_error")
				return
			}
			b.mu.Lock()
			typedAddr := b.address
			b.mu.Unlock()
			b.daemon.getHerdrCoreUX().sleep.RecordTypedInto(typedAddr)
		case websocket.TextMessage:
			b.handleClientControl(payload)
		}
	}
}

func (b *herdrCoreAttachBridge) handleClientControl(payload []byte) {
	var header struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(payload, &header) != nil || header.Type == "" {
		_ = b.writeJSON(map[string]any{
			"type":    "error",
			"code":    "INVALID_CONTROL_FRAME",
			"message": "Control frame must be valid JSON with a string type",
		})
		return
	}
	switch header.Type {
	case "credit":
		b.handleCredit(payload)
	case "facts":
		b.handleViewerFacts(payload)
	case "ping":
		_ = b.writeJSON(map[string]any{"type": "pong"})
	case "resize":
		var msg struct {
			Cols int `json:"cols"`
			Rows int `json:"rows"`
		}
		if json.Unmarshal(payload, &msg) != nil || msg.Cols < 1 || msg.Cols > herdrCoreMaxCols || msg.Rows < 1 || msg.Rows > herdrCoreMaxRows {
			_ = b.writeJSON(map[string]any{
				"type":    "error",
				"code":    "INVALID_CONTROL_FRAME",
				"message": fmt.Sprintf("resize requires integer cols (1..%d) and rows (1..%d)", herdrCoreMaxCols, herdrCoreMaxRows),
			})
			return
		}
		sess, observe := b.currentAttachAndObserve()
		if observe {
			_ = b.writeJSON(map[string]any{
				"type":    "error",
				"code":    "OBSERVE_ONLY",
				"message": "Cannot resize terminal while observe=true",
			})
			return
		}
		if sess == nil {
			return
		}
		cols := uint16(msg.Cols)
		rows := uint16(msg.Rows)
		if sess.Result.SizeControl {
			// An old resize racing the attach must not steal the grid.
			_ = sess.SendFacts(herdrcore.ViewerFacts{Size: &herdrcore.InitialSize{Cols: cols, Rows: rows}})
			return
		}
		if err := sess.Resize(cols, rows); err != nil {
			_ = b.writeJSON(map[string]any{
				"type":    "error",
				"code":    "RESIZE_FAILED",
				"message": err.Error(),
			})
			return
		}
		b.mu.Lock()
		b.cols = cols
		b.rows = rows
		b.mu.Unlock()
	case "focus":
		var msg struct {
			Focused bool `json:"focused"`
		}
		if json.Unmarshal(payload, &msg) != nil {
			return
		}
		sess, observe := b.currentAttachAndObserve()
		if !observe && sess != nil {
			_ = sess.SetFocus(msg.Focused)
		}
	case "mode":
		var msg struct {
			Observe *bool `json:"observe"`
			Cols    int   `json:"cols"`
			Rows    int   `json:"rows"`
		}
		if json.Unmarshal(payload, &msg) != nil || msg.Observe == nil {
			_ = b.writeJSON(map[string]any{
				"type":    "error",
				"code":    "INVALID_CONTROL_FRAME",
				"message": "mode requires boolean observe",
			})
			return
		}
		b.switchMode(*msg.Observe, msg.Cols, msg.Rows)
	case "put":
		var msg struct {
			Name       string `json:"name"`
			DataBase64 string `json:"data_base64"`
		}
		if json.Unmarshal(payload, &msg) != nil {
			_ = b.writeJSON(map[string]any{
				"type":  "put_result",
				"ok":    false,
				"error": "invalid put control frame",
			})
			return
		}
		_, observe := b.currentAttachAndObserve()
		if observe {
			_ = b.writeJSON(map[string]any{
				"type":    "error",
				"code":    "OBSERVE_ONLY",
				"message": "Cannot upload files while observe=true",
			})
			return
		}
		b.handlePutControl(msg.Name, msg.DataBase64)
	default:
		_ = b.writeJSON(map[string]any{
			"type":    "error",
			"code":    "INVALID_CONTROL_FRAME",
			"message": "Unsupported control frame type: " + header.Type,
		})
	}
}

func (b *herdrCoreAttachBridge) switchMode(nextObserve bool, reqCols, reqRows int) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	currentObserve := b.observe
	epoch := b.creditEpoch
	negotiated := b.attach != nil && b.attach.Result.SizeControl
	cols := b.cols
	rows := b.rows
	if reqCols >= 1 && reqCols <= herdrCoreMaxCols && reqRows >= 1 && reqRows <= herdrCoreMaxRows {
		cols = uint16(reqCols)
		rows = uint16(reqRows)
	}
	b.mu.Unlock()

	if currentObserve == nextObserve {
		_ = b.writeJSON(map[string]any{
			"type":                 "attached",
			"address":              b.address,
			"cols":                 cols,
			"rows":                 rows,
			"observe":              nextObserve,
			"resumed":              true,
			"resize_notifications": b.resizeNotifications,
			"credit_epoch":         epoch,
			"size_control":         negotiated,
		})
		return
	}

	reattachCtx, cancel := context.WithTimeout(b.ctx, herdrCoreStreamControlTimeout)
	defer cancel()
	hcClient := b.daemon.resolveHerdrCoreClient(false)
	if hcClient == nil {
		_ = b.writeJSON(map[string]any{
			"type":    "error",
			"code":    "MODE_SWITCH_FAILED",
			"message": "herdr-core is unavailable",
		})
		return
	}
	newSess, err := hcClient.AttachWithOptions(reattachCtx, herdrcore.TerminalAttachParams{
		Terminal:            b.address,
		SizeControl:         b.sizeControl,
		Cols:                cols,
		Rows:                rows,
		Observe:             nextObserve,
		History:             0,
		Resumed:             true,
		ResizeNotifications: b.resizeNotifications,
	}, herdrcore.AttachOptions{
		ManualCredit: true,
	})
	if err != nil {
		_ = b.writeJSON(map[string]any{
			"type":    "error",
			"code":    "MODE_SWITCH_FAILED",
			"message": err.Error(),
		})
		return
	}

	gate := make(chan struct{})
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		_ = newSess.Close()
		return
	}
	oldSess := b.attach
	b.attach = newSess
	if epoch != 0 {
		epoch++
		b.creditEpoch = epoch
		b.outstanding = 0
	}
	b.attachGate = gate
	b.observe = nextObserve
	if newSess.Result.Terminal.Cols > 0 {
		b.cols = newSess.Result.Terminal.Cols
	} else {
		b.cols = cols
	}
	if newSess.Result.Terminal.Rows > 0 {
		b.rows = newSess.Result.Terminal.Rows
	} else {
		b.rows = rows
	}
	effectiveCols := b.cols
	effectiveRows := b.rows
	b.mu.Unlock()

	if oldSess != nil {
		_ = oldSess.Close()
	}
	_ = b.writeJSON(map[string]any{
		"type":                 "attached",
		"address":              b.address,
		"terminal":             serializeHerdrCoreTerminal(newSess.Result.Terminal),
		"cols":                 effectiveCols,
		"rows":                 effectiveRows,
		"observe":              nextObserve,
		"resumed":              true,
		"resize_notifications": newSess.Result.ResizeNotifications,
		"automatic_input":      newSess.Result.AutomaticInput,
		"credit_epoch":         epoch,
		"size_control":         newSess.Result.SizeControl,
	})
	b.mu.Lock()
	if b.attachGate == gate {
		b.attachGate = nil
	}
	b.mu.Unlock()
	close(gate)
}

func (b *herdrCoreAttachBridge) handlePutControl(name, dataBase64 string) {
	name = strings.TrimSpace(name)
	if !validHerdrCorePutFilename(name) || len(dataBase64) > herdrCoreStreamMaxPutBase64Len {
		_ = b.writeJSON(map[string]any{
			"type":  "put_result",
			"ok":    false,
			"error": "put requires a safe filename and bounded data_base64",
		})
		return
	}
	raw, err := base64.StdEncoding.DecodeString(dataBase64)
	if err != nil || len(raw) > herdrCoreMaxPutBytes {
		_ = b.writeJSON(map[string]any{
			"type":  "put_result",
			"ok":    false,
			"error": "put payload must be valid base64 within 8 MiB",
		})
		return
	}
	putCtx, cancel := context.WithTimeout(b.ctx, herdrCoreStreamControlTimeout)
	defer cancel()
	hcClient := b.daemon.resolveHerdrCoreClient(false)
	if hcClient == nil {
		_ = b.writeJSON(map[string]any{
			"type":  "put_result",
			"ok":    false,
			"error": "herdr-core is unavailable",
		})
		return
	}
	res, err := hcClient.TerminalPut(putCtx, herdrcore.TerminalPutParams{
		Terminal: b.address,
		Name:     name,
		Data:     dataBase64,
	})
	if err != nil {
		_ = b.writeJSON(map[string]any{
			"type":  "put_result",
			"ok":    false,
			"error": err.Error(),
		})
		return
	}
	_ = b.writeJSON(map[string]any{
		"type":  "put_result",
		"ok":    true,
		"name":  name,
		"path":  res.Path,
		"bytes": res.Bytes,
	})
}

func (b *herdrCoreAttachBridge) handleFactsFrame(data []byte) {
	if len(data) == 0 {
		return
	}
	var facts struct {
		Status *herdrcore.Status `json:"status"`
		Title  string            `json:"title"`
		Turn   *uint64           `json:"turn"`
	}
	if json.Unmarshal(data, &facts) != nil {
		return
	}
	if facts.Status == nil && facts.Title == "" && facts.Turn == nil {
		return
	}
	payload := map[string]any{"type": "status"}
	if facts.Status != nil {
		payload["status"] = serializeHerdrCoreStatus(facts.Status)
	}
	if facts.Title != "" {
		payload["title"] = facts.Title
	}
	if facts.Turn != nil {
		payload["turn"] = *facts.Turn
	}
	if err := b.writeJSON(payload); err != nil {
		slog.Debug("herdrcore.stream.status_send_failed", "session_id", b.sessionID, "error", err)
	}
}

func (b *herdrCoreAttachBridge) currentAttachAndGate() (*herdrcore.AttachSession, chan struct{}) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return nil, nil
	}
	return b.attach, b.attachGate
}

func (b *herdrCoreAttachBridge) currentAttachAndObserve() (*herdrcore.AttachSession, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return nil, b.observe
	}
	return b.attach, b.observe
}

func (b *herdrCoreAttachBridge) isReplaced(sess *herdrcore.AttachSession) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return !b.closed && b.attach != nil && b.attach != sess
}

func (b *herdrCoreAttachBridge) signalClosing() {
	if b.closing == nil {
		return
	}
	b.closingOnce.Do(func() {
		close(b.closing)
	})
}

func (b *herdrCoreAttachBridge) acquireWrite() bool {
	select {
	case <-b.closing:
		return false
	default:
	}
	select {
	case b.wsWriteSem <- struct{}{}:
	case <-b.closing:
		return false
	}
	select {
	case <-b.closing:
		<-b.wsWriteSem
		return false
	default:
		return true
	}
}

func (b *herdrCoreAttachBridge) releaseWrite() {
	<-b.wsWriteSem
}

func (b *herdrCoreAttachBridge) handleCredit(payload []byte) {
	var ack struct {
		Epoch uint64 `json:"epoch"`
		Bytes uint32 `json:"bytes"`
	}
	if json.Unmarshal(payload, &ack) != nil || ack.Bytes == 0 || ack.Epoch == 0 {
		return
	}
	b.mu.Lock()
	sess := b.attach
	if sess == nil || b.creditEpoch != ack.Epoch || uint64(ack.Bytes) > b.outstanding {
		b.mu.Unlock()
		return
	}
	b.outstanding -= uint64(ack.Bytes)
	b.mu.Unlock()
	if err := sess.SendCredit(ack.Bytes); err != nil && !b.isReplaced(sess) {
		b.cancel()
	}
}

func (b *herdrCoreAttachBridge) handleViewerFacts(payload []byte) {
	sess, _ := b.currentAttachAndObserve()
	if sess == nil || !sess.Result.SizeControl {
		return
	}
	var facts herdrcore.ViewerFacts
	if json.Unmarshal(payload, &facts) != nil {
		return
	}
	for _, c := range []*string{facts.FG, facts.BG, facts.Cursor} {
		if c != nil && !viewerColor.MatchString(*c) {
			return
		}
	}
	if cell := facts.Cell; cell != nil && (cell[0] == 0 || cell[1] == 0 || cell[0] > 4096 || cell[1] > 4096) {
		return
	}
	if size := facts.Size; size != nil && (size.Cols == 0 || size.Rows == 0 || size.Cols > herdrCoreMaxCols || size.Rows > herdrCoreMaxRows) {
		return
	}
	if err := sess.SendFacts(facts); err != nil && !b.isReplaced(sess) {
		b.cancel()
	}
}

func (b *herdrCoreAttachBridge) writeGrid(sess *herdrcore.AttachSession, ev herdrcore.AttachEvent) error {
	if !b.acquireWrite() {
		return websocket.ErrCloseSent
	}
	defer b.releaseWrite()
	b.mu.Lock()
	if b.attach != sess {
		b.mu.Unlock()
		return nil
	}
	b.cols, b.rows = ev.Cols, ev.Rows
	b.mu.Unlock()
	msg := map[string]any{"type": "resize", "cols": ev.Cols, "rows": ev.Rows}
	if ev.Kind == herdrcore.FrameSizeControl {
		msg["type"] = "size_control"
		msg["leads"] = ev.Leads
	} else if !b.resizeNotifications || sess.Result.SizeControl {
		return nil
	}
	if err := b.ws.SetWriteDeadline(time.Now().Add(herdrCoreStreamWriteTimeout)); err != nil {
		return err
	}
	return b.ws.WriteJSON(msg)
}

func (b *herdrCoreAttachBridge) writeBinary(sess *herdrcore.AttachSession, data []byte) error {
	if !b.acquireWrite() {
		return websocket.ErrCloseSent
	}
	defer b.releaseWrite()
	// Serialize the session check with the attached marker on the socket.
	b.mu.Lock()
	if b.attach != sess {
		b.mu.Unlock()
		return nil
	}
	manual := b.creditEpoch != 0
	if manual {
		b.outstanding += uint64(len(data))
	}
	b.mu.Unlock()
	if err := b.ws.SetWriteDeadline(time.Now().Add(herdrCoreStreamWriteTimeout)); err != nil {
		return err
	}
	if err := b.ws.WriteMessage(websocket.BinaryMessage, data); err != nil {
		return err
	}
	if !manual {
		if err := sess.SendCredit(uint32(len(data))); err != nil && !b.isReplaced(sess) {
			return err
		}
	}
	return nil
}

func (b *herdrCoreAttachBridge) writeJSON(value any) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if !b.acquireWrite() {
		return websocket.ErrCloseSent
	}
	defer b.releaseWrite()
	if err := b.ws.SetWriteDeadline(time.Now().Add(herdrCoreStreamWriteTimeout)); err != nil {
		return err
	}
	return b.ws.WriteMessage(websocket.TextMessage, encoded)
}

func (b *herdrCoreAttachBridge) sendClosed(reason string) {
	if !b.closedSent.CompareAndSwap(false, true) {
		return
	}
	encoded, err := json.Marshal(map[string]any{"type": "closed", "reason": reason})
	if err != nil {
		return
	}
	timeout := herdrCoreStreamCloseTimeout
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case b.wsWriteSem <- struct{}{}:
	case <-timer.C:
		return
	}
	defer b.releaseWrite()
	if err := b.ws.SetWriteDeadline(time.Now().Add(timeout)); err != nil {
		return
	}
	_ = b.ws.WriteMessage(websocket.TextMessage, encoded)
}

func (b *herdrCoreAttachBridge) closeWithReason(reason string) {
	b.signalClosing()
	b.sendClosed(reason)
	b.teardown(reason)
}

func (b *herdrCoreAttachBridge) teardown(reason string) {
	b.signalClosing()
	b.mu.Lock()
	alreadyClosed := b.closed
	b.closed = true
	sess := b.attach
	b.attach = nil
	b.mu.Unlock()
	b.cancel()
	if sess != nil {
		_ = sess.Close()
	}
	if !alreadyClosed {
		// Only attempt a best-effort Close control frame when no stalled message
		// writer holds the socket; otherwise close immediately to unblock it.
		select {
		case b.wsWriteSem <- struct{}{}:
			_ = b.ws.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, clipRunes(reason, 120)),
				time.Now().Add(herdrCoreStreamCloseTimeout),
			)
			b.releaseWrite()
		default:
		}
		_ = b.ws.Close()
	}
}

func (b *herdrCoreAttachBridge) closeUnderlying() {
	b.signalClosing()
	b.mu.Lock()
	b.closed = true
	sess := b.attach
	b.attach = nil
	b.mu.Unlock()
	if sess != nil {
		_ = sess.Close()
	}
	_ = b.ws.Close()
}

func validHerdrCoreStreamPath(streamPath string) bool {
	if !strings.HasPrefix(streamPath, "/") || strings.HasPrefix(streamPath, "//") {
		return false
	}
	if strings.ContainsAny(streamPath, "?#\r\n\\") {
		return false
	}
	return path.Clean(streamPath) == streamPath
}

func buildHerdrCoreStreamURL(gatewayURL, streamPath, sessionID string, connectionEpoch uint64) (string, error) {
	if gatewayURL == "" {
		return "", errors.New("Runner Gateway URL is unavailable")
	}
	parsed, err := url.Parse(gatewayURL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "ws" && parsed.Scheme != "wss") {
		return "", errors.New("Runner Gateway URL is invalid")
	}
	target := &url.URL{
		Scheme: parsed.Scheme,
		Host:   parsed.Host,
		Path:   streamPath,
	}
	query := url.Values{}
	query.Set("session_id", sessionID)
	if connectionEpoch > 0 {
		query.Set("connection_epoch", strconv.FormatUint(connectionEpoch, 10))
	}
	target.RawQuery = query.Encode()
	return target.String(), nil
}
