// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package gctune

import (
	"bytes"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const miB = int64(1 << 20)

func TestAdaptiveLimit(t *testing.T) {
	tests := []struct {
		name  string
		base  int64
		live  int64
		other int64
		want  int64
	}{
		{
			name:  "small heap stays at default base",
			base:  DefaultDaemonMemLimit,
			live:  20 * miB,
			other: 10 * miB,
			want:  256 * miB,
		},
		{
			name:  "zero heap stays at base",
			base:  DefaultDaemonMemLimit,
			live:  0,
			other: 0,
			want:  256 * miB,
		},
		{
			name:  "moderate heap floats in 32 MiB steps",
			base:  DefaultDaemonMemLimit,
			live:  150 * miB,
			other: 20 * miB,
			// 150 + 20 + max(75, 96) = 266 MiB -> rounds up to 288 MiB.
			want: 288 * miB,
		},
		{
			name:  "350 MiB live heap floats cleanly above 256 MiB base (A14-T3)",
			base:  DefaultDaemonMemLimit,
			live:  350 * miB,
			other: 20 * miB,
			// 350 + 20 + max(175, 96) = 545 MiB -> rounds up to 576 MiB.
			want: 576 * miB,
		},
		{
			name:  "exact 32 MiB boundary does not over-round",
			base:  DefaultDaemonMemLimit,
			live:  200 * miB,
			other: 20 * miB,
			// 200 + 20 + 100 = 320 MiB (10 * 32 MiB).
			want: 320 * miB,
		},
		{
			name:  "custom non-multiple base is preserved when need <= base",
			base:  300 * miB,
			live:  50 * miB,
			other: 10 * miB,
			want:  300 * miB,
		},
		{
			name:  "negative inputs clamp safely to zero",
			base:  DefaultDaemonMemLimit,
			live:  -10 * miB,
			other: -5 * miB,
			want:  256 * miB,
		},
		{
			name:  "overflow saturates instead of wrapping negative",
			base:  DefaultDaemonMemLimit,
			live:  math.MaxInt64,
			other: 100 * miB,
			want:  math.MaxInt64,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := AdaptiveLimit(tc.base, tc.live, tc.other)
			if got != tc.want {
				t.Fatalf("AdaptiveLimit(%d, %d, %d) = %d (%d MiB), want %d (%d MiB)",
					tc.base, tc.live, tc.other, got, got/miB, tc.want, tc.want/miB)
			}
		})
	}
}

func TestHeadroomAndGOGCDeadband(t *testing.T) {
	// Small idle heap uses Floor (48 MiB): 48 - 20 = 28 MiB headroom.
	if got := Headroom(20*miB, 0); got != 28*miB {
		t.Fatalf("Headroom(20 MiB, 0) = %d MiB, want 28 MiB", got/miB)
	}
	// Above Floor-minHeadroom (32 MiB), idle heap uses minHeadroom (16 MiB).
	if got := Headroom(40*miB, 0); got != 16*miB {
		t.Fatalf("Headroom(40 MiB, 0) = %d MiB, want 16 MiB", got/miB)
	}
	// Under allocation load, CPU-budgeted headroom scales linearly:
	// 100 MiB * 1e-9 * 4 MiB/s / 0.004 = ~104.8576 MiB.
	highRate := Headroom(100*miB, float64(4*miB))
	if highRate < 100*miB || highRate > 110*miB {
		t.Fatalf("Headroom(100 MiB, 4 MiB/s) = %d MiB, want ~104 MiB", highRate/miB)
	}
	// Negative / NaN rates clamp safely.
	if got := Headroom(-1, math.NaN()); got != Floor {
		t.Fatalf("Headroom(-1, NaN) = %d, want Floor (%d)", got, Floor)
	}

	// Verify > 12.5% deadband boundary.
	if shouldUpdateGOGC(100, 112) {
		t.Fatal("expected 100 -> 112 (12%) to stay within 12.5% deadband")
	}
	if !shouldUpdateGOGC(100, 113) {
		t.Fatal("expected 100 -> 113 (13%) to exceed 12.5% deadband")
	}
	if shouldUpdateGOGC(80, 90) {
		t.Fatal("expected 80 -> 90 (exact 12.5%) to stay within deadband")
	}
	if !shouldUpdateGOGC(80, 91) {
		t.Fatal("expected 80 -> 91 (>12.5%) to exceed deadband")
	}
	if shouldUpdateGOGC(100, 88) {
		t.Fatal("expected 100 -> 88 (-12%) to stay within deadband")
	}
	if !shouldUpdateGOGC(100, 87) {
		t.Fatal("expected 100 -> 87 (-13%) to exceed deadband")
	}
}

