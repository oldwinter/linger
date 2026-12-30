package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const (
	maxEdgeStreamQuestionBytes = 8192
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
		data, code, err := r.handleEdgeCancelOfflineEmergencyStream(payload)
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

	if r.hasDemo() {
		return r.startDemoEdgeStream(question, sourceHint)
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

	if r.hasDemo() {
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

func (r *Runtime) startDemoEdgeStream(question, sourceHint string) (EdgeStreamStartDTO, string, error) {
	if !r.beginOp() {
		return EdgeStreamStartDTO{}, "STOPPED", errors.New("corebridge: runtime is stopped")
	}

	// Lock ordering: demoEdgeEmitMu -> r.mu / demoEdgeStreamMu.
	r.demoEdgeFenceGen.Add(1)
	r.demoEdgeEmitMu.Lock()
	if !r.hasDemo() {
		r.demoEdgeEmitMu.Unlock()
		r.inflight.Done()
		return EdgeStreamStartDTO{}, "WORKSPACE_CHANGED", context.Canceled
	}
	r.demoEdgeStreamMu.Lock()
	var prevCancel context.CancelFunc
	if prev := r.demoEdgeStream; prev != nil {
		prev.superseded = true
		prevCancel = prev.cancel
	}
	streamCtx, cancel := context.WithCancel(r.baseCtx)
	r.nextDemoEdgeStreamID++
	handle := &demoEdgeStreamHandle{
		id:     fmt.Sprintf("demo_edge_stream_%d", r.nextDemoEdgeStreamID),
		fence:  r.demoEdgeFenceGen.Add(1),
		cancel: cancel,
	}
	r.demoEdgeStream = handle
	r.demoEdgeStreamMu.Unlock()
	r.demoEdgeEmitMu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}

	go func() {
		defer r.inflight.Done()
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
	if supersede {
		r.demoEdgeFenceGen.Add(1)
	}
	r.demoEdgeEmitMu.Lock()
	r.demoEdgeStreamMu.Lock()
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
	r.demoEdgeStreamMu.Unlock()
	r.demoEdgeEmitMu.Unlock()
	if cancelFn != nil {
		cancelFn()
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
	r.demoEdgeEmitMu.Lock()
	defer r.demoEdgeEmitMu.Unlock()

	r.demoEdgeStreamMu.Lock()
	if handle.superseded || handle.terminated || r.demoEdgeFenceGen.Load() != handle.fence {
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
	r.demoEdgeStreamMu.Unlock()

	r.emitEdgeStreamEvent(ev)
	return true
}
