package corebridge

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type edgeStreamCaptureHost struct {
	*fakeHostBridge
	evMu   sync.Mutex
	events []EdgeStreamEventDTO
	ch     chan EdgeStreamEventDTO
}

func newEdgeStreamCaptureHost() *edgeStreamCaptureHost {
	return &edgeStreamCaptureHost{
		fakeHostBridge: newFakeHostBridge(),
		ch:             make(chan EdgeStreamEventDTO, 64),
	}
}

func (h *edgeStreamCaptureHost) OnEvent(raw []byte) {
	h.fakeHostBridge.OnEvent(raw)
	var env struct {
		Type string          `json:"type"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil || env.Type != "edge.stream" {
		return
	}
	var dto EdgeStreamEventDTO
	if err := json.Unmarshal(env.Data, &dto); err != nil {
		return
	}
	h.evMu.Lock()
	h.events = append(h.events, dto)
	h.evMu.Unlock()
	select {
	case h.ch <- dto:
	default:
	}
}

func (h *edgeStreamCaptureHost) snapshot() []EdgeStreamEventDTO {
	h.evMu.Lock()
	defer h.evMu.Unlock()
	return append([]EdgeStreamEventDTO(nil), h.events...)
}

func (h *edgeStreamCaptureHost) reset() {
	h.evMu.Lock()
	h.events = nil
	h.evMu.Unlock()
	for {
		select {
		case <-h.ch:
		default:
			return
		}
	}
}

func TestCoreBridgeEdgeStreamLoopbackCancelSupersessionAndScopeGuard(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fakeHub, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	fakeHub.SeedAllFixtures()
	defer fakeHub.Close()

	var (
		reqMu  sync.Mutex
		reqNum int
	)
	stallEntered := make(chan struct{}, 2)

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":          "ok",
			"backend":         "llama_cpp",
			"thermal_state":   "nominal",
			"battery_safe":    true,
			"memory_limit_mb": 4096,
			"loaded_models":   []string{string(edgemodel.ModelEdgeChat15B)},
		})
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{
				{
					"id":           string(edgemodel.ModelEdgeChat15B),
					"quantization": "Q4_K_M",
					"memory_mb":    512,
					"status":       "loaded",
				},
			},
		})
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		reqMu.Lock()
		reqNum++
		cur := reqNum
		reqMu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		switch cur {
		case 1:
			for _, tok := range []string{"Edge ", "SSE ", "ok [1]."} {
				chunk, _ := json.Marshal(map[string]any{
					"model":   "qwen2.5-1.5b-instruct",
					"choices": []map[string]any{{"delta": map[string]any{"content": tok}}},
				})
				fmt.Fprintf(w, "data: %s\n\n", chunk)
				flusher.Flush()
			}
			fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
		default:
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": "Hold..."}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
			select {
			case stallEntered <- struct{}{}:
			default:
			}
			<-r.Context().Done()
		}
	})
	bridgeSrv := httptest.NewServer(mux)
	defer bridgeSrv.Close()

	host := newEdgeStreamCaptureHost()
	cfgJSON, _ := json.Marshal(StartConfig{
		V:       SchemaVersion,
		DataDir: t.TempDir(),
	})
	rt, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer rt.Stop()

	if err := rt.Store().ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if err := rt.Store().Cache().UpsertMemoryEntries(ctx, "ten_1", []api.PersonalMemoryEntryC2{
		{ID: "mem_1", Kind: "daily", Title: "Offline Runbook", Summary: "Always check local queue before reconnect.", UpdatedAt: time.Now().UTC()},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
	if err := rt.Store().SetEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           string(edgemodel.BackendLlamaCpp),
		BridgeURL:         bridgeSrv.URL,
		MaxMemoryMB:       4096,
		MinBatteryPercent: 10,
		ThermalGuard:      "off",
	}); err != nil {
		t.Fatalf("SetEdgeAIPreferences: %v", err)
	}
	if st := rt.Store().ProbeEdgeBridge(ctx); !st.BridgeReachable {
		t.Fatalf("expected bridge reachable: %+v", st)
	}

	snap := rt.Store().Snapshot()

	// 1. Stale workspace stamp must fail closed with WORKSPACE_CHANGED.
	staleReq, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "edge.streamOfflineEmergency",
		"workspace_scope":      "wrong_scope",
		"workspace_generation": snap.WorkspaceGeneration + 99,
		"payload":              map[string]any{"question": "Check runbook?"},
	})
	staleRaw, _ := rt.Dispatch(staleReq)
	var staleResp ActionResponse
	if err := json.Unmarshal(staleRaw, &staleResp); err != nil {
		t.Fatalf("unmarshal staleResp: %v", err)
	}
	if staleResp.OK || staleResp.Code != "WORKSPACE_CHANGED" {
		t.Fatalf("expected WORKSPACE_CHANGED on stale stamp, got %+v", staleResp)
	}

	// 2. Valid workspace stamp streams incremental loopback deltas through CoreBridge.
	startReq, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "edge.streamOfflineEmergency",
		"workspace_scope":      snap.WorkspaceScope,
		"workspace_generation": snap.WorkspaceGeneration,
		"payload":              map[string]any{"question": "Check runbook?", "source_hint": "memory"},
	})
	startRaw, err := rt.Dispatch(startReq)
	if err != nil {
		t.Fatalf("Dispatch start: %v", err)
	}
	var startResp struct {
		OK   bool               `json:"ok"`
		Data EdgeStreamStartDTO `json:"data"`
	}
	if err := json.Unmarshal(startRaw, &startResp); err != nil || !startResp.OK || !startResp.Data.Accepted {
		t.Fatalf("unexpected start response: %s", string(startRaw))
	}

	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := rt.Store().WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams: %v", err)
	}

	evs := host.snapshot()
	if len(evs) < 4 {
		t.Fatalf("expected >=4 edge.stream events, got %d: %+v", len(evs), evs)
	}
	var assembled strings.Builder
	for _, ev := range evs {
		if ev.Phase == state.EdgeStreamPhaseDelta {
			assembled.WriteString(ev.Delta)
		}
	}
	if assembled.String() != "Edge SSE ok [1]." {
		t.Fatalf("unexpected assembled delta text: %q", assembled.String())
	}
	if last := evs[len(evs)-1]; last.Phase != state.EdgeStreamPhaseCompleted || last.FallbackUsed || last.EngineKind != edgemodel.BackendLlamaCpp {
		t.Fatalf("unexpected terminal event: %+v", last)
	}
	if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected 0 reserved bytes after stream, got %d", got)
	}

	// 3. Mid-stream cancel via edge.cancelOfflineEmergencyStream releases lease cleanly.
	host.reset()
	startRaw2, err := rt.Dispatch(startReq)
	if err != nil {
		t.Fatalf("Dispatch start2: %v", err)
	}
	var startResp2 struct {
		OK   bool               `json:"ok"`
		Data EdgeStreamStartDTO `json:"data"`
	}
	_ = json.Unmarshal(startRaw2, &startResp2)

	select {
	case <-stallEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream2 first chunk")
	}

	cancelReq, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "edge.cancelOfflineEmergencyStream",
		"workspace_scope":      snap.WorkspaceScope,
		"workspace_generation": snap.WorkspaceGeneration,
		"payload":              map[string]any{"stream_id": startResp2.Data.StreamID},
	})
	cancelRaw, err := rt.Dispatch(cancelReq)
	if err != nil {
		t.Fatalf("Dispatch cancel: %v", err)
	}
	var cancelResp struct {
		OK   bool                `json:"ok"`
		Data EdgeStreamCancelDTO `json:"data"`
	}
	if err := json.Unmarshal(cancelRaw, &cancelResp); err != nil || !cancelResp.OK || !cancelResp.Data.Canceled {
		t.Fatalf("unexpected cancel response: %s", string(cancelRaw))
	}
	if err := rt.Store().WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams after cancel: %v", err)
	}
	if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected 0 reserved bytes after cancel, got %d", got)
	}
	evs2 := host.snapshot()
	if len(evs2) == 0 || evs2[len(evs2)-1].Phase != state.EdgeStreamPhaseCanceled {
		t.Fatalf("expected canceled terminal event, got %+v", evs2)
	}

	// 4. Supersession via CoreBridge: Stream B supersedes stalled Stream A and drops stale A events.
	host.reset()
	startRawA, err := rt.Dispatch(startReq)
	if err != nil {
		t.Fatalf("Dispatch startA: %v", err)
	}
	var startRespA struct {
		OK   bool               `json:"ok"`
		Data EdgeStreamStartDTO `json:"data"`
	}
	_ = json.Unmarshal(startRawA, &startRespA)
	select {
	case <-stallEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stalled stream A")
	}

	// Switch to built-in fallback so Stream B finishes deterministically while superseding Stream A.
	if err := rt.Store().SetEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled: true,
		Backend: string(edgemodel.BackendBuiltin),
	}); err != nil {
		t.Fatalf("SetEdgeAIPreferences builtin: %v", err)
	}
	startRawB, err := rt.Dispatch(startReq)
	if err != nil {
		t.Fatalf("Dispatch startB: %v", err)
	}
	var startRespB struct {
		OK   bool               `json:"ok"`
		Data EdgeStreamStartDTO `json:"data"`
	}
	_ = json.Unmarshal(startRawB, &startRespB)
	if !startRespB.OK || startRespB.Data.StreamID == "" || startRespB.Data.StreamID == startRespA.Data.StreamID {
		t.Fatalf("expected distinct stream B ID, A=%+v B=%+v", startRespA.Data, startRespB.Data)
	}
	if err := rt.Store().WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams after supersession: %v", err)
	}
	if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected 0 reserved bytes after supersession, got %d", got)
	}
	evsAB := host.snapshot()
	sawB := false
	for _, ev := range evsAB {
		if ev.StreamID == startRespB.Data.StreamID {
			sawB = true
		}
		if sawB && ev.StreamID == startRespA.Data.StreamID {
			t.Fatalf("stale stream A event leaked after stream B started: %+v", ev)
		}
		if ev.StreamID == startRespA.Data.StreamID && ev.Done {
			t.Fatalf("superseded stream A must never emit terminal event: %+v", ev)
		}
	}
	if !sawB {
		t.Fatalf("expected builtin stream B events, got %+v", evsAB)
	}
	if last := evsAB[len(evsAB)-1]; last.StreamID != startRespB.Data.StreamID || last.Phase != state.EdgeStreamPhaseCompleted || !last.FallbackUsed || last.EngineKind != edgemodel.BackendBuiltin {
		t.Fatalf("expected builtin fallback completed event for B, got %+v", last)
	}

	// 5. Workspace switch (Disconnect) cancels an active loopback stream cleanly.
	if err := rt.Store().SetEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           string(edgemodel.BackendLlamaCpp),
		BridgeURL:         bridgeSrv.URL,
		MaxMemoryMB:       4096,
		MinBatteryPercent: 10,
		ThermalGuard:      "off",
	}); err != nil {
		t.Fatalf("re-enable bridge prefs: %v", err)
	}
	if st := rt.Store().ProbeEdgeBridge(ctx); !st.BridgeReachable {
		t.Fatalf("expected bridge reachable before disconnect test: %+v", st)
	}
	snap = rt.Store().Snapshot()
	startReqActive, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "edge.streamOfflineEmergency",
		"workspace_scope":      snap.WorkspaceScope,
		"workspace_generation": snap.WorkspaceGeneration,
		"payload":              map[string]any{"question": "Cancel on disconnect?"},
	})
	if _, err := rt.Dispatch(startReqActive); err != nil {
		t.Fatalf("Dispatch start before disconnect: %v", err)
	}
	select {
	case <-stallEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for disconnect-test stream")
	}
	rt.Store().Disconnect()
	if err := rt.Store().WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams after disconnect: %v", err)
	}
	if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected 0 reserved bytes after workspace disconnect, got %d", got)
	}

	// 6. Invalid payloads (empty question, NUL byte, unknown source_hint) fail closed.
	for _, tc := range []struct {
		name    string
		payload map[string]any
	}{
		{name: "empty_question", payload: map[string]any{"question": "   "}},
		{name: "nul_question", payload: map[string]any{"question": "bad\x00prompt"}},
		{name: "bad_source_hint", payload: map[string]any{"question": "ok?", "source_hint": "unknown_table"}},
	} {
		badReq, _ := json.Marshal(map[string]any{
			"v":       SchemaVersion,
			"type":    "edge.streamOfflineEmergency",
			"payload": tc.payload,
		})
		badRaw, _ := rt.Dispatch(badReq)
		var badResp ActionResponse
		if err := json.Unmarshal(badRaw, &badResp); err != nil {
			t.Fatalf("%s: unmarshal: %v", tc.name, err)
		}
		if badResp.OK || badResp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("%s: expected INVALID_PAYLOAD, got %+v", tc.name, badResp)
		}
	}
}

func TestCoreBridgeEdgeCancelRejectsEmptyStreamID(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fakeHub, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	fakeHub.SeedAllFixtures()
	defer fakeHub.Close()

	stallEntered := make(chan struct{}, 2)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":          "ok",
			"backend":         "llama_cpp",
			"thermal_state":   "nominal",
			"battery_safe":    true,
			"memory_limit_mb": 4096,
			"loaded_models":   []string{string(edgemodel.ModelEdgeChat15B)},
		})
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{
				{
					"id":           string(edgemodel.ModelEdgeChat15B),
					"quantization": "Q4_K_M",
					"memory_mb":    512,
					"status":       "loaded",
				},
			},
		})
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		chunk, _ := json.Marshal(map[string]any{
			"model":   "qwen2.5-1.5b-instruct",
			"choices": []map[string]any{{"delta": map[string]any{"content": "Still alive"}}},
		})
		fmt.Fprintf(w, "data: %s\n\n", chunk)
		flusher.Flush()
		select {
		case stallEntered <- struct{}{}:
		default:
		}
		<-r.Context().Done()
	})
	bridgeSrv := httptest.NewServer(mux)
	defer bridgeSrv.Close()

	host := newEdgeStreamCaptureHost()
	cfgJSON, _ := json.Marshal(StartConfig{V: SchemaVersion, DataDir: t.TempDir()})
	rt, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer rt.Stop()

	if err := rt.Store().ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if err := rt.Store().Cache().UpsertMemoryEntries(ctx, "ten_1", []api.PersonalMemoryEntryC2{
		{ID: "mem_1", Kind: "daily", Title: "Checklist", Summary: "Keep stream alive.", UpdatedAt: time.Now().UTC()},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
	if err := rt.Store().SetEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           string(edgemodel.BackendLlamaCpp),
		BridgeURL:         bridgeSrv.URL,
		MaxMemoryMB:       4096,
		MinBatteryPercent: 10,
		ThermalGuard:      "off",
	}); err != nil {
		t.Fatalf("SetEdgeAIPreferences: %v", err)
	}
	if st := rt.Store().ProbeEdgeBridge(ctx); !st.BridgeReachable {
		t.Fatalf("expected bridge reachable: %+v", st)
	}

	snap := rt.Store().Snapshot()
	startReq, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "edge.streamOfflineEmergency",
		"workspace_scope":      snap.WorkspaceScope,
		"workspace_generation": snap.WorkspaceGeneration,
		"payload":              map[string]any{"question": "Stay active?"},
	})
	startRaw, err := rt.Dispatch(startReq)
	if err != nil {
		t.Fatalf("Dispatch start: %v", err)
	}
	var startResp struct {
		OK   bool               `json:"ok"`
		Data EdgeStreamStartDTO `json:"data"`
	}
	if err := json.Unmarshal(startRaw, &startResp); err != nil || !startResp.OK {
		t.Fatalf("unexpected start response: %s", string(startRaw))
	}

	select {
	case <-stallEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream start")
	}

	for _, tc := range []struct {
		name    string
		payload map[string]any
	}{
		{name: "missing_stream_id", payload: map[string]any{}},
		{name: "empty_stream_id", payload: map[string]any{"stream_id": ""}},
		{name: "blank_stream_id", payload: map[string]any{"stream_id": "   "}},
	} {
		reqBytes, _ := json.Marshal(map[string]any{
			"v":                    SchemaVersion,
			"type":                 "edge.cancelOfflineEmergencyStream",
			"workspace_scope":      snap.WorkspaceScope,
			"workspace_generation": snap.WorkspaceGeneration,
			"payload":              tc.payload,
		})
		raw, _ := rt.Dispatch(reqBytes)
		var resp ActionResponse
		if err := json.Unmarshal(raw, &resp); err != nil {
			t.Fatalf("%s: unmarshal: %v", tc.name, err)
		}
		if resp.OK || resp.Code != "INVALID_INPUT" {
			t.Fatalf("%s: expected INVALID_INPUT, got %+v", tc.name, resp)
		}
	}

	// Active stream MUST still be running (lease reserved, no canceled event emitted).
	if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got <= 0 {
		t.Fatalf("blank cancel unexpectedly terminated active stream; ReservedMemoryBytes=%d", got)
	}
	for _, ev := range host.snapshot() {
		if ev.Done {
			t.Fatalf("blank cancel unexpectedly produced terminal event: %+v", ev)
		}
	}

	// Explicit cancel with the exact stream_id succeeds and frees lease.
	cancelReq, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "edge.cancelOfflineEmergencyStream",
		"workspace_scope":      snap.WorkspaceScope,
		"workspace_generation": snap.WorkspaceGeneration,
		"payload":              map[string]any{"stream_id": startResp.Data.StreamID},
	})
	cancelRaw, err := rt.Dispatch(cancelReq)
	if err != nil {
		t.Fatalf("explicit cancel: %v", err)
	}
	var cancelResp struct {
		OK   bool                `json:"ok"`
		Data EdgeStreamCancelDTO `json:"data"`
	}
	if err := json.Unmarshal(cancelRaw, &cancelResp); err != nil || !cancelResp.OK || !cancelResp.Data.Canceled {
		t.Fatalf("expected explicit cancel to succeed: %s", string(cancelRaw))
	}
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := rt.Store().WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams: %v", err)
	}
	if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected 0 reserved bytes after explicit cancel, got %d", got)
	}
}

type blockingEdgeStreamHost struct {
	*fakeHostBridge
	mu           sync.Mutex
	onEdgeEvent  func(EdgeStreamEventDTO)
	edgeEvents   []EdgeStreamEventDTO
	firstDeltaCh chan EdgeStreamEventDTO
}

func newBlockingEdgeStreamHost(onEv func(EdgeStreamEventDTO)) *blockingEdgeStreamHost {
	return &blockingEdgeStreamHost{
		fakeHostBridge: newFakeHostBridge(),
		onEdgeEvent:    onEv,
		firstDeltaCh:   make(chan EdgeStreamEventDTO, 8),
	}
}

func (h *blockingEdgeStreamHost) OnEvent(raw []byte) {
	h.fakeHostBridge.OnEvent(raw)
	var env struct {
		Type string          `json:"type"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil || env.Type != "edge.stream" {
		return
	}
	var dto EdgeStreamEventDTO
	if err := json.Unmarshal(env.Data, &dto); err != nil {
		return
	}
	if h.onEdgeEvent != nil {
		h.onEdgeEvent(dto)
	}
	h.mu.Lock()
	h.edgeEvents = append(h.edgeEvents, dto)
	h.mu.Unlock()
	select {
	case h.firstDeltaCh <- dto:
	default:
	}
}

func (h *blockingEdgeStreamHost) snapshotEdgeEvents() []EdgeStreamEventDTO {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]EdgeStreamEventDTO(nil), h.edgeEvents...)
}

