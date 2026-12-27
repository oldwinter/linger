package native

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"
)

func TestPauseAwareBudgetContextPausesDuringHumanWait(t *testing.T) {
	origPoll := pauseAwareBudgetPollInterval
	pauseAwareBudgetPollInterval = 5 * time.Millisecond
	t.Cleanup(func() { pauseAwareBudgetPollInterval = origPoll })

	var waiting atomic.Bool
	waiting.Store(false)

	ctx, cancel := pauseAwareBudgetContext(
		context.Background(),
		80*time.Millisecond,
		2*time.Second,
		waiting.Load,
	)
	defer cancel()

	// Consume ~30ms of active budget, then pause for human confirmation for 160ms
	// (2x the entire active budget). Context MUST remain alive while paused.
	time.Sleep(30 * time.Millisecond)
	waiting.Store(true)
	time.Sleep(160 * time.Millisecond)
	if err := ctx.Err(); err != nil {
		t.Fatalf("pauseAwareBudgetContext expired while waiting for human: %v", err)
	}

	// Resume active work; budget should expire once remaining ~50ms elapse.
	waiting.Store(false)
	select {
	case <-ctx.Done():
	case <-time.After(500 * time.Millisecond):
		t.Fatal("pauseAwareBudgetContext did not expire after resuming active work")
	}
	if got := interruptedStatus(ctx); got != statusTimeout {
		t.Fatalf("interruptedStatus(ctx) = %q, want %q", got, statusTimeout)
	}
}

func TestPauseAwareBudgetContextEnforcesWallCap(t *testing.T) {
	origPoll := pauseAwareBudgetPollInterval
	pauseAwareBudgetPollInterval = 5 * time.Millisecond
	t.Cleanup(func() { pauseAwareBudgetPollInterval = origPoll })

	ctx, cancel := pauseAwareBudgetContext(
		context.Background(),
		50*time.Millisecond,
		100*time.Millisecond,
		func() bool { return true },
	)
	defer cancel()

	select {
	case <-ctx.Done():
	case <-time.After(500 * time.Millisecond):
		t.Fatal("pauseAwareBudgetContext did not enforce wallCap on orphaned human wait")
	}
	if got := interruptedStatus(ctx); got != statusTimeout {
		t.Fatalf("interruptedStatus(ctx) = %q, want %q", got, statusTimeout)
	}
}

func TestAntigravityAwaitBackgroundOrWakePausesForHumanWait(t *testing.T) {
	origLimit := antigravityBackgroundLimit
	origQuiet := antigravityQuietWindow
	origWall := antigravityBackgroundWallCap
	antigravityBackgroundLimit = 70 * time.Millisecond
	antigravityQuietWindow = 60 * time.Millisecond
	antigravityBackgroundWallCap = 2 * time.Second
	t.Cleanup(func() {
		antigravityBackgroundLimit = origLimit
		antigravityQuietWindow = origQuiet
		antigravityBackgroundWallCap = origWall
	})

	var waiting atomic.Bool
	waiting.Store(true)

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	turn := &antigravityTurn{
		spec:   RunSpec{WaitingForHuman: waiting.Load},
		proc:   &acpProcess{conn: &acpConn{closed: make(chan struct{})}},
		runCtx: runCtx,
		wakeCh: make(chan struct{}, 1),
		tools: map[string]BackgroundTool{
			"cmd-1": {CallID: "cmd-1", StartedAt: time.Now()},
		},
		lastUpdate: time.Now(),
	}

	done := make(chan error, 1)
	go func() {
		done <- turn.awaitBackgroundOrWake()
	}()

	// Hold waiting=true well past antigravityBackgroundLimit (70ms).
	select {
	case err := <-done:
		t.Fatalf("awaitBackgroundOrWake returned early while waiting for human: %v", err)
	case <-time.After(150 * time.Millisecond):
	}

	// End human wait; active accumulation resumes and hits background limit.
	waiting.Store(false)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("awaitBackgroundOrWake returned error after resume: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("awaitBackgroundOrWake did not finish after human wait ended")
	}
}

func TestAntigravityAwaitBackgroundOrWakePausesForBridgeHumanInteractionAndEnforcesWallCap(t *testing.T) {
	origLimit := antigravityBackgroundLimit
	origQuiet := antigravityQuietWindow
	origWall := antigravityBackgroundWallCap
	antigravityBackgroundLimit = 50 * time.Millisecond
	antigravityQuietWindow = 60 * time.Millisecond
	antigravityBackgroundWallCap = 130 * time.Millisecond
	t.Cleanup(func() {
		antigravityBackgroundLimit = origLimit
		antigravityQuietWindow = origQuiet
		antigravityBackgroundWallCap = origWall
	})

	bridge := NewHumanInteractionBridge(nil)
	if err := bridge.Request("req-human-1", map[string]any{"kind": "native_question"}, func(json.RawMessage) error {
		return nil
	}); err != nil {
		t.Fatalf("bridge.Request: %v", err)
	}

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	turn := &antigravityTurn{
		spec:   RunSpec{HumanInteraction: bridge},
		proc:   &acpProcess{conn: &acpConn{closed: make(chan struct{})}},
		runCtx: runCtx,
		wakeCh: make(chan struct{}, 1),
		tools: map[string]BackgroundTool{
			"cmd-2": {CallID: "cmd-2", StartedAt: time.Now()},
		},
		lastUpdate: time.Now(),
	}

	start := time.Now()
	if err := turn.awaitBackgroundOrWake(); err != nil {
		t.Fatalf("awaitBackgroundOrWake error = %v", err)
	}
	elapsed := time.Since(start)
	if elapsed < 110*time.Millisecond {
		t.Fatalf("awaitBackgroundOrWake returned after %s, expected pause until wallCap (130ms)", elapsed)
	}
}
