package realtime_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestStreamManagerEventsGapBackfillInvalidationResyncAndExpiry(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	var (
		mu          sync.Mutex
		gotSeqs     []int64
		gotInvs     []realtime.ResourceInvalidation
		gotResyncs  []string
		expiredCode string
		heartbeats  int
	)
	connectedCh := make(chan struct{}, 2)
	allBackfillCh := make(chan struct{}, 1)
	invCh := make(chan struct{}, 1)
	expiredCh := make(chan struct{}, 1)

	mgr := realtime.NewStreamManager(client, realtime.StreamCallbacks{
		OnState: func(st realtime.StreamState, _ error) {
			if st == realtime.StateConnected {
				select {
				case connectedCh <- struct{}{}:
				default:
				}
			}
		},
		OnRoomEvent: func(ev api.RoomEventEnvelope) {
			mu.Lock()
			gotSeqs = append(gotSeqs, ev.RoomSeq)
			done := len(gotSeqs) >= 3
			mu.Unlock()
			if done {
				select {
				case allBackfillCh <- struct{}{}:
				default:
				}
			}
		},
		OnInvalidated: func(inv realtime.ResourceInvalidation) {
			mu.Lock()
			gotInvs = append(gotInvs, inv)
			mu.Unlock()
			select {
			case invCh <- struct{}{}:
			default:
			}
		},
		OnResync: func(reason string) {
			mu.Lock()
			gotResyncs = append(gotResyncs, reason)
			mu.Unlock()
		},
		OnHeartbeat: func(time.Time) {
			mu.Lock()
			heartbeats++
			mu.Unlock()
		},
		OnSessionExpired: func(code, _ string) {
			mu.Lock()
			expiredCode = code
			mu.Unlock()
			select {
			case expiredCh <- struct{}{}:
			default:
			}
		},
	}, realtime.StreamOptions{
		BaseBackoff: 50 * time.Millisecond,
		MaxBackoff:  200 * time.Millisecond,
	})

	// Track room_general starting at seq 2.
	mgr.SetRoomCursor("room_general", 2)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh := make(chan error, 1)
	go func() { doneCh <- mgr.Run(ctx) }()

	select {
	case <-connectedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for SSE connected")
	}

	// Push heartbeat comment.
	srv.PushSSE(testutil.SSEFrame{Comment: "heartbeat"})

	// Append seq 3 & seq 4 without broadcasting, then push seq 5 -> triggers gap backfill (3, 4, 5)!
	now := time.Now().UTC()
	srv.AppendRoomEvent(api.RoomEventEnvelope{EventID: "evt_3", TenantID: "ten_1", RoomID: "room_general", RoomSeq: 3, EventType: "message.created", OccurredAt: now, Payload: json.RawMessage(`{}`)}, false)
	srv.AppendRoomEvent(api.RoomEventEnvelope{EventID: "evt_4", TenantID: "ten_1", RoomID: "room_general", RoomSeq: 4, EventType: "message.created", OccurredAt: now, Payload: json.RawMessage(`{}`)}, false)
	srv.AppendRoomEvent(api.RoomEventEnvelope{EventID: "evt_5", TenantID: "ten_1", RoomID: "room_general", RoomSeq: 5, EventType: "message.created", OccurredAt: now, Payload: json.RawMessage(`{}`)}, true)

	select {
	case <-allBackfillCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for gap-backfilled room events")
	}

	mu.Lock()
	if len(gotSeqs) != 3 || gotSeqs[0] != 3 || gotSeqs[1] != 4 || gotSeqs[2] != 5 {
		t.Fatalf("expected contiguous backfilled seqs [3 4 5], got %v", gotSeqs)
	}
	if len(gotResyncs) == 0 || gotResyncs[0] != "connected" {
		t.Fatalf("expected initial stream.resync connected, got %v", gotResyncs)
	}
	mu.Unlock()

	// Push resource.invalidated.
	srv.PushSSE(testutil.SSEFrame{
		Event: "resource.invalidated",
		Data:  `{"tenant_id":"ten_1","resource":"work_item","id":"wi_1"}`,
	})
	select {
	case <-invCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for resource.invalidated")
	}
	mu.Lock()
	if len(gotInvs) != 1 || gotInvs[0].Resource != "work_item" {
		t.Fatalf("unexpected invalidations: %+v", gotInvs)
	}
	mu.Unlock()

	// Push session.expired -> stream should stop cleanly with StateExpired.
	srv.PushSSE(testutil.SSEFrame{
		Event: "session.expired",
		Data:  `{"code":"SESSION_EXPIRED","message":"session expired"}`,
	})
	select {
	case <-expiredCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for session.expired")
	}
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("expected StreamManager.Run to stop after session.expired")
	}
	if mgr.State() != realtime.StateExpired {
		t.Fatalf("expected StateExpired, got %s", mgr.State())
	}
	mu.Lock()
	if expiredCode != "SESSION_EXPIRED" {
		t.Fatalf("expected SESSION_EXPIRED, got %q", expiredCode)
	}
	mu.Unlock()
}