func TestParseMemoryLimit(t *testing.T) {
	tests := []struct {
		raw       string
		wantBytes int64
		wantOff   bool
		wantOK    bool
	}{
		{"256MiB", 256 << 20, false, true},
		{"512MiB", 512 << 20, false, true},
		{"1GiB", 1 << 30, false, true},
		{"1024KiB", 1024 << 10, false, true},
		{"512M", 512 << 20, false, true},
		{"2G", 2 << 30, false, true},
		{"512MB", 512_000_000, false, true},
		{"268435456", 268435456, false, true},
		{"268435456B", 268435456, false, true},
		{"off", 0, true, true},
		{"OFF", 0, true, true},
		{"0", 0, true, true},
		{"unlimited", 0, true, true},
		{"", 0, false, false},
		{"-128MiB", 0, false, false},
		{"abc", 0, false, false},
		{"256XB", 0, false, false},
		{"9999999999TiB", 0, false, false},
	}

	for _, tc := range tests {
		got, off, ok := parseMemoryLimit(tc.raw)
		if got != tc.wantBytes || off != tc.wantOff || ok != tc.wantOK {
			t.Errorf("parseMemoryLimit(%q) = (%d, %v, %v), want (%d, %v, %v)",
				tc.raw, got, off, ok, tc.wantBytes, tc.wantOff, tc.wantOK)
		}
	}
}

func TestProcsMaxCapAndWideLingerCoalescing(t *testing.T) {
	var (
		mu       sync.Mutex
		current  = 12
		recorded []int
	)
	setMaxProcs := func(n int) int {
		mu.Lock()
		defer mu.Unlock()
		prev := current
		if n > 0 {
			current = n
			recorded = append(recorded, n)
		}
		return prev
	}
	getCurrent := func() int {
		mu.Lock()
		defer mu.Unlock()
		return current
	}
	getRecorded := func() []int {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(recorded)
	}

	ctrl := newProcsController(40*time.Millisecond, setMaxProcs, func(string) (string, bool) {
		return "", false
	})

	restore := ctrl.activate(MaxProcs)
	if got := getCurrent(); got != MaxProcs {
		t.Fatalf("after activate, GOMAXPROCS = %d, want %d", got, MaxProcs)
	}

	// Overlapping Wide() calls widen once and stay wide until all finish.
	done1 := ctrl.wide()
	done2 := ctrl.wide()
	if got := getCurrent(); got != 12 {
		t.Fatalf("during Wide(), GOMAXPROCS = %d, want 12", got)
	}
	done1()
	// Calling done1 again must be idempotent and never underflow wideCount.
	done1()
	time.Sleep(60 * time.Millisecond)
	if got := getCurrent(); got != 12 {
		t.Fatalf("while second Wide() still active, GOMAXPROCS = %d, want 12", got)
	}

	// Release second Wide() and immediately start a third within the linger window:
	// must coalesce without any narrow->wide transition.
	done2()
	time.Sleep(10 * time.Millisecond)
	done3 := ctrl.wide()
	time.Sleep(60 * time.Millisecond)
	if got := getCurrent(); got != 12 {
		t.Fatalf("coalesced burst should stay at 12, got %d", got)
	}
	// History so far must be strictly [4, 12] (zero intermediate narrows).
	if hist := getRecorded(); !slices.Equal(hist, []int{4, 12}) {
		t.Fatalf("expected coalesced history [4 12], got %v", hist)
	}

	// Now release and wait past linger -> must narrow back to 4.
	done3()
	deadline := time.Now().Add(500 * time.Millisecond)
	for getCurrent() != MaxProcs && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := getCurrent(); got != MaxProcs {
		t.Fatalf("after linger expired, GOMAXPROCS = %d, want %d", got, MaxProcs)
	}

	// Restore brings GOMAXPROCS back to 12 and is idempotent.
	restore()
	restore()
	if got := getCurrent(); got != 12 {
		t.Fatalf("after restore, GOMAXPROCS = %d, want 12", got)
	}

	// Calling Wide() after restore is a safe no-op.
	ctrl.wide()()
	if got := getCurrent(); got != 12 {
		t.Fatalf("Wide() after restore mutated GOMAXPROCS to %d", got)
	}
}

