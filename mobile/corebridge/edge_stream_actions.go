package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const (
	maxEdgeStreamQuestionBytes = 8192
	maxDemoEdgePumpQueueEvents = 512
	demoEdgeStreamChunkDelay   = 18 * time.Millisecond
)

// EdgeStreamStartDTO is returned by edge.streamOfflineEmergency once the
// workspace-scoped on-device stream has been accepted.
type EdgeStreamStartDTO struct {
	StreamID            string `json:"stream_id"`
	Accepted            bool   `json:"accepted"`
	WorkspaceScope      string `json:"workspace_scope,omitempty"`
	WorkspaceGeneration uint64 `json:"workspace_generation"`
	Demo                bool   `json:"demo,omitempty"`
}

// EdgeStreamCancelDTO is returned by edge.cancelOfflineEmergencyStream.
type EdgeStreamCancelDTO struct {
	StreamID string `json:"stream_id,omitempty"`
	Canceled bool   `json:"canceled"`
	Demo     bool   `json:"demo,omitempty"`
}

type demoEdgeStreamHandle struct {
	id           string
	fence        uint64
	cancel       context.CancelFunc
	superseded   bool
	userCanceled bool
	terminated   bool
	seq          uint64
}

type queuedDemoEdgeEvent struct {
	handle   *demoEdgeStreamHandle
	fenceGen uint64
	event    state.EdgeStreamEvent
}

type demoSessionContextKey struct{}

type demoSessionSnapshot struct {
	inDemo     bool
	sessionGen uint64
}

func withDemoSessionSnapshot(ctx context.Context, snap demoSessionSnapshot) context.Context {
	return context.WithValue(ctx, demoSessionContextKey{}, snap)
}

func demoSessionSnapshotFromContext(ctx context.Context) (demoSessionSnapshot, bool) {
	if ctx == nil {
		return demoSessionSnapshot{}, false
	}
	snap, ok := ctx.Value(demoSessionContextKey{}).(demoSessionSnapshot)
	return snap, ok
}

// demoEdgeStreamPump delivers ordered demo edge.stream events asynchronously
// with zero locks held across HostBridge.OnEvent.
type demoEdgeStreamPump struct {
	cond       *sync.Cond
	queue      []queuedDemoEdgeEvent
	started    bool
	inCallback bool
	done       chan struct{}
}

func (r *Runtime) dispatchEdgeStreamAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "edge.streamOfflineEmergency":
		data, code, err := r.handleEdgeStreamOfflineEmergency(ctx, payload)
		return data, code, true, err
	case "edge.cancelOfflineEmergencyStream":
		data, code, err := r.handleEdgeCancelOfflineEmergencyStream(ctx, payload)
		return data, code, true, err
	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleEdgeStreamOfflineEmergency(
	ctx context.Context,
	payload json.RawMessage,
) (any, string, error) {
	var p struct {
		Question   string `json:"question"`
		SourceHint string `json:"source_hint,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if strings.ContainsRune(p.Question, '\x00') || strings.ContainsRune(p.SourceHint, '\x00') {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: edge stream payload must not contain NUL bytes")
	}
	question := strings.TrimSpace(p.Question)
	if question == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: edge.streamOfflineEmergency requires question")
	}
	if len(question) > maxEdgeStreamQuestionBytes {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: edge.streamOfflineEmergency question exceeds max length")
	}
	sourceHint := strings.ToLower(strings.TrimSpace(p.SourceHint))
	if !isValidEdgeSourceHint(sourceHint) {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid source_hint %q", p.SourceHint)
	}

	if snap, ok := demoSessionSnapshotFromContext(ctx); ok {
		if snap.inDemo {
			return r.startDemoEdgeStream(question, sourceHint, snap.sessionGen)
		}
		r.mu.RLock()
		demoSwitched := r.demo != nil || r.demoSessionGen != snap.sessionGen
		r.mu.RUnlock()
		if demoSwitched {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
	} else {
		r.mu.RLock()
		inDemo := r.demo != nil
		demoGen := r.demoSessionGen
		r.mu.RUnlock()
		if inDemo {
			return r.startDemoEdgeStream(question, sourceHint, demoGen)
		}
	}

	res, err := r.store.StartEdgeOfflineEmergencyStream(ctx, question, sourceHint)
	if err != nil {
		switch {
		case errors.Is(err, state.ErrEdgeStreamEmptyQuestion):
			return nil, "INVALID_PAYLOAD", err
		case errors.Is(err, state.ErrEdgeStreamUnavailable):
			return nil, "EDGE_UNAVAILABLE", err
		case errors.Is(err, context.Canceled):
			return nil, "WORKSPACE_CHANGED", err
		default:
			return nil, "", err
		}
	}
	return EdgeStreamStartDTO{
		StreamID:            res.StreamID,
		Accepted:            res.Accepted,
		WorkspaceScope:      res.WorkspaceScope,
		WorkspaceGeneration: res.WorkspaceGeneration,
	}, "", nil
}

func (r *Runtime) handleEdgeCancelOfflineEmergencyStream(
	ctx context.Context,
	payload json.RawMessage,
) (any, string, error) {
	var p struct {
		StreamID string `json:"stream_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if strings.ContainsRune(p.StreamID, '\x00') {
		return nil, "INVALID_INPUT", errors.New("corebridge: stream_id must not contain NUL bytes")
	}
	streamID := strings.TrimSpace(p.StreamID)
	if streamID == "" {
		return nil, "INVALID_INPUT", errors.New("corebridge: edge.cancelOfflineEmergencyStream requires non-empty stream_id")
	}

	if snap, ok := demoSessionSnapshotFromContext(ctx); ok {
		if snap.inDemo {
			canceledID, canceled := r.cancelDemoEdgeStreamByID(streamID)
			return EdgeStreamCancelDTO{
				StreamID: canceledID,
				Canceled: canceled,
				Demo:     true,
			}, "", nil
		}
	} else if r.hasDemo() {
		canceledID, canceled := r.cancelDemoEdgeStreamByID(streamID)
		return EdgeStreamCancelDTO{
			StreamID: canceledID,
			Canceled: canceled,
			Demo:     true,
		}, "", nil
	}

	res := r.store.CancelEdgeOfflineEmergencyStream(streamID)
	return EdgeStreamCancelDTO{
		StreamID: res.StreamID,
		Canceled: res.Canceled,
	}, "", nil
}

func (r *Runtime) emitEdgeStreamEvent(ev state.EdgeStreamEvent) {
	r.emitEvent(EventEnvelope{
		Type: "edge.stream",
		Rev:  r.coalescer.Rev(),
		Data: toEdgeStreamEventDTO(ev),
	})
}

func toEdgeStreamEventDTO(ev state.EdgeStreamEvent) EdgeStreamEventDTO {
	return EdgeStreamEventDTO{
		StreamID:            ev.StreamID,
		WorkspaceScope:      ev.WorkspaceScope,
		WorkspaceGeneration: ev.WorkspaceGeneration,
		Seq:                 ev.Seq,
		Phase:               ev.Phase,
		Delta:               ev.Delta,
		AccumulatedChars:    ev.AccumulatedChars,
		Done:                ev.Done,
		EngineKind:          ev.EngineKind,
		Provider:            ev.Provider,
		ModelID:             ev.ModelID,
		FallbackUsed:        ev.FallbackUsed,
		Grounded:            ev.Grounded,
		Citations:           ev.Citations,
		HandoffMarkdown:     ev.HandoffMarkdown,
		LatencyMs:           ev.LatencyMs,
		ErrorCode:           ev.ErrorCode,
		ErrorMessage:        ev.ErrorMessage,
	}
}

func isValidEdgeSourceHint(hint string) bool {
	switch hint {
	case "", "memory", "wiki", "routine", "pocket_note":
		return true
	default:
		return false
	}
}