func TestCoreBridgeDemoEdgeStreamSupersessionSerializesDelivery(t *testing.T) {
	t.Parallel()
	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	var enterOnce sync.Once

	var (
		mu             sync.Mutex
		streamBActive  bool
		streamBID      string
		postBStreamAEv []EdgeStreamEventDTO
	)

	host := newBlockingEdgeStreamHost(func(ev EdgeStreamEventDTO) {
		mu.Lock()
		if streamBActive && ev.StreamID != streamBID {
			postBStreamAEv = append(postBStreamAEv, ev)
		}
		mu.Unlock()
		if ev.Phase == state.EdgeStreamPhaseDelta && ev.Seq == 1 && ev.StreamID == "demo_edge_stream_1" {
			enterOnce.Do(func() { close(enteredA) })
			<-releaseA
		}
	})

	cfgJSON, _ := json.Marshal(StartConfig{V: SchemaVersion, DemoMode: true})
	rt, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start demo: %v", err)
	}
	defer rt.Stop()

	reqA, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Demo A"},
	})
	if _, err := rt.Dispatch(reqA); err != nil {
		t.Fatalf("Dispatch demo A: %v", err)
	}
	select {
	case <-enteredA:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for demo stream A callback barrier")
	}

	reqB, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Demo B"},
	})
	rawB, err := rt.Dispatch(reqB)
	if err != nil {
		t.Fatalf("demo stream B failed: %v", err)
	}
	var respB struct {
		OK   bool               `json:"ok"`
		Data EdgeStreamStartDTO `json:"data"`
	}
	if uErr := json.Unmarshal(rawB, &respB); uErr != nil || !respB.OK {
		t.Fatalf("unexpected B response: %s", string(rawB))
	}
	resB := respB.Data
	mu.Lock()
	streamBID = resB.StreamID
	streamBActive = true
	mu.Unlock()

	close(releaseA)

	waitCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rt.waitDemoEdgeStreams(waitCtx); err != nil {
		t.Fatalf("waitDemoEdgeStreams: %v", err)
	}

	mu.Lock()
	leaked := append([]EdgeStreamEventDTO(nil), postBStreamAEv...)
	mu.Unlock()
	if len(leaked) != 0 {
		t.Fatalf("superseded demo stream A delivered %d event(s) after B activated: %+v", len(leaked), leaked)
	}
	evs := host.snapshotEdgeEvents()
	sawB := false
	sawBDone := false
	for _, ev := range evs {
		if ev.StreamID == resB.StreamID {
			sawB = true
			if ev.Phase == state.EdgeStreamPhaseCompleted && ev.Done {
				sawBDone = true
			}
		}
		if sawB && ev.StreamID == "demo_edge_stream_1" {
			t.Fatalf("demo stream A event arrived after demo stream B event: %+v", ev)
		}
	}
	if !sawBDone {
		t.Fatalf("expected demo stream B to complete cleanly, got %+v", evs)
	}
}

