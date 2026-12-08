package main

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"pgregory.net/rapid"
)

// Covers commit: c66a1e3d8
// Bug classes:
// - notify-coalescer-burst-and-close-invariants
// - startup-orchestrator-once-and-cancel-invariants

func TestProperty_NotifyCoalescerBurstAndCloseInvariants_c66a1e3d8(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		var (
			mu          sync.Mutex
			queue       []func()
			maxPending  int
			ranCount    atomic.Int32
			schedCount  atomic.Int32
			closedAt    int
			isClosed    bool
			notifyAfter bool
		)

		var c *notifyCoalescer
		c = newNotifyCoalescer(
			func(fn func()) {
				schedCount.Add(1)
				mu.Lock()
				queue = append(queue, fn)
				if len(queue) > maxPending {
					maxPending = len(queue)
				}
				mu.Unlock()
			},
			func() {
				ranCount.Add(1)
				if notifyAfter {
					// Simulate a store mutation arriving while the repaint runs.
					notifyAfter = false
					c.Notify()
				}
			},
		)

		steps := rapid.IntRange(5, 80).Draw(t, "steps")
		for i := 0; i < steps; i++ {
			op := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("op_%d", i))
			switch op {
			case 0, 1:
				// Burst of concurrent Notify() calls.
				burst := rapid.IntRange(1, 8).Draw(t, fmt.Sprintf("burst_%d", i))
				beforeSched := schedCount.Load()
				var wg sync.WaitGroup
				for b := 0; b < burst; b++ {
					wg.Add(1)
					go func() {
						defer wg.Done()
						c.Notify()
					}()
				}
				wg.Wait()
				if isClosed && schedCount.Load() != beforeSched {
					t.Fatalf("Notify scheduled callback after Close (step %d)", i)
				}
			case 2:
				// Drain one scheduled callback from the UI queue.
				mu.Lock()
				var fn func()
				if len(queue) > 0 {
					fn = queue[0]
					queue = queue[1:]
				}
				mu.Unlock()
				if fn != nil {
					beforeRan := ranCount.Load()
					fn()
					if isClosed && ranCount.Load() != beforeRan {
						t.Fatalf("queued callback executed run() after Close (step %d)", i)
					}
				}
			case 3:
				// Drain with a mid-execution Notify() to verify follow-up scheduling.
				mu.Lock()
				var fn func()
				if len(queue) > 0 {
					fn = queue[0]
					queue = queue[1:]
				}
				mu.Unlock()
				if fn != nil && !isClosed {
					notifyAfter = true
					beforeRan := ranCount.Load()
					fn()
					if ranCount.Load() != beforeRan+1 {
						t.Fatalf("expected run() to execute once")
					}
					mu.Lock()
					qLen := len(queue)
					mu.Unlock()
					if qLen != 1 {
						t.Fatalf("expected follow-up Notify during run() to queue exactly 1 callback, got %d", qLen)
					}
				}
			case 4:
				if !isClosed {
					isClosed = true
					closedAt = i
					c.Close()
				}
			}

			mu.Lock()
			qLen := len(queue)
			mu.Unlock()
			if qLen > 1 {
				t.Fatalf("coalescer queued %d simultaneous callbacks (max allowed: 1)", qLen)
			}
		}

		if maxPending > 1 {
			t.Fatalf("max concurrent pending callbacks was %d, want <= 1", maxPending)
		}

		// Close must be idempotent and drain remaining queued items without running.
		c.Close()
		c.Close()
		beforeRan := ranCount.Load()
		beforeSched := schedCount.Load()
		c.Notify()
		if schedCount.Load() != beforeSched {
			t.Fatalf("Notify scheduled work after Close (closedAt=%d)", closedAt)
		}
		mu.Lock()
		rem := append([]func(){}, queue...)
		queue = nil
		mu.Unlock()
		for _, fn := range rem {
			fn()
		}
		if ranCount.Load() != beforeRan {
			t.Fatalf("queued callback ran after Close")
		}
	})
}

func TestProperty_StartupOrchestratorOnceAndCancelInvariants_c66a1e3d8(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		fallbackMs := rapid.IntRange(-5, 6).Draw(t, "fallback_ms")
		updaterMs := rapid.IntRange(-5, 6).Draw(t, "updater_ms")
		nilParent := rapid.Bool().Draw(t, "nil_parent")

		var afterCount atomic.Int32
		var updateCount atomic.Int32

		var parent context.Context
		if !nilParent {
			parent = context.Background()
		}

		orch := newStartupOrchestrator(parent, startupHooks{
			FallbackDelay: time.Duration(fallbackMs) * time.Millisecond,
			UpdaterDelay:  time.Duration(updaterMs) * time.Millisecond,
			OnAfterFrame: func(_ context.Context) {
				afterCount.Add(1)
			},
			OnDeferredUpdate: func(_ context.Context) {
				updateCount.Add(1)
			},
		})
		defer orch.Close()

		// Non-positive FallbackDelay must default to startupFirstFrameFallbackDelay.
		if fallbackMs <= 0 && orch.hooks.FallbackDelay != startupFirstFrameFallbackDelay {
			t.Fatalf("non-positive FallbackDelay=%dms did not default to %v, got %v",
				fallbackMs, startupFirstFrameFallbackDelay, orch.hooks.FallbackDelay)
		}
		if updaterMs < 0 && orch.hooks.UpdaterDelay != 0 {
			t.Fatalf("negative UpdaterDelay=%dms was not clamped to 0, got %v", updaterMs, orch.hooks.UpdaterDelay)
		}

		ops := rapid.SliceOfN(rapid.IntRange(0, 3), 2, 16).Draw(t, "ops")
		closeFirst := rapid.Bool().Draw(t, "close_first")

		if closeFirst {
			orch.Close()
			if orch.Context().Err() == nil {
				t.Fatalf("Context() not canceled after Close()")
			}
		}

		var wg sync.WaitGroup
		for _, op := range ops {
			wg.Add(1)
			go func() {
				defer wg.Done()
				switch op {
				case 0:
					orch.ArmFallback()
				case 1:
					orch.MarkFirstFrame()
				case 2:
					time.Sleep(time.Millisecond)
				case 3:
					orch.Close()
				}
			}()
		}
		wg.Wait()

		// Allow tiny scheduled timers (<=6ms) to either fire or be canceled by Close.
		if !closeFirst && updaterMs > 0 && updaterMs <= 6 {
			time.Sleep(time.Duration(updaterMs+2) * time.Millisecond)
		}
		orch.Close()
		orch.Close()

		if orch.Context().Err() == nil {
			t.Fatalf("Context() must be canceled after Close()")
		}
		if ac := afterCount.Load(); ac > 1 {
			t.Fatalf("OnAfterFrame ran %d times, want <= 1", ac)
		}
		if uc := updateCount.Load(); uc > 1 {
			t.Fatalf("OnDeferredUpdate ran %d times, want <= 1", uc)
		}
		if closeFirst {
			if afterCount.Load() != 0 {
				t.Fatalf("OnAfterFrame ran %d times despite Close before any trigger", afterCount.Load())
			}
			if updateCount.Load() != 0 {
				t.Fatalf("OnDeferredUpdate ran %d times despite Close before any trigger", updateCount.Load())
			}
		}
	})
}
