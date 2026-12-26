// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package main

import (
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/gctune"
)

func registryHookCount(r *daemonGCTuneIdleRegistry) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.hooks)
}

type fakeIdleMemorySweeper struct {
	calls atomic.Int32
}

func (f *fakeIdleMemorySweeper) SweepIdleMemory() daemon.IdleMemorySweepStats {
	f.calls.Add(1)
	return daemon.IdleMemorySweepStats{StaticLogCacheEvicted: 1}
}

func TestDaemonGCTuneIdleRegistryOrderAndUnregister(t *testing.T) {
	reg := newDaemonGCTuneIdleRegistry()
	if registryHookCount(reg) != 0 {
		t.Fatalf("expected empty registry, got %d", registryHookCount(reg))
	}

	// Registering nil is a safe no-op.
	reg.register(nil)()
	if registryHookCount(reg) != 0 {
		t.Fatalf("expected nil registration ignored, got %d", registryHookCount(reg))
	}

	var order []string
	unreg1 := reg.register(func() { order = append(order, "first") })
	unreg2 := reg.register(func() { order = append(order, "second") })
	unreg3 := reg.register(func() { order = append(order, "third") })
	if registryHookCount(reg) != 3 {
		t.Fatalf("expected 3 registered hooks, got %d", registryHookCount(reg))
	}

	reg.runAll()
	if !slices.Equal(order, []string{"first", "second", "third"}) {
		t.Fatalf("hook order = %v, want [first second third]", order)
	}

	// Unregister middle hook twice (idempotent).
	unreg2()
	unreg2()
	if registryHookCount(reg) != 2 {
		t.Fatalf("expected 2 registered hooks after unregister, got %d", registryHookCount(reg))
	}

	order = nil
	reg.runAll()
	if !slices.Equal(order, []string{"first", "third"}) {
		t.Fatalf("hook order after unregister = %v, want [first third]", order)
	}

	unreg1()
	unreg3()
	if registryHookCount(reg) != 0 {
		t.Fatalf("expected 0 hooks after cleanup, got %d", registryHookCount(reg))
	}
}

func TestDaemonGCTuneIdleRegistryPanicIsolation(t *testing.T) {
	reg := newDaemonGCTuneIdleRegistry()
	var afterRan atomic.Bool
	reg.register(func() { panic("simulated sweeper panic") })
	reg.register(func() { afterRan.Store(true) })

	reg.runAll()
	if !afterRan.Load() {
		t.Fatal("expected subsequent idle hook to run even when earlier hook panics")
	}
}

func TestDaemonGCTuneIdleRegistryConcurrentAndSelfUnregister(t *testing.T) {
	reg := newDaemonGCTuneIdleRegistry()

	// Self-unregistering during runAll must not deadlock.
	var selfUnreg func()
	var selfRuns atomic.Int32
	selfUnreg = reg.register(func() {
		selfRuns.Add(1)
		selfUnreg()
	})
	reg.runAll()
	reg.runAll()
	if got := selfRuns.Load(); got != 1 {
		t.Fatalf("self-unregistering hook ran %d times, want 1", got)
	}

	// Concurrent register/runAll/unregister under -race.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 25 {
				unreg := reg.register(func() {})
				reg.runAll()
				unreg()
			}
		}()
	}
	wg.Wait()
	if registryHookCount(reg) != 0 {
		t.Fatalf("expected 0 leaked hooks after concurrent test, got %d", registryHookCount(reg))
	}
}

func TestRegisterDaemonIdleMemorySweeper(t *testing.T) {
	// Nil *daemon.Daemon is a safe no-op.
	registerDaemonIdleMemorySweeper(nil)()

	reg := newDaemonGCTuneIdleRegistry()
	sweeper := &fakeIdleMemorySweeper{}
	unreg := registerIdleMemorySweeperHook(reg, sweeper)
	reg.runAll()
	if got := sweeper.calls.Load(); got != 1 {
		t.Fatalf("SweepIdleMemory calls = %d, want 1", got)
	}
	unreg()
	unreg() // idempotent
	reg.runAll()
	if got := sweeper.calls.Load(); got != 1 {
		t.Fatalf("SweepIdleMemory called after unregister: %d", got)
	}

	// Real *daemon.Daemon zero-value satisfies SweepIdleMemory safely.
	unregDaemon := registerDaemonIdleMemorySweeper(&daemon.Daemon{})
	daemonGCTuneIdleHooks.runAll()
	unregDaemon()
}

func TestStartDaemonGCTuneWiringAndEscapeHatch(t *testing.T) {
	t.Run("disabled via LINGER_DAEMON_GCTUNE=off", func(t *testing.T) {
		t.Setenv("LINGER_DAEMON_GCTUNE", "off")
		origProcs := runtime.GOMAXPROCS(0)
		stop := startDaemonGCTune(gctune.Options{TickInterval: 20 * time.Millisecond})
		defer stop()
		if got := runtime.GOMAXPROCS(0); got != origProcs {
			t.Fatalf("expected GOMAXPROCS unchanged (%d) when off, got %d", origProcs, got)
		}
	})

	t.Run("enabled caps GOMAXPROCS and restores cleanly on stop", func(t *testing.T) {
		t.Setenv("LINGER_DAEMON_GCTUNE", "")
		t.Setenv("GOMAXPROCS", "")
		t.Setenv("GOGC", "")
		t.Setenv("GOMEMLIMIT", "")
		t.Setenv("LINGER_DAEMON_MEMLIMIT", "")

		var hookCalled atomic.Bool
		unreg := registerDaemonGCTuneIdleHook(func() { hookCalled.Store(true) })
		defer unreg()

		origProcs := runtime.GOMAXPROCS(0)
		stop := startDaemonGCTune(gctune.Options{TickInterval: 20 * time.Millisecond})
		if origProcs > gctune.MaxProcs {
			if got := runtime.GOMAXPROCS(0); got != gctune.MaxProcs {
				stop()
				t.Fatalf("expected GOMAXPROCS=%d, got %d", gctune.MaxProcs, got)
			}
		}
		daemonGCTuneIdleHooks.runAll()
		if !hookCalled.Load() {
			stop()
			t.Fatal("expected registered idle hook to be invoked")
		}
		stop()
		stop() // idempotent
		if got := runtime.GOMAXPROCS(0); got != origProcs {
			t.Fatalf("expected GOMAXPROCS restored to %d, got %d", origProcs, got)
		}
	})
}
