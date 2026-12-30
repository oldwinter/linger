package state_test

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

func seedOfflineCacheForEdgeStream(t *testing.T, store *state.AppStore, tenantID string) {
	t.Helper()
	cs := store.Cache()
	if cs == nil {
		t.Fatal("expected SQLite cache store after connect")
	}
	now := time.Now().UTC()
	if err := cs.UpsertMemoryEntries(context.Background(), tenantID, []api.PersonalMemoryEntryC2{
		{
			ID:        "mem_rotation",
			Kind:      "daily",
			Title:     "TLS Rotation Policy",
			Summary:   "Rotate device SPKI tokens every Monday morning.",
			UpdatedAt: now,
		},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
}

func newLoopbackSSEBridgeServer(
	t *testing.T,
	handler func(w http.ResponseWriter, r *http.Request),
) *httptest.Server {
	t.Helper()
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
	mux.HandleFunc("/v1/chat/completions", handler)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func configureStoreForLoopbackBridge(t *testing.T, store *state.AppStore, bridgeURL string) {
	t.Helper()
	if err := store.SetEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           string(edgemodel.BackendLlamaCpp),
		BridgeURL:         bridgeURL,
		MaxMemoryMB:       4096,
		MinBatteryPercent: 10,
		ThermalGuard:      "off",
	}); err != nil {
		t.Fatalf("SetEdgeAIPreferences: %v", err)
	}
	st := store.ProbeEdgeBridge(context.Background())
	if !st.BridgeReachable {
		t.Fatalf("expected loopback bridge reachable, status=%+v", st)
	}
}

func TestEdgeOfflineEmergencyStreamLoopbackAndBuiltinFallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fakeHub, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	fakeHub.SeedAllFixtures()
	defer fakeHub.Close()

	bridgeSrv := newLoopbackSSEBridgeServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		for _, tok := range []string{"Rotate ", "tokens ", "Monday [1]."} {
			chunk, _ := json.Marshal(map[string]any{
				"model": "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{
					{"delta": map[string]any{"content": tok}},
				},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
		flusher.Flush()
	})

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer store.Close()

	if err := store.ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	seedOfflineCacheForEdgeStream(t, store, "ten_1")
	configureStoreForLoopbackBridge(t, store, bridgeSrv.URL)

	var (
		mu     sync.Mutex
		events []state.EdgeStreamEvent
	)
	store.SetOnEdgeStreamEvent(func(ev state.EdgeStreamEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})

	res, err := store.StartEdgeOfflineEmergencyStream(ctx, "When do we rotate TLS tokens?", "memory")
	if err != nil {
		t.Fatalf("StartEdgeOfflineEmergencyStream: %v", err)
	}
	if !res.Accepted || res.StreamID == "" {
		t.Fatalf("unexpected start result: %+v", res)
	}
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams: %v", err)
	}

	if got := store.EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes == 0 after stream completion, got %d", got)
	}

	mu.Lock()
	gotEvents := append([]state.EdgeStreamEvent(nil), events...)
	mu.Unlock()

	if len(gotEvents) < 4 {
		t.Fatalf("expected at least 3 delta + 1 completed events, got %d: %+v", len(gotEvents), gotEvents)
	}
	var assembled strings.Builder
	var lastSeq uint64
	for _, ev := range gotEvents {
		if ev.StreamID != res.StreamID {
			t.Fatalf("unexpected stream_id %q != %q", ev.StreamID, res.StreamID)
		}
		if ev.Seq <= lastSeq {
			t.Fatalf("non-monotonic seq: %d <= %d", ev.Seq, lastSeq)
		}
		lastSeq = ev.Seq
		if ev.Phase == state.EdgeStreamPhaseDelta {
			assembled.WriteString(ev.Delta)
			if ev.FallbackUsed {
				t.Fatalf("expected loopback delta fallback_used=false, got %+v", ev)
			}
		}
	}
	last := gotEvents[len(gotEvents)-1]
	if last.Phase != state.EdgeStreamPhaseCompleted || !last.Done || last.FallbackUsed {
		t.Fatalf("expected completed loopback terminal event, got %+v", last)
	}
	if last.EngineKind != edgemodel.BackendLlamaCpp || last.ModelID != "qwen2.5-1.5b-instruct" {
		t.Fatalf("expected llama_cpp + qwen2.5-1.5b-instruct metadata, got %+v", last)
	}
	if assembled.String() != "Rotate tokens Monday [1]." {
		t.Fatalf("unexpected assembled text: %q", assembled.String())
	}

	// Switch to built-in backend and verify FallbackUsed == true streams cleanly.
	if err := store.SetEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled: true,
		Backend: string(edgemodel.BackendBuiltin),
	}); err != nil {
		t.Fatalf("SetEdgeAIPreferences builtin: %v", err)
	}
	mu.Lock()
	events = nil
	mu.Unlock()

	fallbackRes, err := store.StartEdgeOfflineEmergencyStream(ctx, "When do we rotate TLS tokens?", "memory")
	if err != nil {
		t.Fatalf("StartEdgeOfflineEmergencyStream builtin: %v", err)
	}
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams builtin: %v", err)
	}

	mu.Lock()
	fbEvents := append([]state.EdgeStreamEvent(nil), events...)
	mu.Unlock()
	if len(fbEvents) < 2 {
		t.Fatalf("expected delta + completed builtin events, got %+v", fbEvents)
	}
	fbLast := fbEvents[len(fbEvents)-1]
	if fbLast.StreamID != fallbackRes.StreamID || fbLast.Phase != state.EdgeStreamPhaseCompleted || !fbLast.FallbackUsed || fbLast.EngineKind != edgemodel.BackendBuiltin {
		t.Fatalf("expected builtin fallback completed event, got %+v", fbLast)
	}
	if !fbLast.Grounded || len(fbLast.Citations) == 0 {
		t.Fatalf("expected grounded citations on builtin fallback, got %+v", fbLast)
	}
}