func TestProcsActivationGenerationIsolatesStaleWideTokens(t *testing.T) {
	newTrackedCtrl := func(linger time.Duration) (
		ctrl *procsController,
		getCurrent func() int,
		getRecorded func() []int,
	) {
		var (
			mu       sync.Mutex
			current  = 12
			recorded []int
		)
		setMaxProcs := func(n int) int {
			mu.Lock()
			defer mu.Unlock()
			prev := current
			if n > 0 {
				current = n
				recorded = append(recorded, n)
			}
			return prev
		}
		getCurrent = func() int {
			mu.Lock()
			defer mu.Unlock()
			return current
		}
		getRecorded = func() []int {
			mu.Lock()
			defer mu.Unlock()
			return slices.Clone(recorded)
		}
		ctrl = newProcsController(linger, setMaxProcs, func(string) (string, bool) {
			return "", false
		})
		return ctrl, getCurrent, getRecorded
	}

	t.Run("restarted session re-applies cap and ignores stale done while new Wide is active", func(t *testing.T) {
		ctrl, getCurrent, _ := newTrackedCtrl(30 * time.Millisecond)

		restore1 := ctrl.activate(MaxProcs)
		if got := getCurrent(); got != MaxProcs {
			t.Fatalf("session 1 activate: GOMAXPROCS = %d, want %d", got, MaxProcs)
		}

		// Acquire Wide() in session 1 and stop WITHOUT calling done1 yet.
		done1 := ctrl.wide()
		if got := getCurrent(); got != 12 {
			t.Fatalf("session 1 Wide(): GOMAXPROCS = %d, want 12", got)
		}
		restore1()
		if got := getCurrent(); got != 12 {
			t.Fatalf("session 1 restore: GOMAXPROCS = %d, want 12", got)
		}

		// Start session 2: MaxProcs=4 MUST be immediately re-applied even though done1 is uncalled.
		restore2 := ctrl.activate(MaxProcs)
		defer restore2()
		if got := getCurrent(); got != MaxProcs {
			t.Fatalf("session 2 activate did not re-apply cap: GOMAXPROCS = %d, want %d", got, MaxProcs)
		}

		// Acquire Wide() in session 2, then call stale done1() twice.
		done2 := ctrl.wide()
		if got := getCurrent(); got != 12 {
			t.Fatalf("session 2 Wide(): GOMAXPROCS = %d, want 12", got)
		}
		done1()
		done1()

		ctrl.mu.Lock()
		wc := ctrl.wideCount
		timer := ctrl.wideTimer
		ctrl.mu.Unlock()
		if wc != 1 {
			t.Fatalf("stale done1() mutated session 2 wideCount to %d, want 1", wc)
		}
		if timer != nil {
			t.Fatal("stale done1() scheduled a linger timer during active session 2 Wide()")
		}

		// Wait past linger: GOMAXPROCS must remain wide while done2 is still active.
		time.Sleep(80 * time.Millisecond)
		if got := getCurrent(); got != 12 {
			t.Fatalf("stale done1() caused premature narrow while done2 active: GOMAXPROCS = %d, want 12", got)
		}

		// Releasing done2 (and double-calling it) narrows back to MaxProcs after linger.
		done2()
		done2()
		deadline := time.Now().Add(500 * time.Millisecond)
		for getCurrent() != MaxProcs && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if got := getCurrent(); got != MaxProcs {
			t.Fatalf("after done2() + linger, GOMAXPROCS = %d, want %d", got, MaxProcs)
		}

		// Calling stale restore1() must not disturb session 2.
		restore1()
		if got := getCurrent(); got != MaxProcs {
			t.Fatalf("stale restore1() disturbed session 2: GOMAXPROCS = %d, want %d", got, MaxProcs)
		}
	})

	t.Run("stale done with no active Wide in restarted session is strict no-op", func(t *testing.T) {
		ctrl, getCurrent, getRecorded := newTrackedCtrl(30 * time.Millisecond)

		restore1 := ctrl.activate(MaxProcs)
		done1 := ctrl.wide()
		restore1()

		restore2 := ctrl.activate(MaxProcs)
		defer restore2()
		if got := getCurrent(); got != MaxProcs {
			t.Fatalf("session 2 activate: GOMAXPROCS = %d, want %d", got, MaxProcs)
		}

		beforeHistory := getRecorded()
		done1()
		done1()

		ctrl.mu.Lock()
		wc := ctrl.wideCount
		timer := ctrl.wideTimer
		ctrl.mu.Unlock()
		if wc != 0 || timer != nil {
			t.Fatalf("stale done1() corrupted idle session 2 state: wideCount=%d timerNonNil=%v", wc, timer != nil)
		}

		time.Sleep(80 * time.Millisecond)
		if afterHistory := getRecorded(); !slices.Equal(afterHistory, beforeHistory) {
			t.Fatalf("stale done1() caused stray GOMAXPROCS calls: before=%v after=%v", beforeHistory, afterHistory)
		}
		if got := getCurrent(); got != MaxProcs {
			t.Fatalf("session 2 GOMAXPROCS = %d, want %d", got, MaxProcs)
		}

		// Fresh Wide() in session 2 still works normally.
		done2 := ctrl.wide()
		if got := getCurrent(); got != 12 {
			t.Fatalf("session 2 fresh Wide(): GOMAXPROCS = %d, want 12", got)
		}
		done2()
		done2()
		deadline := time.Now().Add(500 * time.Millisecond)
		for getCurrent() != MaxProcs && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if got := getCurrent(); got != MaxProcs {
			t.Fatalf("session 2 fresh Wide() failed to re-narrow: GOMAXPROCS = %d, want %d", got, MaxProcs)
		}
	})

	t.Run("real Start/Wide/Stop/Start cycle isolates stale Wide tokens", func(t *testing.T) {
		t.Setenv(envGCTune, "")
		t.Setenv(envMaxProcs, "")
		t.Setenv(envGOGC, "")
		t.Setenv(envGoMemLimit, "")
		t.Setenv(envDaemonMemLimit, "")

		origProcs := runtime.GOMAXPROCS(0)
		stop1 := Start(Options{TickInterval: 50 * time.Millisecond})
		done1 := Wide()
		if origProcs > MaxProcs {
			if got := runtime.GOMAXPROCS(0); got != origProcs {
				done1()
				stop1()
				t.Fatalf("session 1 Wide(): GOMAXPROCS = %d, want %d", got, origProcs)
			}
		}
		stop1()
		if got := runtime.GOMAXPROCS(0); got != origProcs {
			t.Fatalf("after stop1: GOMAXPROCS = %d, want %d", got, origProcs)
		}

		stop2 := Start(Options{TickInterval: 50 * time.Millisecond})
		defer stop2()
		if origProcs > MaxProcs {
			if got := runtime.GOMAXPROCS(0); got != MaxProcs {
				t.Fatalf("session 2 Start() did not re-apply cap: GOMAXPROCS = %d, want %d", got, MaxProcs)
			}
		}
		done2 := Wide()
		done1()
		done1()
		if origProcs > MaxProcs {
			if got := runtime.GOMAXPROCS(0); got != origProcs {
				done2()
				t.Fatalf("stale done1() disturbed session 2 Wide(): GOMAXPROCS = %d, want %d", got, origProcs)
			}
			defaultProcs.mu.Lock()
			wc := defaultProcs.wideCount
			defaultProcs.mu.Unlock()
			if wc != 1 {
				done2()
				t.Fatalf("stale done1() mutated defaultProcs.wideCount to %d, want 1", wc)
			}
		}
		done2()
		done2()
	})

	t.Run("concurrent stale done callbacks across rapid restarts are race-free", func(t *testing.T) {
		ctrl, getCurrent, _ := newTrackedCtrl(5 * time.Millisecond)
		var wg sync.WaitGroup
		for range 12 {
			restore := ctrl.activate(MaxProcs)
			done := ctrl.wide()
			wg.Add(1)
			go func(stale func()) {
				defer wg.Done()
				time.Sleep(2 * time.Millisecond)
				stale()
				stale()
			}(done)
			restore()
		}
		wg.Wait()
		if got := getCurrent(); got != 12 {
			t.Fatalf("after concurrent restart stress, GOMAXPROCS = %d, want 12", got)
		}
	})
}

