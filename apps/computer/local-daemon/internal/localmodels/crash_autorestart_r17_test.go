package localmodels

import (
	"context"
	"errors"
	"testing"
	"time"
)

// P1 (direct backend): cancelling LoadModel while private recovery is
// in stopForRecovery's SIGINT wait must clear the still-owned private
// deliberateStop before returning ctx.Err() — otherwise every later
// live load is falsely refused as deliberately stopped even though no
// external Stop ever happened.
func TestR17CancelDuringRecoveryStopClearsPrivateFlag(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "1500", "LINGER_FAKE_OMLX_TWO_MODELS": "1", "GORACE": "atexit_sleep_ms=0"})
	b.mu.Lock()
	b.cfg.ReadyTimeout = 250 * time.Millisecond
	b.readyPollInterval = 15 * time.Millisecond
	b.mu.Unlock()
	ctx, done := context.WithTimeout(context.Background(), 180*time.Second)
	defer done()
	defer b.Close(ctx)
	s, _, err := b.Snapshot(ctx, time.Now())
	if err != nil || len(s.Models) != 2 {
		t.Fatalf("snapshot: %v", err)
	}
	a, c := s.Models[0].ID, s.Models[1].ID
	if err := b.UnloadModel(ctx, c); err != nil {
		t.Fatal(err)
	}
	fakeOMLXControl(t, b, "/__control__/health?state=503")
	gen, _ := b.ProcessGenerationAndExited()
	req, cancel := context.WithCancel(ctx)
	defer cancel()
	res := make(chan error, 1)
	go func() { res <- b.LoadModel(req, c) }()
	for {
		b.mu.Lock()
		// Durable sync: recoveryStopGen persists after the recovery stop
		// completes (the transient deliberateStop window is unobservably
		// short on Windows where the child terminates immediately).
		active := b.recoveryStopGen > gen
		b.mu.Unlock()
		if active {
			break
		}
		select {
		case err := <-res:
			t.Fatalf("unexpected early result: %v", err)
		case <-ctx.Done():
			t.Fatal("no recovery stop")
		case <-time.After(2 * time.Millisecond):
		}
	}
	cancel()
	first := <-res
	b.mu.Lock()
	deliberate, external := b.deliberateStop, b.externalStopGen
	// Restore a generous cold-boot ReadyTimeout before spawning the fresh
	// replacement child so heavy parallel -race CPU load never trips the
	// 250ms 503-phase readiness budget used above.
	b.cfg.ReadyTimeout = 15 * time.Second
	b.mu.Unlock()
	retryA := b.LoadModel(ctx, a)
	retryB := b.LoadModel(ctx, c)
	t.Logf("first=%v deliberate=%v externalGen=%d retryA=%v retryB=%v", first, deliberate, external, retryA, retryB)
	if !errors.Is(first, context.Canceled) {
		t.Fatalf("expected caller cancellation: %v", first)
	}
	if external != 0 || deliberate || retryA != nil || retryB != nil {
		t.Fatal("recovery canceled without external Stop must allow fresh live loads")
	}
}

// P1 (Library.Act): a manual load during automatic recovery's private
// stop cancels the attempt; the still-owned private deliberateStop must
// be cleared so the manual load and later live loads of both models
// succeed (no external Stop ever occurred).
func TestR17ManualLoadDuringAutoRecoveryStop(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "1500", "LINGER_FAKE_OMLX_TWO_MODELS": "1", "GORACE": "atexit_sleep_ms=0"})
	b.mu.Lock()
	b.readyPollInterval = 15 * time.Millisecond
	b.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	s, _, err := b.Snapshot(ctx, time.Now())
	if err != nil || len(s.Models) != 2 {
		t.Fatal(err)
	}
	a, c := s.Models[0].ID, s.Models[1].ID
	if e := b.UnloadModel(ctx, c); e != nil {
		t.Fatal(e)
	}
	clock := newTestClock(time.Now())
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, b, clock, timers)
	snap := lib.Refresh(ctx)
	if len(snap.Models) != 2 || snap.Models[0].State != "loaded" || snap.Models[1].State != "idle" {
		t.Fatal(snap.Models)
	}
	fakeOMLXControl(t, b, "/__control__/health?state=503")
	for i := 0; i < 3; i++ {
		lib.Refresh(ctx)
	}
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	for {
		b.mu.Lock()
		active := b.recoveryStopGen != 0
		b.mu.Unlock()
		if active {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("did not reach recovery stop")
		case <-time.After(2 * time.Millisecond):
		}
	}
	refusal, answered := lib.Act(ctx, Action{Name: ActionLoad, Model: a}, time.Now().Add(20*time.Second))
	t.Logf("manual load during automatic recovery: answered=%v refusal=%+v", answered, refusal)
	b.mu.Lock()
	external, deliberate := b.externalStopGen, b.deliberateStop
	b.mu.Unlock()
	freshA := b.LoadModel(ctx, a)
	freshB := b.LoadModel(ctx, c)
	t.Logf("externalStopGen=%d deliberate=%v live retry A=%v B=%v", external, deliberate, freshA, freshB)
	if external == 0 && deliberate {
		t.Fatal("stale private deliberateStop left set")
	}
	if freshA != nil || freshB != nil {
		t.Fatal("automatic recovery interruption locked out both models")
	}
}
