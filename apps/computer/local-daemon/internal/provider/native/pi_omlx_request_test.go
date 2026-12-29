package native

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeOMLXController struct {
	mu           sync.Mutex
	samples      []OMLXPrefillSample
	sampleIdx    int
	pollErr      error
	pollCalls    atomic.Int32
	pollBaseURL  string
	abortCalls   atomic.Int32
	abortBaseURL string
	abortServed  string
	abortReqID   string
	abortCtxErr  error
	abortDone    chan struct{}
}

func (f *fakeOMLXController) PollPrefill(_ context.Context, baseURL, requestID string) (OMLXPrefillSample, bool, error) {
	f.pollCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pollBaseURL = baseURL
	if f.pollErr != nil {
		return OMLXPrefillSample{}, false, f.pollErr
	}
	if len(f.samples) == 0 {
		return OMLXPrefillSample{}, false, nil
	}
	idx := f.sampleIdx
	if idx >= len(f.samples) {
		idx = len(f.samples) - 1
	} else {
		f.sampleIdx++
	}
	s := f.samples[idx]
	if s.RequestID != "" && s.RequestID != requestID {
		return OMLXPrefillSample{}, false, nil
	}
	return s, true, nil
}

func (f *fakeOMLXController) AbortRequest(ctx context.Context, baseURL, servedID, requestID string) error {
	f.abortCalls.Add(1)
	f.mu.Lock()
	f.abortBaseURL = baseURL
	f.abortServed = servedID
	f.abortReqID = requestID
	f.abortCtxErr = ctx.Err()
	done := f.abortDone
	f.mu.Unlock()
	if done != nil {
		select {
		case <-done:
		default:
			close(done)
		}
	}
	return nil
}

func TestPiTurnOMLXPrefillPollMonotonicAndStopsOnFirstToken(t *testing.T) {
	origInterval := omlxPrefillPollInterval
	origTimeout := omlxPrefillPollRequestTimeout
	omlxPrefillPollInterval = 10 * time.Millisecond
	omlxPrefillPollRequestTimeout = 100 * time.Millisecond
	t.Cleanup(func() {
		omlxPrefillPollInterval = origInterval
		omlxPrefillPollRequestTimeout = origTimeout
	})

	ctrl := &fakeOMLXController{
		samples: []OMLXPrefillSample{
			{RequestID: "req-100", Processed: 400, Total: 2000, Speed: 900, Phase: "prefill"},
			// Regressive sample must be clamped monotonically to 400.
			{RequestID: "req-100", Processed: 250, Total: 2000, Speed: 900, Phase: "prefill"},
			{RequestID: "req-100", Processed: 1500, Total: 2000, Speed: 950, Phase: "prefill"},
		},
	}

	turn := newTestPiTurn(t)
	turn.localEngine = "omlx"
	turn.omlxController = ctrl
	turn.omlxPrefillEnabled = true
	turn.mu.Lock()
	turn.active = true
	turn.prefillPending = true
	turn.mu.Unlock()

	payload, _ := json.Marshal(piOMLXRequestMeta{
		State:     "started",
		RequestID: "req-100",
		Model:     "Qwen3.5-9B",
		BaseURL:   "http://127.0.0.1:8000",
	})
	turn.observeOMLXRequest(string(payload))

	var collected []*PrefillProgress
	deadline := time.After(2 * time.Second)
	for len(collected) < 3 {
		select {
		case ev := <-turn.events:
			if ev.Kind == EventPrefillProgress && ev.PrefillProgress != nil {
				collected = append(collected, ev.PrefillProgress)
			}
		case <-deadline:
			t.Fatalf("timed out waiting for 3 prefill events, got %d", len(collected))
		}
	}

	if collected[0].Done != 400 || collected[0].Total != 2000 || *collected[0].Percent != 20 {
		t.Fatalf("sample 0 = %+v, want done=400 total=2000 pct=20", collected[0])
	}
	if collected[1].Done != 400 || *collected[1].Percent != 20 {
		t.Fatalf("regressive sample 1 must clamp monotonically to 400/20%%, got %+v", collected[1])
	}
	if collected[2].Done != 1500 || *collected[2].Percent != 75 {
		t.Fatalf("sample 2 = %+v, want done=1500 pct=75", collected[2])
	}

	// First output delta stops polling immediately and ensures zero goroutine leak.
	turn.apply(piAssistantUpdateFrame(t, map[string]any{"type": "text_delta", "delta": "Hello"}), time.Now())
	turn.stopAndWaitOMLXPrefillPoll()

	pollsAfterFirstToken := ctrl.pollCalls.Load()
	time.Sleep(35 * time.Millisecond)
	if ctrl.pollCalls.Load() != pollsAfterFirstToken {
		t.Fatalf("poller kept polling after first token: before=%d after=%d", pollsAfterFirstToken, ctrl.pollCalls.Load())
	}
}