func TestEdgeOfflineEmergencyStreamMidStreamCancelReleasesLease(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fakeHub, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	fakeHub.SeedAllFixtures()
	defer fakeHub.Close()

	firstDeltaSent := make(chan struct{})
	bridgeSrv := newLoopbackSSEBridgeServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		chunk, _ := json.Marshal(map[string]any{
			"model": "qwen2.5-1.5b-instruct",
			"choices": []map[string]any{
				{"delta": map[string]any{"content": "Partial answer "}},
			},
		})
		fmt.Fprintf(w, "data: %s\n\n", chunk)
		flusher.Flush()
		select {
		case <-firstDeltaSent:
		default:
			close(firstDeltaSent)
		}
		// Hold the stream open until client cancels.
		<-r.Context().Done()
	})

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer store.Close()

	if err := store.ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	seedOfflineCacheForEdgeStream(t, store, "ten_1")
	configureStoreForLoopbackBridge(t, store, bridgeSrv.URL)

	deltaReceived := make(chan string, 4)
	var (
		mu     sync.Mutex
		events []state.EdgeStreamEvent
	)
	store.SetOnEdgeStreamEvent(func(ev state.EdgeStreamEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
		if ev.Phase == state.EdgeStreamPhaseDelta {
			select {
			case deltaReceived <- ev.Delta:
			default:
			}
		}
	})

	res, err := store.StartEdgeOfflineEmergencyStream(ctx, "Rotate TLS tokens?", "memory")
	if err != nil {
		t.Fatalf("StartEdgeOfflineEmergencyStream: %v", err)
	}

	select {
	case <-deltaReceived:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first streamed delta")
	}

	// While streaming is active on the loopback bridge, ReservedMemoryBytes must be > 0.
	if got := store.EdgeModel().ReservedMemoryBytes(); got <= 0 {
		t.Fatalf("expected positive ReservedMemoryBytes while streaming, got %d", got)
	}

	cancelRes := store.CancelEdgeOfflineEmergencyStream(res.StreamID)
	if !cancelRes.Canceled || cancelRes.StreamID != res.StreamID {
		t.Fatalf("expected cancel to succeed for %q, got %+v", res.StreamID, cancelRes)
	}

	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams after cancel: %v", err)
	}

	if got := store.EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes == 0 after mid-stream cancel, got %d", got)
	}

	mu.Lock()
	gotEvents := append([]state.EdgeStreamEvent(nil), events...)
	mu.Unlock()
	last := gotEvents[len(gotEvents)-1]
	if last.Phase != state.EdgeStreamPhaseCanceled || !last.Done || last.ErrorCode != "" || last.ErrorMessage != "" {
		t.Fatalf("expected clean canceled terminal event preserving partial text, got %+v", last)
	}
	if last.AccumulatedChars <= 0 {
		t.Fatalf("expected accumulated_chars > 0 on mid-stream cancel, got %+v", last)
	}
}

