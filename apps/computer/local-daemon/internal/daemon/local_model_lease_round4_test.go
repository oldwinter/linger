package daemon

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// guardedRestartingLocalModels simulates a real unload-guarded local model library
// where unloading/restarting reservations can overlap with AcquireUseChecked and
// re-arm right after EnsureLoaded returns.
type guardedRestartingLocalModels struct {
	mu                     sync.Mutex
	knownModels            map[string]bool
	pendingTransition      bool
	waitCh                 chan struct{}
	failPreEnsureAcquires  int
	rearmOnEnsureRemaining int
	ensureCalls            int
	waitCalls              int
	activeLeases           int
	peakLeases             int
	leaseReleases          int
}

func newGuardedRestartingLocalModels(model string) *guardedRestartingLocalModels {
	return &guardedRestartingLocalModels{
		knownModels: map[string]bool{model: true},
	}
}

func (g *guardedRestartingLocalModels) setPending(pending bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.pendingTransition = pending
	if !pending && g.waitCh != nil {
		close(g.waitCh)
		g.waitCh = nil
	}
}

func (g *guardedRestartingLocalModels) ResolvePiModel(string) localmodels.PiModelBinding {
	return localmodels.PiModelBinding{}
}

func (g *guardedRestartingLocalModels) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}

func (g *guardedRestartingLocalModels) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{Available: true}
}

func (g *guardedRestartingLocalModels) EnsureLoaded(ctx context.Context, piModel string) error {
	if piModel == "" {
		return g.WaitPendingUnloads(ctx)
	}
	g.mu.Lock()
	g.ensureCalls++
	if g.rearmOnEnsureRemaining > 0 {
		g.rearmOnEnsureRemaining--
		// Simulate an immediate unload/restart reservation landing right as EnsureLoaded returns.
		g.pendingTransition = true
	}
	g.mu.Unlock()
	return nil
}

func (g *guardedRestartingLocalModels) IsStandbyModel(string) bool { return false }
func (g *guardedRestartingLocalModels) WillLoad(string) bool       { return false }

func (g *guardedRestartingLocalModels) IsLoadedHealthy(context.Context, string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return !g.pendingTransition
}

func (g *guardedRestartingLocalModels) AcquireUse(piModel string) func() {
	_, rel, _ := g.AcquireUseChecked(piModel)
	return rel
}

func (g *guardedRestartingLocalModels) HasPendingUnload() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.pendingTransition
}