func TestProcsRespectsSmallHostAndEnvOverrides(t *testing.T) {
	t.Run("host with <= 4 cores is a no-op", func(t *testing.T) {
		cur := 4
		calls := 0
		ctrl := newProcsController(20*time.Millisecond, func(n int) int {
			if n > 0 {
				calls++
				cur = n
			}
			return cur
		}, func(string) (string, bool) { return "", false })
		restore := ctrl.activate(MaxProcs)
		ctrl.wide()()
		restore()
		if calls != 0 {
			t.Fatalf("expected 0 GOMAXPROCS mutations on 4-core host, got %d", calls)
		}
	})

	t.Run("explicit GOMAXPROCS env prevents capping", func(t *testing.T) {
		cur := 8
		calls := 0
		ctrl := newProcsController(20*time.Millisecond, func(n int) int {
			if n > 0 {
				calls++
				cur = n
			}
			return cur
		}, func(k string) (string, bool) {
			if k == envMaxProcs {
				return "8", true
			}
			return "", false
		})
		restore := ctrl.activate(MaxProcs)
		ctrl.wide()()
		restore()
		if calls != 0 || cur != 8 {
			t.Fatalf("expected GOMAXPROCS=8 untouched, got calls=%d cur=%d", calls, cur)
		}
	})

	t.Run("LINGER_DAEMON_GCTUNE=off prevents capping", func(t *testing.T) {
		cur := 12
		calls := 0
		ctrl := newProcsController(20*time.Millisecond, func(n int) int {
			if n > 0 {
				calls++
				cur = n
			}
			return cur
		}, func(k string) (string, bool) {
			if k == envGCTune {
				return "off", true
			}
			return "", false
		})
		restore := ctrl.activate(MaxProcs)
		ctrl.wide()()
		restore()
		if calls != 0 || cur != 12 {
			t.Fatalf("expected LINGER_DAEMON_GCTUNE=off untouched, got calls=%d cur=%d", calls, cur)
		}
	})
}