func TestEdgeOfflineEmergencyStreamSupersessionWorkspaceResetAndErrors(t *testing.T) {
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
	streamAStarted := make(chan struct{})
	bridgeSrv := newLoopbackSSEBridgeServer(t, func(w http.ResponseWriter, r *http.Request) {
		reqMu.Lock()
		reqNum++
		cur := reqNum
		reqMu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		switch cur {
		case 1:
			// Stream A: send one chunk then stall until superseded.
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": "STALE_A "}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
			close(streamAStarted)
			<-r.Context().Done()
		case 2:
			// Stream B: finishes cleanly.
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": "FRESH_B"}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
			fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
		case 3:
			// Stream C: incomplete SSE (EOF without [DONE]).
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": "TRUNCATED"}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
		case 4:
			// Stream D: error frame containing a secret bearer token that must be redacted.
			fmt.Fprint(w, "event: error\ndata: {\"error\":{\"message\":\"upstream failed with Bearer secret_token_xyz987\"}}\n\n")
			flusher.Flush()
		default:
			// Stream E: stalls for workspace reset / close test.
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": "RESET_ME"}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
			<-r.Context().Done()
		}
	})

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer store.Close()

	if err := store.ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	seedOfflineCacheForEdgeStream(t, store, "ten_1")
	configureStoreForLoopbackBridge(t, store, bridgeSrv.URL)

	var (
		mu     sync.Mutex
		events []state.EdgeStreamEvent
	)
	store.SetOnEdgeStreamEvent(func(ev state.EdgeStreamEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})

	// 1. Supersession: Stream B cancels Stream A; Stream A emits zero events after Stream B starts.
	resA, err := store.StartEdgeOfflineEmergencyStream(ctx, "First question?", "memory")
	if err != nil {
		t.Fatalf("start A: %v", err)
	}
	select {
	case <-streamAStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream A")
	}

	resB, err := store.StartEdgeOfflineEmergencyStream(ctx, "Second question?", "memory")
	if err != nil {
		t.Fatalf("start B: %v", err)
	}
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams A/B: %v", err)
	}

	mu.Lock()
	abEvents := append([]state.EdgeStreamEvent(nil), events...)
	events = nil
	mu.Unlock()

	sawB := false
	for _, ev := range abEvents {
		if ev.StreamID == resB.StreamID {
			sawB = true
		}
		if sawB && ev.StreamID == resA.StreamID {
			t.Fatalf("stale event from superseded stream A arrived after stream B: %+v", ev)
		}
		if ev.StreamID == resA.StreamID && ev.Done {
			t.Fatalf("superseded stream A must never emit a terminal event: %+v", ev)
		}
	}
	if !sawB {
		t.Fatalf("expected events from stream B, got %+v", abEvents)
	}

	// 2. Incomplete SSE fails explicitly with EDGE_SSE_INCOMPLETE (never silent completion).
	if _, err := store.StartEdgeOfflineEmergencyStream(ctx, "Third question?", "memory"); err != nil {
		t.Fatalf("start C: %v", err)
	}
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams C: %v", err)
	}
	mu.Lock()
	cEvents := append([]state.EdgeStreamEvent(nil), events...)
	events = nil
	mu.Unlock()
	if len(cEvents) == 0 || cEvents[len(cEvents)-1].Phase != state.EdgeStreamPhaseFailed || cEvents[len(cEvents)-1].ErrorCode != "EDGE_SSE_INCOMPLETE" {
		t.Fatalf("expected EDGE_SSE_INCOMPLETE failure, got %+v", cEvents)
	}

	// 3. Aborted SSE redacts Bearer secret tokens cleanly.
	if _, err := store.StartEdgeOfflineEmergencyStream(ctx, "Fourth question?", "memory"); err != nil {
		t.Fatalf("start D: %v", err)
	}
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams D: %v", err)
	}
	mu.Lock()
	dEvents := append([]state.EdgeStreamEvent(nil), events...)
	events = nil
	mu.Unlock()
	if len(dEvents) == 0 {
		t.Fatal("expected failed event for stream D")
	}
	dLast := dEvents[len(dEvents)-1]
	if dLast.Phase != state.EdgeStreamPhaseFailed || dLast.ErrorCode != "EDGE_STREAM_ABORTED" {
		t.Fatalf("expected EDGE_STREAM_ABORTED, got %+v", dLast)
	}
	if strings.Contains(dLast.ErrorMessage, "secret_token_xyz987") {
		t.Fatalf("error message leaked bearer token: %q", dLast.ErrorMessage)
	}

	// 4. Workspace reset / Disconnect immediately cancels active stream and releases lease.
	if _, err := store.StartEdgeOfflineEmergencyStream(ctx, "Fifth question?", "memory"); err != nil {
		t.Fatalf("start E: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && store.EdgeModel().ReservedMemoryBytes() == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	store.Disconnect()
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams after Disconnect: %v", err)
	}
	if got := store.EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes == 0 after Disconnect, got %d", got)
	}
}

