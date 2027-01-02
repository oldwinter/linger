package pairedphone

import (
	"context"
	"errors"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
)

func TestEvaluateInactivityBoundaries(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	paired := now.Add(-120 * 24 * time.Hour)

	// 82 days inactive -> healthy (no warning, not expired).
	s82 := EvaluateInactivity("p82", "Phone 82", now.Add(-82*24*time.Hour), paired, now)
	if s82.InactiveDays != 82 || s82.Warning || s82.Expired || s82.DaysUntilAutoRevoke != 8 {
		t.Fatalf("day 82 mismatch: %+v", s82)
	}

	// 83..89 days inactive -> warning active with exact daysUntilAutoRevoke, not expired.
	for days := 83; days <= 89; days++ {
		wantRemaining := 90 - days
		st := EvaluateInactivity("pwarn", "Warn Phone", now.Add(-time.Duration(days)*24*time.Hour), paired, now)
		if st.InactiveDays != days || !st.Warning || st.Expired || st.DaysUntilAutoRevoke != wantRemaining {
			t.Fatalf("day %d mismatch: got %+v (want warning=true remaining=%d)", days, st, wantRemaining)
		}
	}

	// 90 days inactive -> expired (auto-revoke threshold reached).
	s90 := EvaluateInactivity("p90", "Old Phone", now.Add(-90*24*time.Hour), paired, now)
	if s90.InactiveDays != 90 || s90.Warning || !s90.Expired || s90.DaysUntilAutoRevoke != 0 {
		t.Fatalf("day 90 mismatch: %+v", s90)
	}

	// Zero lastSeenAt falls back to pairedAt.
	fallback := EvaluateInactivity("pfb", "Fallback", time.Time{}, now.Add(-85*24*time.Hour), now)
	if fallback.InactiveDays != 85 || !fallback.Warning || fallback.DaysUntilAutoRevoke != 5 {
		t.Fatalf("fallback to pairedAt mismatch: %+v", fallback)
	}
}

func TestInactivitySweepResumeBlockAndReconnectRefresh(t *testing.T) {
	t.Parallel()
	var clockMu sync.Mutex
	currentNow := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return currentNow
	}

	mem := NewInMemoryPhoneStore(nowFn)
	monitor := NewInactivityMonitor(nil)
	monitor.SetClock(nowFn)
	monitor.SetBackend(mem)

	var (
		mu      sync.Mutex
		revoked []RevokedInactivePhone
	)
	recordRevoke := func(ev RevokedInactivePhone) {
		mu.Lock()
		revoked = append(revoked, ev)
		mu.Unlock()
	}
	monitor.SetAutoRevokeHook(recordRevoke)
	mem.SetAutoRevokeHook(recordRevoke)

	key82 := []byte("key-82-days-00000000000000000000")
	key86 := []byte("key-86-days-00000000000000000000")
	key90Sweep := []byte("key-90-sweep-0000000000000000000")
	key90Resume := []byte("key-90-resume-000000000000000000")

	basePaired := currentNow.Add(-150 * 24 * time.Hour)
	mem.AddApproved("phone_82", "acc_1", "Healthy Phone", "ios", key82, basePaired, currentNow.Add(-82*24*time.Hour))
	mem.AddApproved("phone_86", "acc_1", "Warning Tablet", "ios", key86, basePaired, currentNow.Add(-86*24*time.Hour))
	mem.AddApproved("phone_90_sweep", "acc_1", "Stale Phone", "android", key90Sweep, basePaired, currentNow.Add(-90*24*time.Hour))
	mem.AddApproved("phone_90_resume", "acc_1", "Dormant Phone", "ios", key90Resume, basePaired, currentNow.Add(-92*24*time.Hour))

	// 1. Pre-resume connect guard blocks and immediately auto-revokes 92-day inactive phone.
	if err := monitor.EnforceBeforeResume(context.Background(), key90Resume); !errors.Is(err, mobilegateway.ErrPhoneRevoked) {
		t.Fatalf("expected ErrPhoneRevoked for 92-day inactive phone, got %v", err)
	}
	removed, reason, sessionActive, _ := mem.State("phone_90_resume")
	if !removed || reason != "phone_inactive_90d" || sessionActive {
		t.Fatalf("expected revoked state after blocked resume: removed=%v reason=%q sessionActive=%v", removed, reason, sessionActive)
	}

	// 2. Sweep revokes phone_90_sweep ONLY; keeps phone_82 and phone_86 active.
	swept, err := monitor.SweepInactive(context.Background())
	if err != nil {
		t.Fatalf("SweepInactive failed: %v", err)
	}
	if len(swept) != 1 || swept[0].PhoneID != "phone_90_sweep" || swept[0].InactiveDays != 90 {
		t.Fatalf("unexpected sweep results: %+v", swept)
	}
	if _, err := mem.Resume(context.Background(), key90Sweep); !errors.Is(err, mobilegateway.ErrPhoneRevoked) {
		t.Fatalf("expected ErrPhoneRevoked after sweep, got %v", err)
	}

	// 3. Repeat sweep is 100% idempotent (0 additional revocations, no duplicate audit hooks).
	sweptAgain, err := monitor.SweepInactive(context.Background())
	if err != nil {
		t.Fatalf("repeat SweepInactive failed: %v", err)
	}
	if len(sweptAgain) != 0 {
		t.Fatalf("repeat sweep must be idempotent, got %+v", sweptAgain)
	}
	mu.Lock()
	totalHookCalls := len(revoked)
	mu.Unlock()
	if totalHookCalls != 2 {
		t.Fatalf("expected exactly 2 auto-revoke hook calls (resume + sweep), got %d", totalHookCalls)
	}

	// 4. Active reconnect on warning device (86 days) passes pre-resume check, refreshes lastSeenAt, and clears warning!
	if err := monitor.EnforceBeforeResume(context.Background(), key86); err != nil {
		t.Fatalf("expected warning device at day 86 to pass pre-resume guard, got %v", err)
	}
	resumed, err := mem.Resume(context.Background(), key86)
	if err != nil || resumed.ID != "phone_86" {
		t.Fatalf("expected warning device at day 86 to reconnect cleanly: phone=%+v err=%v", resumed, err)
	}
	_, _, _, refreshedAt := mem.State("phone_86")
	postReconnect := EvaluateInactivity("phone_86", "Warning Tablet", refreshedAt, basePaired, nowFn())
	if postReconnect.Warning || postReconnect.Expired || postReconnect.InactiveDays != 0 {
		t.Fatalf("expected warning cleared after reconnect, got %+v", postReconnect)
	}

	// Advance clock by 5 days (past original day 90 for phone_86): refreshed device MUST stay active!
	clockMu.Lock()
	currentNow = currentNow.Add(5 * 24 * time.Hour)
	clockMu.Unlock()
	sweptAfterRefresh, err := monitor.SweepInactive(context.Background())
	if err != nil {
		t.Fatalf("sweep after refresh failed: %v", err)
	}
	if len(sweptAfterRefresh) != 0 {
		t.Fatalf("refreshed device must not be revoked, got %+v", sweptAfterRefresh)
	}
}