func TestRunPresentationTrackerAndVoiceSessionStream(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	var gotEvents []api.RuntimePresentationEvent
	tracker := realtime.NewRunPresentationTracker(client, func(_, _ string, ev api.RuntimePresentationEvent) {
		gotEvents = append(gotEvents, ev)
	})

	ev := api.RoomEventEnvelope{
		RoomID:    "room_general",
		EventType: "agent_run.status_changed",
		Payload:   json.RawMessage(`{"run_id":"run_1","status":"active","event_ordinal":2}`),
	}
	if err := tracker.HandleRoomEvent(context.Background(), ev); err != nil {
		t.Fatalf("HandleRoomEvent: %v", err)
	}
	if len(gotEvents) != 2 || tracker.LastOrdinal("run_1") != 2 {
		t.Fatalf("expected 2 initial presentation events (ordinal 2), got %d (ord %d)", len(gotEvents), tracker.LastOrdinal("run_1"))
	}

	// Appending ordinal 3 pulls only the new delta.
	srv.AppendPresentationEvent("run_1", json.RawMessage(`{"event_ordinal":3,"type":"activity_finished","title":"Run test suite","status":"succeeded"}`))
	ev3 := api.RoomEventEnvelope{
		RoomID:    "room_general",
		EventType: "agent_run.status_changed",
		Payload:   json.RawMessage(`{"run_id":"run_1","status":"completed","event_ordinal":3}`),
	}
	if err := tracker.HandleRoomEvent(context.Background(), ev3); err != nil {
		t.Fatalf("HandleRoomEvent delta: %v", err)
	}
	if len(gotEvents) != 3 || tracker.LastOrdinal("run_1") != 3 {
		t.Fatalf("expected 3 total presentation events (ordinal 3), got %d (ord %d)", len(gotEvents), tracker.LastOrdinal("run_1"))
	}

	// TeamHub canonical nested envelope {"kind":"agent_run.status_changed","run":{...}} (#1226).
	srv.AppendPresentationEvent("run_1", json.RawMessage(`{"event_ordinal":4,"type":"presentation_output_created","output_text":"Auto-resumed output"}`))
	evNested := api.RoomEventEnvelope{
		RoomID:    "room_general",
		EventType: "agent_run.status_changed",
		Payload:   json.RawMessage(`{"kind":"agent_run.status_changed","run":{"run_id":"run_1","room_id":"room_general","status":"active","event_ordinal":4,"replied":false,"recovery_origin":"auto_restart","resumed_from_run_id":"run_0","resume_available":false}}`),
	}
	if err := tracker.HandleRoomEvent(context.Background(), evNested); err != nil {
		t.Fatalf("HandleRoomEvent nested: %v", err)
	}
	if len(gotEvents) != 4 || tracker.LastOrdinal("run_1") != 4 {
		t.Fatalf("expected 4 total presentation events after nested TeamHub SSE payload (ordinal 4), got %d (ord %d)", len(gotEvents), tracker.LastOrdinal("run_1"))
	}

	// Test VoiceSessionStream.
	voiceCtx, voiceCancel := context.WithCancel(context.Background())
	defer voiceCancel()
	readyCh := make(chan struct{}, 1)
	partialCh := make(chan string, 1)
	vs := realtime.NewVoiceSessionStream(client, "vs_1", realtime.VoiceStreamCallbacks{
		OnReady: func() {
			select {
			case readyCh <- struct{}{}:
			default:
			}
		},
		OnPartial: func(p api.VoiceTranscriptEventPage) {
			if p.PartialTranscript != nil {
				partialCh <- *p.PartialTranscript
			}
		},
	})
	go func() { _ = vs.RunOnce(voiceCtx) }()

	select {
	case <-readyCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for voice.ready")
	}
	srv.PushVoiceSSE(testutil.SSEFrame{
		Event: "voice.partial",
		ID:    "cur_42",
		Data:  `{"items":[],"partial_transcript":"Checking deploy status"}`,
	})
	select {
	case text := <-partialCh:
		if text != "Checking deploy status" {
			t.Fatalf("unexpected voice partial: %q", text)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for voice.partial")
	}
	if vs.Cursor() != "cur_42" {
		t.Fatalf("expected voice cursor cur_42, got %q", vs.Cursor())
	}
}

func TestStreamManagerResetsBackoffAfterHealthySession(t *testing.T) {
	t.Parallel()
	var reqCount atomic.Int32
	var timestampsMu sync.Mutex
	var timestamps []time.Time

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := reqCount.Add(1)
		timestampsMu.Lock()
		timestamps = append(timestamps, time.Now())
		timestampsMu.Unlock()

		// Attempts 1-4 fail immediately to drive exponential backoff toward MaxBackoff.
		if n <= 4 {
			http.Error(w, "upstream restarting", http.StatusServiceUnavailable)
			return
		}
		// Attempt 5 succeeds, sends a heartbeat comment, then drops cleanly.
		if n == 5 {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				_, _ = w.Write([]byte(": keepalive\n\n"))
				fl.Flush()
			}
			return
		}
		// Attempt 6 succeeds and holds open until test cancellation.
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			_, _ = w.Write([]byte(": ready\n\n"))
			fl.Flush()
		}
		<-r.Context().Done()
	}))
	defer ts.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        ts.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	connected6 := make(chan struct{}, 1)
	mgr := realtime.NewStreamManager(client, realtime.StreamCallbacks{
		OnState: func(st realtime.StreamState, _ error) {
			if st == realtime.StateConnected && reqCount.Load() >= 6 {
				select {
				case connected6 <- struct{}{}:
				default:
				}
			}
		},
	}, realtime.StreamOptions{
		BaseBackoff:       15 * time.Millisecond,
		MaxBackoff:        400 * time.Millisecond,
		HealthyResetAfter: 20 * time.Millisecond,
	})

	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = mgr.Run(ctx)
	}()

	select {
	case <-connected6:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for reconnect after healthy session (reqCount=%d)", reqCount.Load())
	}
	cancel()
	<-done

	timestampsMu.Lock()
	defer timestampsMu.Unlock()
	if len(timestamps) < 6 {
		t.Fatalf("expected >= 6 attempts, got %d", len(timestamps))
	}
	gapAfterHealthy := timestamps[5].Sub(timestamps[4])
	if gapAfterHealthy > 150*time.Millisecond {
		t.Fatalf("expected backoff reset after healthy session (<150ms), got %v (latched near MaxBackoff)", gapAfterHealthy)
	}
}

