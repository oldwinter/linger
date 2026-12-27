package native

import (
	"context"
	"encoding/json"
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
	abortCalls   atomic.Int32
	abortBaseURL string
	abortServed  string
	abortReqID   string
	abortCtxErr  error
	abortDone    chan struct{}
}

func (f *fakeOMLXController) PollPrefill(_ context.Context, _, requestID string) (OMLXPrefillSample, bool, error) {
	f.pollCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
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
		Model:     "mlx-community/Qwen3.5-9B",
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
	defer ctrl.mu.Unlock()
	if ctrl.abortCalls.Load() != 1 {
		t.Fatalf("abortCalls = %d, want 1", ctrl.abortCalls.Load())
	}
	if ctrl.abortBaseURL != "http://127.0.0.1:8000" || ctrl.abortServed != "mlx-community/Qwen3.5-9B" || ctrl.abortReqID != "req-abort-1" {
		t.Fatalf("unexpected abort args: base=%q served=%q req=%q", ctrl.abortBaseURL, ctrl.abortServed, ctrl.abortReqID)
	}
	if ctrl.abortCtxErr != nil {
		t.Fatalf("AbortRequest context must be detached from cancelled runCtx, got err=%v", ctrl.abortCtxErr)
	}

	// Normal completion disarms abort so no abort fires after message_end.
	ctrl2 := &fakeOMLXController{}
	turn2 := newTestPiTurn(t)
	turn2.localEngine = "omlx"
	turn2.omlxController = ctrl2
	turn2.mu.Lock()
	turn2.active = true
	turn2.mu.Unlock()
	turn2.observeOMLXRequest(string(startRaw))
	turn2.apply(piMessageEndFrame(t, "assistant"), time.Now())
	turn2.abortActiveOMLXRequest()
	time.Sleep(20 * time.Millisecond)
	if ctrl2.abortCalls.Load() != 0 {
		t.Fatalf("expected 0 aborts after normal message_end, got %d", ctrl2.abortCalls.Load())
	}
}