func (r *Runtime) startDemoEdgeStream(
	question string,
	sourceHint string,
	expectedSessionGen uint64,
) (EdgeStreamStartDTO, string, error) {
	// Lock ordering: r.mu -> r.demoEdgeStreamMu (leaf lock; never held across OnEvent).
	r.mu.RLock()
	if r.closed {
		r.mu.RUnlock()
		return EdgeStreamStartDTO{}, "STOPPED", errors.New("corebridge: runtime is stopped")
	}
	if r.demo == nil || r.demoSessionGen != expectedSessionGen {
		r.mu.RUnlock()
		return EdgeStreamStartDTO{}, "WORKSPACE_CHANGED", context.Canceled
	}
	r.demoEdgeStreamMu.Lock()
	if r.demoEdgeStreamClosed {
		r.demoEdgeStreamMu.Unlock()
		r.mu.RUnlock()
		return EdgeStreamStartDTO{}, "STOPPED", errors.New("corebridge: runtime is stopped")
	}
	r.demoEdgeFenceGen.Add(1)
	var prevCancel context.CancelFunc
	if prev := r.demoEdgeStream; prev != nil {
		prev.superseded = true
		prevCancel = prev.cancel
	}
	if r.demoEdgePump != nil {
		r.demoEdgePump.queue = nil
	}
	streamCtx, cancel := context.WithCancel(r.baseCtx)
	r.nextDemoEdgeStreamID++
	handle := &demoEdgeStreamHandle{
		id:     fmt.Sprintf("demo_edge_stream_%d", r.nextDemoEdgeStreamID),
		fence:  r.demoEdgeFenceGen.Add(1),
		cancel: cancel,
	}
	r.demoEdgeStream = handle
	r.ensureDemoEdgePumpLocked()
	r.demoEdgeProducersInFlight++
	r.demoEdgeProducerWG.Add(1)
	r.demoEdgeStreamMu.Unlock()
	r.mu.RUnlock()

	if prevCancel != nil {
		prevCancel()
	}

	go func() {
		defer r.demoEdgeProducerWG.Done()
		defer cancel()
		r.runDemoEdgeStream(handle, streamCtx, question, sourceHint)
	}()

	return EdgeStreamStartDTO{
		StreamID: handle.id,
		Accepted: true,
		Demo:     true,
	}, "", nil
}

func (r *Runtime) cancelDemoEdgeStreamByID(streamID string) (string, bool) {
	if streamID == "" {
		return "", false
	}
	r.demoEdgeStreamMu.Lock()
	handle := r.demoEdgeStream
	if handle == nil || handle.superseded || handle.terminated || handle.id != streamID {
		r.demoEdgeStreamMu.Unlock()
		return streamID, false
	}
	handle.userCanceled = true
	id := handle.id
	cancelFn := handle.cancel
	r.demoEdgeStreamMu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}
	return id, true
}

func (r *Runtime) cancelDemoEdgeStream(supersede bool) {
	r.demoEdgeStreamMu.Lock()
	if supersede {
		r.demoEdgeFenceGen.Add(1)
	}
	var cancelFn context.CancelFunc
	if handle := r.demoEdgeStream; handle != nil {
		if supersede {
			handle.superseded = true
		} else {
			handle.userCanceled = true
		}
		cancelFn = handle.cancel
		r.demoEdgeStream = nil
	}
	if supersede && r.demoEdgePump != nil {
		r.demoEdgePump.queue = nil
		r.demoEdgePump.cond.Broadcast()
	}
	r.demoEdgeStreamMu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
}

func (r *Runtime) closeDemoEdgeStreams() {
	r.demoEdgeStreamMu.Lock()
	r.demoEdgeStreamClosed = true
	r.demoEdgeFenceGen.Add(1)
	var cancelFn context.CancelFunc
	if handle := r.demoEdgeStream; handle != nil {
		handle.superseded = true
		cancelFn = handle.cancel
		r.demoEdgeStream = nil
	}
	var (
		pumpDone   chan struct{}
		inCallback bool
	)
	if r.demoEdgePump != nil {
		r.demoEdgePump.queue = nil
		r.demoEdgePump.cond.Broadcast()
		if r.demoEdgePump.started {
			pumpDone = r.demoEdgePump.done
			inCallback = r.demoEdgePump.inCallback
		}
	}
	r.demoEdgeStreamMu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
	r.demoEdgeProducerWG.Wait()
	if pumpDone != nil && !inCallback {
		<-pumpDone
	}
}

func (r *Runtime) waitDemoEdgeStreams(ctx context.Context) error {
	r.demoEdgeStreamMu.Lock()
	defer r.demoEdgeStreamMu.Unlock()
	if ctx != nil && r.demoEdgePump != nil {
		pump := r.demoEdgePump
		stopWake := context.AfterFunc(ctx, func() {
			r.demoEdgeStreamMu.Lock()
			pump.cond.Broadcast()
			r.demoEdgeStreamMu.Unlock()
		})
		defer stopWake()
	}
	for r.demoEdgeProducersInFlight > 0 ||
		(!r.demoEdgeStreamClosed && r.demoEdgePump != nil && r.demoEdgePump.started && (len(r.demoEdgePump.queue) > 0 || r.demoEdgePump.inCallback)) {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if r.demoEdgePump == nil {
			break
		}
		r.demoEdgePump.cond.Wait()
	}
	return nil
}