func TestReadSSEEnforcesCumulativeEventByteLimit(t *testing.T) {
	t.Parallel()
	// 1. Multi-line event exceeding MaxSSEEventBytes (e.g., 10 MiB across 1 MiB lines)
	// must fail closed with ErrSSEEventTooLarge without invoking onEvent.
	line1MiB := strings.Repeat("x", 1<<20)
	var oversized strings.Builder
	oversized.WriteString("event: room.event\n")
	for i := 0; i < 10; i++ {
		oversized.WriteString("data: ")
		oversized.WriteString(line1MiB)
		oversized.WriteByte('\n')
	}
	oversized.WriteByte('\n')

	delivered := 0
	err := realtime.ReadSSE(strings.NewReader(oversized.String()), func(realtime.SSEEvent) bool {
		delivered++
		return true
	})
	if !errors.Is(err, realtime.ErrSSEEventTooLarge) {
		t.Fatalf("ReadSSE(10MiB multi-line) err=%v, want ErrSSEEventTooLarge", err)
	}
	if delivered != 0 {
		t.Fatalf("expected 0 delivered events for oversized frame, got %d", delivered)
	}

	// 2. Exact MaxSSEEventBytes across multiple data lines (counting joining newlines) succeeds.
	// 4 lines: 3 * (1<<20) + 3 newlines + (1<<20 - 3) = 4<<20 bytes exactly.
	var exact strings.Builder
	exact.WriteString("event: custom\n")
	for i := 0; i < 3; i++ {
		exact.WriteString("data: ")
		exact.WriteString(line1MiB)
		exact.WriteByte('\n')
	}
	exact.WriteString("data: ")
	exact.WriteString(strings.Repeat("y", (1<<20)-3))
	exact.WriteString("\n\n")

	var gotExact []realtime.SSEEvent
	if err := realtime.ReadSSE(strings.NewReader(exact.String()), func(ev realtime.SSEEvent) bool {
		gotExact = append(gotExact, ev)
		return true
	}); err != nil {
		t.Fatalf("ReadSSE(exact limit) failed: %v", err)
	}
	if len(gotExact) != 1 || len(gotExact[0].Data) != realtime.MaxSSEEventBytes {
		t.Fatalf("exact boundary frame mismatch: count=%d len=%d", len(gotExact), len(gotExact[0].Data))
	}

	// 3. One extra byte pushed over by joining newline fails closed.
	var exactPlusOne strings.Builder
	exactPlusOne.WriteString("event: custom\n")
	for i := 0; i < 3; i++ {
		exactPlusOne.WriteString("data: ")
		exactPlusOne.WriteString(line1MiB)
		exactPlusOne.WriteByte('\n')
	}
	exactPlusOne.WriteString("data: ")
	exactPlusOne.WriteString(strings.Repeat("y", (1<<20)-2))
	exactPlusOne.WriteString("\n\n")

	if err := realtime.ReadSSE(strings.NewReader(exactPlusOne.String()), func(realtime.SSEEvent) bool {
		return true
	}); !errors.Is(err, realtime.ErrSSEEventTooLarge) {
		t.Fatalf("ReadSSE(limit+1) err=%v, want ErrSSEEventTooLarge", err)
	}

	// 4. Separate events each under the limit (combined stream > MaxSSEEventBytes) all succeed,
	// and empty multi-line data preserves newline semantics.
	var multi strings.Builder
	for i := 0; i < 5; i++ {
		multi.WriteString("event: ping\ndata: ")
		multi.WriteString(line1MiB)
		multi.WriteString("\n\n")
	}
	multi.WriteString("data:\ndata:\n\n")
	var gotMulti []realtime.SSEEvent
	if err := realtime.ReadSSE(strings.NewReader(multi.String()), func(ev realtime.SSEEvent) bool {
		gotMulti = append(gotMulti, ev)
		return true
	}); err != nil {
		t.Fatalf("ReadSSE(multiple under-limit frames) failed: %v", err)
	}
	if len(gotMulti) != 6 || gotMulti[5].Data != "\n" {
		t.Fatalf("unexpected multi-frame parse: count=%d last=%q", len(gotMulti), gotMulti[len(gotMulti)-1].Data)
	}
}