func TestCoreBridgeDemoToRealTransitionCancelsDemoStream(t *testing.T) {
	t.Parallel()
	fakeHub, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	fakeHub.SeedAllFixtures()
	defer fakeHub.Close()

	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	var enterOnce sync.Once

	var (
		mu             sync.Mutex
		transitionDone bool
		postTransition []EdgeStreamEventDTO
	)

	host := newBlockingEdgeStreamHost(func(ev EdgeStreamEventDTO) {
		mu.Lock()
		if transitionDone {
			postTransition = append(postTransition, ev)
		}
		mu.Unlock()
		if ev.Phase == state.EdgeStreamPhaseDelta && ev.Seq == 1 {
			enterOnce.Do(func() { close(enteredA) })
			<-releaseA
		}
	})

	cfgJSON, _ := json.Marshal(StartConfig{
		V:        SchemaVersion,
		DataDir:  t.TempDir(),
		DemoMode: true,
	})
	rt, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start demo: %v", err)
	}
	defer rt.Stop()

	reqDemo, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Demo stream before pairing"},
	})
	if _, err := rt.Dispatch(reqDemo); err != nil {
		t.Fatalf("Dispatch demo start: %v", err)
	}
	select {
	case <-enteredA:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first demo delta")
	}

	// Trigger demo-to-real transition via auth.loginDirect (calls disableDemoIfActive()).
	loginReq, _ := json.Marshal(map[string]any{
		"v":    SchemaVersion,
		"type": "auth.loginDirect",
		"payload": map[string]any{
			"url":              fakeHub.URL,
			"email":            "alex@linger.dev",
			"password":         "linger-pass",
			"allow_plain_http": true,
		},
	})
	raw, dErr := rt.Dispatch(loginReq)
	if dErr != nil {
		t.Fatalf("auth.loginDirect failed: %v (%s)", dErr, string(raw))
	}
	mu.Lock()
	transitionDone = true
	mu.Unlock()

	close(releaseA)

	waitCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rt.waitDemoEdgeStreams(waitCtx); err != nil {
		t.Fatalf("waitDemoEdgeStreams: %v", err)
	}
	time.Sleep(4 * demoEdgeStreamChunkDelay)

	mu.Lock()
	leaked := append([]EdgeStreamEventDTO(nil), postTransition...)
	mu.Unlock()
	if len(leaked) != 0 {
		t.Fatalf("demo edge stream emitted %d event(s) after demo-to-real transition: %+v", len(leaked), leaked)
	}
	if rt.hasDemo() {
		t.Fatal("expected demo mode disabled after auth.loginDirect")
	}
}