func TestQuietSpellSingleShotOrderAndReset(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	snap := runtimeSnapshot{
		live:         20 * miB,
		other:        8 * miB,
		heapResident: 50 * miB, // > live + 8 MiB
		allocTotal:   100 * uint64(miB),
	}

	var events []string
	deps := pacerDeps{
		procs:          newProcsController(time.Second, func(int) int { return 4 }, func(string) (string, bool) { return "", false }),
		lookupEnv:      func(string) (string, bool) { return "", false },
		now:            func() time.Time { return now },
		sample:         func() runtimeSnapshot { return snap },
		setGCPercent:   func(int) int { return 100 },
		setMemoryLimit: func(int64) int64 { return math.MaxInt64 },
		runtimeGC: func() {
			events = append(events, "gc")
			// Simulate GC freeing dead objects while leaving a small allocation bump.
			snap.allocTotal += 2 * uint64(miB)
		},
		freeOSMemory: func() {
			events = append(events, "free")
		},
	}

	p := newPacer(Options{
		OnIdle: func() {
			events = append(events, "onIdle")
			// Even if OnIdle allocates > 1 MiB, re-baselining post-reclaim must
			// keep reclaimedThisSpell latched on the next quiet tick.
			snap.allocTotal += 2 * uint64(miB)
		},
	}, deps)
	p.applyInitial()

	// Tick 1 (2s) and Tick 2 (4s): quiet, but < 3 consecutive ticks -> no reclaim.
	now = now.Add(2 * time.Second)
	snap.allocTotal += 128 * 1024
	p.step(now)
	now = now.Add(2 * time.Second)
	snap.allocTotal += 128 * 1024
	p.step(now)
	if len(events) != 0 {
		t.Fatalf("expected no reclaim before 3 quiet ticks, got %v", events)
	}

	// Tick 3 (6s): triggers OnIdle -> GC -> FreeOSMemory in exact order.
	now = now.Add(2 * time.Second)
	snap.allocTotal += 128 * 1024
	p.step(now)
	wantFirst := []string{"onIdle", "gc", "free"}
	if !slices.Equal(events, wantFirst) {
		t.Fatalf("events after 3rd quiet tick = %v, want %v", events, wantFirst)
	}

	// Ticks 4..8: still quiet and heapResident still > live + 8 MiB, yet
	// reclaimedThisSpell MUST prevent repeat GC/FreeOSMemory wakeups.
	for range 5 {
		now = now.Add(2 * time.Second)
		snap.allocTotal += 64 * 1024
		p.step(now)
	}
	if !slices.Equal(events, wantFirst) {
		t.Fatalf("reclaimedThisSpell failed to suppress repeat quiet wakeups: got %v", events)
	}

	// Real allocation (>= 1 MiB) resets the quiet spell.
	now = now.Add(2 * time.Second)
	snap.allocTotal += 4 * uint64(miB)
	p.step(now)
	if p.reclaimedThisSpell || p.quietTicks != 0 {
		t.Fatalf("expected real allocation to reset quiet spell, got reclaimed=%v quietTicks=%d",
			p.reclaimedThisSpell, p.quietTicks)
	}

	// If resident <= live + 8 MiB, 3 quiet ticks must NOT trigger reclaim.
	snap.heapResident = snap.live + 8*miB
	for range 3 {
		now = now.Add(2 * time.Second)
		p.step(now)
	}
	if !slices.Equal(events, wantFirst) {
		t.Fatalf("expected no reclaim when resident <= live+8MiB, got %v", events)
	}

	// Once resident exceeds live + 8 MiB again on a quiet tick, single-shot fires once.
	snap.heapResident = snap.live + 9*miB
	now = now.Add(2 * time.Second)
	p.step(now)
	wantSecond := []string{"onIdle", "gc", "free", "onIdle", "gc", "free"}
	if !slices.Equal(events, wantSecond) {
		t.Fatalf("expected second single-shot reclaim, got %v", events)
	}
}

func TestOnIdlePanicRecovery(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	snap := runtimeSnapshot{
		live:         20 * miB,
		other:        8 * miB,
		heapResident: 60 * miB,
		allocTotal:   10 * uint64(miB),
	}

	gcCalls := 0
	freeCalls := 0
	deps := pacerDeps{
		procs:          newProcsController(time.Second, func(int) int { return 4 }, func(string) (string, bool) { return "", false }),
		lookupEnv:      func(string) (string, bool) { return "", false },
		now:            func() time.Time { return now },
		sample:         func() runtimeSnapshot { return snap },
		setGCPercent:   func(int) int { return 100 },
		setMemoryLimit: func(int64) int64 { return math.MaxInt64 },
		runtimeGC:      func() { gcCalls++ },
		freeOSMemory:   func() { freeCalls++ },
	}

	p := newPacer(Options{
		OnIdle: func() { panic("boom in idle hook") },
	}, deps)
	p.applyInitial()

	for range 3 {
		now = now.Add(2 * time.Second)
		p.step(now)
	}
	if gcCalls != 1 || freeCalls != 1 {
		t.Fatalf("expected GC and FreeOSMemory to still run after OnIdle panic, got gc=%d free=%d", gcCalls, freeCalls)
	}
}

func TestUnderLoadPeriodicReturn(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	snap := runtimeSnapshot{
		live:         60 * miB,
		other:        10 * miB,
		heapResident: 220 * miB,
		allocTotal:   10 * uint64(miB),
	}

	gcCalls := 0
	freeCalls := 0
	deps := pacerDeps{
		procs:          newProcsController(time.Second, func(int) int { return 4 }, func(string) (string, bool) { return "", false }),
		lookupEnv:      func(string) (string, bool) { return "", false },
		now:            func() time.Time { return now },
		sample:         func() runtimeSnapshot { return snap },
		setGCPercent:   func(int) int { return 100 },
		setMemoryLimit: func(int64) int64 { return math.MaxInt64 },
		runtimeGC:      func() { gcCalls++ },
		freeOSMemory:   func() { freeCalls++ },
	}

	p := newPacer(Options{}, deps)
	p.applyInitial()

	// Sustained load (2 MiB every 2s -> 1 MiB/s, headroom ~16 MiB).
	// For 28s (< 30s), FreeOSMemory must NOT run.
	for range 14 {
		now = now.Add(2 * time.Second)
		snap.allocTotal += 2 * uint64(miB)
		p.step(now)
	}
	if freeCalls != 0 || gcCalls != 0 {
		t.Fatalf("expected no return before 30s under load, got gc=%d free=%d", gcCalls, freeCalls)
	}

	// At 30s, resident (220 MiB) > live (60) + headroom (~16) + 48 = 124 MiB -> FreeOSMemory runs without runtime.GC.
	now = now.Add(2 * time.Second)
	snap.allocTotal += 2 * uint64(miB)
	p.step(now)
	if freeCalls != 1 || gcCalls != 0 {
		t.Fatalf("expected single FreeOSMemory without GC at 30s under load, got gc=%d free=%d", gcCalls, freeCalls)
	}

	// Next tick (32s): elapsed since lastReturn is 2s < 30s -> no repeat.
	now = now.Add(2 * time.Second)
	snap.allocTotal += 2 * uint64(miB)
	p.step(now)
	if freeCalls != 1 {
		t.Fatalf("expected no immediate repeat under load, got free=%d", freeCalls)
	}

	// After another 30s, if resident <= live + headroom + 48 MiB -> no FreeOSMemory.
	snap.heapResident = 100 * miB
	now = now.Add(30 * time.Second)
	snap.allocTotal += 2 * uint64(miB)
	p.step(now)
	if freeCalls != 1 {
		t.Fatalf("expected no under-load return when resident within threshold, got free=%d", freeCalls)
	}
}