func TestInactivitySweepRaceSafetyAndCleanLoopShutdown(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	mem := NewInMemoryPhoneStore(func() time.Time { return now })
	monitor := NewInactivityMonitor(nil)
	monitor.SetClock(func() time.Time { return now })
	monitor.SetBackend(mem)

	var hookCount atomic.Int32
	monitor.SetAutoRevokeHook(func(RevokedInactivePhone) {
		hookCount.Add(1)
	})
	mem.SetAutoRevokeHook(func(RevokedInactivePhone) {
		hookCount.Add(1)
	})

	keyRace := []byte("key-race-90d-0000000000000000000")
	mem.AddApproved("phone_race", "acc_1", "Race Phone", "ios", keyRace, now.Add(-120*24*time.Hour), now.Add(-90*24*time.Hour))
	mem.AddApproved("phone_manual", "acc_1", "Manual Phone", "android", []byte("key-manual-90d-00000000000000000"), now.Add(-120*24*time.Hour), now.Add(-95*24*time.Hour))

	// Race concurrent sweeps, connect Resume, and manual Remove: each expired phone
	// must transition at most once without data races or duplicate audit hooks.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = monitor.SweepInactive(context.Background())
		}()
	}
	wg.Add(2)
	go func() {
		defer wg.Done()
		_ = monitor.EnforceBeforeResume(context.Background(), keyRace)
	}()
	go func() {
		defer wg.Done()
		mem.Remove("phone_manual")
	}()
	wg.Wait()

	if got := hookCount.Load(); got < 1 || got > 2 {
		t.Fatalf("expected 1..2 auto-revoke notifications under race (never >2), got %d", got)
	}

	// Verify RunSweepLoop cancels cleanly with zero leaked goroutines.
	before := runtime.NumGoroutine()
	loopCtx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		monitor.RunSweepLoop(loopCtx, 10*time.Millisecond)
	}()
	time.Sleep(35 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("RunInactivitySweepLoop did not exit cleanly after context cancellation")
	}
	runtime.Gosched()
	if after := runtime.NumGoroutine(); after > before+4 {
		t.Fatalf("goroutine count grew unexpectedly after sweep loop cancel: before=%d after=%d", before, after)
	}
}