func TestCoreBridgeDemoReentrantDisableAndStopDeadlockFree(t *testing.T) {
	t.Parallel()
	var (
		rtMu        sync.Mutex
		rt          *Runtime
		mu          sync.Mutex
		disabled    bool
		disableErr  error
		postDisable []EdgeStreamEventDTO
		once        sync.Once
	)
	disabledCh := make(chan struct{})

	host := newBlockingEdgeStreamHost(func(ev EdgeStreamEventDTO) {
		mu.Lock()
		alreadyDisabled := disabled
		if alreadyDisabled {
			postDisable = append(postDisable, ev)
		}
		mu.Unlock()
		if ev.Phase == state.EdgeStreamPhaseDelta && ev.Seq == 1 {
			once.Do(func() {
				rtMu.Lock()
				curRT := rt
				rtMu.Unlock()
				disableReq, _ := json.Marshal(map[string]any{
					"v":       SchemaVersion,
					"type":    "demo.disable",
					"payload": map[string]any{},
				})
				raw, dErr := curRT.Dispatch(disableReq)
				if dErr == nil {
					var resp ActionResponse
					if uErr := json.Unmarshal(raw, &resp); uErr != nil || !resp.OK {
						dErr = fmt.Errorf("unexpected demo.disable response: %s", string(raw))
					}
				}
				mu.Lock()
				disableErr = dErr
				disabled = true
				mu.Unlock()
				close(disabledCh)
			})
		}
	})

	cfgJSON, _ := json.Marshal(StartConfig{V: SchemaVersion, DemoMode: true})
	started, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start demo: %v", err)
	}
	rtMu.Lock()
	rt = started
	rtMu.Unlock()

	startReq, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Reentrant disable"},
	})
	if _, err := started.Dispatch(startReq); err != nil {
		t.Fatalf("Dispatch demo start: %v", err)
	}
	select {
	case <-disabledCh:
	case <-time.After(3 * time.Second):
		t.Fatal("deadlock or timeout during synchronous demo.disable inside OnEvent")
	}

	waitCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := started.waitDemoEdgeStreams(waitCtx); err != nil {
		t.Fatalf("waitDemoEdgeStreams: %v", err)
	}
	time.Sleep(4 * demoEdgeStreamChunkDelay)

	stopDone := make(chan struct{})
	go func() {
		_ = started.Stop()
		close(stopDone)
	}()
	select {
	case <-stopDone:
	case <-time.After(3 * time.Second):
		t.Fatal("deadlock or timeout in Runtime.Stop() after re-entrant demo.disable")
	}

	mu.Lock()
	gotErr := disableErr
	leaked := append([]EdgeStreamEventDTO(nil), postDisable...)
	mu.Unlock()
	if gotErr != nil {
		t.Fatalf("re-entrant demo.disable failed: %v", gotErr)
	}
	if len(leaked) != 0 {
		t.Fatalf("demo stream emitted %d event(s) after re-entrant demo.disable: %+v", len(leaked), leaked)
	}
	if started.hasDemo() {
		t.Fatal("expected demo mode disabled")
	}
}