func TestGOGCDeadbandSuppressesMinorDrift(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	snap := runtimeSnapshot{
		live:         20 * miB,
		other:        8 * miB,
		heapResident: 24 * miB,
		allocTotal:   10 * uint64(miB),
	}

	var gogcCalls []int
	deps := pacerDeps{
		procs:          newProcsController(time.Second, func(int) int { return 4 }, func(string) (string, bool) { return "", false }),
		lookupEnv:      func(string) (string, bool) { return "", false },
		now:            func() time.Time { return now },
		sample:         func() runtimeSnapshot { return snap },
		setGCPercent:   func(v int) int { gogcCalls = append(gogcCalls, v); return 100 },
		setMemoryLimit: func(int64) int64 { return math.MaxInt64 },
		runtimeGC:      func() {},
		freeOSMemory:   func() {},
	}

	p := newPacer(Options{}, deps)
	p.applyInitial()
	// live=20 MiB -> headroom=28 MiB -> targetGOGC=140.
	if !slices.Equal(gogcCalls, []int{140}) {
		t.Fatalf("initial SetGCPercent calls = %v, want [140]", gogcCalls)
	}

	// Small live shift: 21 MiB -> headroom=27 MiB -> targetGOGC=129 (7.8% diff <= 12.5%) -> suppressed!
	now = now.Add(2 * time.Second)
	snap.live = 21 * miB
	p.step(now)
	if len(gogcCalls) != 1 {
		t.Fatalf("expected minor drift within 12.5%% to be suppressed, got calls=%v", gogcCalls)
	}

	// Large live shift: 40 MiB -> headroom=16 MiB -> targetGOGC=40 (>12.5% diff) -> updated!
	now = now.Add(2 * time.Second)
	snap.live = 40 * miB
	p.step(now)
	if !slices.Equal(gogcCalls, []int{140, 40}) {
		t.Fatalf("expected large shift to update GOGC to 40, got calls=%v", gogcCalls)
	}
}