func TestStreamManagerSessionExpiredExactMatchingAndOversizedRecovery(t *testing.T) {
	t.Parallel()
	// Part A: Unknown events or non-expired error/unnamed payloads mentioning
	// "SESSION_EXPIRED" must NOT permanently terminate the stream.
	var reqCount atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := reqCount.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		if n == 1 {
			// Unknown events with literal substring or even code field must not kill the session.
			_, _ = w.Write([]byte(
				"event: audit.notice\n" +
					`data: {"summary":"Investigated SESSION_EXPIRED incident"}` + "\n\n" +
					"event: future.status\n" +
					`data: {"code":"SESSION_EXPIRED","detail":"unrelated custom event"}` + "\n\n" +
					"event: error\n" +
					`data: {"code":"RATE_LIMITED","message":"saw SESSION_EXPIRED in user text"}` + "\n\n" +
					`data: {"message":"plain unnamed frame quoting SESSION_EXPIRED"}` + "\n\n" +
					"data: SESSION_EXPIRED\n\n" +
					"event: resource.invalidated\n" +
					`data: {"tenant_id":"ten_1","resource":"room","id":"rm_after_noise"}` + "\n\n",
			))
			if fl != nil {
				fl.Flush()
			}
			// Now trigger an oversized frame (>4 MiB) to verify StreamManager recovers by reconnecting.
			chunk := strings.Repeat("z", 1<<20)
			_, _ = w.Write([]byte("event: room.event\n"))
			for i := 0; i < 5; i++ {
				_, _ = w.Write([]byte("data: " + chunk + "\n"))
			}
			_, _ = w.Write([]byte("\n"))
			if fl != nil {
				fl.Flush()
			}
			return
		}
		// Second connection succeeds and delivers another invalidation to prove recovery.
		_, _ = w.Write([]byte(
			"event: resource.invalidated\n" +
				`data: {"tenant_id":"ten_1","resource":"room","id":"rm_after_oversized"}` + "\n\n",
		))
		if fl != nil {
			fl.Flush()
		}
		<-r.Context().Done()
	}))
	defer ts.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        ts.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	var expired atomic.Int32
	invCh := make(chan string, 4)
	mgr := realtime.NewStreamManager(client, realtime.StreamCallbacks{
		OnInvalidated: func(inv realtime.ResourceInvalidation) {
			invCh <- inv.ID
		},
		OnSessionExpired: func(_, _ string) {
			expired.Add(1)
		},
	}, realtime.StreamOptions{
		BaseBackoff: 50 * time.Millisecond,
		MaxBackoff:  100 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- mgr.Run(ctx) }()

	gotIDs := make([]string, 0, 2)
	for len(gotIDs) < 2 {
		select {
		case id := <-invCh:
			gotIDs = append(gotIDs, id)
		case <-time.After(4 * time.Second):
			t.Fatalf("timed out waiting for invalidations after noise + oversized recovery (got=%v expired=%d state=%s)", gotIDs, expired.Load(), mgr.State())
		}
	}
	if gotIDs[0] != "rm_after_noise" || gotIDs[1] != "rm_after_oversized" {
		t.Fatalf("unexpected invalidation sequence: %v", gotIDs)
	}
	if expired.Load() != 0 || mgr.State() == realtime.StateExpired {
		t.Fatalf("false positive SESSION_EXPIRED triggered: count=%d state=%s", expired.Load(), mgr.State())
	}
	cancel()
	<-done

	// Part B: Structured SESSION_EXPIRED on unnamed ("") or "error" events (flat or nested)
	// MUST still expire the session cleanly.
	structuredCases := []struct {
		name  string
		frame string
	}{
		{
			name:  "error_event_flat",
			frame: "event: error\n" + `data: {"code":"SESSION_EXPIRED","message":"revoked"}` + "\n\n",
		},
		{
			name:  "error_event_nested",
			frame: "event: error\n" + `data: {"error":{"code":"SESSION_EXPIRED","message":"nested revoked"}}` + "\n\n",
		},
		{
			name:  "unnamed_event_flat",
			frame: `data: {"code":"SESSION_EXPIRED","message":"unnamed revoked"}` + "\n\n",
		},
		{
			name:  "unnamed_event_nested",
			frame: `data: {"error":{"code":"SESSION_EXPIRED","message":"unnamed nested"}}` + "\n\n",
		},
	}
	for _, tc := range structuredCases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(tc.frame))
			}))
			defer srv.Close()

			c, err := api.NewClient(api.ClientConfig{
				BaseURL:        srv.URL,
				Mode:           api.AuthModeCompanion,
				Token:          "tok",
				AllowPlainHTTP: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			var gotCode string
			m := realtime.NewStreamManager(c, realtime.StreamCallbacks{
				OnSessionExpired: func(code, _ string) {
					gotCode = code
				},
			}, realtime.StreamOptions{BaseBackoff: 50 * time.Millisecond})

			runCtx, runCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer runCancel()
			if err := m.Run(runCtx); err == nil {
				t.Fatalf("%s: expected session expired error, got nil", tc.name)
			}
			if m.State() != realtime.StateExpired || gotCode != "SESSION_EXPIRED" {
				t.Fatalf("%s: got state=%s code=%q, want expired/SESSION_EXPIRED", tc.name, m.State(), gotCode)
			}
		})
	}
}