func TestCoreBridgeDemoHostDisconnectPreventsQueuedStreamB(t *testing.T) {
	t.Parallel()
	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	var enterOnce sync.Once

	var (
		mu             sync.Mutex
		disconnectDone bool
		postDisconnect []EdgeStreamEventDTO
	)

	host := newBlockingEdgeStreamHost(func(ev EdgeStreamEventDTO) {
		mu.Lock()
		if disconnectDone && strings.HasPrefix(ev.StreamID, "demo_edge_stream_") {
			postDisconnect = append(postDisconnect, ev)
		}
		mu.Unlock()
		if ev.Phase == state.EdgeStreamPhaseDelta && ev.Seq == 1 && ev.StreamID == "demo_edge_stream_1" {
			enterOnce.Do(func() { close(enteredA) })
			<-releaseA
		}
	})

	cfgJSON, _ := json.Marshal(StartConfig{
		V:        SchemaVersion,
		DataDir:  t.TempDir(),
		DemoMode: true,
	})
	rt, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start demo: %v", err)
	}
	defer rt.Stop()

	// Capture demoSessionGen before host.disconnect to test stale queued demo start deterministically.
	rt.mu.RLock()
	staleDemoGen := rt.demoSessionGen
	rt.mu.RUnlock()

	reqA, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Demo A before disconnect"},
	})
	if _, err := rt.Dispatch(reqA); err != nil {
		t.Fatalf("Dispatch demo A: %v", err)
	}
	select {
	case <-enteredA:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for demo stream A callback barrier")
	}

	discReq, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "host.disconnect",
		"payload": map[string]any{},
	})
	reqB, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Demo B racing host.disconnect"},
	})

	var wg sync.WaitGroup
	wg.Add(2)
	var discErr error
	go func() {
		defer wg.Done()
		raw, err := rt.Dispatch(discReq)
		if err != nil {
			discErr = fmt.Errorf("host.disconnect failed: %w (%s)", err, string(raw))
			return
		}
		mu.Lock()
		disconnectDone = true
		mu.Unlock()
	}()
	go func() {
		defer wg.Done()
		_, _ = rt.Dispatch(reqB)
	}()

	wg.Wait()
	if discErr != nil {
		t.Fatal(discErr)
	}
	if rt.hasDemo() {
		t.Fatal("expected host.disconnect to disable demo mode")
	}

	// A queued demo start carrying the pre-disconnect demoSessionGen MUST fail closed with WORKSPACE_CHANGED.
	if _, code, err := rt.startDemoEdgeStream("Queued Demo B", "", staleDemoGen); err == nil || code != "WORKSPACE_CHANGED" {
		t.Fatalf("expected stale startDemoEdgeStream to fail closed with WORKSPACE_CHANGED, got code=%q err=%v", code, err)
	}

	close(releaseA)

	waitCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rt.waitDemoEdgeStreams(waitCtx); err != nil {
		t.Fatalf("waitDemoEdgeStreams: %v", err)
	}
	if err := rt.Store().WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams: %v", err)
	}
	time.Sleep(6 * demoEdgeStreamChunkDelay)

	mu.Lock()
	leaked := append([]EdgeStreamEventDTO(nil), postDisconnect...)
	mu.Unlock()
	if len(leaked) != 0 {
		t.Fatalf("demo edge stream emitted %d event(s) after host.disconnect returned: %+v", len(leaked), leaked)
	}
}