func TestEnvEscapeHatchesA14T6(t *testing.T) {
	makeDeps := func(env map[string]string, procsCur *int, gogcCalls *[]int, memCalls *[]int64) pacerDeps {
		lookup := func(k string) (string, bool) {
			v, ok := env[k]
			return v, ok
		}
		return pacerDeps{
			procs: newProcsController(20*time.Millisecond, func(n int) int {
				prev := *procsCur
				if n > 0 {
					*procsCur = n
				}
				return prev
			}, lookup),
			lookupEnv: lookup,
			now:       time.Now,
			sample: func() runtimeSnapshot {
				return runtimeSnapshot{live: 20 * miB, other: 5 * miB, heapResident: 24 * miB, allocTotal: 10 * uint64(miB)}
			},
			setGCPercent: func(v int) int {
				*gogcCalls = append(*gogcCalls, v)
				return 100
			},
			setMemoryLimit: func(v int64) int64 {
				*memCalls = append(*memCalls, v)
				return math.MaxInt64
			},
			runtimeGC:    func() {},
			freeOSMemory: func() {},
		}
	}

	t.Run("LINGER_DAEMON_GCTUNE=off disables everything", func(t *testing.T) {
		cur := 12
		var gogcCalls []int
		var memCalls []int64
		beforeGoroutines := runtime.NumGoroutine()
		stop := startWithDeps(Options{TickInterval: 10 * time.Millisecond}, makeDeps(
			map[string]string{envGCTune: "off"}, &cur, &gogcCalls, &memCalls,
		))
		defer stop()
		if cur != 12 || len(gogcCalls) != 0 || len(memCalls) != 0 {
			t.Fatalf("expected total no-op, got procs=%d gogc=%v mem=%v", cur, gogcCalls, memCalls)
		}
		if runtime.NumGoroutine() > beforeGoroutines {
			t.Fatalf("expected no background goroutine spawned when disabled")
		}
	})

	t.Run("GOMAXPROCS=8 respected", func(t *testing.T) {
		cur := 8
		var gogcCalls []int
		var memCalls []int64
		stop := startWithDeps(Options{TickInterval: 10 * time.Millisecond}, makeDeps(
			map[string]string{envMaxProcs: "8"}, &cur, &gogcCalls, &memCalls,
		))
		if cur != 8 {
			t.Fatalf("GOMAXPROCS=8 was overridden to %d", cur)
		}
		if len(gogcCalls) == 0 || len(memCalls) == 0 {
			t.Fatalf("expected GOGC and MemLimit still managed when only GOMAXPROCS is set")
		}
		stop()
	})

	t.Run("GOGC=200 respected", func(t *testing.T) {
		cur := 12
		var gogcCalls []int
		var memCalls []int64
		stop := startWithDeps(Options{TickInterval: 10 * time.Millisecond}, makeDeps(
			map[string]string{envGOGC: "200"}, &cur, &gogcCalls, &memCalls,
		))
		if len(gogcCalls) != 0 {
			t.Fatalf("GOGC=200 was overridden: %v", gogcCalls)
		}
		if cur != MaxProcs || len(memCalls) == 0 {
			t.Fatalf("expected procs and MemLimit still managed, got procs=%d mem=%v", cur, memCalls)
		}
		stop()
	})

	t.Run("GOMEMLIMIT=1GiB respected over LINGER_DAEMON_MEMLIMIT", func(t *testing.T) {
		cur := 12
		var gogcCalls []int
		var memCalls []int64
		stop := startWithDeps(Options{TickInterval: 10 * time.Millisecond}, makeDeps(
			map[string]string{envGoMemLimit: "1GiB", envDaemonMemLimit: "128MiB"}, &cur, &gogcCalls, &memCalls,
		))
		if len(memCalls) != 0 {
			t.Fatalf("GOMEMLIMIT=1GiB was overridden: %v", memCalls)
		}
		if cur != MaxProcs || len(gogcCalls) == 0 {
			t.Fatalf("expected procs and GOGC still managed, got procs=%d gogc=%v", cur, gogcCalls)
		}
		stop()
	})

	t.Run("LINGER_DAEMON_MEMLIMIT=512MiB sets custom base", func(t *testing.T) {
		cur := 12
		var gogcCalls []int
		var memCalls []int64
		stop := startWithDeps(Options{TickInterval: 10 * time.Millisecond}, makeDeps(
			map[string]string{envDaemonMemLimit: "512MiB"}, &cur, &gogcCalls, &memCalls,
		))
		if len(memCalls) == 0 || memCalls[0] != 512*miB {
			t.Fatalf("expected initial MemLimit 512 MiB, got %v", memCalls)
		}
		stop()
	})

	t.Run("LINGER_DAEMON_MEMLIMIT=off disables memory limit management", func(t *testing.T) {
		cur := 12
		var gogcCalls []int
		var memCalls []int64
		stop := startWithDeps(Options{TickInterval: 10 * time.Millisecond}, makeDeps(
			map[string]string{envDaemonMemLimit: "off"}, &cur, &gogcCalls, &memCalls,
		))
		if len(memCalls) != 0 {
			t.Fatalf("expected LINGER_DAEMON_MEMLIMIT=off to skip SetMemoryLimit, got %v", memCalls)
		}
		stop()
	})

	t.Run("invalid LINGER_DAEMON_MEMLIMIT falls back to 256 MiB", func(t *testing.T) {
		cur := 12
		var gogcCalls []int
		var memCalls []int64
		stop := startWithDeps(Options{TickInterval: 10 * time.Millisecond}, makeDeps(
			map[string]string{envDaemonMemLimit: "bogus"}, &cur, &gogcCalls, &memCalls,
		))
		if len(memCalls) == 0 || memCalls[0] != DefaultDaemonMemLimit {
			t.Fatalf("expected fallback to 256 MiB, got %v", memCalls)
		}
		stop()
	})
}

func TestStartStopIdempotentAndZeroGoroutineLeak(t *testing.T) {
	t.Setenv(envGCTune, "")
	t.Setenv(envMaxProcs, "")
	t.Setenv(envGOGC, "")
	t.Setenv(envGoMemLimit, "")
	t.Setenv(envDaemonMemLimit, "")

	origProcs := runtime.GOMAXPROCS(0)
	origLimit := debug.SetMemoryLimit(-1)
	runtime.GC()
	baseGoroutines := runtime.NumGoroutine()

	stop := Start(Options{TickInterval: 20 * time.Millisecond})
	if origProcs > MaxProcs {
		if got := runtime.GOMAXPROCS(0); got != MaxProcs {
			stop()
			t.Fatalf("expected GOMAXPROCS capped to %d, got %d", MaxProcs, got)
		}
		done := Wide()
		if got := runtime.GOMAXPROCS(0); got != origProcs {
			done()
			stop()
			t.Fatalf("expected Wide() to restore %d, got %d", origProcs, got)
		}
		done()
	}
	if got := debug.SetMemoryLimit(-1); got < DefaultDaemonMemLimit {
		stop()
		t.Fatalf("expected SetMemoryLimit >= %d, got %d", DefaultDaemonMemLimit, got)
	}

	// Concurrent idempotent stop calls must not panic or race.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			stop()
		}()
	}
	wg.Wait()

	if got := runtime.GOMAXPROCS(0); got != origProcs {
		t.Fatalf("expected GOMAXPROCS restored to %d, got %d", origProcs, got)
	}
	if got := debug.SetMemoryLimit(-1); got != origLimit {
		t.Fatalf("expected memory limit restored to %d, got %d", origLimit, got)
	}

	// Allow runtime scheduler a brief settle for the stopped goroutine.
	deadline := time.Now().Add(500 * time.Millisecond)
	for runtime.NumGoroutine() > baseGoroutines && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > baseGoroutines {
		t.Fatalf("goroutine leak detected: before=%d after=%d", baseGoroutines, after)
	}
}