func (r *Runtime) ensureDemoEdgePumpLocked() {
	if r.demoEdgePump == nil {
		r.demoEdgePump = &demoEdgeStreamPump{
			cond: sync.NewCond(&r.demoEdgeStreamMu),
			done: make(chan struct{}),
		}
	}
	if !r.demoEdgePump.started {
		r.demoEdgePump.started = true
		go r.runDemoEdgeStreamPump(r.demoEdgePump)
	}
}

func (r *Runtime) runDemoEdgeStreamPump(pump *demoEdgeStreamPump) {
	defer close(pump.done)
	for {
		r.demoEdgeStreamMu.Lock()
		for !r.demoEdgeStreamClosed && len(pump.queue) == 0 {
			pump.cond.Wait()
		}
		if r.demoEdgeStreamClosed {
			pump.queue = nil
			pump.cond.Broadcast()
			r.demoEdgeStreamMu.Unlock()
			return
		}
		item := pump.queue[0]
		pump.queue[0] = queuedDemoEdgeEvent{}
		pump.queue = pump.queue[1:]
		if len(pump.queue) == 0 {
			pump.queue = nil
		}

		valid := !r.demoEdgeStreamClosed &&
			!item.handle.superseded &&
			r.demoEdgeFenceGen.Load() == item.fenceGen
		if valid && item.event.Phase == state.EdgeStreamPhaseDelta {
			valid = !item.handle.userCanceled
		}
		if !valid {
			if len(pump.queue) == 0 {
				pump.cond.Broadcast()
			}
			r.demoEdgeStreamMu.Unlock()
			continue
		}
		pump.inCallback = true
		r.demoEdgeStreamMu.Unlock()

		// Deliver via HostBridge.OnEvent with zero demo locks held.
		r.emitEdgeStreamEvent(item.event)

		r.demoEdgeStreamMu.Lock()
		pump.inCallback = false
		pump.cond.Broadcast()
		r.demoEdgeStreamMu.Unlock()
	}
}

func (r *Runtime) runDemoEdgeStream(
	handle *demoEdgeStreamHandle,
	ctx context.Context,
	question string,
	sourceHint string,
) {
	start := time.Now()
	defer func() {
		r.demoEdgeStreamMu.Lock()
		handle.terminated = true
		if r.demoEdgeStream == handle {
			r.demoEdgeStream = nil
		}
		if r.demoEdgeProducersInFlight > 0 {
			r.demoEdgeProducersInFlight--
		}
		if r.demoEdgePump != nil {
			r.demoEdgePump.cond.Broadcast()
		}
		r.demoEdgeStreamMu.Unlock()
	}()

	citationType := sourceHint
	if citationType == "" {
		citationType = "memory"
	}
	citations := []edgemodel.GroundingItem{
		{
			SourceType: citationType,
			SourceID:   "demo_local_1",
			Title:      "Offline Cached Workspace Checklist",
			Snippet:    "Verified local cache notes remain available while Desktop is offline.",
			Score:      0.92,
		},
	}
	chunks := []string{
		"Offline local summary for \"",
		question,
		"\": [1] Verified cached workspace notes are ready on device ",
		"and a handoff note can sync when Desktop reconnects.",
	}

	accumulated := 0
	for _, chunk := range chunks {
		select {
		case <-ctx.Done():
			r.emitDemoTerminalCancel(handle, accumulated, start)
			return
		case <-time.After(demoEdgeStreamChunkDelay):
		}
		accumulated += utf8.RuneCountInString(chunk)
		if !r.emitDemoEdgeEvent(handle, state.EdgeStreamEvent{
			StreamID:         handle.id,
			Phase:            state.EdgeStreamPhaseDelta,
			Delta:            chunk,
			AccumulatedChars: accumulated,
			Done:             false,
			EngineKind:       edgemodel.BackendBuiltin,
			Provider:         string(edgemodel.BackendBuiltin),
			ModelID:          "builtin",
			FallbackUsed:     true,
		}) {
			return
		}
	}

	r.emitDemoEdgeEvent(handle, state.EdgeStreamEvent{
		StreamID:         handle.id,
		Phase:            state.EdgeStreamPhaseCompleted,
		AccumulatedChars: accumulated,
		Done:             true,
		EngineKind:       edgemodel.BackendBuiltin,
		Provider:         string(edgemodel.BackendBuiltin),
		ModelID:          "builtin",
		FallbackUsed:     true,
		Grounded:         true,
		Citations:        citations,
		HandoffMarkdown:  "### Offline Emergency Handoff\n- Question: " + question,
		LatencyMs:        time.Since(start).Milliseconds(),
	})
}