func TestPiTurnOMLXPrefillPollOlderOMLXZeroFakeProgress(t *testing.T) {
	origInterval := omlxPrefillPollInterval
	omlxPrefillPollInterval = 10 * time.Millisecond
	t.Cleanup(func() { omlxPrefillPollInterval = origInterval })

	ctrl := &fakeOMLXController{pollErr: ErrOMLXAdminUnsupported}
	turn := newTestPiTurn(t)
	turn.localEngine = "omlx"
	turn.omlxController = ctrl
	turn.omlxPrefillEnabled = true
	turn.mu.Lock()
	turn.active = true
	turn.prefillPending = true
	turn.mu.Unlock()

	payload, _ := json.Marshal(piOMLXRequestMeta{
		State:     "started",
		RequestID: "req-old-omlx",
		Model:     "Qwen3.5-9B",
		BaseURL:   "http://127.0.0.1:8000",
	})
	turn.observeOMLXRequest(string(payload))

	// Wait for poller to exit after first ErrOMLXAdminUnsupported.
	turn.omlxPollWG.Wait()
	if ctrl.pollCalls.Load() != 1 {
		t.Fatalf("expected poller to stop after 1 ErrOMLXAdminUnsupported, got %d polls", ctrl.pollCalls.Load())
	}
	if evs := piDrainEmitted(turn); len(evs) != 0 {
		t.Fatalf("older oMLX must emit zero fake progress events, got %+v", evs)
	}
}

func TestPiTurnOMLXPrefillPollStopsImmediatelyOnFirstError(t *testing.T) {
	origInterval := omlxPrefillPollInterval
	omlxPrefillPollInterval = 10 * time.Millisecond
	t.Cleanup(func() { omlxPrefillPollInterval = origInterval })

	for _, tc := range []struct {
		name string
		err  error
	}{
		{"transport_error", errors.New("dial tcp 127.0.0.1:8000: connection refused")},
		{"decode_error", errors.New("invalid character 'x' looking for beginning of value")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctrl := &fakeOMLXController{pollErr: tc.err}
			turn := newTestPiTurn(t)
			turn.localEngine = "omlx"
			turn.omlxController = ctrl
			turn.omlxPrefillEnabled = true
			turn.mu.Lock()
			turn.active = true
			turn.prefillPending = true
			turn.mu.Unlock()

			payload, _ := json.Marshal(piOMLXRequestMeta{
				State:     "started",
				RequestID: "req-err-1",
				Model:     "Qwen3.5-9B-MLX-4bit",
				BaseURL:   "http://127.0.0.1:8000",
			})
			turn.observeOMLXRequest(string(payload))

			turn.omlxPollWG.Wait()
			if got := ctrl.pollCalls.Load(); got != 1 {
				t.Fatalf("%s: expected immediate stop after 1 poll error, got %d polls", tc.name, got)
			}
			if evs := piDrainEmitted(turn); len(evs) != 0 {
				t.Fatalf("%s: expected 0 progress events on error, got %+v", tc.name, evs)
			}
		})
	}
}

func TestPiTurnOMLXPrefillPollRejectsNonLoopbackAndTraversal(t *testing.T) {
	origInterval := omlxPrefillPollInterval
	omlxPrefillPollInterval = 10 * time.Millisecond
	t.Cleanup(func() { omlxPrefillPollInterval = origInterval })

	ctrl := &fakeOMLXController{
		samples: []OMLXPrefillSample{{RequestID: "req-1", Processed: 100, Total: 1000}},
	}
	turn := newTestPiTurn(t)
	turn.localEngine = "omlx"
	turn.omlxController = ctrl
	turn.omlxPrefillEnabled = true
	turn.mu.Lock()
	turn.active = true
	turn.prefillPending = true
	turn.mu.Unlock()

	for _, meta := range []piOMLXRequestMeta{
		{State: "started", RequestID: "req-1", Model: "qwen", BaseURL: "http://192.168.1.50:8000"},
		{State: "started", RequestID: "../unload", Model: "qwen", BaseURL: "http://127.0.0.1:8000"},
		{State: "started", RequestID: "req/bad", Model: "qwen", BaseURL: "http://127.0.0.1:8000"},
	} {
		raw, _ := json.Marshal(meta)
		turn.observeOMLXRequest(string(raw))
	}
	turn.stopAndWaitOMLXPrefillPoll()
	if ctrl.pollCalls.Load() != 0 {
		t.Fatalf("expected 0 polls for invalid/non-loopback request metadata, got %d", ctrl.pollCalls.Load())
	}
}