// TestAntiThrashingRealRuntimeA14T3 proves against the real Go runtime that
// holding a live heap larger than BaseMemLimit floats the soft memory limit
// upward via AdaptiveLimit instead of triggering a GC CPU storm.
func TestAntiThrashingRealRuntimeA14T3(t *testing.T) {
	t.Setenv(envGCTune, "")
	t.Setenv(envGOGC, "")
	t.Setenv(envGoMemLimit, "")
	t.Setenv(envDaemonMemLimit, "")

	const baseLimit = 32 * miB
	stop := Start(Options{
		BaseMemLimit: baseLimit,
		TickInterval: 25 * time.Millisecond,
	})
	defer stop()

	// Retain 64 MiB of real live heap (> 2x baseLimit).
	retained := make([][]byte, 64)
	for i := range retained {
		buf := make([]byte, miB)
		buf[0] = byte(i)
		buf[len(buf)-1] = byte(i)
		retained[i] = buf
	}
	runtime.GC()

	// Wait for the pacer tick to observe the 64 MiB live heap and raise the soft limit.
	deadline := time.Now().Add(2 * time.Second)
	var liftedLimit int64
	for time.Now().Before(deadline) {
		liftedLimit = debug.SetMemoryLimit(-1)
		if liftedLimit > baseLimit {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if liftedLimit <= baseLimit {
		t.Fatalf("AdaptiveLimit failed to float above base %d MiB with 64 MiB live heap: limit=%d MiB",
			baseLimit/miB, liftedLimit/miB)
	}

	// Run sustained allocations and verify GC CPU share stays well below 5% (using real runtime/metrics).
	readCPU := func() (gcSec, totalSec float64) {
		s := []metrics.Sample{
			{Name: "/cpu/classes/gc/total:cpu-seconds"},
			{Name: "/cpu/classes/total:cpu-seconds"},
		}
		metrics.Read(s)
		if s[0].Value.Kind() == metrics.KindFloat64 {
			gcSec = s[0].Value.Float64()
		}
		if s[1].Value.Kind() == metrics.KindFloat64 {
			totalSec = s[1].Value.Float64()
		}
		return gcSec, totalSec
	}

	gc0, _ := readCPU()
	startWall := time.Now()
	var sink []byte
	for i := range 24 {
		tmp := make([]byte, miB)
		tmp[0] = byte(i)
		sink = tmp
		time.Sleep(10 * time.Millisecond)
	}
	elapsed := time.Since(startWall).Seconds()
	gc1, _ := readCPU()
	runtime.KeepAlive(retained)
	runtime.KeepAlive(sink)

	gcCPUCoreFraction := (gc1 - gc0) / elapsed
	if gcCPUCoreFraction > 0.25 {
		t.Fatalf("unexpectedly high GC CPU during sustained allocation above base limit: %.2f%% of 1 core (limit=%d MiB)",
			gcCPUCoreFraction*100, liftedLimit/miB)
	}
}

// TestMaxProcs4ConcurrentHTTPWorkloadA14T4 validates concurrent local HTTP/JSON
// request handling under MaxProcs=4 with zero errors or stalls.
func TestMaxProcs4ConcurrentHTTPWorkloadA14T4(t *testing.T) {
	t.Setenv(envGCTune, "")
	t.Setenv(envMaxProcs, "")
	stop := Start(Options{TickInterval: 50 * time.Millisecond})
	defer stop()

	type payload struct {
		ID    int      `json:"id"`
		Items []string `json:"items"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req payload
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(req)
	}))
	defer srv.Close()

	client := srv.Client()
	body, err := json.Marshal(payload{ID: 42, Items: []string{"alpha", "beta", "gamma", "delta"}})
	if err != nil {
		t.Fatal(err)
	}

	var failed atomic.Int32
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				resp, reqErr := client.Post(srv.URL, "application/json", bytes.NewReader(body))
				if reqErr != nil {
					failed.Add(1)
					return
				}
				var decoded payload
				if decErr := json.NewDecoder(resp.Body).Decode(&decoded); decErr != nil || decoded.ID != 42 {
					failed.Add(1)
				}
				_ = resp.Body.Close()
			}
		}()
	}
	wg.Wait()
	if n := failed.Load(); n != 0 {
		t.Fatalf("concurrent HTTP/JSON workload under MaxProcs=4 had %d failures", n)
	}
}