func (r *Runtime) emitDemoTerminalCancel(handle *demoEdgeStreamHandle, accumulated int, start time.Time) {
	r.demoEdgeStreamMu.Lock()
	superseded := handle.superseded
	userCanceled := handle.userCanceled
	r.demoEdgeStreamMu.Unlock()
	if superseded || !userCanceled {
		return
	}
	r.emitDemoEdgeEvent(handle, state.EdgeStreamEvent{
		StreamID:         handle.id,
		Phase:            state.EdgeStreamPhaseCanceled,
		AccumulatedChars: accumulated,
		Done:             true,
		EngineKind:       edgemodel.BackendBuiltin,
		Provider:         string(edgemodel.BackendBuiltin),
		ModelID:          "builtin",
		FallbackUsed:     true,
		LatencyMs:        time.Since(start).Milliseconds(),
	})
}

func (r *Runtime) emitDemoEdgeEvent(handle *demoEdgeStreamHandle, ev state.EdgeStreamEvent) bool {
	r.demoEdgeStreamMu.Lock()
	if r.demoEdgeStreamClosed || handle.superseded || handle.terminated || r.demoEdgeFenceGen.Load() != handle.fence {
		r.demoEdgeStreamMu.Unlock()
		return false
	}
	if ev.Phase == state.EdgeStreamPhaseDelta {
		if r.demoEdgeStream != handle || handle.userCanceled {
			r.demoEdgeStreamMu.Unlock()
			return false
		}
	} else {
		if handle.userCanceled && ev.Phase != state.EdgeStreamPhaseCanceled {
			ev.Phase = state.EdgeStreamPhaseCanceled
			ev.Citations = nil
			ev.HandoffMarkdown = ""
		}
		handle.terminated = true
		if r.demoEdgeStream == handle {
			r.demoEdgeStream = nil
		}
	}
	handle.seq++
	ev.Seq = handle.seq
	r.ensureDemoEdgePumpLocked()
	if len(r.demoEdgePump.queue) >= maxDemoEdgePumpQueueEvents {
		dropIdx := -1
		for i, q := range r.demoEdgePump.queue {
			if q.event.Phase == state.EdgeStreamPhaseDelta {
				dropIdx = i
				break
			}
		}
		if dropIdx >= 0 {
			copy(r.demoEdgePump.queue[dropIdx:], r.demoEdgePump.queue[dropIdx+1:])
			r.demoEdgePump.queue[len(r.demoEdgePump.queue)-1] = queuedDemoEdgeEvent{}
			r.demoEdgePump.queue = r.demoEdgePump.queue[:len(r.demoEdgePump.queue)-1]
		} else if ev.Phase == state.EdgeStreamPhaseDelta {
			r.demoEdgeStreamMu.Unlock()
			return true
		} else if len(r.demoEdgePump.queue) > 0 {
			copy(r.demoEdgePump.queue[0:], r.demoEdgePump.queue[1:])
			r.demoEdgePump.queue[len(r.demoEdgePump.queue)-1] = queuedDemoEdgeEvent{}
			r.demoEdgePump.queue = r.demoEdgePump.queue[:len(r.demoEdgePump.queue)-1]
		}
	}
	r.demoEdgePump.queue = append(r.demoEdgePump.queue, queuedDemoEdgeEvent{
		handle:   handle,
		fenceGen: handle.fence,
		event:    ev,
	})
	r.demoEdgePump.cond.Signal()
	r.demoEdgeStreamMu.Unlock()
	return true
}