func TestEdgeOfflineEmergencyStreamSupersessionSerializesCallbackDelivery(t *testing.T) {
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
	bridgeSrv := newLoopbackSSEBridgeServer(t, func(w http.ResponseWriter, r *http.Request) {
		reqMu.Lock()
		reqNum++
		cur := reqNum
		reqMu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		switch cur {
		case 1:
			for _, tok := range []string{"A_FIRST ", "A_SECOND_STALE"} {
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
				"choices": []map[string]any{{"delta": map[string]any{"content": "B_FRESH"}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
			fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
		}
	})

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer store.Close()

	if err := store.ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	seedOfflineCacheForEdgeStream(t, store, "ten_1")
	configureStoreForLoopbackBridge(t, store, bridgeSrv.URL)

	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	var enterOnce sync.Once

	var (
		mu             sync.Mutex
		streamBActive  bool
		streamBID      string
		postBStreamAEv []state.EdgeStreamEvent
		allEvents      []state.EdgeStreamEvent
	)
	store.SetOnEdgeStreamEvent(func(ev state.EdgeStreamEvent) {
		mu.Lock()
		isAfterB := streamBActive && ev.StreamID != streamBID
		if isAfterB {
			postBStreamAEv = append(postBStreamAEv, ev)
		}
		allEvents = append(allEvents, ev)
		mu.Unlock()
		if ev.Phase == state.EdgeStreamPhaseDelta && ev.Delta == "A_FIRST " {
			enterOnce.Do(func() { close(enteredA) })
			<-releaseA
		}
	})

	resA, err := store.StartEdgeOfflineEmergencyStream(ctx, "Question A", "memory")
	if err != nil {
		t.Fatalf("start A: %v", err)
	}
	select {
	case <-enteredA:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream A callback barrier")
	}

	// Start Stream B concurrently while Stream A is paused inside its delivery callback.
	// Because the FIFO pump invokes callbacks with zero mutexes held, Start(B) returns
	// promptly without blocking/deadlocking and purges all remaining queued Stream A events.
	resB, err := store.StartEdgeOfflineEmergencyStream(ctx, "Question B", "memory")
	if err != nil {
		t.Fatalf("start B: %v", err)
	}
	mu.Lock()
	streamBID = resB.StreamID
	streamBActive = true
	mu.Unlock()

	close(releaseA)

	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := store.WaitEdgeStreams(waitCtx); err != nil {
		t.Fatalf("WaitEdgeStreams: %v", err)
	}
	if got := store.EdgeModel().ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes == 0, got %d", got)
	}

	mu.Lock()
	leaked := append([]state.EdgeStreamEvent(nil), postBStreamAEv...)
	gotAll := append([]state.EdgeStreamEvent(nil), allEvents...)
	mu.Unlock()

	if len(leaked) != 0 {
		t.Fatalf("stream A delivered %d event(s) after stream B became active: %+v", len(leaked), leaked)
	}
	sawB := false
	sawBCompleted := false
	for _, ev := range gotAll {
		if ev.StreamID == resB.StreamID {
			sawB = true
		}
		if sawB && ev.StreamID == resA.StreamID {
			t.Fatalf("stream A event arrived after stream B event: %+v", ev)
		}
		if ev.StreamID == resA.StreamID && (ev.Delta == "A_SECOND_STALE" || ev.Done) {
			t.Fatalf("superseded stream A delivered purged event: %+v", ev)
		}
		if ev.StreamID == resB.StreamID && ev.Phase == state.EdgeStreamPhaseCompleted {
			sawBCompleted = true
		}
	}
	if !sawBCompleted {
		t.Fatalf("expected stream B to complete cleanly, got events=%+v", gotAll)
	}
}

func TestEdgeOfflineEmergencyStreamReentrantCallbacksDeadlockFree(t *testing.T) {
	t.Parallel()

	t.Run("reentrant_start_supersedes_A_to_B", func(t *testing.T) {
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
		bridgeSrv := newLoopbackSSEBridgeServer(t, func(w http.ResponseWriter, _ *http.Request) {
			reqMu.Lock()
			reqNum++
			cur := reqNum
			reqMu.Unlock()

			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			if cur == 1 {
				for _, tok := range []string{"A_1 ", "A_2_PURGED"} {
					chunk, _ := json.Marshal(map[string]any{
						"model":   "qwen2.5-1.5b-instruct",
						"choices": []map[string]any{{"delta": map[string]any{"content": tok}}},
					})
					fmt.Fprintf(w, "data: %s\n\n", chunk)
					flusher.Flush()
				}
				fmt.Fprint(w, "data: [DONE]\n\n")
				flusher.Flush()
				return
			}
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": "B_OK"}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
			fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
		})

		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		store := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
		defer store.Close()
		if err := store.ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		seedOfflineCacheForEdgeStream(t, store, "ten_1")
		configureStoreForLoopbackBridge(t, store, bridgeSrv.URL)

		var (
			mu          sync.Mutex
			events      []state.EdgeStreamEvent
			streamBID   string
			reenterErr  error
			reenterOnce sync.Once
		)
		reentered := make(chan struct{})
		store.SetOnEdgeStreamEvent(func(ev state.EdgeStreamEvent) {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
			if ev.Phase == state.EdgeStreamPhaseDelta && ev.Delta == "A_1 " {
				reenterOnce.Do(func() {
					resB, bErr := store.StartEdgeOfflineEmergencyStream(ctx, "Question B", "memory")
					mu.Lock()
					streamBID = resB.StreamID
					reenterErr = bErr
					mu.Unlock()
					close(reentered)
				})
			}
		})

		resA, err := store.StartEdgeOfflineEmergencyStream(ctx, "Question A", "memory")
		if err != nil {
			t.Fatalf("start A: %v", err)
		}
		select {
		case <-reentered:
		case <-time.After(3 * time.Second):
			t.Fatal("deadlock or timeout during re-entrant StartEdgeOfflineEmergencyStream")
		}
		waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if err := store.WaitEdgeStreams(waitCtx); err != nil {
			t.Fatalf("WaitEdgeStreams: %v", err)
		}

		mu.Lock()
		gotErr := reenterErr
		gotBID := streamBID
		gotEvents := append([]state.EdgeStreamEvent(nil), events...)
		mu.Unlock()
		if gotErr != nil || gotBID == "" {
			t.Fatalf("re-entrant start B failed: id=%q err=%v", gotBID, gotErr)
		}
		if got := store.EdgeModel().ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes == 0, got %d", got)
		}
		sawB := false
		sawBComplete := false
		for _, ev := range gotEvents {
			if ev.StreamID == gotBID {
				sawB = true
			}
			if sawB && ev.StreamID == resA.StreamID {
				t.Fatalf("stream A event leaked after stream B: %+v", ev)
			}
			if ev.StreamID == resA.StreamID && (ev.Delta == "A_2_PURGED" || ev.Done) {
				t.Fatalf("purged stream A event delivered: %+v", ev)
			}
			if ev.StreamID == gotBID && ev.Phase == state.EdgeStreamPhaseCompleted {
				sawBComplete = true
			}
		}
		if !sawBComplete {
			t.Fatalf("expected stream B completion, got %+v", gotEvents)
		}
	})

	t.Run("reentrant_biometric_lock_cancels_cleanly", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		fakeHub, err := testutil.NewFakeServer(true)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		fakeHub.SeedAllFixtures()
		defer fakeHub.Close()

		bridgeSrv := newLoopbackSSEBridgeServer(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			chunk, _ := json.Marshal(map[string]any{
				"model":   "qwen2.5-1.5b-instruct",
				"choices": []map[string]any{{"delta": map[string]any{"content": "LOCK_ME"}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", chunk)
			flusher.Flush()
			<-r.Context().Done()
		})

		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		store := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
		defer store.Close()
		if err := store.ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		seedOfflineCacheForEdgeStream(t, store, "ten_1")
		configureStoreForLoopbackBridge(t, store, bridgeSrv.URL)

		var (
			mu       sync.Mutex
			events   []state.EdgeStreamEvent
			lockOnce sync.Once
		)
		locked := make(chan struct{})
		store.SetOnEdgeStreamEvent(func(ev state.EdgeStreamEvent) {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
			lockOnce.Do(func() {
				store.SetBiometricLocked(true)
				close(locked)
			})
		})

		if _, err := store.StartEdgeOfflineEmergencyStream(ctx, "Lock during stream?", "memory"); err != nil {
			t.Fatalf("start: %v", err)
		}
		select {
		case <-locked:
		case <-time.After(3 * time.Second):
			t.Fatal("deadlock or timeout during re-entrant SetBiometricLocked(true)")
		}
		waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if err := store.WaitEdgeStreams(waitCtx); err != nil {
			t.Fatalf("WaitEdgeStreams: %v", err)
		}
		if got := store.EdgeModel().ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes == 0 after biometric lock, got %d", got)
		}
		mu.Lock()
		gotCount := len(events)
		mu.Unlock()
		if gotCount != 1 {
			t.Fatalf("expected exactly 1 event before biometric lock canceled stream, got %d", gotCount)
		}
	})

	t.Run("reentrant_close_exits_without_deadlock", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		fakeHub, err := testutil.NewFakeServer(true)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		fakeHub.SeedAllFixtures()
		defer fakeHub.Close()

		bridgeSrv := newLoopbackSSEBridgeServer(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			for _, tok := range []string{"CLOSE_1", "CLOSE_2_DROPPED"} {
				chunk, _ := json.Marshal(map[string]any{
					"model":   "qwen2.5-1.5b-instruct",
					"choices": []map[string]any{{"delta": map[string]any{"content": tok}}},
				})
				fmt.Fprintf(w, "data: %s\n\n", chunk)
				flusher.Flush()
			}
			<-r.Context().Done()
		})

		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		store := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
		defer store.Close()
		if err := store.ConfigurePreviewHost(ctx, fakeHub.URL, fakeHub.ValidToken, fakeHub.Fingerprint, false); err != nil {
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		seedOfflineCacheForEdgeStream(t, store, "ten_1")
		configureStoreForLoopbackBridge(t, store, bridgeSrv.URL)

		var (
			mu        sync.Mutex
			events    []state.EdgeStreamEvent
			closeOnce sync.Once
		)
		closedCh := make(chan struct{})
		store.SetOnEdgeStreamEvent(func(ev state.EdgeStreamEvent) {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
			closeOnce.Do(func() {
				store.Close()
				close(closedCh)
			})
		})

		if _, err := store.StartEdgeOfflineEmergencyStream(ctx, "Close during stream?", "memory"); err != nil {
			t.Fatalf("start: %v", err)
		}
		select {
		case <-closedCh:
		case <-time.After(3 * time.Second):
			t.Fatal("deadlock or timeout during re-entrant store.Close()")
		}
		if got := store.EdgeModel().ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes == 0 after Close, got %d", got)
		}
		// Second Close() after callback finishes drains pump exit cleanly.
		store.Close()
		mu.Lock()
		gotEvents := append([]state.EdgeStreamEvent(nil), events...)
		mu.Unlock()
		if len(gotEvents) != 1 || gotEvents[0].Delta != "CLOSE_1" {
			t.Fatalf("expected exactly 1 event before re-entrant Close(), got %+v", gotEvents)
		}
	})
}