func TestStreamManagerPauseRaceBeforeDialNeverConnects(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		pause     func(m *realtime.StreamManager)
		resume    func(m *realtime.StreamManager)
		crossGoro bool
	}{
		{
			name:   "suspend_same_goroutine",
			pause:  func(m *realtime.StreamManager) { m.SetSuspended(true) },
			resume: func(m *realtime.StreamManager) { m.SetSuspended(false) },
		},
		{
			name:   "offline_same_goroutine",
			pause:  func(m *realtime.StreamManager) { m.SetOnline(false) },
			resume: func(m *realtime.StreamManager) { m.SetOnline(true) },
		},
		{
			name:      "suspend_cross_goroutine",
			pause:     func(m *realtime.StreamManager) { m.SetSuspended(true) },
			resume:    func(m *realtime.StreamManager) { m.SetSuspended(false) },
			crossGoro: true,
		},
		{
			name:      "offline_cross_goroutine",
			pause:     func(m *realtime.StreamManager) { m.SetOnline(false) },
			resume:    func(m *realtime.StreamManager) { m.SetOnline(true) },
			crossGoro: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var dials atomic.Int32
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				dials.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				if fl, ok := w.(http.Flusher); ok {
					_, _ = w.Write([]byte(": keepalive\n\n"))
					fl.Flush()
				}
				<-r.Context().Done()
			}))
			defer ts.Close()

			client, err := api.NewClient(api.ClientConfig{
				BaseURL:        ts.URL,
				Mode:           api.AuthModeCompanion,
				Token:          "tok",
				AllowPlainHTTP: true,
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}

			var (
				mgr           *realtime.StreamManager
				pausedOnce    atomic.Bool
				everConnected atomic.Bool
				pausedCh      = make(chan struct{}, 2)
				connectedCh   = make(chan struct{}, 2)
			)

			mgr = realtime.NewStreamManager(client, realtime.StreamCallbacks{
				OnState: func(st realtime.StreamState, _ error) {
					switch st {
					case realtime.StateConnecting:
						if pausedOnce.CompareAndSwap(false, true) {
							if tc.crossGoro {
								done := make(chan struct{})
								go func() {
									tc.pause(mgr)
									close(done)
								}()
								<-done
							} else {
								tc.pause(mgr)
							}
						}
					case realtime.StatePaused:
						select {
						case pausedCh <- struct{}{}:
						default:
						}
					case realtime.StateConnected:
						everConnected.Store(true)
						select {
						case connectedCh <- struct{}{}:
						default:
						}
					}
				},
			}, realtime.StreamOptions{
				BaseBackoff: 50 * time.Millisecond,
				MaxBackoff:  100 * time.Millisecond,
			})

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			doneCh := make(chan error, 1)
			go func() { doneCh <- mgr.Run(ctx) }()

			select {
			case <-pausedCh:
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for StatePaused (state=%s dials=%d)", mgr.State(), dials.Load())
			}

			// Give any erroneously started dial a brief chance to arrive.
			time.Sleep(80 * time.Millisecond)

			if got := dials.Load(); got != 0 {
				t.Fatalf("expected 0 dials while paused, got %d", got)
			}
			if everConnected.Load() {
				t.Fatalf("StreamManager transitioned to StateConnected despite pause")
			}
			if st := mgr.State(); st != realtime.StatePaused {
				t.Fatalf("expected StatePaused, got %s", st)
			}

			// Resuming must recover cleanly and connect.
			tc.resume(mgr)
			select {
			case <-connectedCh:
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for StateConnected after resume (state=%s dials=%d)", mgr.State(), dials.Load())
			}
			if got := dials.Load(); got != 1 {
				t.Fatalf("expected exactly 1 dial after resume, got %d", got)
			}

			cancel()
			select {
			case <-doneCh:
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for Run to stop")
			}
		})
	}
}