func TestPiTurnOMLXAbortOnCancelAndDisarmOnEnd(t *testing.T) {
	ctrl := &fakeOMLXController{abortDone: make(chan struct{})}
	turn := newTestPiTurn(t)
	turn.localEngine = "omlx"
	turn.omlxController = ctrl
	turn.mu.Lock()
	turn.active = true
	turn.mu.Unlock()

	startRaw, _ := json.Marshal(piOMLXRequestMeta{
		State:     "started",
		RequestID: "req-abort-1",
		Model:     "Qwen3.5-9B-MLX-4bit",
		BaseURL:   "http://127.0.0.1:8000",
	})
	turn.observeOMLXRequest(string(startRaw))

	// First token stops prefill poll, but MUST keep abort armed during generation.
	firstTokRaw, _ := json.Marshal(piOMLXRequestMeta{
		State:     "first_token",
		RequestID: "req-abort-1",
	})
	turn.observeOMLXRequest(string(firstTokRaw))

	// Cancel parent context, then trigger abortActiveOMLXRequest (as drive() does).
	turn.cancel()
	turn.abortActiveOMLXRequest()
	// Second call must be idempotent no-op.
	turn.abortActiveOMLXRequest()

	select {
	case <-ctrl.abortDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for detached AbortRequest call")
	}

	ctrl.mu.Lock()
	if ctrl.abortCalls.Load() != 1 {
		ctrl.mu.Unlock()
		t.Fatalf("abortCalls = %d, want 1", ctrl.abortCalls.Load())
	}
	if ctrl.abortBaseURL != "http://127.0.0.1:8000" || ctrl.abortServed != "Qwen3.5-9B-MLX-4bit" || ctrl.abortReqID != "req-abort-1" {
		ctrl.mu.Unlock()
		t.Fatalf("unexpected abort args: base=%q served=%q req=%q", ctrl.abortBaseURL, ctrl.abortServed, ctrl.abortReqID)
	}
	if ctrl.abortCtxErr != nil {
		ctrl.mu.Unlock()
		t.Fatalf("AbortRequest context must be detached from cancelled runCtx, got err=%v", ctrl.abortCtxErr)
	}
	ctrl.mu.Unlock()

	// Normal completion disarms abort so no abort fires after message_end or later defer cancel().
	ctrl2 := &fakeOMLXController{}
	turn2 := newTestPiTurn(t)
	turn2.localEngine = "omlx"
	turn2.omlxController = ctrl2
	turn2.mu.Lock()
	turn2.active = true
	turn2.mu.Unlock()
	turn2.observeOMLXRequest(string(startRaw))
	turn2.apply(piMessageEndFrame(t, "assistant"), time.Now())
	turn2.cancel()
	turn2.abortActiveOMLXRequest()
	time.Sleep(25 * time.Millisecond)
	if ctrl2.abortCalls.Load() != 0 {
		t.Fatalf("expected 0 aborts after normal message_end, got %d", ctrl2.abortCalls.Load())
	}
}