func TestCoreBridgeDemoEdgeStreamAndCancel(t *testing.T) {
	t.Parallel()
	host := newEdgeStreamCaptureHost()
	cfgJSON, _ := json.Marshal(StartConfig{
		V:        SchemaVersion,
		DemoMode: true,
	})
	rt, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start demo: %v", err)
	}
	defer rt.Stop()

	startReq, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Demo offline question"},
	})
	raw, err := rt.Dispatch(startReq)
	if err != nil {
		t.Fatalf("Dispatch demo start: %v", err)
	}
	var startResp struct {
		OK   bool               `json:"ok"`
		Data EdgeStreamStartDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &startResp); err != nil || !startResp.OK || !startResp.Data.Demo || !startResp.Data.Accepted {
		t.Fatalf("unexpected demo start response: %s", string(raw))
	}

	deadline := time.After(3 * time.Second)
	for {
		select {
		case ev := <-host.ch:
			if ev.Done {
				if ev.Phase != state.EdgeStreamPhaseCompleted || !ev.FallbackUsed {
					t.Fatalf("unexpected demo terminal event: %+v", ev)
				}
				return
			}
		case <-deadline:
			t.Fatalf("timed out waiting for demo stream completion; got=%+v", host.snapshot())
		}
	}
}

func TestCoreBridgeDemoAsyncStopFromOnEventDrainsCleanly(t *testing.T) {
	t.Parallel()
	var (
		rtMu           sync.Mutex
		rt             *Runtime
		evMu           sync.Mutex
		stopped        bool
		callbackExited bool
		postStop       []EdgeStreamEventDTO
		stopOnce       sync.Once
		stopDone       = make(chan error, 1)
		stopStarted    = make(chan struct{})
		earlyReturnErr = make(chan string, 1)
	)

	host := newBlockingEdgeStreamHost(func(ev EdgeStreamEventDTO) {
		evMu.Lock()
		if stopped {
			postStop = append(postStop, ev)
		}
		evMu.Unlock()
		stopOnce.Do(func() {
			rtMu.Lock()
			curRT := rt
			rtMu.Unlock()
			go func() {
				stopDone <- curRT.Stop()
			}()
			close(stopStarted)
			// Stop() must block until this OnEvent callback returns.
			select {
			case err := <-stopDone:
				earlyReturnErr <- fmt.Sprintf("Stop() returned before OnEvent exited (err=%v)", err)
			case <-time.After(80 * time.Millisecond):
			}
			evMu.Lock()
			callbackExited = true
			evMu.Unlock()
		})
	})

	cfgJSON, _ := json.Marshal(StartConfig{V: SchemaVersion, DemoMode: true})
	started, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start demo: %v", err)
	}
	rtMu.Lock()
	rt = started
	rtMu.Unlock()
	defer func() { _ = started.Stop() }()

	startReq, _ := json.Marshal(map[string]any{
		"v":       SchemaVersion,
		"type":    "edge.streamOfflineEmergency",
		"payload": map[string]any{"question": "Async stop from demo OnEvent"},
	})
	if _, err := started.Dispatch(startReq); err != nil {
		t.Fatalf("Dispatch demo start: %v", err)
	}

	select {
	case <-stopStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first demo edge.stream OnEvent")
	}

	select {
	case msg := <-earlyReturnErr:
		t.Fatal(msg)
	case sErr := <-stopDone:
		if sErr != nil {
			t.Fatalf("async Stop() returned error: %v", sErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("async Stop() from demo OnEvent timed out")
	}

	evMu.Lock()
	exitedBeforeStop := callbackExited
	stopped = true
	evMu.Unlock()
	if !exitedBeforeStop {
		t.Fatal("Stop() returned before HostBridge.OnEvent completed")
	}

	time.Sleep(6 * demoEdgeStreamChunkDelay)

	evMu.Lock()
	leaked := append([]EdgeStreamEventDTO(nil), postStop...)
	evMu.Unlock()
	if len(leaked) != 0 {
		t.Fatalf("expected 0 demo edge.stream events after Stop(), got %d: %+v", len(leaked), leaked)
	}
	if err := started.Stop(); err != nil {
		t.Fatalf("second idempotent Stop() failed: %v", err)
	}
}

func TestCoreBridgeRealStateAsyncStopFromOnEventDrainsCleanly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fakeHub, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	fakeHub.SeedAllFixtures()
	defer fakeHub.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":          "ok",
			"backend":         "llama_cpp",
			"thermal_state":   "nominal",
			"battery_safe":    true,
			"memory_limit_mb": 4096,
			"loaded_models":   []string{string(edgemodel.ModelEdgeChat15B)},
		})
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{
				{
					"id":           string(edgemodel.ModelEdgeChat15B),
					"quantization": "Q4_K_M",
					"memory_mb":    512,
					"status":       "loaded",
				},
			},
		})
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		for _, tok := range []string{"REAL_DELTA_1 ", "REAL_DELTA_2_DROPPED"} {
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": tok}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
		}
		<-r.Context().Done()
	})
	bridgeSrv := httptest.NewServer(mux)
	defer bridgeSrv.Close()

	var (
		rtMu           sync.Mutex
		rt             *Runtime
		evMu           sync.Mutex
		stopped        bool
		callbackExited bool
		postStop       []EdgeStreamEventDTO
		stopOnce       sync.Once
		stopDone       = make(chan error, 1)
		stopStarted    = make(chan struct{})
		earlyReturnErr = make(chan string, 1)
	)
	host := newBlockingEdgeStreamHost(func(ev EdgeStreamEventDTO) {
		evMu.Lock()
		if stopped {
			postStop = append(postStop, ev)
		}
		evMu.Unlock()
		if ev.Phase == state.EdgeStreamPhaseDelta {
			stopOnce.Do(func() {
				rtMu.Lock()
				curRT := rt
				rtMu.Unlock()
				go func() {
					stopDone <- curRT.Stop()
				}()
				close(stopStarted)
				select {
				case err := <-stopDone:
					earlyReturnErr <- fmt.Sprintf("Stop() returned before real state OnEvent exited (err=%v)", err)
				case <-time.After(80 * time.Millisecond):
				}
				evMu.Lock()
				callbackExited = true
				evMu.Unlock()
			})
		}
	})

	cfgJSON, _ := json.Marshal(StartConfig{V: SchemaVersion, DataDir: t.TempDir()})
	started, err := Start(cfgJSON, host)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	rtMu.Lock()
	rt = started
	rtMu.Unlock()
	defer func() { _ = started.Stop() }()

	if err := started.Store().ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if err := started.Store().Cache().UpsertMemoryEntries(ctx, "ten_1", []api.PersonalMemoryEntryC2{
		{ID: "mem_stop", Kind: "daily", Title: "Stop Test", Summary: "Ensure clean lease release.", UpdatedAt: time.Now().UTC()},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
	if err := started.Store().SetEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           string(edgemodel.BackendLlamaCpp),
		BridgeURL:         bridgeSrv.URL,
		MaxMemoryMB:       4096,
		MinBatteryPercent: 10,
		ThermalGuard:      "off",
	}); err != nil {
		t.Fatalf("SetEdgeAIPreferences: %v", err)
	}
	if st := started.Store().ProbeEdgeBridge(ctx); !st.BridgeReachable {
		t.Fatalf("expected bridge reachable: %+v", st)
	}

	snap := started.Store().Snapshot()
	startReq, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "edge.streamOfflineEmergency",
		"workspace_scope":      snap.WorkspaceScope,
		"workspace_generation": snap.WorkspaceGeneration,
		"payload":              map[string]any{"question": "Async stop from real state OnEvent"},
	})
	if _, err := started.Dispatch(startReq); err != nil {
		t.Fatalf("Dispatch start: %v", err)
	}

	select {
	case <-stopStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for real state edge.stream OnEvent")
	}

	select {
	case msg := <-earlyReturnErr:
		t.Fatal(msg)
	case sErr := <-stopDone:
		if sErr != nil {
			t.Fatalf("async Stop() returned error: %v", sErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("async Stop() from real state OnEvent timed out")
	}

	evMu.Lock()
	exitedBeforeStop := callbackExited
	stopped = true
	evMu.Unlock()
	if !exitedBeforeStop {
		t.Fatal("Stop() returned before real state HostBridge.OnEvent completed")
	}

	if got := started.Store().EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes == 0 after Stop(), got %d", got)
	}
	time.Sleep(50 * time.Millisecond)

	evMu.Lock()
	leaked := append([]EdgeStreamEventDTO(nil), postStop...)
	evMu.Unlock()
	if len(leaked) != 0 {
		t.Fatalf("expected 0 real state edge.stream events after Stop(), got %d: %+v", len(leaked), leaked)
	}
	if err := started.Stop(); err != nil {
		t.Fatalf("second idempotent Stop() failed: %v", err)
	}
}