func TestStreamManagerPauseDuringReconnectAttemptNeverDialsAgain(t *testing.T) {
	t.Parallel()
	var dials atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := dials.Add(1)
		if n == 1 {
			http.Error(w, "temporary outage", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		<-r.Context().Done()
	}))
	defer ts.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        ts.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	var (
		mgr           *realtime.StreamManager
		pausedOnce    atomic.Bool
		everConnected atomic.Bool
		pausedCh      = make(chan struct{}, 2)
	)
	mgr = realtime.NewStreamManager(client, realtime.StreamCallbacks{
		OnState: func(st realtime.StreamState, _ error) {
			switch st {
			case realtime.StateReconnecting:
				if pausedOnce.CompareAndSwap(false, true) {
					mgr.SetSuspended(true)
				}
			case realtime.StatePaused:
				select {
				case pausedCh <- struct{}{}:
				default:
				}
			case realtime.StateConnected:
				everConnected.Store(true)
			}
		},
	}, realtime.StreamOptions{
		BaseBackoff: 50 * time.Millisecond,
		MaxBackoff:  100 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh := make(chan error, 1)
	go func() { doneCh <- mgr.Run(ctx) }()

	select {
	case <-pausedCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for StatePaused during reconnect (state=%s dials=%d)", mgr.State(), dials.Load())
	}

	time.Sleep(120 * time.Millisecond)

	if got := dials.Load(); got != 1 {
		t.Fatalf("expected only initial failed dial (1), got %d", got)
	}
	if everConnected.Load() {
		t.Fatalf("StreamManager transitioned to StateConnected while suspended")
	}
	if st := mgr.State(); st != realtime.StatePaused {
		t.Fatalf("expected StatePaused, got %s", st)
	}

	cancel()
	<-doneCh
}

func TestStreamManagerExpiresOnRelayPhoneRevocation(t *testing.T) {
	t.Parallel()
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run("OpenSSE_"+code, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
			var dialAttempts atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				dialAttempts.Add(1)
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				wire := relaytransport.NewWSWire(conn)
				defer wire.Close(relaytransport.CloseRefused, code)
				hs, err := noise.NewHandshakeState(noise.Config{
					CipherSuite: relaytransport.CipherSuite,
					Pattern:     noise.HandshakeXK,
					Initiator:   false,
					Prologue:    relaytransport.Prologue(hostKey.Public),
					StaticKeypair: noise.DHKey{
						Private: hostKey.Private,
						Public:  hostKey.Public,
					},
				})
				if err != nil {
					return
				}
				first, err := wire.Read(r.Context())
				if err != nil {
					return
				}
				if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
					return
				}
				second, _, _, err := hs.WriteMessage(nil, nil)
				if err != nil || wire.Write(r.Context(), second) != nil {
					return
				}
				third, err := wire.Read(r.Context())
				if err != nil {
					return
				}
				_, _, sendCipher, err := hs.ReadMessage(nil, third)
				if err != nil {
					return
				}
				welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{Type: "error", Code: code})
				ct, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
				if err == nil {
					_ = wire.Write(r.Context(), ct)
				}
			}))
			defer srv.Close()

			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
			client, err := api.NewClient(api.ClientConfig{
				Mode:            api.AuthModeRelay,
				LANNoiseURLs:    []string{wsURL},
				HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
				PhonePrivateKey: phoneKey.Private,
			})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = client.Close() }()

			var expiredCode string
			mgr := realtime.NewStreamManager(client, realtime.StreamCallbacks{
				OnSessionExpired: func(c, _ string) {
					expiredCode = c
				},
			}, realtime.StreamOptions{BaseBackoff: 30 * time.Millisecond})

			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := mgr.Run(ctx); err == nil {
				t.Fatalf("expected StreamManager.Run to return revocation error for %s", code)
			}
			if mgr.State() != realtime.StateExpired || expiredCode != code {
				t.Fatalf("got state=%s expiredCode=%q, want expired/%s", mgr.State(), expiredCode, code)
			}
			if got := dialAttempts.Load(); got != 1 {
				t.Fatalf("expected StreamManager to stop after 1 revoked dial, got %d", got)
			}
		})
	}
}