func TestPiTurnOMLXAbortCancelRaceWithAgentEndAndSettled(t *testing.T) {
	t.Run("cancel_followed_immediately_by_agent_end_and_settled_aborts_exactly_once", func(t *testing.T) {
		ctrl := &fakeOMLXController{abortDone: make(chan struct{})}
		turn := newTestPiTurn(t)
		turn.localEngine = "omlx"
		turn.omlxController = ctrl
		turn.mu.Lock()
		turn.active = true
		turn.mu.Unlock()

		startRaw, _ := json.Marshal(piOMLXRequestMeta{
			State:     "started",
			RequestID: "req-race-settled",
			Model:     "Qwen3.5-9B-MLX-4bit",
			BaseURL:   "http://127.0.0.1:8000",
		})
		turn.observeOMLXRequest(string(startRaw))

		// Cancel runCtx and immediately emit agent_end + agent_settled BEFORE
		// drive()/runTurn() reaches abortActiveOMLXRequest().
		turn.cancel()
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.apply(piEventFrame{Type: "agent_settled", Aborted: true}, now)
		turn.abortActiveOMLXRequest()

		select {
		case <-ctrl.abortDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for single-request /abort after cancel + agent_end/agent_settled race")
		}
		time.Sleep(25 * time.Millisecond)

		ctrl.mu.Lock()
		defer ctrl.mu.Unlock()
		if got := ctrl.abortCalls.Load(); got != 1 {
			t.Fatalf("abortCalls = %d, want exactly 1", got)
		}
		if ctrl.abortBaseURL != "http://127.0.0.1:8000" || ctrl.abortServed != "Qwen3.5-9B-MLX-4bit" || ctrl.abortReqID != "req-race-settled" {
			t.Fatalf("unexpected abort args: base=%q served=%q req=%q", ctrl.abortBaseURL, ctrl.abortServed, ctrl.abortReqID)
		}
		if ctrl.abortCtxErr != nil {
			t.Fatalf("AbortRequest ctx must be detached, got %v", ctrl.abortCtxErr)
		}
	})

	t.Run("cancel_followed_immediately_by_ended_status_aborts_exactly_once", func(t *testing.T) {
		ctrl := &fakeOMLXController{abortDone: make(chan struct{})}
		turn := newTestPiTurn(t)
		turn.localEngine = "omlx"
		turn.omlxController = ctrl
		turn.mu.Lock()
		turn.active = true
		turn.mu.Unlock()

		startRaw, _ := json.Marshal(piOMLXRequestMeta{
			State:     "started",
			RequestID: "req-race-ended",
			Model:     "Qwen3.5-9B-MLX-4bit",
			BaseURL:   "http://127.0.0.1:8000",
		})
		endedRaw, _ := json.Marshal(piOMLXRequestMeta{
			State:     "ended",
			RequestID: "req-race-ended",
		})
		turn.observeOMLXRequest(string(startRaw))
		turn.cancel()
		turn.observeOMLXRequest(string(endedRaw))

		select {
		case <-ctrl.abortDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for single-request /abort after cancel + ended race")
		}
		time.Sleep(25 * time.Millisecond)
		if got := ctrl.abortCalls.Load(); got != 1 {
			t.Fatalf("abortCalls = %d, want exactly 1", got)
		}
	})

	t.Run("normal_completion_agent_end_and_settled_disarms_zero_aborts", func(t *testing.T) {
		ctrl := &fakeOMLXController{}
		turn := newTestPiTurn(t)
		turn.localEngine = "omlx"
		turn.omlxController = ctrl
		turn.mu.Lock()
		turn.active = true
		turn.mu.Unlock()

		startRaw, _ := json.Marshal(piOMLXRequestMeta{
			State:     "started",
			RequestID: "req-normal-done",
			Model:     "Qwen3.5-9B-MLX-4bit",
			BaseURL:   "http://127.0.0.1:8000",
		})
		turn.observeOMLXRequest(string(startRaw))

		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.apply(piEventFrame{Type: "agent_settled"}, now)
		// Simulate defer cancel() at end of turn after normal settlement.
		turn.cancel()
		time.Sleep(25 * time.Millisecond)
		if got := ctrl.abortCalls.Load(); got != 0 {
			t.Fatalf("normal completion must dispatch 0 aborts even after defer cancel(), got %d", got)
		}
	})
}