func (g *guardedRestartingLocalModels) WaitPendingUnloads(ctx context.Context) error {
	for {
		g.mu.Lock()
		if !g.pendingTransition {
			g.mu.Unlock()
			return nil
		}
		g.waitCalls++
		if g.waitCh == nil {
			g.waitCh = make(chan struct{})
		}
		ch := g.waitCh
		g.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (g *guardedRestartingLocalModels) RequiresUseLease(piModel string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if piModel == "" {
		return g.pendingTransition || len(g.knownModels) > 0
	}
	return g.knownModels[piModel]
}

func (g *guardedRestartingLocalModels) IsModelLoadedReady(piModel string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.pendingTransition || piModel == "" {
		return false
	}
	return g.knownModels[piModel]
}

func (g *guardedRestartingLocalModels) AcquireUseChecked(piModel string) (string, func(), bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.pendingTransition {
		return "", func() {}, false
	}
	if g.failPreEnsureAcquires > 0 {
		g.failPreEnsureAcquires--
		return "", func() {}, false
	}
	if piModel != "" && !g.knownModels[piModel] {
		return "", func() {}, false
	}
	leasedModel := piModel
	if leasedModel == "" {
		for m := range g.knownModels {
			leasedModel = m
			break
		}
	}
	g.activeLeases++
	if g.activeLeases > g.peakLeases {
		g.peakLeases = g.activeLeases
	}
	var once sync.Once
	return leasedModel, func() {
		once.Do(func() {
			g.mu.Lock()
			if g.activeLeases > 0 {
				g.activeLeases--
			}
			g.leaseReleases++
			g.mu.Unlock()
		})
	}, true
}

func (g *guardedRestartingLocalModels) PiModelContextWindow(string) int          { return 0 }
func (g *guardedRestartingLocalModels) PiModelEffectiveContextWindow(string) int { return 0 }

func TestModelInvokeEmptyModelWaitsForRestartingAndNeverInvokesUnleased(t *testing.T) {
	t.Parallel()
	invoker := newFakeModelInvoker()
	d, stream := modelInvokeFixture(t, invoker)
	lib := newGuardedRestartingLocalModels(localRunModel)
	lib.setPending(true)
	d.localModels = lib

	command := modelInvokeCommand("invoke-empty-restarting", map[string]any{
		"model":            "",
		"wake_local_model": true,
	})
	command.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}

	// Must block waiting for the restarting reservation rather than entering Invoke without a lease.
	select {
	case <-invoker.started:
		t.Fatal("model_invoke started while restarting reservation was still active")
	case <-time.After(30 * time.Millisecond):
	}

	lib.setPending(false)

	select {
	case <-invoker.started:
	case <-time.After(2 * time.Second):
		t.Fatal("model_invoke did not start after restarting cleared")
	}

	lib.mu.Lock()
	activeWhileRunning := lib.activeLeases
	waitCalls := lib.waitCalls
	lib.mu.Unlock()
	if activeWhileRunning != 1 {
		t.Fatalf("activeLeases while invoking empty-model Pi call = %d, want 1", activeWhileRunning)
	}
	if waitCalls == 0 {
		t.Fatal("expected model_invoke to wait on WaitPendingUnloads before acquiring lease")
	}

	close(invoker.release)
	payload := waitForModelInvoked(t, stream, "invoke-empty-restarting")
	if payload["outcome"] != "completed" {
		t.Fatalf("payload = %v, want completed", payload)
	}
	d.WaitForOperations()

	lib.mu.Lock()
	activeAfter := lib.activeLeases
	releases := lib.leaseReleases
	lib.mu.Unlock()
	if activeAfter != 0 || releases != 1 {
		t.Fatalf("after invoke: activeLeases=%d releases=%d, want 0 and 1", activeAfter, releases)
	}
}

func TestSessionCompactRetriesAfterPostEnsureUnloadReservationAndNeverCompactsUnleased(t *testing.T) {
	t.Parallel()
	t.Run("retries until real active lease is acquired after post-ensure reservation", func(t *testing.T) {
		session := newFakeParkedSession(native.CompactResult{Outcome: "compacted"})
		session.modelID = localRunModel
		d, stream, _ := sessionCompactFixture(t, session, nil)
		lib := newGuardedRestartingLocalModels(localRunModel)
		// Initial AcquireUseChecked fails (e.g. cold cache / race before EnsureLoaded),
		// and right as EnsureLoaded completes a pending unload/restart reservation lands
		// before the post-ensure AcquireUseChecked runs.
		lib.failPreEnsureAcquires = 1
		lib.rearmOnEnsureRemaining = 1
		d.localModels = lib
		d.takeParkedSession = func(runtimeType, contextKey string) parkedSession {
			if runtimeType == "pi" && contextKey == "context-1" {
				return session
			}
			return nil
		}

		// Background releaser clears each pending reservation once WaitPendingUnloads observes it.
		stopReleaser := make(chan struct{})
		var releaserWG sync.WaitGroup
		releaserWG.Add(1)
		go func() {
			defer releaserWG.Done()
			for {
				select {
				case <-stopReleaser:
					return
				case <-time.After(5 * time.Millisecond):
					lib.mu.Lock()
					waiting := lib.pendingTransition && lib.waitCh != nil
					lib.mu.Unlock()
					if waiting {
						lib.setPending(false)
					}
				}
			}
		}()
		defer func() {
			close(stopReleaser)
			releaserWG.Wait()
		}()

		if err := d.handleSessionCompact(context.Background(), stream, piSessionCompactCommand("compact-retry-lease")); err != nil {
			t.Fatal(err)
		}

		select {
		case <-session.started:
		case <-time.After(2 * time.Second):
			t.Fatal("session compaction did not start after reservations cleared")
		}

		lib.mu.Lock()
		activeWhileCompacting := lib.activeLeases
		ensures := lib.ensureCalls
		lib.mu.Unlock()
		if activeWhileCompacting != 1 {
			t.Fatalf("activeLeases during compaction = %d, want 1 (must never compact unleased)", activeWhileCompacting)
		}
		if ensures < 2 {
			t.Fatalf("expected retry loop after post-ensure reservation (ensureCalls=%d, want >= 2)", ensures)
		}

		close(session.release)
		payload := waitForSessionCompacted(t, stream, "compact-retry-lease")
		if payload["outcome"] != "compacted" {
			t.Fatalf("payload = %v, want compacted", payload)
		}

		lib.mu.Lock()
		activeAfter := lib.activeLeases
		lib.mu.Unlock()
		if activeAfter != 0 {
			t.Fatalf("activeLeases after compaction = %d, want 0", activeAfter)
		}
	})

	t.Run("fails safely instead of compacting unleased when reservations persist past retry cap", func(t *testing.T) {
		session := newFakeParkedSession(native.CompactResult{Outcome: "compacted"})
		session.modelID = localRunModel
		close(session.release)
		d, stream, _ := sessionCompactFixture(t, session, nil)
		lib := newGuardedRestartingLocalModels(localRunModel)
		// Pre-ensure AcquireUseChecked misses and EnsureLoaded re-arms a new
		// unload/restart reservation on every attempt past the retry cap.
		lib.failPreEnsureAcquires = maxLocalModelLeaseAttempts * 3
		lib.rearmOnEnsureRemaining = maxLocalModelLeaseAttempts + 4
		d.localModels = lib
		d.takeParkedSession = func(runtimeType, contextKey string) parkedSession {
			if runtimeType == "pi" && contextKey == "context-1" {
				return session
			}
			return nil
		}

		stopReleaser := make(chan struct{})
		var releaserWG sync.WaitGroup
		releaserWG.Add(1)
		go func() {
			defer releaserWG.Done()
			for {
				select {
				case <-stopReleaser:
					return
				case <-time.After(2 * time.Millisecond):
					lib.mu.Lock()
					waiting := lib.pendingTransition && lib.waitCh != nil
					lib.mu.Unlock()
					if waiting {
						lib.setPending(false)
					}
				}
			}
		}()
		defer func() {
			close(stopReleaser)
			releaserWG.Wait()
		}()

		if err := d.handleSessionCompact(context.Background(), stream, piSessionCompactCommand("compact-fail-no-lease")); err != nil {
			t.Fatal(err)
		}
		payload := waitForSessionCompacted(t, stream, "compact-fail-no-lease")
		if payload["outcome"] != "failed" {
			t.Fatalf("payload = %v, want failed when active lease cannot be confirmed", payload)
		}
		if session.compacted.Load() {
			t.Fatal("session compaction proceeded without an active local model lease")
		}
	})
}