func TestRunPresentationTrackerEvictsLRUBeyondCap(t *testing.T) {
	t.Parallel()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"event_ordinal":1,"type":"step","title":"ok"}],"published_through_ordinal":1}`))
	}))
	defer ts.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        ts.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	tracker := realtime.NewRunPresentationTracker(client, nil)
	ctx := context.Background()

	// Fill to the 64-run cap.
	for i := 1; i <= 64; i++ {
		runID := fmt.Sprintf("run_%03d", i)
		if err := tracker.SyncRun(ctx, "room_1", runID); err != nil {
			t.Fatalf("SyncRun(%s): %v", runID, err)
		}
		if got := tracker.LastOrdinal(runID); got != 1 {
			t.Fatalf("LastOrdinal(%s) = %d, want 1", runID, got)
		}
	}

	// Touch run_001 so it becomes MRU and run_002 becomes LRU.
	if err := tracker.SyncRun(ctx, "room_1", "run_001"); err != nil {
		t.Fatalf("SyncRun(run_001 touch): %v", err)
	}

	// Inserting run_065 must evict run_002 while keeping run_001 and run_065.
	if err := tracker.SyncRun(ctx, "room_1", "run_065"); err != nil {
		t.Fatalf("SyncRun(run_065): %v", err)
	}
	if got := tracker.LastOrdinal("run_002"); got != 0 {
		t.Fatalf("expected LRU run_002 to be evicted (ordinal 0), got %d", got)
	}
	if got := tracker.LastOrdinal("run_001"); got != 1 {
		t.Fatalf("expected recently touched run_001 to stay tracked (ordinal 1), got %d", got)
	}
	if got := tracker.LastOrdinal("run_065"); got != 1 {
		t.Fatalf("expected new run_065 to be tracked (ordinal 1), got %d", got)
	}

	// Concurrent SyncRun + LastOrdinal calls stay race-free and keep old entries evicted.
	var wg sync.WaitGroup
	for i := 66; i <= 110; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("run_%03d", idx)
			_ = tracker.SyncRun(ctx, "room_1", id)
			_ = tracker.LastOrdinal(id)
		}(i)
	}
	wg.Wait()

	trackedCount := 0
	for i := 1; i <= 110; i++ {
		if tracker.LastOrdinal(fmt.Sprintf("run_%03d", i)) > 0 {
			trackedCount++
		}
	}
	if trackedCount > 64 {
		t.Fatalf("expected tracked runs bounded to <= 64, got %d", trackedCount)
	}
}

func TestVoiceSessionStreamRunOnceUnblocksOnContextCancel(t *testing.T) {
	t.Parallel()
	releaseServer := make(chan struct{})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("event: voice.ready\ndata: {}\n\n"))
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		// Deliberately ignore r.Context().Done() to simulate an idle/non-responsive
		// stream where only client-side resp.Body.Close() unblocks ReadSSE.
		<-releaseServer
	}))
	defer func() {
		close(releaseServer)
		ts.Close()
	}()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        ts.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	readyCh := make(chan struct{}, 1)
	vs := realtime.NewVoiceSessionStream(client, "vs_cancel", realtime.VoiceStreamCallbacks{
		OnReady: func() {
			select {
			case readyCh <- struct{}{}:
			default:
			}
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- vs.RunOnce(ctx)
	}()

	select {
	case <-readyCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for voice.ready")
	}

	cancel()
	select {
	case runErr := <-done:
		if !errors.Is(runErr, context.Canceled) {
			t.Fatalf("expected context.Canceled when RunOnce is canceled while idle, got %v", runErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("VoiceSessionStream.RunOnce did not unblock promptly on context cancellation")
	}

	// Clean server EOF while ctx is still active must still return nil.
	eofSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("event: voice.ready\ndata: {}\n\n"))
	}))
	defer eofSrv.Close()

	eofClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        eofSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient(eof): %v", err)
	}
	var eofReady atomic.Bool
	eofVS := realtime.NewVoiceSessionStream(eofClient, "vs_eof", realtime.VoiceStreamCallbacks{
		OnReady: func() { eofReady.Store(true) },
	})
	if err := eofVS.RunOnce(context.Background()); err != nil {
		t.Fatalf("expected nil on clean server EOF with active ctx, got %v", err)
	}
	if !eofReady.Load() {
		t.Fatal("expected voice.ready callback before clean EOF")
	}
}

func TestVoiceSessionStreamRunOnceCancelOverRelayAlwaysReturnsContextCanceled(t *testing.T) {
	t.Parallel()
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite: relaytransport.CipherSuite,
			Pattern:     noise.HandshakeXK,
			Initiator:   false,
			Prologue:    relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{
				Private: hostKey.Private,
				Public:  hostKey.Public,
			},
		})
		if err != nil {
			return
		}
		first, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil || wire.Write(r.Context(), second) != nil {
			return
		}
		third, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		_, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		welcomeRaw, _ := json.Marshal(relaytransport.WelcomePayload{Type: "welcome", PhoneID: "phone_voice_cancel"})
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeRaw)
		if err != nil || wire.Write(r.Context(), welcomeCT) != nil {
			return
		}

		sendFrame := func(kind relaytransport.FrameType, stream uint32, payload []byte) error {
			encoded, err := relaytransport.EncodeFrame(kind, stream, payload)
			if err != nil {
				return err
			}
			ct, err := sendCipher.Encrypt(nil, nil, encoded)
			if err != nil {
				return err
			}
			return wire.Write(r.Context(), ct)
		}

		for {
			ct, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			plain, err := recvCipher.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := relaytransport.DecodeFrame(plain)
			if err != nil {
				return
			}
			if f.Kind == relaytransport.FrameRequest {
				var reqHead relaytransport.RequestHead
				_ = json.Unmarshal(f.Payload, &reqHead)
				respHead, _ := json.Marshal(relaytransport.ResponseHead{
					Status:  http.StatusOK,
					Headers: map[string][]string{"Content-Type": {"text/event-stream"}},
				})
				if err := sendFrame(relaytransport.FrameResponse, f.Stream, respHead); err != nil {
					return
				}
				if err := sendFrame(relaytransport.FrameData, f.Stream, []byte("event: voice.ready\ndata: {}\n\n")); err != nil {
					return
				}
				if strings.Contains(reqHead.Path, "vs_relay_eof") {
					if err := sendFrame(relaytransport.FrameEnd, f.Stream, nil); err != nil {
						return
					}
				}
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	client, err := api.NewClient(api.ClientConfig{
		Mode:            api.AuthModeRelay,
		LANNoiseURLs:    []string{wsURL},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close() }()

	const iterations = 50
	for i := range iterations {
		readyCh := make(chan struct{}, 1)
		vs := realtime.NewVoiceSessionStream(client, "vs_relay_cancel", realtime.VoiceStreamCallbacks{
			OnReady: func() {
				select {
				case readyCh <- struct{}{}:
				default:
				}
			},
		})
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() {
			done <- vs.RunOnce(ctx)
		}()

		select {
		case <-readyCh:
		case <-time.After(2 * time.Second):
			cancel()
			t.Fatalf("iter %d: timed out waiting for voice.ready", i)
		}

		cancel()
		select {
		case runErr := <-done:
			if !errors.Is(runErr, context.Canceled) {
				t.Fatalf("iter %d: RunOnce returned %v after cancel over relay, want context.Canceled", i, runErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("iter %d: RunOnce did not unblock promptly on cancel over relay", i)
		}
	}

	// Clean server EOF over relay while ctx.Err() == nil must preserve nil return.
	var relayEOFReady atomic.Bool
	eofVS := realtime.NewVoiceSessionStream(client, "vs_relay_eof", realtime.VoiceStreamCallbacks{
		OnReady: func() { relayEOFReady.Store(true) },
	})
	if err := eofVS.RunOnce(context.Background()); err != nil {
		t.Fatalf("RunOnce clean relay EOF returned %v, want nil", err)
	}
	if !relayEOFReady.Load() {
		t.Fatal("expected voice.ready callback before clean relay EOF")
	}
}