func TestPiTurnOMLXStaleEndedDoesNotStopNewerPrefillPoll(t *testing.T) {
	origInterval := omlxPrefillPollInterval
	origTimeout := omlxPrefillPollRequestTimeout
	omlxPrefillPollInterval = 10 * time.Millisecond
	omlxPrefillPollRequestTimeout = 100 * time.Millisecond
	t.Cleanup(func() {
		omlxPrefillPollInterval = origInterval
		omlxPrefillPollRequestTimeout = origTimeout
	})

	ctrl := &fakeOMLXController{
		samples: []OMLXPrefillSample{
			{RequestID: "req-new", Processed: 300, Total: 1000, Speed: 800, Phase: "prefill"},
			{RequestID: "req-new", Processed: 700, Total: 1000, Speed: 850, Phase: "prefill"},
		},
	}

	turn := newTestPiTurn(t)
	turn.localEngine = "omlx"
	turn.omlxController = ctrl
	turn.omlxPrefillEnabled = true
	turn.mu.Lock()
	turn.active = true
	turn.prefillPending = true
	turn.mu.Unlock()

	oldStart, _ := json.Marshal(piOMLXRequestMeta{
		State:     "started",
		RequestID: "req-old",
		Model:     "Qwen3.5-9B-MLX-4bit",
		BaseURL:   "http://127.0.0.1:8000",
	})
	newStart, _ := json.Marshal(piOMLXRequestMeta{
		State:     "started",
		RequestID: "req-new",
		Model:     "Qwen3.5-9B-MLX-4bit",
		BaseURL:   "http://127.0.0.1:8000",
	})
	oldEnded, _ := json.Marshal(piOMLXRequestMeta{
		State:     "ended",
		RequestID: "req-old",
	})
	oldFirstTok, _ := json.Marshal(piOMLXRequestMeta{
		State:     "first_token",
		RequestID: "req-old",
	})

	turn.observeOMLXRequest(string(oldStart))
	turn.observeOMLXRequest(string(newStart))

	// Feed out-of-order stale ended + first_token frames for req-old immediately
	// while req-new is active and polling.
	turn.observeOMLXRequest(string(oldEnded))
	turn.observeOMLXRequest(string(oldFirstTok))

	turn.mu.Lock()
	activeID := ""
	if turn.activeOMLXReq != nil {
		activeID = turn.activeOMLXReq.requestID
	}
	turn.mu.Unlock()
	if activeID != "req-new" {
		t.Fatalf("activeOMLXReq = %q, want req-new to remain active after stale req-old ended", activeID)
	}

	// req-new's prefill poller MUST continue running and emit both progress samples.
	var collected []*PrefillProgress
	deadline := time.After(2 * time.Second)
	for len(collected) < 2 {
		select {
		case ev := <-turn.events:
			if ev.Kind == EventPrefillProgress && ev.PrefillProgress != nil {
				collected = append(collected, ev.PrefillProgress)
			}
		case <-deadline:
			t.Fatalf("stale req-old ended killed req-new prefill poller; got only %d progress events", len(collected))
		}
	}
	if collected[0].Done != 300 || collected[1].Done != 700 {
		t.Fatalf("unexpected req-new prefill samples: %+v, %+v", collected[0], collected[1])
	}

	turn.clearActiveOMLXRequest()
	turn.stopAndWaitOMLXPrefillPoll()
}

func TestPiTurnOMLXPreservesMountedPublishedBaseURL(t *testing.T) {
	origInterval := omlxPrefillPollInterval
	origTimeout := omlxPrefillPollRequestTimeout
	omlxPrefillPollInterval = 10 * time.Millisecond
	omlxPrefillPollRequestTimeout = 100 * time.Millisecond
	t.Cleanup(func() {
		omlxPrefillPollInterval = origInterval
		omlxPrefillPollRequestTimeout = origTimeout
	})

	for _, tc := range []struct {
		name    string
		baseURL string
	}{
		{name: "root_v1", baseURL: "http://127.0.0.1:8000/v1"},
		{name: "mounted_custom_v1", baseURL: "http://127.0.0.1:8000/custom/v1/v1"},
		{name: "mounted_custom_V1", baseURL: "http://127.0.0.1:8000/custom/V1/v1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctrl := &fakeOMLXController{
				samples: []OMLXPrefillSample{
					{RequestID: "req-mount-1", Processed: 250, Total: 1000, Speed: 850, Phase: "prefill"},
				},
				abortDone: make(chan struct{}),
			}
			turn := newTestPiTurn(t)
			turn.localEngine = "omlx"
			turn.omlxController = ctrl
			turn.omlxPrefillEnabled = true
			turn.mu.Lock()
			turn.active = true
			turn.prefillPending = true
			turn.mu.Unlock()

			payload, _ := json.Marshal(piOMLXRequestMeta{
				State:     "started",
				RequestID: "req-mount-1",
				Model:     "Qwen3.5-9B",
				BaseURL:   tc.baseURL,
			})
			turn.observeOMLXRequest(string(payload))

			deadline := time.After(2 * time.Second)
			gotProgress := false
			for !gotProgress {
				select {
				case ev := <-turn.events:
					if ev.Kind == EventPrefillProgress && ev.PrefillProgress != nil {
						gotProgress = true
					}
				case <-deadline:
					t.Fatalf("%s: timed out waiting for prefill progress", tc.name)
				}
			}

			turn.cancel()
			turn.abortActiveOMLXRequest()
			turn.stopAndWaitOMLXPrefillPoll()

			select {
			case <-ctrl.abortDone:
			case <-time.After(2 * time.Second):
				t.Fatalf("%s: timed out waiting for abort", tc.name)
			}

			ctrl.mu.Lock()
			gotPollBase := ctrl.pollBaseURL
			gotAbortBase := ctrl.abortBaseURL
			ctrl.mu.Unlock()
			if gotPollBase != tc.baseURL {
				t.Fatalf("%s: PollPrefill baseURL = %q, want %q", tc.name, gotPollBase, tc.baseURL)
			}
			if gotAbortBase != tc.baseURL {
				t.Fatalf("%s: AbortRequest baseURL = %q, want %q", tc.name, gotAbortBase, tc.baseURL)
			}
		})
	}
}