type blockingSnapshotHost struct {
	*fakeHostBridge
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (h *blockingSnapshotHost) OnEvent(raw []byte) {
	h.fakeHostBridge.OnEvent(raw)
	var env struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &env); err == nil && env.Type == "snapshot.changed" {
		h.once.Do(func() {
			close(h.entered)
			<-h.release
		})
	}
}

func TestCoreBridgeConcurrentStopWaitsForInflightOnEventAndCoalescer(t *testing.T) {
	t.Parallel()

	t.Run("waits_for_inflight_edge_stream_OnEvent", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		fakeHub, err := testutil.NewFakeServer(true)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		fakeHub.SeedAllFixtures()
		defer fakeHub.Close()

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/health", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":          "ok",
				"backend":         "llama_cpp",
				"thermal_state":   "nominal",
				"battery_safe":    true,
				"memory_limit_mb": 4096,
				"loaded_models":   []string{string(edgemodel.ModelEdgeChat15B)},
			})
		})
		mux.HandleFunc("/v1/models", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{
						"id":           string(edgemodel.ModelEdgeChat15B),
						"quantization": "Q4_K_M",
						"memory_mb":    512,
						"status":       "loaded",
					},
				},
			})
		})
		mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			ticker := time.NewTicker(5 * time.Millisecond)
			defer ticker.Stop()
			for i := 0; ; i++ {
				chunk, _ := json.Marshal(map[string]any{
					"model":   "qwen2.5-1.5b-instruct",
					"choices": []map[string]any{{"delta": map[string]any{"content": fmt.Sprintf("tok_%d ", i)}}},
				})
				fmt.Fprintf(w, "data: %s\n\n", chunk)
				flusher.Flush()
				select {
				case <-r.Context().Done():
					return
				case <-ticker.C:
				}
			}
		})
		bridgeSrv := httptest.NewServer(mux)
		defer bridgeSrv.Close()

		entered := make(chan struct{})
		release := make(chan struct{})
		var enterOnce sync.Once
		host := newBlockingEdgeStreamHost(func(ev EdgeStreamEventDTO) {
			if ev.Phase == state.EdgeStreamPhaseDelta {
				enterOnce.Do(func() {
					close(entered)
					<-release
				})
			}
		})

		cfgJSON, _ := json.Marshal(StartConfig{V: SchemaVersion, DataDir: t.TempDir()})
		rt, err := Start(cfgJSON, host)
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer func() { _ = rt.Stop() }()

		if err := rt.Store().ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		if err := rt.Store().Cache().UpsertMemoryEntries(ctx, "ten_1", []api.PersonalMemoryEntryC2{
			{ID: "mem_conc", Kind: "daily", Title: "Concurrent Stop", Summary: "Drain cleanly.", UpdatedAt: time.Now().UTC()},
		}); err != nil {
			t.Fatalf("UpsertMemoryEntries: %v", err)
		}
		if err := rt.Store().SetEdgeAIPreferences(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           string(edgemodel.BackendLlamaCpp),
			BridgeURL:         bridgeSrv.URL,
			MaxMemoryMB:       4096,
			MinBatteryPercent: 10,
			ThermalGuard:      "off",
		}); err != nil {
			t.Fatalf("SetEdgeAIPreferences: %v", err)
		}
		if st := rt.Store().ProbeEdgeBridge(ctx); !st.BridgeReachable {
			t.Fatalf("expected bridge reachable: %+v", st)
		}

		snap := rt.Store().Snapshot()
		startReq, _ := json.Marshal(map[string]any{
			"v":                    SchemaVersion,
			"type":                 "edge.streamOfflineEmergency",
			"workspace_scope":      snap.WorkspaceScope,
			"workspace_generation": snap.WorkspaceGeneration,
			"payload":              map[string]any{"question": "Block OnEvent while Stop runs"},
		})
		if _, err := rt.Dispatch(startReq); err != nil {
			t.Fatalf("Dispatch start: %v", err)
		}

		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for edge.stream OnEvent barrier")
		}
		if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got <= 0 {
			t.Fatalf("expected positive ReservedMemoryBytes while streaming, got %d", got)
		}

		stopDone := make(chan error, 1)
		go func() {
			stopDone <- rt.Stop()
		}()

		// Stop() MUST NOT return prematurely while HostBridge.OnEvent is still executing.
		select {
		case sErr := <-stopDone:
			t.Fatalf("Stop() returned prematurely while edge.stream OnEvent was blocked (err=%v)", sErr)
		case <-time.After(80 * time.Millisecond):
		}

		close(release)

		select {
		case sErr := <-stopDone:
			if sErr != nil {
				t.Fatalf("concurrent Stop() returned error: %v", sErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("concurrent Stop() timed out after releasing OnEvent barrier")
		}

		if got := rt.Store().EdgeModel().ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes == 0 after Stop(), got %d", got)
		}
		rawAfter, _ := rt.Dispatch(startReq)
		var respAfter ActionResponse
		if err := json.Unmarshal(rawAfter, &respAfter); err != nil {
			t.Fatalf("unmarshal post-stop dispatch: %v", err)
		}
		if respAfter.OK || respAfter.Code != "STOPPED" {
			t.Fatalf("expected STOPPED after Stop(), got %+v", respAfter)
		}
	})

	t.Run("waits_for_inflight_coalescer_snapshot_OnEvent", func(t *testing.T) {
		t.Parallel()
		host := &blockingSnapshotHost{
			fakeHostBridge: newFakeHostBridge(),
			entered:        make(chan struct{}),
			release:        make(chan struct{}),
		}
		cfgJSON, _ := json.Marshal(StartConfig{V: SchemaVersion, DemoMode: true})
		rt, err := StartWithOptions(cfgJSON, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
		if err != nil {
			t.Fatalf("StartWithOptions: %v", err)
		}
		defer func() { _ = rt.Stop() }()

		rt.coalescer.MarkDirty("core")
		select {
		case <-host.entered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for coalescer snapshot.changed OnEvent barrier")
		}

		stopDone := make(chan error, 1)
		go func() {
			stopDone <- rt.Stop()
		}()

		select {
		case sErr := <-stopDone:
			t.Fatalf("Stop() returned prematurely while coalescer snapshot.changed OnEvent was blocked (err=%v)", sErr)
		case <-time.After(80 * time.Millisecond):
		}

		close(host.release)

		select {
		case sErr := <-stopDone:
			if sErr != nil {
				t.Fatalf("Stop() returned error after releasing coalescer barrier: %v", sErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Stop() timed out after releasing coalescer barrier")
		}
	})
}
