package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestDeferredEngineUpgradeHandoffFiresTeardownAndInvalidationCallbacks(t *testing.T) {
	t.Run("staged_deferred_upgrade_notifies_teardown_and_invalidation_before_swap", func(t *testing.T) {
		const (
			modelID = "m1"
			piModel = "local/m1"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		var (
			mu                       sync.Mutex
			events                   []string
			invalidated              []string
			teardownCalls            atomic.Int32
			sawUpgradeCallsInHooks   atomic.Int32
			sawPendingUnloadInHooks  atomic.Int32
			lib                      *Library
			record                   = &recorder{}
			beforeSwapTeardownCount  int32
			beforeSwapInvalidatedLen int
		)
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				// Re-entering Library verifies l.mu is unlocked before invoking the hook.
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				teardownCalls.Add(1)
				mu.Lock()
				if len(events) == 0 && len(callsWithPrefix(fake, "upgrade ")) > 0 {
					sawUpgradeCallsInHooks.Add(1)
				}
				events = append(events, "before_teardown")
				mu.Unlock()
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				mu.Lock()
				if len(invalidated) == 0 && len(callsWithPrefix(fake, "upgrade ")) > 0 {
					sawUpgradeCallsInHooks.Add(1)
				}
				invalidated = append(invalidated, gotPiModel)
				events = append(events, "invalidated:"+gotPiModel)
				mu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		mu.Lock()
		events = nil
		invalidated = nil
		mu.Unlock()
		teardownCalls.Store(0)
		sawUpgradeCallsInHooks.Store(0)
		sawPendingUnloadInHooks.Store(0)

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}

		lib.mu.Lock()
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{
			ModelID:    modelID,
			PiModel:    piModel,
			Engine:     "polystrata",
			WarmupMode: PrefixWarmupModeStrataPin,
		}
		lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
			staged: true,
		}
		lib.mu.Unlock()

		// Releasing the final lease launches the staged deferred upgrade handoff.
		// BeforeModelTeardown and OnPrefixWarmupInvalidated must run synchronously
		// inside dispatchIdleHandoff BEFORE the upgrade swap subprocess starts.
		releaseLease()

		beforeSwapTeardownCount = teardownCalls.Load()
		mu.Lock()
		beforeSwapInvalidatedLen = len(invalidated)
		initialEvents := append([]string(nil), events...)
		mu.Unlock()

		if beforeSwapTeardownCount < 1 {
			t.Fatalf("BeforeModelTeardown calls immediately after releaseLease = %d, want >= 1", beforeSwapTeardownCount)
		}
		if beforeSwapInvalidatedLen < 1 {
			t.Fatalf("OnPrefixWarmupInvalidated calls immediately after releaseLease = %d, want >= 1", beforeSwapInvalidatedLen)
		}
		if len(initialEvents) < 2 || initialEvents[0] != "before_teardown" || initialEvents[1] != "invalidated:"+piModel {
			t.Fatalf("initial callback order = %v, want [before_teardown invalidated:%s ...]", initialEvents, piModel)
		}
		if sawUpgradeCallsInHooks.Load() != 0 {
			t.Fatalf("upgrade subprocess already spawned before initial handoff callbacks ran")
		}
		if sawPendingUnloadInHooks.Load() < 2 {
			t.Fatalf("HasPendingUnload observed in callbacks = %d, want >= 2", sawPendingUnloadInHooks.Load())
		}

		waitFor(t, "staged deferred upgrade completes cleanly", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			cleared := lib.activePreLaunch == 0 && len(lib.engineUpgrades) == 0 && len(lib.jobs) == 0
			lib.mu.Unlock()
			return cleared && row != nil && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		mu.Lock()
		gotInvalidated := append([]string(nil), invalidated...)
		mu.Unlock()
		if len(gotInvalidated) == 0 || gotInvalidated[0] != piModel {
			t.Fatalf("invalidated models = %v, want first entry %q", gotInvalidated, piModel)
		}
	})

	t.Run("empty_invalidated_still_fires_before_model_teardown", func(t *testing.T) {
		const modelID = "m1-no-pimodel"
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		var (
			teardownCalls    atomic.Int32
			invalidatedCalls atomic.Int32
		)
		lib := New(Options{
			Tool:         &fake.tool,
			Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			BeforeModelTeardown: func() {
				teardownCalls.Add(1)
			},
			OnPrefixWarmupInvalidated: func(string) {
				invalidatedCalls.Add(1)
			},
		})
		t.Cleanup(lib.Close)

		lib.mu.Lock()
		lib.current = &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: modelID, PiModel: "", State: "loaded", Engine: "llama.cpp"},
			},
		}
		lib.mu.Unlock()

		_, releaseLease, ok := lib.AcquireUseChecked("")
		if !ok {
			t.Fatal("AcquireUseChecked(\"\") failed")
		}
		lib.mu.Lock()
		lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
			staged: true,
		}
		lib.mu.Unlock()

		releaseLease()
		if teardownCalls.Load() < 1 {
			t.Fatalf("BeforeModelTeardown calls with empty invalidated = %d, want >= 1", teardownCalls.Load())
		}
		if invalidatedCalls.Load() != 0 {
			t.Fatalf("OnPrefixWarmupInvalidated calls with empty PiModel = %d, want 0", invalidatedCalls.Load())
		}
		waitFor(t, "deferred upgrade exits", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.activePreLaunch == 0 && len(lib.engineUpgrades) == 0 && len(lib.jobs) == 0
		})
	})

	for _, tc := range []struct {
		name            string
		panicTeardown   bool
		panicInvalidate bool
	}{
		{name: "panicking_teardown_hook_cleans_up_prelaunch_and_overlay", panicTeardown: true},
		{name: "panicking_invalidation_hook_cleans_up_prelaunch_and_overlay", panicInvalidate: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const (
				modelID = "m1-panic"
				piModel = "local/m1-panic"
			)
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)
			var shouldPanic atomic.Bool
			shouldPanic.Store(true)
			lib := New(Options{
				Tool:         &fake.tool,
				Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory: filepath.Join(t.TempDir(), "jobs"),
				BeforeModelTeardown: func() {
					if tc.panicTeardown && shouldPanic.Swap(false) {
						panic("injected BeforeModelTeardown panic")
					}
				},
				OnPrefixWarmupInvalidated: func(string) {
					if tc.panicInvalidate && shouldPanic.Swap(false) {
						panic("injected OnPrefixWarmupInvalidated panic")
					}
				},
			})
			t.Cleanup(lib.Close)

			lib.mu.Lock()
			lib.current = &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: modelID, PiModel: piModel, State: "loaded", Engine: "polystrata"},
				},
			}
			lib.mu.Unlock()

			_, releaseLease, ok := lib.AcquireUseChecked(piModel)
			if !ok {
				t.Fatal("AcquireUseChecked failed")
			}
			lib.mu.Lock()
			lib.prefixWarmed[modelID] = prefixWarmupFingerprint{
				ModelID:    modelID,
				PiModel:    piModel,
				Engine:     "polystrata",
				WarmupMode: PrefixWarmupModeStrataPin,
			}
			lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
				action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
				staged: true,
			}
			lib.mu.Unlock()

			panicked := false
			func() {
				defer func() {
					if recover() != nil {
						panicked = true
					}
				}()
				releaseLease()
			}()
			if !panicked {
				t.Fatal("expected injected callback panic to propagate")
			}

			lib.mu.Lock()
			preLaunch := lib.activePreLaunch
			preLaunchZeroNil := lib.preLaunchZero == nil
			upgradesLen := len(lib.engineUpgrades)
			jobsLen := len(lib.jobs)
			lib.mu.Unlock()

			if preLaunch != 0 || !preLaunchZeroNil {
				t.Fatalf("after panic: activePreLaunch=%d preLaunchZeroNil=%v, want 0/true", preLaunch, preLaunchZeroNil)
			}
			if upgradesLen != 0 || jobsLen != 0 {
				t.Fatalf("after panic: engineUpgrades=%d jobs=%d, want 0/0", upgradesLen, jobsLen)
			}
			if got := lib.ActiveJobCount(); got != 0 {
				t.Fatalf("ActiveJobCount after panic = %d, want 0", got)
			}
			if got := lib.ActiveInferenceLeaseCount(); got != 0 {
				t.Fatalf("ActiveInferenceLeaseCount after panic = %d, want 0", got)
			}
			if lib.HasPendingUnload() {
				t.Fatal("HasPendingUnload after panic = true, want false")
			}
			assertPrefetchPreemptZero(t, lib, "after panicking handoff callback")
		})
	}
}

func TestAcquireUseCheckedPreemptFirstAttemptOMLXPrefixWarmupResumesOnIdle(t *testing.T) {
	t.Run("first_attempt_preempted_resumes_on_release_without_refresh", func(t *testing.T) {
		const (
			modelID = "omlx-m1"
			piModel = "local/omlx-m1"
		)
		var calls atomic.Int32
		attempt1Started := make(chan struct{}, 1)
		attempt1Canceled := make(chan struct{}, 1)

		lib := New(Options{
			WarmupOMLXPrefix: func(ctx context.Context, target PrefixWarmupTarget) (bool, error) {
				switch calls.Add(1) {
				case 1:
					select {
					case attempt1Started <- struct{}{}:
					default:
					}
					<-ctx.Done()
					select {
					case attempt1Canceled <- struct{}{}:
					default:
					}
					return false, ctx.Err()
				default:
					return true, nil
				}
			},
		})
		t.Cleanup(lib.Close)

		snap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18601/v1"},
				},
			},
		}
		lib.mu.Lock()
		lib.current = snap
		stopGen := lib.stopGen
		lib.mu.Unlock()

		// Start first-attempt oMLX Layer-1 warmup (no prior retry entry exists).
		lib.reconcilePrefixWarmups(snap, stopGen)
		select {
		case <-attempt1Started:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for attempt #1 oMLX warmup to start")
		}

		lib.mu.Lock()
		_, hadRetryBefore := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if hadRetryBefore {
			t.Fatal("expected no prefixWarmupRetries entry during first attempt before preemption")
		}

		// Preempt attempt #1 via AcquireUseChecked.
		leasedModel, release, ok := lib.AcquireUseChecked(piModel)
		if !ok || leasedModel != NormalizeLocalPiModel(piModel) {
			t.Fatalf("AcquireUseChecked(%q) = (%q, _, %v), want (%q, _, true)", piModel, leasedModel, ok, NormalizeLocalPiModel(piModel))
		}
		select {
		case <-attempt1Canceled:
		case <-time.After(3 * time.Second):
			release()
			t.Fatal("timed out waiting for AcquireUseChecked to cancel attempt #1")
		}

		// Wait for canceled attempt #1 goroutine to finish unwinding and confirm
		// it did not delete/overwrite awaitingIdle or launch a duplicate warmup.
		waitFor(t, "canceled attempt #1 exits cleanly while lease held", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmupInFlight[modelID]) == 0
		})
		lib.mu.Lock()
		retry, hasRetry := lib.prefixWarmupRetries[modelID]
		_, warmedWhileLeased := lib.prefixWarmed[modelID]
		lib.mu.Unlock()
		if !hasRetry || !retry.awaitingIdle || retry.attempts != 0 || retry.timer != nil {
			release()
			t.Fatalf("retry state while leased = (ok=%v, %+v), want awaitingIdle=true attempts=0 timer=nil", hasRetry, retry)
		}
		if warmedWhileLeased || calls.Load() != 1 {
			release()
			t.Fatalf("unexpected state while leased: warmed=%v calls=%d", warmedWhileLeased, calls.Load())
		}

		// Releasing the lease (1 -> 0) must automatically resume warmup without any Refresh().
		release()
		waitFor(t, "first-attempt preempted oMLX warmup resumes and warms cleanly", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			_, warmed := lib.prefixWarmed[modelID]
			_, stillHasRetry := lib.prefixWarmupRetries[modelID]
			return calls.Load() == 2 && warmed && !stillHasRetry && len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupInFlight) == 0
		})
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after preempted first-attempt warmup resumed")
	})

	t.Run("aborted_multimodel_acquire_rollback_resumes_first_attempt_warmup", func(t *testing.T) {
		const (
			modelA = "omlx-m1-rb"
			piA    = "local/omlx-m1-rb"
			modelB = "peer-m2-rb"
			piB    = "local/peer-m2-rb"
		)
		var calls atomic.Int32
		attempt1Started := make(chan struct{}, 1)
		attempt2Done := make(chan struct{}, 1)

		lib := New(Options{
			WarmupOMLXPrefix: func(ctx context.Context, _ PrefixWarmupTarget) (bool, error) {
				if calls.Add(1) == 1 {
					select {
					case attempt1Started <- struct{}{}:
					default:
					}
					<-ctx.Done()
					return false, ctx.Err()
				}
				select {
				case attempt2Done <- struct{}{}:
				default:
				}
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		snap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelA,
					PiModel:  piA,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18602/v1"},
				},
				{
					ID:       modelB,
					PiModel:  piB,
					State:    "loaded",
					Engine:   "llama.cpp",
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18603/v1"},
				},
			},
		}
		lib.mu.Lock()
		lib.current = snap
		stopGen := lib.stopGen
		lib.mu.Unlock()

		lib.reconcilePrefixWarmups(snap, stopGen)
		select {
		case <-attempt1Started:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for attempt #1")
		}

		// Force AcquireUseChecked("") to fail verification during its unlocked
		// preemption window by flipping modelB to idle via modelB's idlePreempt hook.
		lib.mu.Lock()
		lib.idlePreempt[modelB] = []*idleWarmupHandle{
			{
				cancel: func() {
					lib.mu.Lock()
					lib.current.Models[1].State = "idle"
					lib.mu.Unlock()
				},
			},
		}
		lib.mu.Unlock()

		leasedModel, release, ok := lib.AcquireUseChecked("")
		if ok || leasedModel != "" {
			release()
			t.Fatalf("AcquireUseChecked(\"\") = (%q, _, %v), want (\"\", _, false)", leasedModel, ok)
		}

		select {
		case <-attempt2Done:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for rolled-back AcquireUseChecked to resume first-attempt warmup")
		}
		waitFor(t, "rolled-back first-attempt warmup completes cleanly", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			_, warmed := lib.prefixWarmed[modelA]
			return calls.Load() == 2 && warmed && len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupRetries) == 0
		})
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after rolled-back acquire resumed first-attempt warmup")
	})

	t.Run("stop_all_during_awaiting_idle_aborts_without_firing_after_release", func(t *testing.T) {
		const (
			modelID = "omlx-m1-stop"
			piModel = "local/omlx-m1-stop"
		)
		var calls atomic.Int32
		attempt1Started := make(chan struct{}, 1)
		attempt1Canceled := make(chan struct{}, 1)

		lib := New(Options{
			WarmupOMLXPrefix: func(ctx context.Context, _ PrefixWarmupTarget) (bool, error) {
				if calls.Add(1) == 1 {
					select {
					case attempt1Started <- struct{}{}:
					default:
					}
					<-ctx.Done()
					select {
					case attempt1Canceled <- struct{}{}:
					default:
					}
					return false, ctx.Err()
				}
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		snap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18604/v1"},
				},
			},
		}
		lib.mu.Lock()
		lib.current = snap
		stopGen := lib.stopGen
		lib.mu.Unlock()

		lib.reconcilePrefixWarmups(snap, stopGen)
		select {
		case <-attempt1Started:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for attempt #1")
		}

		_, release, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		select {
		case <-attempt1Canceled:
		case <-time.After(3 * time.Second):
			release()
			t.Fatal("timed out waiting for attempt #1 cancellation")
		}
		waitFor(t, "attempt #1 goroutine finished", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmupInFlight[modelID]) == 0
		})

		// Complete a StopAll cycle while awaitingIdle is pending.
		endStop := lib.beginStopAll()
		endStop()

		// Releasing the lease after StopAll must not fire the canceled warmup.
		release()
		lib.Close()

		if got := calls.Load(); got != 1 {
			t.Fatalf("WarmupOMLXPrefix calls after StopAll + release = %d, want 1", got)
		}
		lib.mu.Lock()
		_, warmed := lib.prefixWarmed[modelID]
		retryCount := len(lib.prefixWarmupRetries)
		lib.mu.Unlock()
		if warmed || retryCount != 0 {
			t.Fatalf("after StopAll + release: warmed=%v retryCount=%d, want false/0", warmed, retryCount)
		}
	})

	t.Run("initial_reconcile_while_leased_defers_and_resumes_on_release", func(t *testing.T) {
		const (
			modelID = "omlx-m1-leased-init"
			piModel = "local/omlx-m1-leased-init"
		)
		var calls atomic.Int32
		lib := New(Options{
			WarmupOMLXPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
				calls.Add(1)
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		snap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18605/v1"},
				},
			},
		}
		lib.mu.Lock()
		lib.current = snap
		stopGen := lib.stopGen
		lib.mu.Unlock()

		_, release, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		lib.reconcilePrefixWarmups(snap, stopGen)

		lib.mu.Lock()
		retry, hasRetry := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if !hasRetry || !retry.awaitingIdle || retry.attempts != 0 || calls.Load() != 0 {
			release()
			t.Fatalf("while leased: hasRetry=%v retry=%+v calls=%d, want awaitingIdle=true attempts=0 calls=0", hasRetry, retry, calls.Load())
		}

		release()
		waitFor(t, "deferred initial oMLX warmup executes after lease release", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			_, warmed := lib.prefixWarmed[modelID]
			return calls.Load() == 1 && warmed && len(lib.prefixWarmupRetries) == 0
		})
	})
}

type orderedUnloadCheckBackend struct {
	stubIdleUnloadBackend
	onUnload func(modelID string) error
}

func (b *orderedUnloadCheckBackend) UnloadModel(ctx context.Context, modelID string) error {
	if b.onUnload != nil {
		if err := b.onUnload(modelID); err != nil {
			return err
		}
	}
	return b.stubIdleUnloadBackend.UnloadModel(ctx, modelID)
}

func TestUnloadIdleModelsFiresBeforeModelTeardownAndInvalidation(t *testing.T) {
	t.Run("notifies_teardown_and_invalidation_before_backend_unload", func(t *testing.T) {
		const (
			modelID = "omlx-qwen"
			piModel = "local/omlx-qwen"
		)
		var (
			mu                      sync.Mutex
			events                  []string
			invalidated             []string
			sawPendingUnloadInHooks atomic.Int32
			lib                     *Library
		)
		backend := &orderedUnloadCheckBackend{
			onUnload: func(id string) error {
				mu.Lock()
				events = append(events, "backend_unload:"+id)
				mu.Unlock()
				return nil
			},
		}
		lib = New(Options{
			ActionTimeout: time.Second,
			Backends:      []LocalModelBackend{backend},
			BeforeModelTeardown: func() {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				mu.Lock()
				events = append(events, "before_teardown")
				mu.Unlock()
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				mu.Lock()
				invalidated = append(invalidated, gotPiModel)
				events = append(events, "invalidated:"+gotPiModel)
				mu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		lib.mu.Lock()
		lib.current = &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: modelID, Name: "Qwen", PiModel: piModel, Engine: "stub", State: "loaded", MemoryBytes: 4 << 30},
			},
		}
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, WarmupMode: PrefixWarmupModeOMLXPrefill}
		lib.prefixWarmupRetries[modelID] = prefixWarmupRetryState{
			fp:           prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel},
			attempts:     1,
			awaitingIdle: true,
			stopGen:      lib.stopGen,
		}
		lib.mu.Unlock()

		rep := lib.UnloadIdleModels(t.Context(), modelID)
		if rep.Confirmed != 1 || rep.Failed != 0 || rep.SkippedBusy != 0 {
			t.Fatalf("UnloadIdleModels = %+v, want Confirmed=1 Failed=0 SkippedBusy=0", rep)
		}

		wantEvents := []string{"before_teardown", "invalidated:" + piModel, "backend_unload:" + modelID}
		mu.Lock()
		gotEvents := append([]string(nil), events...)
		gotInvalidated := append([]string(nil), invalidated...)
		mu.Unlock()
		if !reflect.DeepEqual(gotEvents, wantEvents) {
			t.Fatalf("event order = %v, want %v", gotEvents, wantEvents)
		}
		if !reflect.DeepEqual(gotInvalidated, []string{piModel}) {
			t.Fatalf("invalidated = %v, want [%q]", gotInvalidated, piModel)
		}
		if sawPendingUnloadInHooks.Load() != 2 {
			t.Fatalf("HasPendingUnload observed in hooks = %d, want 2", sawPendingUnloadInHooks.Load())
		}
		lib.mu.Lock()
		_, stillWarmed := lib.prefixWarmed[modelID]
		_, stillRetry := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if stillWarmed || stillRetry {
			t.Fatalf("warmup caches not cleared: warmed=%v retry=%v", stillWarmed, stillRetry)
		}
	})

	t.Run("backend_unload_failure_clears_warmup_state_and_releases_reservation", func(t *testing.T) {
		const (
			modelID = "omlx-qwen-fail"
			piModel = "local/omlx-qwen-fail"
		)
		var (
			teardownCalls atomic.Int32
			invalidated   []string
			mu            sync.Mutex
		)
		backend := &orderedUnloadCheckBackend{
			onUnload: func(string) error {
				return errors.New("backend refused unload")
			},
		}
		lib := New(Options{
			ActionTimeout: time.Second,
			Backends:      []LocalModelBackend{backend},
			BeforeModelTeardown: func() {
				teardownCalls.Add(1)
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				mu.Lock()
				invalidated = append(invalidated, gotPiModel)
				mu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		lib.mu.Lock()
		lib.current = &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: modelID, Name: "Qwen Fail", PiModel: piModel, Engine: "stub", State: "loaded", MemoryBytes: 2 << 30},
			},
		}
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel}
		lib.mu.Unlock()

		rep := lib.UnloadIdleModels(t.Context(), modelID)
		if rep.Confirmed != 0 || rep.Failed != 1 {
			t.Fatalf("UnloadIdleModels on failure = %+v, want Confirmed=0 Failed=1", rep)
		}
		if teardownCalls.Load() != 1 {
			t.Fatalf("BeforeModelTeardown calls = %d, want 1", teardownCalls.Load())
		}
		mu.Lock()
		gotInvalidated := append([]string(nil), invalidated...)
		mu.Unlock()
		if !reflect.DeepEqual(gotInvalidated, []string{piModel}) {
			t.Fatalf("invalidated = %v, want [%q]", gotInvalidated, piModel)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload remained true after failed UnloadIdleModels")
		}
		if !lib.CanUnloadIdle(modelID) {
			t.Fatal("CanUnloadIdle = false after failed UnloadIdleModels rolled back reservation")
		}
		lib.mu.Lock()
		_, stillWarmed := lib.prefixWarmed[modelID]
		lib.mu.Unlock()
		if stillWarmed {
			t.Fatal("prefixWarmed was not cleared before unload attempt")
		}
	})

	t.Run("ttl_idle_unload_and_unload_all_loaded_fire_teardown_and_invalidation", func(t *testing.T) {
		for _, mode := range []string{"idleUnloadOne", "UnloadAllLoaded"} {
			t.Run(mode, func(t *testing.T) {
				const (
					modelID = "omlx-qwen-sweep"
					piModel = "local/omlx-qwen-sweep"
				)
				var (
					mu     sync.Mutex
					events []string
				)
				backend := &orderedUnloadCheckBackend{
					onUnload: func(id string) error {
						mu.Lock()
						events = append(events, "backend_unload:"+id)
						mu.Unlock()
						return nil
					},
				}
				now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
				clock := newTestClock(now)
				lib := New(Options{
					ActionTimeout:     time.Second,
					IdleUnloadTTL:     5 * time.Minute,
					IdleSweepInterval: time.Hour,
					Backends:          []LocalModelBackend{backend},
					Now:               clock.Now,
					BeforeModelTeardown: func() {
						mu.Lock()
						events = append(events, "before_teardown")
						mu.Unlock()
					},
					OnPrefixWarmupInvalidated: func(gotPiModel string) {
						mu.Lock()
						events = append(events, "invalidated:"+gotPiModel)
						mu.Unlock()
					},
				})
				t.Cleanup(lib.Close)

				lib.mu.Lock()
				lib.current = &wire.LocalModelsSnapshot{
					Available: true,
					Models: []wire.LocalModel{
						{ID: modelID, Name: "Qwen Sweep", PiModel: piModel, Engine: "stub", State: "loaded", MemoryBytes: 2 << 30},
					},
				}
				lib.activity[modelID] = &modelActivity{lastUsedAt: now.Add(-10 * time.Minute)}
				lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel}
				lib.mu.Unlock()

				if mode == "idleUnloadOne" {
					lib.sweepIdleModels()
				} else {
					lib.UnloadAllLoaded(t.Context())
				}

				wantPrefix := []string{"before_teardown", "invalidated:" + piModel, "backend_unload:" + modelID}
				mu.Lock()
				got := append([]string(nil), events...)
				mu.Unlock()
				if len(got) < len(wantPrefix) || !reflect.DeepEqual(got[:len(wantPrefix)], wantPrefix) {
					t.Fatalf("%s event order = %v, want prefix %v", mode, got, wantPrefix)
				}
			})
		}
	})
}

type gatedRefreshUnloadBackend struct {
	mu               sync.Mutex
	modelID          string
	piModel          string
	loaded           bool
	snapshotCalls    int
	gateSnapshotCall int
	snapshotCaptured chan struct{}
	snapshotRelease  chan struct{}
	unloadEntered    chan struct{}
	unloadRelease    chan struct{}
	onUnload         func(modelID string) error
}

func (b *gatedRefreshUnloadBackend) Name() string { return EngineOMLX }

func (b *gatedRefreshUnloadBackend) Snapshot(ctx context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	b.snapshotCalls++
	callNum := b.snapshotCalls
	loaded := b.loaded
	modelID := b.modelID
	piModel := b.piModel
	gateCall := b.gateSnapshotCall
	capturedCh := b.snapshotCaptured
	releaseCh := b.snapshotRelease
	b.mu.Unlock()

	if gateCall > 0 && callNum == gateCall {
		if capturedCh != nil {
			select {
			case <-capturedCh:
			default:
				close(capturedCh)
			}
		}
		if releaseCh != nil {
			select {
			case <-releaseCh:
			case <-ctx.Done():
				return wire.LocalModelsSnapshot{}, nil, ctx.Err()
			}
		}
	}

	state := "idle"
	var endpoint *wire.LocalModelEndpoint
	var specs []DirectPiModelSpec
	if loaded {
		state = "loaded"
		endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18811/v1"}
		specs = []DirectPiModelSpec{
			{
				ModelID:  modelID,
				Provider: localPiProviderID("omlx-" + modelID),
				Model:    modelID,
				PiModel:  piModel,
				BaseURL:  endpoint.BaseURL,
				Engine:   EngineOMLX,
			},
		}
	}
	snap := wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Models: []wire.LocalModel{
			{
				ID:            modelID,
				Name:          modelID,
				PiModel:       piModel,
				Engine:        EngineOMLX,
				State:         state,
				ContextTokens: 65536,
				MemoryBytes:   4 << 30,
				Endpoint:      endpoint,
			},
		},
	}
	return snap, specs, nil
}

func (b *gatedRefreshUnloadBackend) Healthy(context.Context) bool                  { return true }
func (b *gatedRefreshUnloadBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *gatedRefreshUnloadBackend) Close(context.Context) error                   { return nil }
func (b *gatedRefreshUnloadBackend) HandlesModel(row wire.LocalModel) bool {
	return row.ID == b.modelID
}
func (b *gatedRefreshUnloadBackend) IsModelPinned(string) bool               { return false }
func (b *gatedRefreshUnloadBackend) LoadModel(context.Context, string) error { return nil }

func (b *gatedRefreshUnloadBackend) UnloadModel(ctx context.Context, modelID string) error {
	b.mu.Lock()
	enteredCh := b.unloadEntered
	releaseCh := b.unloadRelease
	onUnload := b.onUnload
	b.mu.Unlock()

	if onUnload != nil {
		if err := onUnload(modelID); err != nil {
			return err
		}
	}
	if enteredCh != nil {
		select {
		case <-enteredCh:
		default:
			close(enteredCh)
		}
	}
	if releaseCh != nil {
		select {
		case <-releaseCh:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	b.mu.Lock()
	if modelID == b.modelID {
		b.loaded = false
	}
	b.mu.Unlock()
	return nil
}

func TestUnloadIdleModelsFencesStaleRefreshCapturedBeforeUnload(t *testing.T) {
	t.Run("slow_refresh_captured_before_unload_never_resurrects_loaded_state", func(t *testing.T) {
		const (
			modelID = "omlx-stale-refresh"
			piModel = "local/omlx-stale-refresh"
		)
		backend := &gatedRefreshUnloadBackend{
			modelID:          modelID,
			piModel:          piModel,
			loaded:           true,
			gateSnapshotCall: 2,
			snapshotCaptured: make(chan struct{}),
			snapshotRelease:  make(chan struct{}),
		}
		var warmupCalls atomic.Int32
		lib := New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
			WarmupOMLXPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
				warmupCalls.Add(1)
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		initial := lib.Refresh(t.Context())
		if !initial.Available || len(initial.Models) != 1 || initial.Models[0].State != "loaded" {
			t.Fatalf("unexpected initial snapshot: %+v", initial)
		}
		waitFor(t, "initial prefix warmup completes", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			_, warmed := lib.prefixWarmed[modelID]
			return warmed && len(lib.prefixWarmups) == 0
		})
		warmupCalls.Store(0)

		// Start a slow Refresh that captures backend.loaded=true BEFORE
		// UnloadIdleModels begins, then blocks until after unload confirms.
		staleRefreshDone := make(chan wire.LocalModelsSnapshot, 1)
		go func() {
			staleRefreshDone <- lib.Refresh(t.Context())
		}()

		select {
		case <-backend.snapshotCaptured:
		case <-time.After(3 * time.Second):
			close(backend.snapshotRelease)
			t.Fatal("timed out waiting for slow Refresh to capture pre-unload loaded state")
		}

		// Complete UnloadIdleModels while the stale Refresh is paused mid-flight.
		report := lib.UnloadIdleModels(t.Context(), modelID)
		if report.Confirmed != 1 || report.Failed != 0 || report.SkippedBusy != 0 {
			close(backend.snapshotRelease)
			t.Fatalf("UnloadIdleModels = %+v, want Confirmed=1 Failed=0 SkippedBusy=0", report)
		}

		// Let the stale Refresh finish reconciliation and commit.
		close(backend.snapshotRelease)
		var committed wire.LocalModelsSnapshot
		select {
		case committed = <-staleRefreshDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for stale Refresh to finish")
		}

		row := modelState(committed, modelID)
		if row == nil || row.State != "idle" || row.Endpoint != nil {
			t.Fatalf("stale Refresh committed row = %+v, want state=idle endpoint=nil", row)
		}
		curSnap := lib.Snapshot()
		if curSnap == nil {
			t.Fatal("lib.Snapshot() = nil")
		}
		curRow := modelState(*curSnap, modelID)
		if curRow == nil || curRow.State != "idle" || curRow.Endpoint != nil {
			t.Fatalf("lib.Snapshot() row = %+v, want state=idle endpoint=nil", curRow)
		}
		if leasedModel, release, ok := lib.AcquireUseChecked(piModel); ok || leasedModel != "" {
			release()
			t.Fatalf("AcquireUseChecked(%q) after fenced stale Refresh = (%q, _, %v), want denied", piModel, leasedModel, ok)
		}
		if lib.IsModelLoadedReady(piModel) {
			t.Fatalf("IsModelLoadedReady(%q) = true after fenced stale Refresh, want false", piModel)
		}
		if got := warmupCalls.Load(); got != 0 {
			t.Fatalf("WarmupOMLXPrefix calls from stale Refresh = %d, want 0", got)
		}
		for _, spec := range lib.Specs() {
			if sameLocalPiModel(spec.PiModel, piModel) {
				t.Fatalf("stale spec for unloaded model %q survived in lib.Specs(): %+v", piModel, spec)
			}
		}
	})

	t.Run("commit_fence_discards_stale_loaded_when_unload_confirms_right_before_commit", func(t *testing.T) {
		const (
			modelID = "omlx-commit-fence"
			piModel = "local/omlx-commit-fence"
		)
		backend := &gatedRefreshUnloadBackend{
			modelID: modelID,
			piModel: piModel,
			loaded:  true,
		}
		lib := New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)

		loadedSnap := lib.Refresh(t.Context())
		lib.mu.Lock()
		preUnloadFence := lib.unloadFenceAtReadStartLocked()
		lib.mu.Unlock()

		report := lib.UnloadIdleModels(t.Context(), modelID)
		if report.Confirmed != 1 || report.Failed != 0 {
			t.Fatalf("UnloadIdleModels = %+v, want Confirmed=1 Failed=0", report)
		}

		// Commit the stale pre-unload snapshot with its pre-unload fence token,
		// reproducing an unload confirming right between reconciliation and commit.
		committed := lib.commitWithUnloadFence(cloneSnapshot(loadedSnap), true, nil, preUnloadFence)
		if row := modelState(committed, modelID); row == nil || row.State != "idle" || row.Endpoint != nil {
			t.Fatalf("commitWithUnloadFence row = %+v, want state=idle endpoint=nil", row)
		}
		if _, release, ok := lib.AcquireUseChecked(piModel); ok {
			release()
			t.Fatal("AcquireUseChecked unexpectedly succeeded after commit fence")
		}
	})
}

func TestCorrectiveUnloadReservesBarrierAndFiresTeardownInvalidationHooks(t *testing.T) {
	t.Run("corrective_unload_denies_leases_and_fires_hooks_before_backend_unload", func(t *testing.T) {
		const (
			modelID = "omlx-corrective"
			piModel = "local/omlx-corrective"
		)
		var (
			mu                      sync.Mutex
			events                  []string
			invalidated             []string
			sawPendingUnloadInHooks atomic.Int32
			admittedLeases          atomic.Int32
			warmupCalls             atomic.Int32
			lib                     *Library
		)
		backend := &gatedRefreshUnloadBackend{
			modelID:       modelID,
			piModel:       piModel,
			loaded:        true,
			unloadEntered: make(chan struct{}),
			unloadRelease: make(chan struct{}),
			onUnload: func(id string) error {
				mu.Lock()
				events = append(events, "backend_unload:"+id)
				mu.Unlock()
				if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
					admittedLeases.Add(1)
					rel()
				}
				return nil
			},
		}
		lib = New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
			WarmupOMLXPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
				warmupCalls.Add(1)
				return true, nil
			},
			BeforeModelTeardown: func() {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
					admittedLeases.Add(1)
					rel()
				}
				mu.Lock()
				events = append(events, "before_teardown")
				mu.Unlock()
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
					admittedLeases.Add(1)
					rel()
				}
				mu.Lock()
				invalidated = append(invalidated, gotPiModel)
				events = append(events, "invalidated:"+gotPiModel)
				mu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		lib.mu.Lock()
		lib.current = &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					Engine:   EngineOMLX,
					State:    "failed",
					Endpoint: nil,
				},
			},
		}
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, WarmupMode: PrefixWarmupModeOMLXPrefill}
		lib.prefixWarmupRetries[modelID] = prefixWarmupRetryState{
			fp:           prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel},
			attempts:     1,
			awaitingIdle: true,
			stopGen:      lib.stopGen,
		}
		ownRes, resOK := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !resOK || ownRes == nil {
			t.Fatal("tryAcquireLoadReservationLocked failed")
		}
		defer lib.releaseLoadReservation(ownRes)

		stopRacers := make(chan struct{})
		var racerWG sync.WaitGroup
		racerWG.Add(1)
		go func() {
			defer racerWG.Done()
			for {
				select {
				case <-stopRacers:
					return
				default:
					if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
						admittedLeases.Add(1)
						rel()
					}
					if _, rel, ok := lib.AcquireUseChecked(""); ok {
						admittedLeases.Add(1)
						rel()
					}
					time.Sleep(time.Millisecond)
				}
			}
		}()

		drainDone := make(chan struct{})
		go func() {
			defer close(drainDone)
			lib.drainFencedBackendLoad(backend, modelID, ownRes, 0, nil, nil)
		}()

		select {
		case <-backend.unloadEntered:
		case <-time.After(3 * time.Second):
			close(stopRacers)
			racerWG.Wait()
			close(backend.unloadRelease)
			t.Fatal("timed out waiting for corrective unload to enter backend.UnloadModel")
		}

		if !lib.HasPendingUnload() {
			close(stopRacers)
			racerWG.Wait()
			close(backend.unloadRelease)
			t.Fatal("HasPendingUnload() = false while corrective unload is in flight")
		}
		if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
			rel()
			close(stopRacers)
			racerWG.Wait()
			close(backend.unloadRelease)
			t.Fatal("AcquireUseChecked admitted a lease while corrective unload was in flight")
		}

		close(backend.unloadRelease)
		select {
		case <-drainDone:
		case <-time.After(3 * time.Second):
			close(stopRacers)
			racerWG.Wait()
			t.Fatal("timed out waiting for corrective unload drain to finish")
		}

		close(stopRacers)
		racerWG.Wait()

		wantPrefix := []string{"before_teardown", "invalidated:" + piModel, "backend_unload:" + modelID}
		mu.Lock()
		gotEvents := append([]string(nil), events...)
		gotInvalidated := append([]string(nil), invalidated...)
		mu.Unlock()
		if len(gotEvents) < len(wantPrefix) || !reflect.DeepEqual(gotEvents[:len(wantPrefix)], wantPrefix) {
			t.Fatalf("event order = %v, want prefix %v", gotEvents, wantPrefix)
		}
		if len(gotInvalidated) == 0 || gotInvalidated[0] != piModel {
			t.Fatalf("invalidated = %v, want first entry %q", gotInvalidated, piModel)
		}
		if got := warmupCalls.Load(); got != 0 {
			t.Fatalf("WarmupOMLXPrefix calls during corrective unload = %d, want 0", got)
		}
		if sawPendingUnloadInHooks.Load() < 2 {
			t.Fatalf("HasPendingUnload observed in callbacks = %d, want >= 2", sawPendingUnloadInHooks.Load())
		}
		if got := admittedLeases.Load(); got != 0 {
			t.Fatalf("concurrent AcquireUseChecked admitted %d leases during corrective unload, want 0", got)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload() remained true after corrective unload settled")
		}
		if row := modelState(*lib.Snapshot(), modelID); row == nil || row.State != "idle" {
			t.Fatalf("post-corrective-unload row = %+v, want state=idle", row)
		}
		lib.mu.Lock()
		_, stillWarmed := lib.prefixWarmed[modelID]
		_, stillRetry := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if stillWarmed || stillRetry {
			t.Fatalf("prefix warmup state not cleared: warmed=%v retry=%v", stillWarmed, stillRetry)
		}
	})

	t.Run("panicking_corrective_teardown_hook_releases_unloading_barrier", func(t *testing.T) {
		const (
			modelID = "omlx-corrective-panic"
			piModel = "local/omlx-corrective-panic"
		)
		backend := &gatedRefreshUnloadBackend{
			modelID: modelID,
			piModel: piModel,
			loaded:  true,
		}
		var shouldPanic atomic.Bool
		shouldPanic.Store(true)
		lib := New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
			BeforeModelTeardown: func() {
				if shouldPanic.Swap(false) {
					panic("injected corrective BeforeModelTeardown panic")
				}
			},
		})
		t.Cleanup(lib.Close)

		lib.mu.Lock()
		ownRes, resOK := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !resOK {
			t.Fatal("tryAcquireLoadReservationLocked failed")
		}
		defer lib.releaseLoadReservation(ownRes)

		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			lib.drainFencedBackendLoad(backend, modelID, ownRes, 0, nil, nil)
		}()
		if !panicked {
			t.Fatal("expected injected panic to propagate")
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload remained true after panicking corrective teardown hook")
		}
	})
}

func TestPrefixWarmupIdleRetryResumesAfterEndpointSnapshotCommit(t *testing.T) {
	t.Run("preemption_and_idle_handoff_before_endpoint_commit_resumes_after_commit", func(t *testing.T) {
		const (
			modelID     = "omlx-endpoint-race"
			piModel     = "local/omlx-endpoint-race"
			oldEndpoint = "http://127.0.0.1:18701/v1"
			newEndpoint = "http://127.0.0.1:18702/v1"
		)
		var (
			calls     atomic.Int32
			mu        sync.Mutex
			endpoints []string
		)
		attempt1Started := make(chan struct{}, 1)
		attempt1Canceled := make(chan struct{}, 1)

		lib := New(Options{
			WarmupOMLXPrefix: func(ctx context.Context, target PrefixWarmupTarget) (bool, error) {
				mu.Lock()
				endpoints = append(endpoints, target.EndpointBaseURL)
				mu.Unlock()
				if calls.Add(1) == 1 {
					select {
					case attempt1Started <- struct{}{}:
					default:
					}
					<-ctx.Done()
					select {
					case attempt1Canceled <- struct{}{}:
					default:
					}
					return false, ctx.Err()
				}
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		oldSnap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: oldEndpoint},
				},
			},
		}
		newSnap := wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: newEndpoint},
				},
			},
		}

		lib.mu.Lock()
		lib.current = oldSnap
		stopGen := lib.stopGen
		lib.mu.Unlock()

		// Simulate finishRefreshLocked reconciling against the new endpoint
		// snapshot BEFORE l.commit publishes newSnap to l.current.
		lib.reconcilePrefixWarmups(&newSnap, stopGen)
		select {
		case <-attempt1Started:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for attempt #1 against new endpoint")
		}

		// Acquire and release a lease BEFORE newSnap is committed (while
		// l.current still points at oldEndpoint).
		_, release, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked against pre-commit loaded model failed")
		}
		select {
		case <-attempt1Canceled:
		case <-time.After(3 * time.Second):
			release()
			t.Fatal("timed out waiting for AcquireUseChecked to preempt attempt #1")
		}
		waitFor(t, "preempted attempt #1 exits", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmupInFlight[modelID]) == 0
		})

		// Releasing the lease before commit must NOT drop awaitingIdle against
		// the stale pre-commit oldEndpoint.
		release()
		lib.mu.Lock()
		retryBeforeCommit, hasRetryBeforeCommit := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if !hasRetryBeforeCommit || !retryBeforeCommit.awaitingIdle || retryBeforeCommit.fp.EndpointBaseURL != newEndpoint {
			t.Fatalf("pre-commit retry state = (ok=%v, %+v), want awaitingIdle=true endpoint=%q", hasRetryBeforeCommit, retryBeforeCommit, newEndpoint)
		}

		// Committing newSnap must resume the deferred idle retry cleanly and
		// warm the model at newEndpoint without requiring another Refresh.
		lib.commit(newSnap, true, nil)

		waitFor(t, "post-commit idle retry warms new endpoint", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			warmedFP, warmed := lib.prefixWarmed[modelID]
			return warmed && warmedFP.EndpointBaseURL == newEndpoint && len(lib.prefixWarmupRetries) == 0 && len(lib.prefixWarmups) == 0
		})
		if got := calls.Load(); got != 2 {
			t.Fatalf("WarmupOMLXPrefix calls = %d, want 2", got)
		}
		mu.Lock()
		gotEndpoints := append([]string(nil), endpoints...)
		mu.Unlock()
		if !reflect.DeepEqual(gotEndpoints, []string{newEndpoint, newEndpoint}) {
			t.Fatalf("warmup endpoints = %v, want [%q %q]", gotEndpoints, newEndpoint, newEndpoint)
		}
	})

	t.Run("direct_idle_retry_worker_against_old_endpoint_preserves_awaiting_idle_for_commit", func(t *testing.T) {
		const (
			modelID     = "omlx-direct-retry-race"
			piModel     = "local/omlx-direct-retry-race"
			oldEndpoint = "http://127.0.0.1:18703/v1"
			newEndpoint = "http://127.0.0.1:18704/v1"
		)
		var calls atomic.Int32
		lib := New(Options{
			WarmupOMLXPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
				calls.Add(1)
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		oldSnap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: oldEndpoint},
				},
			},
		}
		newSnap := wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelID,
					PiModel:  piModel,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: newEndpoint},
				},
			},
		}
		newFP := prefixWarmupFingerprint{
			ModelID:         modelID,
			PiModel:         piModel,
			Engine:          EngineOMLX,
			WarmupMode:      PrefixWarmupModeOMLXPrefill,
			EndpointBaseURL: newEndpoint,
			ToolVersion:     "0.2.10",
		}
		lib.mu.Lock()
		lib.current = oldSnap
		stopGen := lib.stopGen
		lib.prefixWarmupRetries[modelID] = prefixWarmupRetryState{
			fp:           newFP,
			attempts:     0,
			awaitingIdle: false,
			stopGen:      stopGen,
		}
		lib.mu.Unlock()

		// Even if a retry worker runs with awaitingIdle already cleared while
		// l.current still carries oldEndpoint, it must restore awaitingIdle=true.
		lib.reconcileIdleDeferredPrefixWarmupRetries(map[string]prefixWarmupFingerprint{modelID: newFP}, stopGen)

		lib.mu.Lock()
		retry, ok := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if !ok || !retry.awaitingIdle || calls.Load() != 0 {
			t.Fatalf("after pre-commit retry worker: ok=%v retry=%+v calls=%d, want awaitingIdle=true calls=0", ok, retry, calls.Load())
		}

		lib.commit(newSnap, true, nil)
		waitFor(t, "preserved retry resumes on commit", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			warmedFP, warmed := lib.prefixWarmed[modelID]
			return calls.Load() == 1 && warmed && warmedFP.EndpointBaseURL == newEndpoint && len(lib.prefixWarmupRetries) == 0
		})
	})
}

func TestForcedUpgradeFiresTeardownInvalidationAndDeniesLeasesBeforeSpawn(t *testing.T) {
	t.Run("forced_upgrade_notifies_hooks_before_spawn_and_denies_leases_mid_swap", func(t *testing.T) {
		const (
			modelID = "m1-forced-upgrade"
			piModel = "local/m1-forced-upgrade"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		gate := filepath.Join(fake.state, "forced-upgrade-hold")
		if err := os.WriteFile(gate, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		releaseGate := func() { _ = os.Remove(gate) }
		t.Cleanup(releaseGate)

		// Emit stage_start immediately so Act accepts, then pause BEFORE
		// model_swap_start so we prove leases are denied and hooks fired BEFORE
		// child startup / model_swap_start!
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"plan","models":[{"model_id":"` + modelID + `"}]}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`), WaitFile: "forced-upgrade-hold"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		var (
			mu                      sync.Mutex
			events                  []string
			invalidated             []string
			sawSpawnBeforeHooks     atomic.Int32
			sawPendingUnloadInHooks atomic.Int32
			admittedLeases          atomic.Int32
			lib                     *Library
			record                  = &recorder{}
		)
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
					admittedLeases.Add(1)
					rel()
				}
				mu.Lock()
				if len(events) == 0 && len(callsWithPrefix(fake, "upgrade ")) > 0 {
					sawSpawnBeforeHooks.Add(1)
				}
				events = append(events, "before_teardown")
				mu.Unlock()
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
					admittedLeases.Add(1)
					rel()
				}
				mu.Lock()
				if len(invalidated) == 0 && len(callsWithPrefix(fake, "upgrade ")) > 0 {
					sawSpawnBeforeHooks.Add(1)
				}
				invalidated = append(invalidated, gotPiModel)
				events = append(events, "invalidated:"+gotPiModel)
				mu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		mu.Lock()
		events = nil
		invalidated = nil
		mu.Unlock()
		sawSpawnBeforeHooks.Store(0)
		sawPendingUnloadInHooks.Store(0)

		lib.mu.Lock()
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata", WarmupMode: PrefixWarmupModeStrataPin}
		lib.prefixWarmupRetries[modelID] = prefixWarmupRetryState{
			fp:           prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel},
			attempts:     1,
			awaitingIdle: true,
			stopGen:      lib.stopGen,
		}
		lib.mu.Unlock()

		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			ForceTerminate: true,
		}, soon())
		if !answered || refusal != nil {
			t.Fatalf("Act(forced upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		if sawSpawnBeforeHooks.Load() != 0 {
			t.Fatal("upgrade child spawned before initial teardown/invalidation callbacks ran")
		}
		if sawPendingUnloadInHooks.Load() < 2 {
			t.Fatalf("HasPendingUnload observed in pre-spawn hooks = %d, want >= 2", sawPendingUnloadInHooks.Load())
		}
		mu.Lock()
		initialEvents := append([]string(nil), events...)
		mu.Unlock()
		if len(initialEvents) < 2 || initialEvents[0] != "before_teardown" || initialEvents[1] != "invalidated:"+piModel {
			t.Fatalf("initial callback order = %v, want [before_teardown invalidated:%s ...]", initialEvents, piModel)
		}

		// While the forced upgrade child is paused before model_swap_start,
		// concurrent AcquireUseChecked calls must all be denied.
		if !lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload() = false while forced upgrade is in flight")
		}
		var raceWG sync.WaitGroup
		for range 4 {
			raceWG.Add(1)
			go func() {
				defer raceWG.Done()
				for range 25 {
					if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
						admittedLeases.Add(1)
						rel()
					}
					if _, rel, ok := lib.AcquireUseChecked(""); ok {
						admittedLeases.Add(1)
						rel()
					}
					time.Sleep(time.Millisecond)
				}
			}()
		}
		raceWG.Wait()
		if got := admittedLeases.Load(); got != 0 {
			t.Fatalf("admitted %d leases during forced upgrade, want 0", got)
		}
		lib.mu.Lock()
		_, stillWarmed := lib.prefixWarmed[modelID]
		_, stillRetry := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if stillWarmed || stillRetry {
			t.Fatalf("warmup caches not cleared before forced upgrade: warmed=%v retry=%v", stillWarmed, stillRetry)
		}

		releaseGate()
		waitFor(t, "forced upgrade finishes and clears unloading barrier", func() bool {
			row := modelState(record.last(), modelID)
			return !lib.HasPendingUnload() && row != nil && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})

		_, rel, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed after forced upgrade completed")
		}
		rel()
	})

	for _, tc := range []struct {
		name            string
		panicTeardown   bool
		panicInvalidate bool
	}{
		{name: "panicking_teardown_hook_rolls_back_forced_upgrade_reservations", panicTeardown: true},
		{name: "panicking_invalidation_hook_rolls_back_forced_upgrade_reservations", panicInvalidate: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const (
				modelID = "m1-forced-panic"
				piModel = "local/m1-forced-panic"
			)
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)
			beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
			beforeRow["pi_model"] = piModel
			beforeRow["engine"] = "polystrata"
			beforeRow["concurrency"] = 1
			fake.write("status.json", status(beforeRow))

			var shouldPanic atomic.Bool
			lib := New(Options{
				Tool:         &fake.tool,
				Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory: filepath.Join(t.TempDir(), "jobs"),
				BeforeModelTeardown: func() {
					if tc.panicTeardown && shouldPanic.Swap(false) {
						panic("injected forced-upgrade BeforeModelTeardown panic")
					}
				},
				OnPrefixWarmupInvalidated: func(string) {
					if tc.panicInvalidate && shouldPanic.Swap(false) {
						panic("injected forced-upgrade OnPrefixWarmupInvalidated panic")
					}
				},
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())
			lib.mu.Lock()
			lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata"}
			lib.mu.Unlock()
			shouldPanic.Store(true)

			panicked := false
			var (
				gotRefusal  *wire.LocalModelActionRefusal
				gotAnswered bool
			)
			func() {
				defer func() {
					if recover() != nil {
						panicked = true
					}
				}()
				gotRefusal, gotAnswered = lib.Act(t.Context(), Action{
					Name:           ActionUpgradeEngine,
					Model:          modelID,
					ForceTerminate: true,
				}, soon())
			}()
			if !panicked {
				t.Fatalf("expected injected panic to propagate (got refusal=%+v answered=%v)", gotRefusal, gotAnswered)
			}

			lib.mu.Lock()
			preLaunch := lib.activePreLaunch
			upgradeModels := len(lib.activeUpgradeModels)
			unloadingLen := len(lib.unloading)
			lib.mu.Unlock()
			if preLaunch != 0 || upgradeModels != 0 || unloadingLen != 0 || lib.HasPendingUnload() {
				t.Fatalf("after panic: preLaunch=%d upgradeModels=%d unloading=%d pending=%v, want all zero/false",
					preLaunch, upgradeModels, unloadingLen, lib.HasPendingUnload())
			}
			if calls := callsWithPrefix(fake, "upgrade "); len(calls) != 0 {
				t.Fatalf("upgrade child spawned despite panicking hook: %v", calls)
			}
			_, rel, ok := lib.AcquireUseChecked(piModel)
			if !ok {
				t.Fatal("AcquireUseChecked failed after forced-upgrade panic rollback")
			}
			rel()
		})
	}

	t.Run("refused_forced_upgrade_rolls_back_unloading_barrier", func(t *testing.T) {
		const (
			modelID = "m1-forced-refused"
			piModel = "local/m1-forced-refused"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)
		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","code":"DISK_INSUFFICIENT","detail":"not enough disk"}`)},
			},
			Exit: 1,
		})

		lib := New(Options{
			Tool:         &fake.tool,
			Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			ForceTerminate: true,
		}, soon())
		if !answered || refusal == nil || refusal.Code != "DISK_INSUFFICIENT" {
			t.Fatalf("Act(refused forced upgrade) = (%+v, %v), want DISK_INSUFFICIENT", refusal, answered)
		}
		waitFor(t, "refused forced upgrade releases unloading barrier", func() bool {
			return !lib.HasPendingUnload() && lib.ActiveJobCount() == 0
		})
		_, rel, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed after refused forced upgrade rollback")
		}
		rel()
	})
}

func TestResetReloadSupervisedFiresTeardownInvalidationAndDeniesLeasesBeforeSpawn(t *testing.T) {
	t.Run("accepted_supervised_reload_notifies_hooks_before_spawn_and_denies_leases", func(t *testing.T) {
		const (
			modelID = "m1-supervised-reload"
			piModel = "local/m1-supervised-reload"
		)
		fake := newFakeTool(t)
		loadedRow := model(modelID, "loaded")
		loadedRow["pi_model"] = piModel
		loadedRow["engine"] = "polystrata"
		fake.write("status.json", status(loadedRow))

		gate := filepath.Join(fake.state, "supervised-reload-hold")
		if err := os.WriteFile(gate, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		releaseGate := func() { _ = os.Remove(gate) }
		t.Cleanup(releaseGate)

		afterSnap, _ := json.Marshal(status(loadedRow))
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "load", 0, 2)},
				{Line: resultLine(modelID), WaitFile: "supervised-reload-hold"},
			},
			StatusAfter: afterSnap,
		})

		var (
			mu                      sync.Mutex
			events                  []string
			invalidated             []string
			sawSpawnBeforeHooks     atomic.Int32
			sawPendingUnloadInHooks atomic.Int32
			admittedLeases          atomic.Int32
			lib                     *Library
		)
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Hour,
			BeforeModelTeardown: func() {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
					admittedLeases.Add(1)
					rel()
				}
				mu.Lock()
				if len(events) == 0 && len(callsWithPrefix(fake, "load ")) > 0 {
					sawSpawnBeforeHooks.Add(1)
				}
				events = append(events, "before_teardown")
				mu.Unlock()
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				_ = lib.Snapshot()
				if lib.HasPendingUnload() {
					sawPendingUnloadInHooks.Add(1)
				}
				if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
					admittedLeases.Add(1)
					rel()
				}
				mu.Lock()
				if len(invalidated) == 0 && len(callsWithPrefix(fake, "load ")) > 0 {
					sawSpawnBeforeHooks.Add(1)
				}
				invalidated = append(invalidated, gotPiModel)
				events = append(events, "invalidated:"+gotPiModel)
				mu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}
		mu.Lock()
		events = nil
		invalidated = nil
		mu.Unlock()
		sawSpawnBeforeHooks.Store(0)
		sawPendingUnloadInHooks.Store(0)

		lib.mu.Lock()
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata", WarmupMode: PrefixWarmupModeStrataPin}
		lib.prefixWarmupRetries[modelID] = prefixWarmupRetryState{
			fp:           prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel},
			attempts:     1,
			awaitingIdle: true,
			stopGen:      lib.stopGen,
		}
		lib.mu.Unlock()

		reloadDone := make(chan error, 1)
		go func() {
			reloadDone <- lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
		}()

		// Wait until the reload child is spawned and accepted (job registered).
		waitFor(t, "supervised reload accepted", func() bool {
			lib.mu.Lock()
			_, running := lib.jobs[modelID]
			lib.mu.Unlock()
			return running && len(callsWithPrefix(fake, "load ")) == 1
		})

		if sawSpawnBeforeHooks.Load() != 0 {
			releaseGate()
			t.Fatal("reload child spawned before teardown/invalidation callbacks ran")
		}
		if sawPendingUnloadInHooks.Load() < 2 {
			releaseGate()
			t.Fatalf("HasPendingUnload observed in pre-spawn callbacks = %d, want >= 2", sawPendingUnloadInHooks.Load())
		}
		mu.Lock()
		initialEvents := append([]string(nil), events...)
		mu.Unlock()
		if len(initialEvents) < 2 || initialEvents[0] != "before_teardown" || initialEvents[1] != "invalidated:"+piModel {
			releaseGate()
			t.Fatalf("callback order = %v, want [before_teardown invalidated:%s ...]", initialEvents, piModel)
		}

		// While the accepted supervised reload is running, all concurrent
		// AcquireUseChecked attempts must be denied.
		if !lib.HasPendingUnload() {
			releaseGate()
			t.Fatal("HasPendingUnload() = false while accepted supervised reload is in flight")
		}
		var raceWG sync.WaitGroup
		for range 4 {
			raceWG.Add(1)
			go func() {
				defer raceWG.Done()
				for range 25 {
					if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
						admittedLeases.Add(1)
						rel()
					}
					if _, rel, ok := lib.AcquireUseChecked(""); ok {
						admittedLeases.Add(1)
						rel()
					}
					time.Sleep(time.Millisecond)
				}
			}()
		}
		raceWG.Wait()
		if got := admittedLeases.Load(); got != 0 {
			releaseGate()
			t.Fatalf("admitted %d leases during accepted supervised reload, want 0", got)
		}
		lib.mu.Lock()
		_, stillWarmed := lib.prefixWarmed[modelID]
		_, stillRetry := lib.prefixWarmupRetries[modelID]
		lib.mu.Unlock()
		if stillWarmed || stillRetry {
			releaseGate()
			t.Fatalf("warmup caches not cleared before supervised reload: warmed=%v retry=%v", stillWarmed, stillRetry)
		}

		releaseGate()
		select {
		case err := <-reloadDone:
			if err != nil {
				t.Fatalf("ReloadAndWaitLoaded = %v, want nil", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ReloadAndWaitLoaded to complete")
		}

		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload() remained true after supervised reload completed")
		}
		_, rel, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed after supervised reload completed")
		}
		rel()
	})

	t.Run("needs_reset_pre_unload_fires_teardown_and_invalidation_before_unload", func(t *testing.T) {
		const (
			modelID = "m1-reset-reload"
			piModel = "local/m1-reset-reload"
		)
		fake := newFakeTool(t)
		failedRow := model(modelID, "failed")
		failedRow["pi_model"] = piModel
		failedRow["engine"] = "polystrata"
		failedRow["error"] = map[string]any{"code": "HEALTH_CHECK_FAILED", "detail": "unhealthy"}
		fake.write("status.json", status(failedRow))

		loadedRow := model(modelID, "loaded")
		loadedRow["pi_model"] = piModel
		loadedRow["engine"] = "polystrata"
		loadedSnap, _ := json.Marshal(status(loadedRow))
		fake.script("unload", fakeScript{
			Lines: []fakeLine{{Line: resultLine(modelID)}},
		})
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "load", 0, 2)},
				{Line: resultLine(modelID)},
			},
			StatusAfter: loadedSnap,
		})

		var (
			mu                  sync.Mutex
			events              []string
			invalidated         []string
			sawUnloadBeforeHook atomic.Int32
			lib                 *Library
		)
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Hour,
			BeforeModelTeardown: func() {
				mu.Lock()
				if len(events) == 0 && (len(callsWithPrefix(fake, "unload ")) > 0 || len(callsWithPrefix(fake, "load ")) > 0) {
					sawUnloadBeforeHook.Add(1)
				}
				events = append(events, "before_teardown")
				mu.Unlock()
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				mu.Lock()
				if len(invalidated) == 0 && (len(callsWithPrefix(fake, "unload ")) > 0 || len(callsWithPrefix(fake, "load ")) > 0) {
					sawUnloadBeforeHook.Add(1)
				}
				invalidated = append(invalidated, gotPiModel)
				events = append(events, "invalidated:"+gotPiModel)
				mu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}
		mu.Lock()
		events = nil
		invalidated = nil
		mu.Unlock()
		sawUnloadBeforeHook.Store(0)

		lib.mu.Lock()
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata"}
		lib.mu.Unlock()

		if err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second); err != nil {
			t.Fatalf("ReloadAndWaitLoaded(needsReset) = %v, want nil", err)
		}
		if sawUnloadBeforeHook.Load() != 0 {
			t.Fatal("unload/load subprocess ran before teardown/invalidation callbacks")
		}
		mu.Lock()
		gotEvents := append([]string(nil), events...)
		mu.Unlock()
		if len(gotEvents) < 2 || gotEvents[0] != "before_teardown" || gotEvents[1] != "invalidated:"+piModel {
			t.Fatalf("callback order = %v, want [before_teardown invalidated:%s ...]", gotEvents, piModel)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload() remained true after needsReset reload")
		}
	})

	t.Run("failed_supervised_reload_rolls_back_unloading_barrier", func(t *testing.T) {
		const (
			modelID = "m1-reload-fail-rollback"
			piModel = "local/m1-reload-fail-rollback"
		)
		fake := newFakeTool(t)
		loadedRow := model(modelID, "loaded")
		loadedRow["pi_model"] = piModel
		fake.write("status.json", status(loadedRow))
		failedRow := model(modelID, "failed")
		failedRow["pi_model"] = piModel
		failedRow["error"] = map[string]any{"code": "ENGINE_START_FAILED", "detail": "crash"}
		failedSnap, _ := json.Marshal(status(failedRow))
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "load", 0, 2)},
				{Line: errorLine(modelID, "ENGINE_START_FAILED", "")},
			},
			Exit:        1,
			StatusAfter: failedSnap,
		})

		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
		if err == nil {
			t.Fatal("expected ReloadAndWaitLoaded failure")
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload() remained true after failed supervised reload")
		}
	})
}

type boundSettlementRaceBackend struct {
	mu            sync.Mutex
	modelID       string
	piModel       string
	loaded        bool
	gen           uint64
	exited        chan struct{}
	unloadCalls   atomic.Int32
	unloadEntered chan struct{}
	unloadRelease chan struct{}
	onUnload      func(modelID string, expectGen uint64) error
}

func (b *boundSettlementRaceBackend) Name() string { return EngineOMLX }

func (b *boundSettlementRaceBackend) Snapshot(_ context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	loaded := b.loaded
	modelID := b.modelID
	piModel := b.piModel
	b.mu.Unlock()

	state := "idle"
	var endpoint *wire.LocalModelEndpoint
	if loaded {
		state = "loaded"
		endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18821/v1"}
	}
	return wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Models: []wire.LocalModel{
			{
				ID:            modelID,
				Name:          modelID,
				PiModel:       piModel,
				Engine:        EngineOMLX,
				State:         state,
				ContextTokens: 65536,
				MemoryBytes:   4 << 30,
				Endpoint:      endpoint,
			},
		},
	}, nil, nil
}

func (b *boundSettlementRaceBackend) Healthy(context.Context) bool                  { return true }
func (b *boundSettlementRaceBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *boundSettlementRaceBackend) Close(context.Context) error                   { return nil }
func (b *boundSettlementRaceBackend) HandlesModel(row wire.LocalModel) bool {
	return row.ID == b.modelID
}
func (b *boundSettlementRaceBackend) IsModelPinned(string) bool               { return false }
func (b *boundSettlementRaceBackend) LoadModel(context.Context, string) error { return nil }
func (b *boundSettlementRaceBackend) ProcessGenerationAndExited() (uint64, chan struct{}) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.gen, b.exited
}
func (b *boundSettlementRaceBackend) UnloadModel(ctx context.Context, modelID string) error {
	return b.UnloadModelForGeneration(ctx, modelID, 0, nil)
}
func (b *boundSettlementRaceBackend) UnloadModelForGeneration(ctx context.Context, modelID string, expectGen uint64, _ chan struct{}) error {
	b.unloadCalls.Add(1)
	if b.onUnload != nil {
		if err := b.onUnload(modelID, expectGen); err != nil {
			return err
		}
	}
	if b.unloadEntered != nil {
		select {
		case <-b.unloadEntered:
		default:
			close(b.unloadEntered)
		}
	}
	if b.unloadRelease != nil {
		select {
		case <-b.unloadRelease:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	b.mu.Lock()
	if modelID == b.modelID {
		b.loaded = false
	}
	b.mu.Unlock()
	return nil
}

func TestCorrectiveUnloadBoundSettlementProtectsLiveLease(t *testing.T) {
	t.Run("barrier_installed_before_bound_settlement_blocks_new_leases", func(t *testing.T) {
		const (
			modelID = "omlx-bound-settle-barrier"
			piModel = "local/omlx-bound-settle-barrier"
		)
		exited := make(chan struct{})
		expectDone := make(chan struct{})
		backend := &boundSettlementRaceBackend{
			modelID: modelID,
			piModel: piModel,
			loaded:  true,
			gen:     7,
			exited:  exited,
		}
		lib := New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		lib.mu.Lock()
		ownRes, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("tryAcquireLoadReservationLocked failed")
		}
		defer lib.releaseLoadReservation(ownRes)

		drainDone := make(chan struct{})
		go func() {
			defer close(drainDone)
			lib.drainFencedBackendLoad(backend, modelID, ownRes, 7, exited, expectDone)
		}()

		waitFor(t, "corrective unload barrier active before settlement completes", func() bool {
			return lib.HasPendingUnload()
		})

		// While expectDone is still open (bound settlement in flight), no new
		// lease may enter and no unload call may fire yet.
		var admitted atomic.Int32
		for range 20 {
			if _, rel, acquired := lib.AcquireUseChecked(piModel); acquired {
				admitted.Add(1)
				rel()
			}
			if _, rel, acquired := lib.AcquireUseChecked(""); acquired {
				admitted.Add(1)
				rel()
			}
		}
		if got := admitted.Load(); got != 0 {
			close(expectDone)
			t.Fatalf("admitted %d leases during bound settlement, want 0", got)
		}
		if got := backend.unloadCalls.Load(); got != 0 {
			close(expectDone)
			t.Fatalf("UnloadModelForGeneration called %d times before settlement, want 0", got)
		}

		close(expectDone)
		select {
		case <-drainDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for bound-settlement corrective unload")
		}
		if got := backend.unloadCalls.Load(); got != 1 {
			t.Fatalf("UnloadModelForGeneration calls = %d, want 1", got)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload remained true after drain finished")
		}
		if row := modelState(*lib.Snapshot(), modelID); row == nil || row.State != "idle" {
			t.Fatalf("post-drain row = %+v, want idle", row)
		}
	})

	t.Run("already_active_lease_drains_before_corrective_teardown", func(t *testing.T) {
		const (
			modelID = "omlx-bound-settle-live-lease"
			piModel = "local/omlx-bound-settle-live-lease"
		)
		exited := make(chan struct{})
		expectDone := make(chan struct{})
		close(expectDone)
		var (
			teardownCalls    atomic.Int32
			sawLeaseAtUnload atomic.Int32
			lib              *Library
		)
		backend := &boundSettlementRaceBackend{
			modelID: modelID,
			piModel: piModel,
			loaded:  true,
			gen:     9,
			exited:  exited,
			onUnload: func(string, uint64) error {
				if lib.ActiveInferenceLeaseCount() > 0 {
					sawLeaseAtUnload.Add(1)
				}
				return nil
			},
		}
		lib = New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
			BeforeModelTeardown: func() {
				if lib.ActiveInferenceLeaseCount() > 0 {
					sawLeaseAtUnload.Add(1)
				}
				teardownCalls.Add(1)
			},
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		// Hold a live inference lease BEFORE corrective drain starts.
		_, releaseLiveLease, acquired := lib.AcquireUseChecked(piModel)
		if !acquired {
			t.Fatal("AcquireUseChecked failed")
		}
		defer releaseLiveLease()

		lib.mu.Lock()
		ownRes, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("tryAcquireLoadReservationLocked failed")
		}
		defer lib.releaseLoadReservation(ownRes)

		drainDone := make(chan struct{})
		go func() {
			defer close(drainDone)
			lib.drainFencedBackendLoad(backend, modelID, ownRes, 9, exited, expectDone)
		}()

		waitFor(t, "corrective unload barrier active while waiting on live lease", func() bool {
			return lib.HasPendingUnload()
		})

		// Wait long enough for refreshRow to observe "loaded" and hit the drain
		// gate; teardown and unload must stay blocked while the live lease holds.
		time.Sleep(120 * time.Millisecond)
		if got := backend.unloadCalls.Load(); got != 0 {
			t.Fatalf("corrective unload ran %d times while live lease was held, want 0", got)
		}
		if got := teardownCalls.Load(); got != 0 {
			t.Fatalf("BeforeModelTeardown ran %d times while live lease was held, want 0", got)
		}
		if _, rel, extraOK := lib.AcquireUseChecked(piModel); extraOK {
			rel()
			t.Fatal("AcquireUseChecked admitted a second lease while corrective barrier was held")
		}

		// Releasing the live lease unblocks corrective teardown immediately.
		releaseLiveLease()
		select {
		case <-drainDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for corrective unload after live lease released")
		}
		if got := sawLeaseAtUnload.Load(); got != 0 {
			t.Fatalf("teardown/unload observed active leases %d times, want 0", got)
		}
		if got := backend.unloadCalls.Load(); got != 1 {
			t.Fatalf("UnloadModelForGeneration calls = %d, want 1", got)
		}
		if got := teardownCalls.Load(); got != 1 {
			t.Fatalf("BeforeModelTeardown calls = %d, want 1", got)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload remained true after drain finished")
		}
	})

	t.Run("library_close_with_active_lease_cancels_cleanly_and_rolls_back_barrier", func(t *testing.T) {
		const (
			modelID = "omlx-bound-settle-close"
			piModel = "local/omlx-bound-settle-close"
		)
		exited := make(chan struct{})
		expectDone := make(chan struct{})
		close(expectDone)
		backend := &boundSettlementRaceBackend{
			modelID: modelID,
			piModel: piModel,
			loaded:  true,
			gen:     11,
			exited:  exited,
		}
		lib := New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
		})
		lib.Refresh(t.Context())

		_, releaseLiveLease, acquired := lib.AcquireUseChecked(piModel)
		if !acquired {
			t.Fatal("AcquireUseChecked failed")
		}
		defer releaseLiveLease()

		lib.mu.Lock()
		ownRes, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("tryAcquireLoadReservationLocked failed")
		}
		defer lib.releaseLoadReservation(ownRes)

		drainDone := make(chan struct{})
		go func() {
			defer close(drainDone)
			lib.drainFencedBackendLoad(backend, modelID, ownRes, 11, exited, expectDone)
		}()

		waitFor(t, "corrective barrier active before Close", func() bool {
			return lib.HasPendingUnload()
		})
		time.Sleep(60 * time.Millisecond)

		lib.Close()
		select {
		case <-drainDone:
		case <-time.After(3 * time.Second):
			t.Fatal("drainFencedBackendLoad did not exit on Library.Close")
		}
		if got := backend.unloadCalls.Load(); got != 0 {
			t.Fatalf("UnloadModelForGeneration calls during shutdown with active lease = %d, want 0", got)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload remained true after cancelled corrective drain")
		}
	})
}

func TestForcedUpgradeFromIdleCachedStateGuardsStagingAndFiresHooks(t *testing.T) {
	const (
		modelID = "m1-forced-idle-cache"
		piModel = "local/m1-forced-idle-cache"
	)
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	// Cached snapshot initially reports "idle".
	idleRow := modelWithEngineUpdate(modelID, "idle", true, "")
	idleRow["pi_model"] = piModel
	idleRow["engine"] = "polystrata"
	idleRow["concurrency"] = 1
	fake.write("status.json", status(idleRow))

	loadedRow := modelWithEngineUpdate(modelID, "loaded", true, "")
	loadedRow["pi_model"] = piModel
	loadedRow["engine"] = "polystrata"
	loadedRow["concurrency"] = 1

	afterRow := model(modelID, "loaded")
	afterRow["pi_model"] = piModel
	afterRow["engine"] = "polystrata"
	afterRow["concurrency"] = 1
	afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
	afterStatus, _ := json.Marshal(status(afterRow))

	gate := filepath.Join(fake.state, "forced-idle-stage-hold")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	releaseGate := func() { _ = os.Remove(gate) }
	t.Cleanup(releaseGate)

	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"plan","models":[{"model_id":"` + modelID + `"}]}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`), WaitFile: "forced-idle-stage-hold"},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
		},
		StatusAfter: afterStatus,
	})

	var (
		mu                  sync.Mutex
		events              []string
		sawSpawnBeforeHooks atomic.Int32
		admittedLeases      atomic.Int32
		record              = &recorder{}
		lib                 *Library
	)
	lib = New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		RuntimeChanged:   record.runtimeChanged,
		ProgressInterval: 10 * time.Millisecond,
		BeforeModelTeardown: func() {
			mu.Lock()
			if len(events) == 0 && len(callsWithPrefix(fake, "upgrade ")) > 0 {
				sawSpawnBeforeHooks.Add(1)
			}
			events = append(events, "before_teardown")
			mu.Unlock()
		},
		OnPrefixWarmupInvalidated: func(gotPiModel string) {
			mu.Lock()
			if len(events) <= 1 && len(callsWithPrefix(fake, "upgrade ")) > 0 {
				sawSpawnBeforeHooks.Add(1)
			}
			events = append(events, "invalidated:"+gotPiModel)
			mu.Unlock()
		},
	})
	t.Cleanup(lib.Close)

	lib.Refresh(t.Context())
	mu.Lock()
	events = nil
	mu.Unlock()
	sawSpawnBeforeHooks.Store(0)

	refusal, answered := lib.Act(t.Context(), Action{
		Name:           ActionUpgradeEngine,
		Model:          modelID,
		ForceTerminate: true,
	}, soon())
	if !answered || refusal != nil {
		t.Fatalf("Act(forced upgrade from idle cache) = (%+v, %v), want accepted", refusal, answered)
	}
	if sawSpawnBeforeHooks.Load() != 0 {
		releaseGate()
		t.Fatal("forced upgrade spawned before pre-spawn hooks ran")
	}
	mu.Lock()
	initialEvents := append([]string(nil), events...)
	mu.Unlock()
	if len(initialEvents) < 2 || initialEvents[0] != "before_teardown" || initialEvents[1] != "invalidated:"+piModel {
		releaseGate()
		t.Fatalf("initial hook events = %v, want [before_teardown invalidated:%s ...]", initialEvents, piModel)
	}

	// Simulate status flipping to "loaded" mid-staging; the pre-spawn barrier
	// must still deny all leases throughout forced staging.
	fake.write("status.json", status(loadedRow))
	lib.Refresh(t.Context())
	if !lib.HasPendingUnload() {
		releaseGate()
		t.Fatal("HasPendingUnload() = false during forced staging from idle cache")
	}
	for range 25 {
		if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
			admittedLeases.Add(1)
			rel()
		}
		if _, rel, ok := lib.AcquireUseChecked(""); ok {
			admittedLeases.Add(1)
			rel()
		}
	}
	if got := admittedLeases.Load(); got != 0 {
		releaseGate()
		t.Fatalf("admitted %d leases during forced staging from idle cache, want 0", got)
	}

	releaseGate()
	waitFor(t, "forced upgrade from idle cache completes", func() bool {
		row := modelState(record.last(), modelID)
		return !lib.HasPendingUnload() && row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
	})
	_, rel, ok := lib.AcquireUseChecked(piModel)
	if !ok {
		t.Fatal("AcquireUseChecked failed after forced upgrade completed")
	}
	rel()
}

func TestDeferredEngineUpgradeFailedSwapHoldsBarrierUntilIdleRefreshCommits(t *testing.T) {
	const (
		modelID = "m1-deferred-failed-swap"
		piModel = "local/m1-deferred-failed-swap"
	)
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
	beforeRow["pi_model"] = piModel
	beforeRow["engine"] = "polystrata"
	beforeRow["concurrency"] = 1
	fake.write("status.json", status(beforeRow))

	idleAfterRow := modelWithEngineUpdate(modelID, "idle", true, "")
	idleAfterRow["pi_model"] = piModel
	idleAfterRow["engine"] = "polystrata"
	idleAfterRow["concurrency"] = 1
	idleAfterStatus, _ := json.Marshal(status(idleAfterRow))

	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":false,"was_loaded":true,"rolled_back":false,"code":"ENGINE_START_FAILED","detail":"swap failed"}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false,"upgraded":[],"failed":["` + modelID + `"],"rolled_back":[]}`)},
		},
		Exit:        1,
		StatusAfter: idleAfterStatus,
	})

	record := &recorder{}
	lib := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		RuntimeChanged:   record.runtimeChanged,
		ProgressInterval: 10 * time.Millisecond,
	})
	t.Cleanup(lib.Close)

	lib.Refresh(t.Context())
	_, releaseLease, ok := lib.AcquireUseChecked(piModel)
	if !ok {
		t.Fatal("AcquireUseChecked failed")
	}
	lib.mu.Lock()
	lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
		action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
		staged: true,
	}
	lib.mu.Unlock()

	// Hold the post-swap Refresh in status-hold so we observe the exact window
	// AFTER overlay cleanup and BEFORE the final idle snapshot commits.
	statusHold := filepath.Join(fake.state, "status-hold")
	if err := os.WriteFile(statusHold, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	releaseStatusHold := func() { _ = os.Remove(statusHold) }
	t.Cleanup(releaseStatusHold)

	releaseLease()

	waitFor(t, "post-failed-swap Refresh reads idle status and waits at status-hold", func() bool {
		_, err := os.Stat(filepath.Join(fake.state, "status-read"))
		return err == nil
	})

	// At this exact point the swap subprocess has exited and l.engineUpgrades
	// is cleared, yet l.current still holds the stale pre-swap "loaded" row.
	// The swap lease barrier MUST remain held until the idle Refresh commits.
	if !lib.HasPendingUnload() {
		releaseStatusHold()
		t.Fatal("HasPendingUnload() = false before final idle Refresh committed on failed deferred swap")
	}
	var admitted atomic.Int32
	for range 25 {
		if _, rel, acquired := lib.AcquireUseChecked(piModel); acquired {
			admitted.Add(1)
			rel()
		}
		if _, rel, acquired := lib.AcquireUseChecked(""); acquired {
			admitted.Add(1)
			rel()
		}
	}
	if got := admitted.Load(); got != 0 {
		releaseStatusHold()
		t.Fatalf("admitted %d leases before final idle Refresh committed, want 0", got)
	}

	releaseStatusHold()
	waitFor(t, "failed deferred swap commits idle state and releases barrier", func() bool {
		row := modelState(record.last(), modelID)
		return !lib.HasPendingUnload() && row != nil && row.State == "idle"
	})
	if _, rel, acquired := lib.AcquireUseChecked(piModel); acquired {
		rel()
		t.Fatal("AcquireUseChecked unexpectedly succeeded on idle model after failed deferred swap")
	}
}

func TestPostTransitionReconciliationSkipsUnloadedPeerModel(t *testing.T) {
	for _, mode := range []string{"forced_upgrade", "supervised_reload"} {
		t.Run(mode, func(t *testing.T) {
			const (
				targetID = "m1-target"
				targetPi = "local/m1-target"
				peerID   = "m2-peer"
				peerPi   = "local/m2-peer"
			)
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)

			targetLoaded := modelWithEngineUpdate(targetID, "loaded", true, "")
			targetLoaded["pi_model"] = targetPi
			targetLoaded["engine"] = "polystrata"
			targetLoaded["concurrency"] = 1
			targetLoaded["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18831/v1", "gateway_model": "localmodels-library/" + targetID}
			withWarmup(targetLoaded)

			peerLoaded := model(peerID, "loaded")
			peerLoaded["pi_model"] = peerPi
			peerLoaded["engine"] = "polystrata"
			peerLoaded["concurrency"] = 1
			peerLoaded["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18832/v1", "gateway_model": "localmodels-library/" + peerID}
			withWarmup(peerLoaded)

			fake.write("status.json", status(targetLoaded, peerLoaded))

			targetAfter := model(targetID, "loaded")
			targetAfter["pi_model"] = targetPi
			targetAfter["engine"] = "polystrata"
			targetAfter["engine_label"] = "PolyStrata 0.2.21 · CUDA"
			targetAfter["concurrency"] = 1
			targetAfter["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18833/v1", "gateway_model": "localmodels-library/" + targetID}
			targetAfter["engine_update"] = map[string]any{"available": false, "upgradeable": false}
			withWarmup(targetAfter)
			targetAfter["instance_id"] = strings.Repeat("b", 32)

			peerIdle := model(peerID, "idle")
			peerIdle["pi_model"] = peerPi
			peerIdle["engine"] = "polystrata"
			peerIdle["concurrency"] = 1

			// StatusAfter deliberately shows peer still loaded until peer
			// unloads concurrently, then final status flips peer to idle.
			afterBothLoaded, _ := json.Marshal(status(targetAfter, peerLoaded))
			fake.script("upgrade", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":10}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + targetID + `","was_loaded":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + targetID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + targetID + `"],"failed":[],"rolled_back":[]}`)},
				},
				StatusAfter: afterBothLoaded,
			})
			fake.script("load", fakeScript{
				Lines: []fakeLine{
					{Line: progressLine(targetID, "load", 0, 2)},
					{Line: resultLine(targetID)},
				},
				StatusAfter: afterBothLoaded,
			})
			fake.script("unload", fakeScript{
				Lines: []fakeLine{{Line: resultLine(peerID)}},
			})

			var (
				targetWarmups atomic.Int32
				peerWarmups   atomic.Int32
				peerUnloaded  atomic.Bool
				lib           *Library
			)
			hookErrCh := make(chan error, 1)
			lib = New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval: 10 * time.Millisecond,
				Publish: func(snap wire.LocalModelsSnapshot) {
					// Simulate peer unloading right as the post-transition
					// snapshot commits (before post-transition warmup runs).
					if row := modelState(snap, targetID); row != nil && row.Endpoint != nil && row.Endpoint.BaseURL == "http://127.0.0.1:18833/v1" {
						if peerUnloaded.CompareAndSwap(false, true) {
							if err := writeFakeJSONErr(fake, "status.json", status(targetAfter, peerIdle)); err != nil {
								recordHookErr(hookErrCh, fmt.Errorf("write status.json in Publish hook: %w", err))
								return
							}
							lib.markModelsUnloaded(map[string]struct{}{peerID: {}})
							lib.mu.Lock()
							_, peerCancels := lib.cancelPrefixWarmupLocked(peerID)
							lib.mu.Unlock()
							invokeCancelFuncs(peerCancels)
						}
					}
				},
				WarmupPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
					switch target.ModelID {
					case targetID:
						targetWarmups.Add(1)
					case peerID:
						peerWarmups.Add(1)
					}
					return true, nil
				},
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}
			waitFor(t, "initial warmups for target and peer complete", func() bool {
				return targetWarmups.Load() == 1 && peerWarmups.Load() == 1
			})

			if mode == "forced_upgrade" {
				refusal, answered := lib.Act(t.Context(), Action{
					Name:           ActionUpgradeEngine,
					Model:          targetID,
					ForceTerminate: true,
				}, soon())
				if !answered || refusal != nil {
					t.Fatalf("Act(forced upgrade) = (%+v, %v), want accepted", refusal, answered)
				}
			} else {
				if err := lib.ReloadAndWaitLoaded(t.Context(), targetID, 5*time.Second); err != nil {
					t.Fatalf("ReloadAndWaitLoaded = %v, want nil", err)
				}
			}

			waitFor(t, "target re-warms on new endpoint after transition", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				fp, ok := lib.prefixWarmed[targetID]
				return ok && fp.EndpointBaseURL == "http://127.0.0.1:18833/v1" && len(lib.prefixWarmups) == 0 && !lib.hasPendingLifecycleTransitionLocked()
			})

			assertNoHookErr(t, hookErrCh)
			if !peerUnloaded.Load() {
				t.Fatal("test hook did not unload peer at post-transition commit")
			}
			if got := peerWarmups.Load(); got != 1 {
				t.Fatalf("%s warmed already-unloaded peer %d times total, want 1", mode, got)
			}
			lib.mu.Lock()
			_, peerMarkedWarmed := lib.prefixWarmed[peerID]
			peerRow := lib.rowByIDLocked(peerID)
			lib.mu.Unlock()
			if peerMarkedWarmed {
				t.Fatalf("%s marked unloaded idle peer %q as warmed", mode, peerID)
			}
			if peerRow == nil || peerRow.State != "idle" {
				t.Fatalf("peer row = %+v, want idle", peerRow)
			}
		})
	}
}

type loadUnloadRaceBackend struct {
	mu            sync.Mutex
	modelID       string
	piModel       string
	loaded        bool
	unloadEntered chan struct{}
	unloadRelease chan struct{}
	loadCalls     atomic.Int32
	events        []string
}

func (b *loadUnloadRaceBackend) Name() string { return EngineOMLX }

func (b *loadUnloadRaceBackend) Snapshot(_ context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	loaded := b.loaded
	modelID := b.modelID
	piModel := b.piModel
	b.mu.Unlock()
	state := "idle"
	var endpoint *wire.LocalModelEndpoint
	if loaded {
		state = "loaded"
		endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18841/v1"}
	}
	return wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Models: []wire.LocalModel{
			{
				ID:            modelID,
				Name:          modelID,
				PiModel:       piModel,
				Engine:        EngineOMLX,
				State:         state,
				ContextTokens: 65536,
				MemoryBytes:   4 << 30,
				Endpoint:      endpoint,
			},
		},
	}, nil, nil
}

func (b *loadUnloadRaceBackend) Healthy(context.Context) bool                  { return true }
func (b *loadUnloadRaceBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *loadUnloadRaceBackend) Close(context.Context) error                   { return nil }
func (b *loadUnloadRaceBackend) HandlesModel(row wire.LocalModel) bool         { return row.ID == b.modelID }
func (b *loadUnloadRaceBackend) IsModelPinned(string) bool                     { return false }

func (b *loadUnloadRaceBackend) LoadModel(_ context.Context, modelID string) error {
	b.loadCalls.Add(1)
	b.mu.Lock()
	if modelID == b.modelID {
		b.loaded = true
	}
	b.events = append(b.events, "load:"+modelID)
	b.mu.Unlock()
	return nil
}

func (b *loadUnloadRaceBackend) UnloadModel(ctx context.Context, modelID string) error {
	b.mu.Lock()
	b.events = append(b.events, "unload_start:"+modelID)
	entered := b.unloadEntered
	release := b.unloadRelease
	b.mu.Unlock()
	if entered != nil {
		select {
		case <-entered:
		default:
			close(entered)
		}
	}
	if release != nil {
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	b.mu.Lock()
	if modelID == b.modelID {
		b.loaded = false
	}
	b.events = append(b.events, "unload_done:"+modelID)
	b.mu.Unlock()
	return nil
}

func TestManualLoadSerializedBehindInFlightUnloadNeverOverwrittenIdle(t *testing.T) {
	t.Run("manual_load_waits_for_unload_idle_models_ack_and_ends_loaded", func(t *testing.T) {
		const (
			modelID = "omlx-load-before-ack"
			piModel = "local/omlx-load-before-ack"
		)
		backend := &loadUnloadRaceBackend{
			modelID:       modelID,
			piModel:       piModel,
			loaded:        true,
			unloadEntered: make(chan struct{}),
			unloadRelease: make(chan struct{}),
		}
		var unloadFinalized atomic.Bool
		lib := New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
			OnModelUnloaded: func(id string) {
				if id == modelID {
					if backend.loadCalls.Load() != 0 {
						t.Errorf("LoadModel ran before unload finalized")
					}
					unloadFinalized.Store(true)
				}
			},
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		unloadDone := make(chan IdleModelUnloadReport, 1)
		go func() {
			unloadDone <- lib.UnloadIdleModels(t.Context(), modelID)
		}()
		select {
		case <-backend.unloadEntered:
		case <-time.After(3 * time.Second):
			close(backend.unloadRelease)
			t.Fatal("timed out waiting for UnloadIdleModels to enter backend")
		}

		// Trigger manual load while unload is in flight (before unload ack).
		type actResult struct {
			refusal  *wire.LocalModelActionRefusal
			answered bool
		}
		loadDone := make(chan actResult, 1)
		go func() {
			ref, ans := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelID}, time.Now().Add(5*time.Second))
			loadDone <- actResult{refusal: ref, answered: ans}
		}()

		// Give the manual load goroutine time to hit the serialization barrier;
		// LoadModel MUST NOT execute before the unload finishes and acks.
		time.Sleep(100 * time.Millisecond)
		if got := backend.loadCalls.Load(); got != 0 {
			close(backend.unloadRelease)
			t.Fatalf("LoadModel called %d times while unload was still in flight, want 0", got)
		}

		close(backend.unloadRelease)
		rep := <-unloadDone
		if rep.Confirmed != 1 || rep.Failed != 0 {
			t.Fatalf("UnloadIdleModels = %+v, want Confirmed=1 Failed=0", rep)
		}
		res := <-loadDone
		if !res.answered || res.refusal != nil {
			t.Fatalf("Act(manual load) = (%+v, %v), want (nil, true)", res.refusal, res.answered)
		}
		if !unloadFinalized.Load() {
			t.Fatal("expected unload finalization before manual load ran")
		}
		backend.mu.Lock()
		gotEvents := append([]string(nil), backend.events...)
		backend.mu.Unlock()
		wantEvents := []string{"unload_start:" + modelID, "unload_done:" + modelID, "load:" + modelID}
		if !reflect.DeepEqual(gotEvents, wantEvents) {
			t.Fatalf("backend call order = %v, want %v", gotEvents, wantEvents)
		}
		if row := modelState(*lib.Snapshot(), modelID); row == nil || row.State != "loaded" {
			t.Fatalf("final snapshot row = %+v, want loaded", row)
		}
		_, rel, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed after manual load serialized behind unload")
		}
		rel()
	})

	t.Run("stale_unload_epoch_cannot_overwrite_newer_load_commit", func(t *testing.T) {
		const (
			modelID = "omlx-stale-epoch-unload"
			piModel = "local/omlx-stale-epoch-unload"
		)
		backend := &loadUnloadRaceBackend{
			modelID: modelID,
			piModel: piModel,
			loaded:  true,
		}
		lib := New(Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		lib.mu.Lock()
		staleEpoch := lib.loadCommitEpoch[modelID]
		lib.bumpLoadCommitEpochLocked(modelID)
		lib.mu.Unlock()

		// Stale finalize with pre-load epoch must NOT demote the newer load.
		lib.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{modelID: staleEpoch})
		if row := modelState(*lib.Snapshot(), modelID); row == nil || row.State != "loaded" {
			t.Fatalf("row after stale-epoch finalize = %+v, want loaded", row)
		}
	})
}

func TestReloadAndWaitLoadedRejectsDuringActiveOrDeferredEngineUpgrade(t *testing.T) {
	t.Run("rejects_immediately_when_deferred_upgrade_pending", func(t *testing.T) {
		const (
			modelID = "m1-reload-over-pending-deferred"
			piModel = "local/m1-reload-over-pending-deferred"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)
		loadedRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		loadedRow["pi_model"] = piModel
		loadedRow["concurrency"] = 1
		fake.write("status.json", status(loadedRow))

		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		lib.mu.Lock()
		lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
			staged: true,
		}
		lib.mu.Unlock()

		start := time.Now()
		err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
		elapsed := time.Since(start)
		var loadErr *LocalModelLoadError
		if !errors.As(err, &loadErr) || loadErr.Code != CodeModelBusy {
			t.Fatalf("ReloadAndWaitLoaded over pending deferred upgrade = %v, want LocalModelLoadError(%s)", err, CodeModelBusy)
		}
		if elapsed > time.Second {
			t.Fatalf("ReloadAndWaitLoaded took %v, expected immediate fast-fail", elapsed)
		}
		if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
			t.Fatalf("unexpected load spawns during pending deferred upgrade: %v", calls)
		}
	})

	t.Run("rejects_immediately_when_deferred_upgrade_restarting_without_clobbering_upgrade", func(t *testing.T) {
		const (
			modelID = "m1-reload-over-active-deferred"
			piModel = "local/m1-reload-over-active-deferred"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		swapGate := filepath.Join(fake.state, "deferred-swap-hold")
		if err := os.WriteFile(swapGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseSwapGate := func() { _ = os.Remove(swapGate) }
		t.Cleanup(releaseSwapGate)

		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`), WaitFile: "deferred-swap-hold"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		lib.mu.Lock()
		lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
			staged: true,
		}
		lib.mu.Unlock()
		releaseLease()

		waitFor(t, "deferred upgrade enters restarting swap", func() bool {
			return len(callsWithPrefix(fake, "upgrade ")) == 1 && lib.HasPendingUnload()
		})

		start := time.Now()
		err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
		elapsed := time.Since(start)
		var loadErr *LocalModelLoadError
		if !errors.As(err, &loadErr) || loadErr.Code != CodeModelBusy {
			releaseSwapGate()
			t.Fatalf("ReloadAndWaitLoaded over active deferred swap = %v, want LocalModelLoadError(%s)", err, CodeModelBusy)
		}
		if elapsed > time.Second {
			releaseSwapGate()
			t.Fatalf("ReloadAndWaitLoaded took %v, expected immediate fast-fail", elapsed)
		}
		if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
			releaseSwapGate()
			t.Fatalf("unexpected load spawns during active deferred swap: %v", calls)
		}

		releaseSwapGate()
		waitFor(t, "deferred upgrade completes cleanly after rejected reload", func() bool {
			row := modelState(record.last(), modelID)
			return !lib.HasPendingUnload() && row != nil && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
	})
}

func formatLocalModelSlotDiag(row *wire.LocalModel) string {
	if row == nil {
		return "<nil>"
	}
	concurrency := "<nil>"
	if row.Concurrency != nil {
		concurrency = fmt.Sprintf("%d", *row.Concurrency)
	}
	probing := "<nil>"
	if row.ConcurrencyProbing != nil {
		probing = fmt.Sprintf("%t", *row.ConcurrencyProbing)
	}
	engineUpdate := "<nil>"
	if row.EngineUpdate != nil {
		engineUpdate = fmt.Sprintf("{Available:%t Upgradeable:%t UpgradeState:%q}",
			row.EngineUpdate.Available, row.EngineUpdate.Upgradeable, row.EngineUpdate.UpgradeState)
	}
	return fmt.Sprintf("{ID:%q State:%q Engine:%q EngineLabel:%q Concurrency:%s ConcurrencyProbing:%s EngineUpdate:%s}",
		row.ID, row.State, row.Engine, row.EngineLabel, concurrency, probing, engineUpdate)
}

type postTransitionPublishTracker struct {
	mu           sync.Mutex
	postCommit   []wire.LocalModelsSnapshot
	isPostCommit func() bool
}

func (p *postTransitionPublishTracker) record(snap wire.LocalModelsSnapshot) {
	// Classify post-commit publications strictly from independent transition
	// commit state at callback entry, never from snapshot payload fields.
	postCommit := p.isPostCommit != nil && p.isPostCommit()
	if !postCommit {
		return
	}
	p.mu.Lock()
	p.postCommit = append(p.postCommit, cloneSnapshot(snap))
	p.mu.Unlock()
}

func (p *postTransitionPublishTracker) hasPostCommit() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.postCommit) > 0
}

func (p *postTransitionPublishTracker) postCommitSnapshots() []wire.LocalModelsSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]wire.LocalModelsSnapshot(nil), p.postCommit...)
}

func awaitPostTransitionPublishedSnapshots(mode string, tracker *postTransitionPublishTracker, waitTimeout time.Duration) ([]wire.LocalModelsSnapshot, error) {
	// forced_upgrade clears its swap lease barrier under l.mu right before
	// publishSafely runs outside l.mu, so the spinning lease waiter can wake
	// before Publish delivers the first post-commit snapshot.
	// supervised_reload finishes Publish synchronously BEFORE clearing its
	// barrier, so it must already be recorded without polling.
	if mode == "forced_upgrade" {
		deadline := time.Now().Add(waitTimeout)
		for !tracker.hasPostCommit() {
			if time.Now().After(deadline) {
				return nil, fmt.Errorf("%s timed out waiting for first post-commit published snapshot", mode)
			}
			time.Sleep(time.Millisecond)
		}
	}
	return tracker.postCommitSnapshots(), nil
}

func validatePostTransitionPublishedSnapshots(mode, modelID string, snaps []wire.LocalModelsSnapshot) error {
	if len(snaps) == 0 {
		return fmt.Errorf("%s recorded no post-commit published snapshot", mode)
	}
	for idx, snap := range snaps {
		row := modelState(snap, modelID)
		if row == nil {
			return fmt.Errorf("%s post-commit published snapshot[%d] missing model %q", mode, idx, modelID)
		}
		if row.State != "loaded" {
			return fmt.Errorf("%s post-commit published snapshot[%d] row = %s, want State=\"loaded\"",
				mode, idx, formatLocalModelSlotDiag(row))
		}
		if row.Concurrency == nil || *row.Concurrency != 1 {
			return fmt.Errorf("%s post-commit published snapshot[%d] row = %s, want Concurrency=1 (must never publish stale 4)",
				mode, idx, formatLocalModelSlotDiag(row))
		}
		if row.ConcurrencyProbing != nil {
			return fmt.Errorf("%s post-commit published snapshot[%d] row = %s, want ConcurrencyProbing=<nil>",
				mode, idx, formatLocalModelSlotDiag(row))
		}
		if row.EngineUpdate == nil || row.EngineUpdate.Available {
			return fmt.Errorf("%s post-commit published snapshot[%d] row = %s, want EngineUpdate.Available=false",
				mode, idx, formatLocalModelSlotDiag(row))
		}
	}
	return nil
}

func TestPostTransitionPublishValidatorRejectsStaleFirstPublication(t *testing.T) {
	t.Parallel()
	const modelID = "m1-live-slots"
	makeSnap := func(available bool, concurrency uint64, probing *bool) wire.LocalModelsSnapshot {
		c := concurrency
		return wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:                 modelID,
					State:              "loaded",
					Engine:             "polystrata",
					Concurrency:        &c,
					ConcurrencyProbing: probing,
					EngineUpdate: &wire.LocalModelEngineUpdate{
						Available:   available,
						Upgradeable: available,
					},
				},
			},
		}
	}

	t.Run("complete_stale_row_first_publication_rejected", func(t *testing.T) {
		for _, mode := range []string{"forced_upgrade", "supervised_reload"} {
			t.Run(mode, func(t *testing.T) {
				var committed atomic.Bool
				tracker := &postTransitionPublishTracker{
					isPostCommit: committed.Load,
				}
				// Pre-commit progress snapshot is legitimately ignored.
				tracker.record(makeSnap(true, 4, nil))

				committed.Store(true)
				// First post-commit publication leaks complete stale row,
				// immediately followed by a natural probe refresh carrying the clean row.
				tracker.record(makeSnap(true, 4, nil))
				tracker.record(makeSnap(false, 1, nil))

				snaps, err := awaitPostTransitionPublishedSnapshots(mode, tracker, time.Second)
				if err != nil {
					t.Fatalf("awaitPostTransitionPublishedSnapshots unexpected error: %v", err)
				}
				err = validatePostTransitionPublishedSnapshots(mode, modelID, snaps)
				if err == nil {
					t.Fatalf("%s falsely passed when first post-commit publication leaked complete stale row", mode)
				}
				if !strings.Contains(err.Error(), "snapshot[0]") || !strings.Contains(err.Error(), "Concurrency:4") {
					t.Fatalf("%s error = %q, want snapshot[0] and Concurrency:4 diagnostic", mode, err.Error())
				}
			})
		}
	})

	t.Run("slot_only_stale_first_publication_rejected", func(t *testing.T) {
		for _, mode := range []string{"forced_upgrade", "supervised_reload"} {
			t.Run(mode, func(t *testing.T) {
				var committed atomic.Bool
				tracker := &postTransitionPublishTracker{
					isPostCommit: committed.Load,
				}
				committed.Store(true)
				// First post-commit publication carries Available=false but stale Concurrency=4,
				// immediately followed by Concurrency=1.
				tracker.record(makeSnap(false, 4, nil))
				tracker.record(makeSnap(false, 1, nil))

				snaps, err := awaitPostTransitionPublishedSnapshots(mode, tracker, time.Second)
				if err != nil {
					t.Fatalf("awaitPostTransitionPublishedSnapshots unexpected error: %v", err)
				}
				err = validatePostTransitionPublishedSnapshots(mode, modelID, snaps)
				if err == nil {
					t.Fatalf("%s falsely passed when first post-commit publication leaked stale Concurrency=4", mode)
				}
				if !strings.Contains(err.Error(), "snapshot[0]") || !strings.Contains(err.Error(), "Concurrency:4") {
					t.Fatalf("%s error = %q, want snapshot[0] and Concurrency:4 diagnostic", mode, err.Error())
				}
			})
		}
	})

	t.Run("valid_delayed_first_publication_accepted", func(t *testing.T) {
		var committed atomic.Bool
		tracker := &postTransitionPublishTracker{
			isPostCommit: committed.Load,
		}
		committed.Store(true)
		done := make(chan struct{})
		go func() {
			defer close(done)
			time.Sleep(15 * time.Millisecond)
			tracker.record(makeSnap(false, 1, nil))
		}()

		snaps, err := awaitPostTransitionPublishedSnapshots("forced_upgrade", tracker, time.Second)
		if err != nil {
			t.Fatalf("forced_upgrade await failed on valid delayed first publication: %v", err)
		}
		if err := validatePostTransitionPublishedSnapshots("forced_upgrade", modelID, snaps); err != nil {
			t.Fatalf("forced_upgrade validation failed on valid delayed first publication: %v", err)
		}
		<-done

		// supervised_reload must fail immediately without polling if no
		// post-commit snapshot was already published synchronously.
		syncTracker := &postTransitionPublishTracker{
			isPostCommit: func() bool { return true },
		}
		syncSnaps, err := awaitPostTransitionPublishedSnapshots("supervised_reload", syncTracker, time.Second)
		if err != nil {
			t.Fatalf("supervised_reload await returned unexpected error: %v", err)
		}
		if err := validatePostTransitionPublishedSnapshots("supervised_reload", modelID, syncSnaps); err == nil {
			t.Fatal("supervised_reload falsely passed without synchronous post-commit publication")
		}
	})
}

func TestPostUpgradeAndPostReloadPublishLiveServingSlotsBeforeLeaseRelease(t *testing.T) {
	for _, mode := range []string{"forced_upgrade", "supervised_reload"} {
		t.Run(mode, func(t *testing.T) {
			const (
				modelID = "m1-live-slots"
				piModel = "local/m1-live-slots"
			)
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)
			fake.serveRuntime(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusServiceUnavailable)
			})

			beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
			beforeRow["pi_model"] = piModel
			beforeRow["engine"] = "polystrata"
			beforeRow["concurrency"] = 4
			beforeRow["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18844/v1", "gateway_model": "localmodels-library/" + modelID}
			servingFixture(beforeRow)
			fake.write("status.json", status(beforeRow))

			// StatusAfter deliberately still advertises raw configured
			// concurrency=4 while carrying a pending Kit probe_key that
			// reconcileProbes must clamp to 1 slot BEFORE leases reopen.
			afterRow := model(modelID, "loaded")
			afterRow["pi_model"] = piModel
			afterRow["engine"] = "polystrata"
			afterRow["concurrency"] = 4
			afterRow["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18844/v1", "gateway_model": "localmodels-library/" + modelID}
			afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
			servingFixture(afterRow)["probe_key"] = strings.Repeat("d", 64)
			afterRow["instance_id"] = strings.Repeat("c", 32)
			afterStatus, _ := json.Marshal(status(afterRow))

			gate := filepath.Join(fake.state, "slots-gate")
			if err := os.WriteFile(gate, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			releaseGate := func() { _ = os.Remove(gate) }
			t.Cleanup(releaseGate)

			fake.script("upgrade", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":10}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`), WaitFile: "slots-gate"},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
				},
				StatusAfter: afterStatus,
			})
			fake.script("load", fakeScript{
				Lines: []fakeLine{
					{Line: progressLine(modelID, "load", 0, 2)},
					{Line: resultLine(modelID), WaitFile: "slots-gate"},
				},
				StatusAfter: afterStatus,
			})

			record := &recorder{}
			var (
				libPtr          atomic.Pointer[Library]
				transitionArmed atomic.Bool
				epochBefore     atomic.Uint64
			)
			tracker := &postTransitionPublishTracker{
				isPostCommit: func() bool {
					if !transitionArmed.Load() {
						return false
					}
					l := libPtr.Load()
					if l == nil {
						return false
					}
					l.mu.Lock()
					epoch := l.loadCommitEpoch[modelID]
					ended, hasEnded := l.jobEnded[modelID]
					commits := l.commits
					hasJob := l.jobs[modelID] != nil
					hasOverlay := l.engineUpgrades[modelID] != nil
					hasPendingUnload := l.isUnloadingLocked(modelID)
					l.mu.Unlock()
					if mode == "forced_upgrade" {
						return epoch > epochBefore.Load() && hasEnded && !hasJob && !hasOverlay && (commits > ended || !hasPendingUnload)
					}
					return epoch > epochBefore.Load() && hasEnded && commits > ended && !hasJob && !hasOverlay
				},
			}
			lib := New(Options{
				Tool:         &fake.tool,
				Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory: filepath.Join(t.TempDir(), "jobs"),
				Publish: func(snap wire.LocalModelsSnapshot) {
					record.publish(snap)
					tracker.record(snap)
				},
				RuntimeChanged:   record.runtimeChanged,
				ProgressInterval: 10 * time.Millisecond,
			})
			libPtr.Store(lib)
			t.Cleanup(lib.Close)

			initial := lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}
			if row := modelState(initial, modelID); row == nil || row.Concurrency == nil || *row.Concurrency != 4 {
				t.Fatalf("initial row concurrency = %s, want 4", formatLocalModelSlotDiag(row))
			}

			lib.mu.Lock()
			epochBefore.Store(lib.loadCommitEpoch[modelID])
			lib.mu.Unlock()
			transitionArmed.Store(true)

			reloadErrCh := make(chan error, 1)
			if mode == "forced_upgrade" {
				refusal, answered := lib.Act(t.Context(), Action{
					Name:           ActionUpgradeEngine,
					Model:          modelID,
					ForceTerminate: true,
				}, soon())
				if !answered || refusal != nil {
					releaseGate()
					t.Fatalf("Act(forced upgrade) = (%+v, %v), want accepted", refusal, answered)
				}
			} else {
				go func() {
					reloadErrCh <- lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
				}()
				waitFor(t, "supervised reload accepted", func() bool {
					return lib.HasPendingUnload() && len(callsWithPrefix(fake, "load ")) == 1
				})
			}

			// Spin on AcquireUseChecked concurrently so we verify the VERY FIRST
			// lease granted after the transition observes Concurrency == 1 (never 4).
			firstLeaseSlots := make(chan uint64, 1)
			stopSpin := make(chan struct{})
			var spinWG sync.WaitGroup
			spinWG.Add(1)
			go func() {
				defer spinWG.Done()
				for {
					select {
					case <-stopSpin:
						return
					default:
						if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
							snap := lib.Snapshot()
							var got uint64
							if snap != nil {
								if row := modelState(*snap, modelID); row != nil && row.Concurrency != nil {
									got = *row.Concurrency
								}
							}
							rel()
							firstLeaseSlots <- got
							return
						}
						time.Sleep(time.Millisecond)
					}
				}
			}()

			releaseGate()
			if mode == "supervised_reload" {
				select {
				case err := <-reloadErrCh:
					if err != nil {
						close(stopSpin)
						spinWG.Wait()
						t.Fatalf("ReloadAndWaitLoaded = %v, want nil", err)
					}
				case <-time.After(5 * time.Second):
					close(stopSpin)
					spinWG.Wait()
					t.Fatal("timed out waiting for ReloadAndWaitLoaded")
				}
			}

			select {
			case got := <-firstLeaseSlots:
				close(stopSpin)
				spinWG.Wait()
				if got != 1 {
					t.Fatalf("%s first lease observed Concurrency = %d, want 1 (must never publish stale 4)", mode, got)
				}
			case <-time.After(5 * time.Second):
				close(stopSpin)
				spinWG.Wait()
				t.Fatalf("%s timed out waiting for post-transition lease", mode)
			}

			postCommitSnaps, err := awaitPostTransitionPublishedSnapshots(mode, tracker, 20*time.Second)
			if err != nil {
				t.Fatal(err)
			}
			if err := validatePostTransitionPublishedSnapshots(mode, modelID, postCommitSnaps); err != nil {
				t.Fatal(err)
			}

			if row := modelState(record.last(), modelID); row == nil || row.Concurrency == nil || *row.Concurrency != 1 {
				t.Fatalf("%s published snapshot row = %s, want Concurrency=1", mode, formatLocalModelSlotDiag(row))
			}
		})
	}
}

func TestReloadAndWaitLoadedRecoversFromPanickingHooksWithoutCrash(t *testing.T) {
	for _, tc := range []struct {
		name            string
		panicTeardown   bool
		panicInvalidate bool
	}{
		{name: "before_model_teardown_panic", panicTeardown: true},
		{name: "on_prefix_warmup_invalidated_panic", panicInvalidate: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const (
				modelID = "m1-reload-hook-panic"
				piModel = "local/m1-reload-hook-panic"
			)
			fake := newFakeTool(t)
			loadedRow := model(modelID, "loaded")
			loadedRow["pi_model"] = piModel
			loadedRow["engine"] = "polystrata"
			fake.write("status.json", status(loadedRow))

			var shouldPanic atomic.Bool
			lib := New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval: time.Hour,
				BeforeModelTeardown: func() {
					if tc.panicTeardown && shouldPanic.Swap(false) {
						panic("injected reload BeforeModelTeardown panic")
					}
				},
				OnPrefixWarmupInvalidated: func(string) {
					if tc.panicInvalidate && shouldPanic.Swap(false) {
						panic("injected reload OnPrefixWarmupInvalidated panic")
					}
				},
			})
			t.Cleanup(lib.Close)
			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}

			lib.mu.Lock()
			lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata"}
			lib.mu.Unlock()
			shouldPanic.Store(true)

			// Must return an error cleanly without crashing the process!
			err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
			var loadErr *LocalModelLoadError
			if !errors.As(err, &loadErr) || loadErr.Code != CodeLoadFailed {
				t.Fatalf("ReloadAndWaitLoaded on hook panic = %v, want LocalModelLoadError(%s)", err, CodeLoadFailed)
			}

			waitFor(t, "reload worker cleans up reservations after panic", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return !lib.hasPendingLifecycleTransitionLocked() &&
					len(lib.loadReservations) == 0 &&
					lib.activePreLaunch == 0 &&
					len(lib.jobs) == 0
			})
			if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
				t.Fatalf("load child spawned despite hook panic: %v", calls)
			}
			_, rel, ok := lib.AcquireUseChecked(piModel)
			if !ok {
				t.Fatal("AcquireUseChecked failed after recovered reload hook panic")
			}
			rel()
		})
	}
}

func TestFencedRefreshNeverReplaysStale4GiBMemoryAsFresh(t *testing.T) {
	const (
		modelID        = "m1-fence-4gib"
		piModel        = "local/m1-fence-4gib"
		fourGiB uint64 = 4 << 30
	)
	fake := newFakeTool(t)

	loadedRow := model(modelID, "loaded")
	loadedRow["pi_model"] = piModel
	loadedRow["pool"] = "unified"
	loadedRow["memory_bytes"] = fourGiB
	loadedRow["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18851/v1", "gateway_model": "localmodels-library/" + modelID}
	loadedDoc := status(loadedRow)
	loadedDoc["pools"] = []any{
		map[string]any{
			"id":          "unified",
			"kind":        "unified",
			"total_bytes": uint64(24 << 30),
			"used_bytes":  fourGiB,
			"holders": []any{
				map[string]any{"kind": "model", "id": modelID, "name": modelID, "bytes": fourGiB},
			},
		},
	}
	fake.write("status.json", loadedDoc)

	idleRow := model(modelID, "idle")
	idleRow["pi_model"] = piModel
	idleRow["pool"] = "unified"
	idleRow["memory_bytes"] = fourGiB
	idleDoc := status(idleRow)
	idleDoc["pools"] = []any{
		map[string]any{
			"id":          "unified",
			"kind":        "unified",
			"total_bytes": uint64(24 << 30),
			"used_bytes":  uint64(0),
			"holders":     []any{},
		},
	}
	idleStatusRaw, _ := json.Marshal(idleDoc)
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(modelID)}},
		StatusAfter: idleStatusRaw,
	})

	record := &recorder{}
	lib := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          record.publish,
		RuntimeChanged:   record.runtimeChanged,
		ProgressInterval: 10 * time.Millisecond,
	})
	t.Cleanup(lib.Close)

	initial := lib.Refresh(t.Context())
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(initial.Pools) != 1 || initial.Pools[0].UsedBytes != fourGiB {
		t.Fatalf("initial pools = %+v, want UsedBytes=%d", initial.Pools, fourGiB)
	}

	// Start a slow Refresh that reads the 4 GiB loaded status BEFORE unload
	// confirms, then waits on status-hold.
	statusHold := filepath.Join(fake.state, "status-hold")
	if err := os.WriteFile(statusHold, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	releaseHold := func() { _ = os.Remove(statusHold) }
	t.Cleanup(releaseHold)

	staleRefreshDone := make(chan wire.LocalModelsSnapshot, 1)
	go func() {
		staleRefreshDone <- lib.Refresh(t.Context())
	}()

	waitFor(t, "slow Refresh captures 4 GiB pre-unload status", func() bool {
		_, err := os.Stat(filepath.Join(fake.state, "status-read"))
		return err == nil
	})

	// Complete UnloadIdleModels while the slow Refresh is held mid-read.
	report := lib.UnloadIdleModels(t.Context(), modelID)
	if report.Confirmed != 1 || report.Failed != 0 {
		releaseHold()
		t.Fatalf("UnloadIdleModels = %+v, want Confirmed=1 Failed=0", report)
	}

	// Release slow Refresh; finishRefreshLocked fences the row BEFORE commit.
	// The committed snapshot MUST report 0 used bytes and MUST NOT be marked
	// fresh for PublishCachedIfFresh replay!
	releaseHold()
	var committed wire.LocalModelsSnapshot
	select {
	case committed = <-staleRefreshDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for fenced Refresh")
	}

	if row := modelState(committed, modelID); row == nil || row.State != "idle" || row.Endpoint != nil {
		t.Fatalf("fenced Refresh row = %+v, want idle with nil endpoint", row)
	}
	if len(committed.Pools) != 1 || committed.Pools[0].UsedBytes != 0 || len(committed.Pools[0].Holders) != 0 {
		t.Fatalf("fenced Refresh pools = %+v, want UsedBytes=0 Holders=[]", committed.Pools)
	}
	if cur := lib.Snapshot(); cur == nil || len(cur.Pools) != 1 || cur.Pools[0].UsedBytes != 0 {
		t.Fatalf("cached lib.Snapshot().Pools = %+v, want UsedBytes=0", cur)
	}
	lib.mu.Lock()
	refreshAtZero := lib.lastRefreshAt.IsZero()
	lib.mu.Unlock()
	if !refreshAtZero {
		t.Fatal("fenced Refresh stamped lastRefreshAt as fresh; want zero time")
	}
	if lib.PublishCachedIfFresh(t.Context()) {
		t.Fatal("PublishCachedIfFresh replayed a fenced Refresh snapshot as fresh, want false")
	}
}

func TestSwapHookPanicAndReloadPublishPanicHoldBarrierThroughReapAndRefresh(t *testing.T) {
	for _, tc := range []struct {
		name            string
		panicTeardown   bool
		panicInvalidate bool
	}{
		{name: "SwapHookPanic_teardown", panicTeardown: true},
		{name: "SwapHookPanic_invalidation", panicInvalidate: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const (
				modelID = "m1-swap-hook-panic"
				piModel = "local/m1-swap-hook-panic"
			)
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)

			beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
			beforeRow["pi_model"] = piModel
			beforeRow["engine"] = "polystrata"
			beforeRow["concurrency"] = 1
			fake.write("status.json", status(beforeRow))

			idleAfterRow := modelWithEngineUpdate(modelID, "idle", true, "")
			idleAfterRow["pi_model"] = piModel
			idleAfterRow["engine"] = "polystrata"
			idleAfterRow["concurrency"] = 1
			idleAfterStatus, _ := json.Marshal(status(idleAfterRow))

			swapHold := filepath.Join(fake.state, "swap-panic-hold")
			if err := os.WriteFile(swapHold, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			releaseSwapHold := func() { _ = os.Remove(swapHold) }
			t.Cleanup(releaseSwapHold)

			fake.script("upgrade", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":100}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":false,"was_loaded":true,"rolled_back":false,"code":"ENGINE_START_FAILED","detail":"swap failed"}`), WaitFile: "swap-panic-hold"},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false,"upgraded":[],"failed":["` + modelID + `"],"rolled_back":[]}`)},
				},
				Exit:        1,
				StatusAfter: idleAfterStatus,
			})

			var (
				armPanic     atomic.Bool
				hookPanicked = make(chan struct{}, 4)
				panicCount   atomic.Int32
				admitted     atomic.Int32
			)
			lib := New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval: 10 * time.Millisecond,
				BeforeModelTeardown: func() {
					if tc.panicTeardown && armPanic.Load() {
						panicCount.Add(1)
						select {
						case hookPanicked <- struct{}{}:
						default:
						}
						panic("injected swap BeforeModelTeardown panic")
					}
				},
				OnPrefixWarmupInvalidated: func(string) {
					if tc.panicInvalidate && armPanic.Load() {
						panicCount.Add(1)
						select {
						case hookPanicked <- struct{}{}:
						default:
						}
						panic("injected swap OnPrefixWarmupInvalidated panic")
					}
				},
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())

			// Queue a staged deferred upgrade so the swap launches directly on
			// lease release; arm the hook panic ONLY once the swap child runs
			// model_swap_start inside superviseEngineUpgrade.
			_, releaseLease, ok := lib.AcquireUseChecked(piModel)
			if !ok {
				t.Fatal("AcquireUseChecked failed")
			}
			lib.mu.Lock()
			lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata"}
			lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
				action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
				staged: true,
			}
			lib.mu.Unlock()

			// releaseLease runs pre-spawn hooks before starting the supervisor
			// goroutine; arm the panic immediately afterwards so the supervisor's
			// model_swap_start hook (and even post-reap refresh/invalidation
			// hooks!) panic unconditionally while the child is still running.
			releaseLease()
			armPanic.Store(true)

			select {
			case <-hookPanicked:
			case <-time.After(5 * time.Second):
				releaseSwapHold()
				t.Fatal("timed out waiting for swap hook panic inside superviseEngineUpgrade")
			}

			// While the upgrade child is still running at swap-panic-hold, the
			// swap lease barrier MUST remain held and leases MUST stay denied.
			if !lib.HasPendingUnload() {
				releaseSwapHold()
				t.Fatal("HasPendingUnload() = false while swap child is still running after hook panic")
			}
			var raceWG sync.WaitGroup
			for range 4 {
				raceWG.Add(1)
				go func() {
					defer raceWG.Done()
					for range 25 {
						if _, rel, granted := lib.AcquireUseChecked(piModel); granted {
							admitted.Add(1)
							rel()
						}
						if _, rel, granted := lib.AcquireUseChecked(""); granted {
							admitted.Add(1)
							rel()
						}
						time.Sleep(time.Millisecond)
					}
				}()
			}
			raceWG.Wait()
			if got := admitted.Load(); got != 0 {
				releaseSwapHold()
				t.Fatalf("admitted %d leases while swap child was still running after hook panic, want 0", got)
			}

			// Hold the post-reap Refresh in status-hold to prove leases stay
			// blocked after child exit until the final idle Refresh commits.
			statusHold := filepath.Join(fake.state, "status-hold")
			if err := os.WriteFile(statusHold, []byte("1"), 0o600); err != nil {
				releaseSwapHold()
				t.Fatal(err)
			}
			releaseStatusHold := func() { _ = os.Remove(statusHold) }
			t.Cleanup(releaseStatusHold)

			releaseSwapHold()
			waitFor(t, "post-reap Refresh reads idle status after swap hook panic", func() bool {
				_, err := os.Stat(filepath.Join(fake.state, "status-read"))
				return err == nil
			})

			if !lib.HasPendingUnload() {
				releaseStatusHold()
				t.Fatal("HasPendingUnload() = false before final post-reap Refresh committed")
			}
			if _, rel, granted := lib.AcquireUseChecked(piModel); granted {
				rel()
				releaseStatusHold()
				t.Fatal("AcquireUseChecked granted lease before final post-reap Refresh committed")
			}

			releaseStatusHold()
			waitFor(t, "swap supervisor commits idle state and releases barrier", func() bool {
				snap := lib.Snapshot()
				row := modelState(*snap, modelID)
				return !lib.HasPendingUnload() && lib.ActiveJobCount() == 0 && row != nil && row.State == "idle"
			})
			if _, rel, granted := lib.AcquireUseChecked(piModel); granted {
				rel()
				t.Fatal("AcquireUseChecked granted lease on idle model after post-reap refresh")
			}
			if got := panicCount.Load(); got < 1 {
				t.Fatalf("expected at least 1 injected swap hook panic, got %d", got)
			}
		})
	}

	t.Run("ReloadPublishPanic", func(t *testing.T) {
		const (
			modelID = "m1-reload-publish-panic"
			piModel = "local/m1-reload-publish-panic"
		)
		fake := newFakeTool(t)

		loadedRow := model(modelID, "loaded")
		loadedRow["pi_model"] = piModel
		loadedRow["engine"] = "polystrata"
		fake.write("status.json", status(loadedRow))

		idleRow := model(modelID, "idle")
		idleRow["pi_model"] = piModel
		idleRow["engine"] = "polystrata"
		idleAfterStatus, _ := json.Marshal(status(idleRow))

		reloadHold := filepath.Join(fake.state, "reload-publish-panic-hold")
		if err := os.WriteFile(reloadHold, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseReloadHold := func() { _ = os.Remove(reloadHold) }
		t.Cleanup(releaseReloadHold)

		// Emit a zero-byte progress event (leaving cached row "loaded" if the
		// final post-reap refresh were skipped), then pause the child until
		// releaseReloadHold before transitioning tool status to idle.
		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "prepare", 0, 0)},
				{Line: errorLine(modelID, "ENGINE_START_FAILED", ""), WaitFile: "reload-publish-panic-hold"},
			},
			Exit:        1,
			StatusAfter: idleAfterStatus,
		})

		var (
			armPublishPanic atomic.Bool
			publishPanicked = make(chan struct{}, 4)
			admitted        atomic.Int32
		)
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Nanosecond,
			Publish: func(wire.LocalModelsSnapshot) {
				if armPublishPanic.Load() {
					select {
					case publishPanicked <- struct{}{}:
					default:
					}
					panic("injected reload Publish panic")
				}
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}
		armPublishPanic.Store(true)

		reloadErrCh := make(chan error, 1)
		go func() {
			reloadErrCh <- lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
		}()

		select {
		case <-publishPanicked:
		case <-time.After(5 * time.Second):
			releaseReloadHold()
			t.Fatal("timed out waiting for reload Publish panic")
		}

		// While the reload child is still running at reload-publish-panic-hold,
		// ReloadAndWaitLoaded MUST NOT have returned, HasPendingUnload MUST stay
		// true, and no lease may be granted.
		select {
		case err := <-reloadErrCh:
			releaseReloadHold()
			t.Fatalf("ReloadAndWaitLoaded returned early while child was still running: %v", err)
		default:
		}
		if !lib.HasPendingUnload() {
			releaseReloadHold()
			t.Fatal("HasPendingUnload() = false while reload child is still running after Publish panic")
		}
		var raceWG sync.WaitGroup
		for range 4 {
			raceWG.Add(1)
			go func() {
				defer raceWG.Done()
				for range 25 {
					if _, rel, granted := lib.AcquireUseChecked(piModel); granted {
						admitted.Add(1)
						rel()
					}
					if _, rel, granted := lib.AcquireUseChecked(""); granted {
						admitted.Add(1)
						rel()
					}
					time.Sleep(time.Millisecond)
				}
			}()
		}
		raceWG.Wait()
		if got := admitted.Load(); got != 0 {
			releaseReloadHold()
			t.Fatalf("admitted %d leases while reload child was running after Publish panic, want 0", got)
		}

		releaseReloadHold()
		select {
		case err := <-reloadErrCh:
			if err == nil {
				t.Fatal("ReloadAndWaitLoaded = nil after failing reload + Publish panic, want error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ReloadAndWaitLoaded to finish after releasing child")
		}

		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload() remained true after reload child reaped and refreshed")
		}
		snap := lib.Snapshot()
		if snap == nil {
			t.Fatal("lib.Snapshot() = nil")
		}
		if row := modelState(*snap, modelID); row == nil || row.State != "idle" {
			t.Fatalf("post-reap cached row = %+v, want state=idle matching tool state", row)
		}
		if _, rel, granted := lib.AcquireUseChecked(piModel); granted {
			rel()
			t.Fatal("AcquireUseChecked granted lease on idle model after reload Publish panic")
		}
		lib.mu.Lock()
		jobsLen := len(lib.jobs)
		resLen := len(lib.loadReservations)
		lib.mu.Unlock()
		if jobsLen != 0 || resLen != 0 {
			t.Fatalf("post-reload state not clean: jobs=%d loadReservations=%d, want 0/0", jobsLen, resLen)
		}
	})
}

func TestDeferredEngineUpgradeSurvivesLoadReservationConflict(t *testing.T) {
	t.Run("DeferredVsLoadReservation_refused_load_dispatches_pending_upgrade", func(t *testing.T) {
		const (
			modelID = "m1-deferred-vs-load-res"
			piModel = "local/m1-deferred-vs-load-res"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		loadHold := filepath.Join(fake.state, "load-refusal-hold")
		if err := os.WriteFile(loadHold, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseLoadHold := func() { _ = os.Remove(loadHold) }
		t.Cleanup(releaseLoadHold)

		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: errorLine(modelID, "JOB_RUNNING", ""), WaitFile: "load-refusal-hold"},
			},
			Exit: 1,
		})
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.21","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		// Hold an active lease and queue a deferred engine upgrade.
		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			releaseLoadHold()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		// Start a conflicting load that holds loadReservations[modelID] until
		// releaseLoadHold, then refuses with MODEL_BUSY.
		type actRes struct {
			refusal  *wire.LocalModelActionRefusal
			answered bool
		}
		loadDone := make(chan actRes, 1)
		go func() {
			ref, ans := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelID}, time.Now().Add(5*time.Second))
			loadDone <- actRes{refusal: ref, answered: ans}
		}()
		waitFor(t, "conflicting load acquires load reservation", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.loadReservationHeldLocked(modelID)
		})

		// Releasing the final inference lease while loadReservation is held
		// MUST keep the accepted deferred upgrade pending instead of dropping it.
		releaseLease()

		lib.mu.Lock()
		_, stillPending := lib.pendingEngineUpgrades[modelID]
		waiterCount := len(lib.deferredUpgradeWaiters)
		lib.mu.Unlock()
		if !stillPending {
			releaseLoadHold()
			t.Fatal("pending deferred engine upgrade was dropped while loadReservation was held (pending=false)")
		}
		if waiterCount != 1 {
			releaseLoadHold()
			t.Fatalf("deferredUpgradeWaiters = %d, want 1", waiterCount)
		}
		if got := len(callsWithPrefix(fake, "upgrade ")); got != 0 {
			releaseLoadHold()
			t.Fatalf("upgrade calls while loadReservation held = %d, want 0", got)
		}

		// Let the load refuse and release its load reservation; the pending
		// deferred upgrade must launch automatically and complete cleanly.
		releaseLoadHold()
		res := <-loadDone
		if !res.answered || res.refusal == nil || res.refusal.Code != "JOB_RUNNING" {
			t.Fatalf("conflicting Act(load) = (%+v, %v), want JOB_RUNNING refusal", res.refusal, res.answered)
		}

		waitFor(t, "deferred upgrade runs and completes after load reservation releases", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean && !lib.HasPendingUnload() && row != nil && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			t.Fatalf("--stage-only upgrade calls = %d, want 1; calls=%v", got, fake.calls())
		}
		if got := len(callsWithPrefix(fake, "upgrade ")); got != 2 {
			t.Fatalf("total upgrade calls (stage + swap) = %d, want 2; calls=%v", got, fake.calls())
		}
	})

	t.Run("DeferredVsLoadReservation_staged_upgrade_executes_once_on_release", func(t *testing.T) {
		const (
			modelID = "m1-staged-deferred-vs-load-res"
			piModel = "local/m1-staged-deferred-vs-load-res"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		lib.mu.Lock()
		lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
			staged: true,
		}
		res, resOK := lib.tryAcquireLoadReservationLocked(modelID, "manual")
		lib.mu.Unlock()
		if !resOK {
			releaseLease()
			t.Fatal("tryAcquireLoadReservationLocked failed")
		}

		releaseLease()

		lib.mu.Lock()
		_, stillPending := lib.pendingEngineUpgrades[modelID]
		lib.mu.Unlock()
		if !stillPending {
			lib.releaseLoadReservation(res)
			t.Fatal("staged deferred upgrade dropped while loadReservation held")
		}
		if got := len(callsWithPrefix(fake, "upgrade ")); got != 0 {
			lib.releaseLoadReservation(res)
			t.Fatalf("upgrade calls while loadReservation held = %d, want 0", got)
		}

		lib.releaseLoadReservation(res)
		waitFor(t, "staged deferred upgrade runs once loadReservation releases", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 && len(lib.deferredUpgradeWaiters) == 0 && len(lib.engineUpgrades) == 0 && len(lib.jobs) == 0
			lib.mu.Unlock()
			return clean && !lib.HasPendingUnload() && row != nil && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		if got := len(callsWithPrefix(fake, "upgrade ")); got != 1 {
			t.Fatalf("upgrade calls = %d, want 1; calls=%v", got, fake.calls())
		}
	})
}

func TestReverseToolUnloadRejectedWhileLoadReservationActive(t *testing.T) {
	for _, force := range []bool{false, true} {
		name := "RespectLeases_false"
		if force {
			name = "RespectLeases_false_Force_true"
		}
		t.Run(name, func(t *testing.T) {
			const (
				modelID = "m1-reverse-tool-unload"
				piModel = "local/m1-reverse-tool-unload"
			)
			fake := newFakeTool(t)

			idleRow := model(modelID, "idle")
			idleRow["pi_model"] = piModel
			idleRow["engine"] = "polystrata"
			fake.write("status.json", status(idleRow))

			loadedRow := model(modelID, "loaded")
			loadedRow["pi_model"] = piModel
			loadedRow["engine"] = "polystrata"
			loadedStatus, _ := json.Marshal(status(loadedRow))

			loadHold := filepath.Join(fake.state, "reverse-load-hold")
			if err := os.WriteFile(loadHold, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			releaseLoadHold := func() { _ = os.Remove(loadHold) }
			t.Cleanup(releaseLoadHold)

			fake.script("load", fakeScript{
				Lines: []fakeLine{
					{Line: progressLine(modelID, "load", 0, 2)},
					{Line: resultLine(modelID), WaitFile: "reverse-load-hold"},
				},
				StatusAfter: loadedStatus,
			})
			fake.script("unload", fakeScript{
				Lines: []fakeLine{{Line: resultLine(modelID)}},
			})

			lib := New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval: time.Hour,
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}

			refusal, answered := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelID}, soon())
			if !answered || refusal != nil {
				releaseLoadHold()
				t.Fatalf("Act(load) = (%+v, %v), want accepted", refusal, answered)
			}
			waitFor(t, "load holds load reservation", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return lib.loadReservationHeldLocked(modelID)
			})

			// Non-RespectLeases tool unload MUST be rejected while loadReserved=true.
			unloadRefusal, unloadAnswered := lib.Act(t.Context(), Action{
				Name:          ActionUnload,
				Model:         modelID,
				RespectLeases: false,
				Force:         force,
			}, soon())
			if !unloadAnswered || unloadRefusal == nil || unloadRefusal.Code != CodeModelBusy {
				releaseLoadHold()
				t.Fatalf("Act(unload, RespectLeases=false, Force=%v) while loadReserved=true = (%+v, %v), want CodeModelBusy refusal", force, unloadRefusal, unloadAnswered)
			}
			if got := len(callsWithPrefix(fake, "unload ")); got != 0 {
				releaseLoadHold()
				t.Fatalf("unload subprocess ran %d times while loadReserved=true, want 0", got)
			}

			releaseLoadHold()
			waitFor(t, "in-flight load finishes cleanly in loaded state", func() bool {
				snap := lib.Snapshot()
				row := modelState(*snap, modelID)
				lib.mu.Lock()
				done := !lib.loadReservationHeldLocked(modelID) && len(lib.jobs) == 0
				lib.mu.Unlock()
				return done && row != nil && row.State == "loaded"
			})
		})
	}
}

func TestReloadCancelPanicReturnsPromptlyWithoutMutexDeadlock(t *testing.T) {
	for _, tc := range []struct {
		name             string
		panicPrefixWrap  bool
		panicIdlePreempt bool
	}{
		{name: "prefix_warmup_cancel_panic", panicPrefixWrap: true},
		{name: "idle_preempt_cancel_panic", panicIdlePreempt: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const (
				modelID = "m1-reload-cancel-panic"
				piModel = "local/m1-reload-cancel-panic"
			)
			fake := newFakeTool(t)
			loadedRow := model(modelID, "loaded")
			loadedRow["pi_model"] = piModel
			loadedRow["engine"] = "polystrata"
			fake.write("status.json", status(loadedRow))

			lib := New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval: time.Hour,
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}

			var reenteredSnapshot atomic.Bool
			panickingCancel := func() {
				// Re-entering lib.Snapshot() proves l.mu was unlocked before
				// invoking the cancellation callback.
				if lib.Snapshot() != nil {
					reenteredSnapshot.Store(true)
				}
				panic("injected reload cancel callback panic")
			}
			lib.mu.Lock()
			if tc.panicPrefixWrap {
				lib.prefixWarmups[modelID] = &activePrefixWarmup{
					fp:     prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata", WarmupMode: PrefixWarmupModeStrataPin},
					cancel: panickingCancel,
					done:   make(chan struct{}),
				}
			}
			if tc.panicIdlePreempt {
				lib.idlePreempt[modelID] = []*idleWarmupHandle{
					{cancel: panickingCancel},
				}
			}
			lib.mu.Unlock()

			start := time.Now()
			err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 4*time.Second)
			elapsed := time.Since(start)

			var loadErr *LocalModelLoadError
			if !errors.As(err, &loadErr) || loadErr.Code != CodeLoadFailed {
				t.Fatalf("ReloadAndWaitLoaded on cancel panic = %v, want LocalModelLoadError(%s)", err, CodeLoadFailed)
			}
			if elapsed > time.Second {
				t.Fatalf("ReloadAndWaitLoaded took %v on cancel panic (possible l.mu relock deadlock), want < 1s", elapsed)
			}
			if !reenteredSnapshot.Load() {
				t.Fatal("cancel callback did not observe unlocked Library via Snapshot()")
			}

			waitFor(t, "reload cancel panic rolls back all occupancy", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return !lib.hasPendingLifecycleTransitionLocked() &&
					len(lib.loadReservations) == 0 &&
					lib.activePreLaunch == 0 &&
					len(lib.jobs) == 0 &&
					len(lib.prefixWarmups) == 0 &&
					len(lib.idlePreempt) == 0
			})
			if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
				t.Fatalf("load child spawned despite cancel panic: %v", calls)
			}
			_, rel, ok := lib.AcquireUseChecked(piModel)
			if !ok {
				t.Fatal("AcquireUseChecked failed after reload cancel panic rollback")
			}
			rel()
		})
	}
}

func TestManualInvalidationPanicClearsOnlyOwnedJobAndUnblocksReload(t *testing.T) {
	t.Run("manual_load_invalidation_panic_clears_owned_job_and_reload_succeeds", func(t *testing.T) {
		const (
			modelID = "m1-manual-invalidation-panic"
			piModel = "local/m1-manual-invalidation-panic"
		)
		fake := newFakeTool(t)

		idleRow := model(modelID, "idle")
		idleRow["pi_model"] = piModel
		idleRow["engine"] = "polystrata"
		fake.write("status.json", status(idleRow))

		loadedRow := model(modelID, "loaded")
		loadedRow["pi_model"] = piModel
		loadedRow["engine"] = "polystrata"
		loadedStatus, _ := json.Marshal(status(loadedRow))

		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "load", 0, 2)},
				{Line: resultLine(modelID)},
			},
			StatusAfter: loadedStatus,
		})

		var (
			shouldPanic atomic.Bool
			panicked    atomic.Bool
		)
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Hour,
			OnPrefixWarmupInvalidated: func(string) {
				if shouldPanic.Swap(false) {
					panicked.Store(true)
					panic("injected manual OnPrefixWarmupInvalidated panic")
				}
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}
		lib.mu.Lock()
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel, Engine: "polystrata"}
		lib.mu.Unlock()
		shouldPanic.Store(true)

		refusal, answered := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelID}, soon())
		if !answered || refusal != nil {
			t.Fatalf("Act(load) = (%+v, %v), want accepted", refusal, answered)
		}

		waitFor(t, "manual load finishes and clears owned job after invalidation panic", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.jobs[modelID] == nil && !lib.loadReservationHeldLocked(modelID)
		})
		if !panicked.Load() {
			t.Fatal("expected injected manual invalidation panic to trigger")
		}

		// Subsequent reload MUST succeed rather than wedging on MODEL_BUSY.
		if err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second); err != nil {
			t.Fatalf("ReloadAndWaitLoaded after manual invalidation panic = %v, want nil (must not fail with MODEL_BUSY)", err)
		}
		snap := lib.Snapshot()
		if row := modelState(*snap, modelID); row == nil || row.State != "loaded" {
			t.Fatalf("post-reload row = %+v, want loaded", row)
		}
	})

	t.Run("supervisor_defer_clears_only_owned_job_never_clobbers_newer_job", func(t *testing.T) {
		const (
			modelID = "m1-owned-job-identity"
			piModel = "local/m1-owned-job-identity"
		)
		fake := newFakeTool(t)
		loadedRow := model(modelID, "loaded")
		loadedRow["pi_model"] = piModel
		fake.write("status.json", status(loadedRow))

		var (
			lib      *Library
			newerJob = &job{action: Action{Name: ActionLoad, Model: modelID}}
			armSwap  atomic.Bool
			swapped  atomic.Bool
		)
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Hour,
			OnPrefixWarmupInvalidated: func(string) {
				if armSwap.Load() && swapped.CompareAndSwap(false, true) {
					lib.mu.Lock()
					lib.jobs[modelID] = newerJob
					lib.mu.Unlock()
					panic("injected invalidation panic after newer job installed")
				}
			},
		})
		t.Cleanup(func() {
			lib.mu.Lock()
			if lib.jobs[modelID] == newerJob {
				delete(lib.jobs, modelID)
			}
			lib.mu.Unlock()
			lib.Close()
		})
		lib.Refresh(t.Context())
		lib.mu.Lock()
		lib.prefixWarmed[modelID] = prefixWarmupFingerprint{ModelID: modelID, PiModel: piModel}
		lib.mu.Unlock()
		armSwap.Store(true)

		events := make(chan libraryEvent, 2)
		ended := make(chan jobTailResult, 1)
		events <- libraryEvent{Event: "result", Model: json.RawMessage(`"` + modelID + `"`)}
		close(events)
		ended <- jobTailResult{exitCode: 0}

		answer := newPendingAnswer()
		lib.superviseJobWithMode(Action{Name: ActionLoad, Model: modelID}, events, ended, answer, false, jobSuperviseOptions{})

		if !swapped.Load() {
			t.Fatal("expected invalidation hook to install newerJob and panic")
		}
		lib.mu.Lock()
		gotJob := lib.jobs[modelID]
		lib.mu.Unlock()
		if gotJob != newerJob {
			t.Fatalf("lib.jobs[%q] = %p, want newerJob %p (supervisor must never clobber a different newer job)", modelID, gotJob, newerJob)
		}
	})
}

func TestThrottledFlushProgressPanicDoesNotCrashOrAbortReload(t *testing.T) {
	const (
		modelID = "m1-flush-progress-panic"
		piModel = "local/m1-flush-progress-panic"
	)
	fake := newFakeTool(t)

	loadedRow := model(modelID, "loaded")
	loadedRow["pi_model"] = piModel
	loadedRow["engine"] = "polystrata"
	loadedStatus, _ := json.Marshal(status(loadedRow))
	fake.write("status.json", status(loadedRow))

	holdFile := filepath.Join(fake.state, "flush-progress-panic-hold")
	if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	releaseHold := func() { _ = os.Remove(holdFile) }
	t.Cleanup(releaseHold)

	// Emit two "load" progress events back-to-back while the child stays live:
	// event #1 publishes immediately via phaseStarted (updating lastProgress);
	// event #2 falls inside ProgressInterval and schedules time.AfterFunc ->
	// flushProgress in a timer goroutine.
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(modelID, "load", 0, 2)},
			{Line: progressLine(modelID, "load", 1, 2)},
			{Line: resultLine(modelID), WaitFile: "flush-progress-panic-hold"},
		},
		StatusAfter: loadedStatus,
	})

	var (
		armed              atomic.Bool
		reloadPublishCount atomic.Int32
		panickedInFlush    atomic.Bool
		flushPanickedCh    = make(chan struct{}, 2)
	)
	lib := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: 60 * time.Millisecond,
		Publish: func(wire.LocalModelsSnapshot) {
			if !armed.Load() {
				return
			}
			n := reloadPublishCount.Add(1)
			if n == 2 {
				var buf [8192]byte
				stack := string(buf[:runtime.Stack(buf[:], false)])
				if strings.Contains(stack, "flushProgress") {
					panickedInFlush.Store(true)
				}
				select {
				case flushPanickedCh <- struct{}{}:
				default:
				}
				panic("injected throttled flushProgress Publish panic")
			}
		},
	})
	t.Cleanup(lib.Close)

	lib.Refresh(t.Context())
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	armed.Store(true)

	reloadErrCh := make(chan error, 1)
	go func() {
		reloadErrCh <- lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
	}()

	select {
	case <-flushPanickedCh:
	case <-time.After(5 * time.Second):
		releaseHold()
		t.Fatal("timed out waiting for second throttled flushProgress Publish panic")
	}
	if !panickedInFlush.Load() {
		releaseHold()
		t.Fatal("expected second reload Publish panic to execute inside flushProgress timer goroutine")
	}
	// While the reload child is still live behind flush-progress-panic-hold,
	// ReloadAndWaitLoaded must still be pending and holding its transition barrier.
	select {
	case err := <-reloadErrCh:
		releaseHold()
		t.Fatalf("ReloadAndWaitLoaded returned early while child was still live: %v", err)
	default:
	}
	if !lib.HasPendingUnload() {
		releaseHold()
		t.Fatal("HasPendingUnload() = false while reload child is still live after flushProgress panic")
	}

	releaseHold()
	select {
	case err := <-reloadErrCh:
		if err != nil {
			t.Fatalf("ReloadAndWaitLoaded failed after flushProgress Publish panic = %v, want nil", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for ReloadAndWaitLoaded to complete after releasing child")
	}

	if lib.HasPendingUnload() {
		t.Fatal("HasPendingUnload() remained true after reload completion")
	}
	snap := lib.Snapshot()
	if row := modelState(*snap, modelID); row == nil || row.State != "loaded" {
		t.Fatalf("post-reload cached row = %+v, want loaded", row)
	}
	_, rel, granted := lib.AcquireUseChecked(piModel)
	if !granted {
		t.Fatal("AcquireUseChecked failed after clean reload completion")
	}
	rel()
	lib.mu.Lock()
	jobsLen := len(lib.jobs)
	resLen := len(lib.loadReservations)
	lib.mu.Unlock()
	if jobsLen != 0 || resLen != 0 {
		t.Fatalf("post-reload occupancy not clean: jobs=%d loadReservations=%d, want 0/0", jobsLen, resLen)
	}
}

func TestWithPiSettingsSyncPanicStillCommitsPostReapStateBeforeLeaseRelease(t *testing.T) {
	t.Run("engine_swap_commits_idle_despite_pi_settings_sync_panic", func(t *testing.T) {
		const (
			modelID = "m1-swap-pi-sync-panic"
			piModel = "local/m1-swap-pi-sync-panic"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		idleRow := model(modelID, "idle")
		idleRow["pi_model"] = piModel
		idleRow["engine"] = "polystrata"
		idleAfterStatus, _ := json.Marshal(status(idleRow))

		swapHold := filepath.Join(fake.state, "swap-pi-sync-panic-hold")
		if err := os.WriteFile(swapHold, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseSwapHold := func() { _ = os.Remove(swapHold) }
		t.Cleanup(releaseSwapHold)

		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":false,"was_loaded":true,"rolled_back":false,"code":"ENGINE_START_FAILED","detail":"swap failed"}`), WaitFile: "swap-pi-sync-panic-hold"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false,"upgraded":[],"failed":["` + modelID + `"],"rolled_back":[]}`)},
			},
			Exit:        1,
			StatusAfter: idleAfterStatus,
		})

		var (
			armPanic   atomic.Bool
			panicCount atomic.Int32
		)
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Hour,
			WithPiSettingsSync: func(fn func()) {
				if armPanic.Load() {
					panicCount.Add(1)
					panic("injected WithPiSettingsSync panic during swap")
				}
				fn()
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}
		armPanic.Store(true)

		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			ForceTerminate: true,
		}, soon())
		if !answered || refusal != nil {
			releaseSwapHold()
			t.Fatalf("Act(forced upgrade) = (%+v, %v), want accepted", refusal, answered)
		}
		waitFor(t, "swap holds transition barrier before release", func() bool {
			return lib.HasPendingUnload()
		})

		releaseSwapHold()
		waitFor(t, "post-swap Refresh commits idle state despite WithPiSettingsSync panic", func() bool {
			lib.mu.Lock()
			clean := len(lib.engineUpgrades) == 0 && len(lib.jobs) == 0 && len(lib.activeUpgradeModels) == 0
			lib.mu.Unlock()
			return clean && !lib.HasPendingUnload()
		})

		if got := panicCount.Load(); got < 1 {
			t.Fatalf("expected WithPiSettingsSync panic to trigger at least once, got %d", got)
		}
		snap := lib.Snapshot()
		if row := modelState(*snap, modelID); row == nil || row.State != "idle" {
			t.Fatalf("post-swap cached row = %+v, want idle matching tool state", row)
		}
		if _, rel, granted := lib.AcquireUseChecked(piModel); granted {
			rel()
			t.Fatal("AcquireUseChecked(piModel) granted lease on idle model after swap WithPiSettingsSync panic")
		}
		if _, rel, granted := lib.AcquireUseChecked(""); granted {
			rel()
			t.Fatal("AcquireUseChecked(\"\") granted default lease on idle model after swap WithPiSettingsSync panic")
		}
	})

	t.Run("supervised_reload_commits_idle_despite_pi_settings_sync_panic", func(t *testing.T) {
		const (
			modelID = "m1-reload-pi-sync-panic"
			piModel = "local/m1-reload-pi-sync-panic"
		)
		fake := newFakeTool(t)

		loadedRow := model(modelID, "loaded")
		loadedRow["pi_model"] = piModel
		loadedRow["engine"] = "polystrata"
		fake.write("status.json", status(loadedRow))

		idleRow := model(modelID, "idle")
		idleRow["pi_model"] = piModel
		idleRow["engine"] = "polystrata"
		idleAfterStatus, _ := json.Marshal(status(idleRow))

		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "prepare", 0, 0)},
				{Line: errorLine(modelID, "ENGINE_START_FAILED", "")},
			},
			Exit:        1,
			StatusAfter: idleAfterStatus,
		})

		var (
			armPanic   atomic.Bool
			panicCount atomic.Int32
		)
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Hour,
			WithPiSettingsSync: func(fn func()) {
				if armPanic.Load() {
					panicCount.Add(1)
					panic("injected WithPiSettingsSync panic during reload")
				}
				fn()
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}
		armPanic.Store(true)

		err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 5*time.Second)
		if err == nil {
			t.Fatal("ReloadAndWaitLoaded = nil after failed reload, want error")
		}
		if got := panicCount.Load(); got < 1 {
			t.Fatalf("expected WithPiSettingsSync panic to trigger at least once, got %d", got)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload() remained true after reload settled")
		}
		snap := lib.Snapshot()
		if row := modelState(*snap, modelID); row == nil || row.State != "idle" {
			t.Fatalf("post-reload cached row = %+v, want idle matching tool state", row)
		}
		if _, rel, granted := lib.AcquireUseChecked(piModel); granted {
			rel()
			t.Fatal("AcquireUseChecked(piModel) granted lease on idle model after reload WithPiSettingsSync panic")
		}
		if _, rel, granted := lib.AcquireUseChecked(""); granted {
			rel()
			t.Fatal("AcquireUseChecked(\"\") granted default lease on idle model after reload WithPiSettingsSync panic")
		}
		lib.mu.Lock()
		jobsLen := len(lib.jobs)
		resLen := len(lib.loadReservations)
		lib.mu.Unlock()
		if jobsLen != 0 || resLen != 0 {
			t.Fatalf("post-reload occupancy not clean: jobs=%d loadReservations=%d, want 0/0", jobsLen, resLen)
		}
	})
}

func TestLoadProgressWhileLoadReservationHeldPreservesDeferredUpgrade(t *testing.T) {
	for _, releaseBeforeProgress := range []bool{true, false} {
		name := "lease_released_after_load_progress"
		if releaseBeforeProgress {
			name = "lease_released_before_load_progress"
		}
		t.Run(name, func(t *testing.T) {
			const (
				modelID = "m1-load-progress-deferred-upgrade"
				piModel = "local/m1-load-progress-deferred-upgrade"
			)
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)

			beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
			beforeRow["pi_model"] = piModel
			beforeRow["engine"] = "polystrata"
			beforeRow["concurrency"] = 1
			beforeStatus, _ := json.Marshal(status(beforeRow))
			fake.write("status.json", status(beforeRow))

			afterRow := model(modelID, "loaded")
			afterRow["pi_model"] = piModel
			afterRow["engine"] = "polystrata"
			afterRow["concurrency"] = 1
			afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
			afterStatus, _ := json.Marshal(status(afterRow))

			progressGate := filepath.Join(fake.state, "load-progress-gate")
			finishGate := filepath.Join(fake.state, "load-finish-gate")
			if releaseBeforeProgress {
				if err := os.WriteFile(progressGate, []byte("1"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(finishGate, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			releaseGates := func() {
				_ = os.Remove(progressGate)
				_ = os.Remove(finishGate)
			}
			t.Cleanup(releaseGates)

			loadLines := []fakeLine{
				{Line: progressLine(modelID, "load", 0, 2)},
				{Line: resultLine(modelID), WaitFile: "load-finish-gate"},
			}
			if releaseBeforeProgress {
				loadLines[0].WaitFile = "load-progress-gate"
			}
			fake.script("load", fakeScript{
				Lines:       loadLines,
				StatusAfter: beforeStatus,
			})
			fake.script("upgrade-stage", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":100}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.21","ok":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
				},
			})
			fake.script("upgrade", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
				},
				StatusAfter: afterStatus,
			})

			record := &recorder{}
			lib := New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				Publish:          record.publish,
				RuntimeChanged:   record.runtimeChanged,
				ProgressInterval: 10 * time.Millisecond,
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}

			_, releaseLease, ok := lib.AcquireUseChecked(piModel)
			if !ok {
				t.Fatal("AcquireUseChecked failed")
			}
			refusal, answered := lib.Act(t.Context(), Action{
				Name:           ActionUpgradeEngine,
				Model:          modelID,
				DeferUntilIdle: true,
			}, soon())
			if !answered || refusal != nil {
				releaseLease()
				t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
			}

			type actRes struct {
				refusal  *wire.LocalModelActionRefusal
				answered bool
			}
			loadDone := make(chan actRes, 1)
			go func() {
				ref, ans := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelID, Force: true}, time.Now().Add(5*time.Second))
				loadDone <- actRes{refusal: ref, answered: ans}
			}()
			waitFor(t, "load acquires load reservation", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return lib.loadReservationHeldLocked(modelID)
			})

			if releaseBeforeProgress {
				releaseLease()
				_ = os.Remove(progressGate)
			}
			waitFor(t, "load progress moves cached row to loading", func() bool {
				snap := lib.Snapshot()
				row := modelState(*snap, modelID)
				return row != nil && row.State == "loading"
			})
			if !releaseBeforeProgress {
				releaseLease()
			}

			lib.mu.Lock()
			_, stillPending := lib.pendingEngineUpgrades[modelID]
			held := lib.loadReservationHeldLocked(modelID)
			waiters := len(lib.deferredUpgradeWaiters)
			lib.mu.Unlock()
			if !stillPending || !held || waiters != 1 {
				releaseGates()
				t.Fatalf("during load progress: pending=%v held=%v waiters=%d, want true/true/1", stillPending, held, waiters)
			}
			if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
				releaseGates()
				t.Fatalf("stage calls while load reservation held = %d, want 0", stages)
			}
			if upgrades := len(callsWithPrefix(fake, "upgrade ")); upgrades != 0 {
				releaseGates()
				t.Fatalf("upgrade calls while load reservation held = %d, want 0", upgrades)
			}

			_ = os.Remove(finishGate)
			loadRes := <-loadDone
			if !loadRes.answered || loadRes.refusal != nil {
				t.Fatalf("Act(load) = (%+v, %v), want accepted", loadRes.refusal, loadRes.answered)
			}

			waitFor(t, "deferred upgrade stages and swaps cleanly once load reservation releases", func() bool {
				row := modelState(record.last(), modelID)
				lib.mu.Lock()
				clean := len(lib.pendingEngineUpgrades) == 0 &&
					len(lib.deferredUpgradeWaiters) == 0 &&
					len(lib.engineUpgrades) == 0 &&
					len(lib.jobs) == 0 &&
					lib.activePreLaunch == 0
				lib.mu.Unlock()
				return clean && !lib.HasPendingUnload() && row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
			})
			if stages := countStageOnlyCalls(fake, modelID); stages < 1 {
				t.Fatalf("--stage-only calls = %d, want >= 1; calls=%v", stages, fake.calls())
			}
			if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps < 1 {
				t.Fatalf("swap calls = %d, want >= 1; calls=%v", swaps, fake.calls())
			}
		})
	}
}

func TestLoadWithUnloadFirstRejectsPeerWithActiveLoadReservation(t *testing.T) {
	for _, force := range []bool{false, true} {
		name := "Force_false"
		if force {
			name = "Force_true"
		}
		t.Run(name, func(t *testing.T) {
			const (
				modelA = "mA-peer-load-res"
				piA    = "local/mA-peer-load-res"
				modelB = "mB-unload-first-peer"
				piB    = "local/mB-unload-first-peer"
			)
			fake := newFakeTool(t)

			rowAIdle := model(modelA, "idle")
			rowAIdle["pi_model"] = piA
			rowAIdle["engine"] = "polystrata"
			rowBIdle := model(modelB, "idle")
			rowBIdle["pi_model"] = piB
			rowBIdle["engine"] = "polystrata"
			fake.write("status.json", status(rowAIdle, rowBIdle))

			rowALoaded := model(modelA, "loaded")
			rowALoaded["pi_model"] = piA
			rowALoaded["engine"] = "polystrata"
			afterAStatus, _ := json.Marshal(status(rowALoaded, rowBIdle))

			holdA := filepath.Join(fake.state, "peer-a-load-hold")
			if err := os.WriteFile(holdA, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			releaseA := func() { _ = os.Remove(holdA) }
			t.Cleanup(releaseA)

			fake.script("load", fakeScript{
				Lines: []fakeLine{
					{Line: progressLine(modelA, "load", 0, 2)},
					{Line: resultLine(modelA), WaitFile: "peer-a-load-hold"},
				},
				StatusAfter: afterAStatus,
			})
			fake.script("unload", fakeScript{
				Lines: []fakeLine{{Line: resultLine(modelA)}},
			})

			lib := New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval: time.Hour,
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}

			refA, ansA := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelA}, soon())
			if !ansA || refA != nil {
				releaseA()
				t.Fatalf("Act(load A) = (%+v, %v), want accepted", refA, ansA)
			}
			waitFor(t, "model A holds load reservation", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return lib.loadReservationHeldLocked(modelA)
			})

			refB, ansB := lib.Act(t.Context(), Action{
				Name:        ActionLoad,
				Model:       modelB,
				UnloadFirst: []string{modelA},
				Force:       force,
			}, soon())
			if !ansB || refB == nil || refB.Code != CodeModelBusy {
				releaseA()
				t.Fatalf("Act(load B, UnloadFirst=[A], Force=%v) = (%+v, %v), want CodeModelBusy refusal", force, refB, ansB)
			}

			lib.mu.Lock()
			aReserved := lib.loadReservationHeldLocked(modelA)
			aUnloading := lib.isUnloadingLocked(modelA)
			lib.mu.Unlock()
			if !aReserved || aUnloading {
				releaseA()
				t.Fatalf("after rejected UnloadFirst: A loadReserved=%v unloading=%v, want true/false", aReserved, aUnloading)
			}
			if got := len(callsWithPrefix(fake, "unload ")); got != 0 {
				releaseA()
				t.Fatalf("unloadCalls = %d, want 0; calls=%v", got, fake.calls())
			}
			for _, call := range callsWithPrefix(fake, "load ") {
				if strings.Contains(call, modelB) {
					releaseA()
					t.Fatalf("unexpected load call spawned for B while peer A held loadReservation: %q", call)
				}
			}

			releaseA()
			waitFor(t, "model A load settles cleanly as loaded", func() bool {
				snap := lib.Snapshot()
				row := modelState(*snap, modelA)
				lib.mu.Lock()
				done := !lib.loadReservationHeldLocked(modelA) && len(lib.jobs) == 0 && len(lib.loadReservations) == 0
				lib.mu.Unlock()
				return done && row != nil && row.State == "loaded"
			})
			if got := len(callsWithPrefix(fake, "unload ")); got != 0 {
				t.Fatalf("final unloadCalls = %d, want 0", got)
			}
		})
	}
}

func TestReloadActiveProbeCancelPanicRollsBackCleanly(t *testing.T) {
	const (
		modelID = "m1-reload-probe-cancel-panic"
		piModel = "local/m1-reload-probe-cancel-panic"
	)
	fake := newFakeTool(t)
	loadedRow := model(modelID, "loaded")
	loadedRow["pi_model"] = piModel
	loadedRow["engine"] = "polystrata"
	fake.write("status.json", status(loadedRow))

	lib := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	lib.Refresh(t.Context())
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	var reenteredSnapshot atomic.Bool
	lib.mu.Lock()
	lib.probes[modelID] = &activeProbe{
		cancel: func() {
			if lib.Snapshot() != nil {
				reenteredSnapshot.Store(true)
			}
			panic("injected activeProbe cancel panic")
		},
	}
	lib.mu.Unlock()

	start := time.Now()
	err := lib.ReloadAndWaitLoaded(t.Context(), modelID, 4*time.Second)
	elapsed := time.Since(start)

	var loadErr *LocalModelLoadError
	if !errors.As(err, &loadErr) || loadErr.Code != CodeLoadFailed {
		t.Fatalf("ReloadAndWaitLoaded on activeProbe cancel panic = %v, want LocalModelLoadError(%s)", err, CodeLoadFailed)
	}
	if elapsed > time.Second {
		t.Fatalf("ReloadAndWaitLoaded took %v on activeProbe cancel panic, want < 1s", elapsed)
	}
	if !reenteredSnapshot.Load() {
		t.Fatal("activeProbe cancel callback did not observe unlocked Library via Snapshot()")
	}

	waitFor(t, "activeProbe cancel panic rolls back pending barrier and activeJobs", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return !lib.hasPendingLifecycleTransitionLocked() &&
			len(lib.probes) == 0 &&
			len(lib.loadReservations) == 0 &&
			lib.activePreLaunch == 0 &&
			len(lib.jobs) == 0
	})
	if lib.HasPendingUnload() {
		t.Fatal("HasPendingUnload() = true after activeProbe cancel panic, want false")
	}
	if got := lib.ActiveJobCount(); got != 0 {
		t.Fatalf("ActiveJobCount() = %d after activeProbe cancel panic, want 0", got)
	}
	if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
		t.Fatalf("loadCalls = %d (%v), want 0", len(calls), calls)
	}
	_, rel, ok := lib.AcquireUseChecked(piModel)
	if !ok {
		t.Fatal("AcquireUseChecked failed after activeProbe cancel panic rollback")
	}
	rel()
}

func TestPrefixWarmupInvalidationPanicUnlinksAbortedInFlightDoneChannels(t *testing.T) {
	const (
		model1    = "m1-pw-inval-panic"
		model2    = "m2-pw-inval-panic"
		model3    = "m3-pw-inval-panic"
		staleID   = "m-stale-pw-inval-panic"
		stalePiID = "local/m-stale-pw-inval-panic"
	)

	var (
		launches      atomic.Int32
		invalPanics   atomic.Int32
		countClosedCh = func(lib *Library) (totalEntries, closedEntries int) {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			for _, list := range lib.prefixWarmupInFlight {
				for _, ch := range list {
					totalEntries++
					select {
					case <-ch:
						closedEntries++
					default:
					}
				}
			}
			return totalEntries, closedEntries
		}
	)

	lib := New(Options{
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: time.Hour,
		WarmupPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
			launches.Add(1)
			return true, nil
		},
		OnPrefixWarmupInvalidated: func(string) {
			invalPanics.Add(1)
			panic("injected prefix warmup invalidation panic")
		},
	})
	t.Cleanup(lib.Close)

	makeLoaded := func(id string) wire.LocalModel {
		return wire.LocalModel{
			ID:            id,
			PiModel:       "local/" + id,
			State:         "loaded",
			Engine:        "polystrata",
			ContextTokens: 16384,
			Endpoint:      &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18080/v1"},
		}
	}
	snap := &wire.LocalModelsSnapshot{
		Available:   true,
		ToolVersion: "0.2.20",
		Models: []wire.LocalModel{
			makeLoaded(model1),
			makeLoaded(model2),
			makeLoaded(model3),
			{
				ID:      staleID,
				PiModel: stalePiID,
				State:   "idle",
				Engine:  "polystrata",
			},
		},
	}

	lib.mu.Lock()
	lib.current = snap
	lib.runtimeByModel = make(map[string]runtimeObservation, 3)
	for _, m := range snap.Models {
		if m.State == "loaded" && m.Endpoint != nil {
			lib.runtimeByModel[m.ID] = runtimeObservation{
				modelID:    m.ID,
				instanceID: testLoadID,
				piModel:    m.PiModel,
				baseURL:    m.Endpoint.BaseURL,
				warmup:     &PrefixWarmupPlan{Steps: []PrefixWarmupStep{{}}},
			}
		}
	}
	stopGen := lib.stopGen
	lib.mu.Unlock()

	for attempt := range 3 {
		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			lib.reconcilePrefixWarmups(snap, stopGen)
		}()
		if !panicked {
			t.Fatalf("attempt %d: expected OnPrefixWarmupInvalidated panic to abort reconcilePrefixWarmups", attempt)
		}
		totalInFlight, closedInFlight := countClosedCh(lib)
		lib.mu.Lock()
		activeLen := len(lib.prefixWarmups)
		mapLen := len(lib.prefixWarmupInFlight)
		lib.mu.Unlock()
		if got := launches.Load(); got != 0 {
			t.Fatalf("attempt %d: launches = %d, want 0", attempt, got)
		}
		if closedInFlight != 0 || totalInFlight != 0 || mapLen != 0 || activeLen != 0 {
			t.Fatalf("attempt %d: prefixWarmups=%d prefixWarmupInFlightKeys=%d totalInFlight=%d closedInFlight=%d, want all 0",
				attempt, activeLen, mapLen, totalInFlight, closedInFlight)
		}
	}
	if got := invalPanics.Load(); got != 3 {
		t.Fatalf("invalidation panics = %d, want 3", got)
	}
}

func TestDeferredEngineUpgradePreservedThroughConcurrencyProbeCompletion(t *testing.T) {
	wireCapacityProbe := func(t *testing.T, fake *fakeTool, modelID string, doneStatus []byte) (entered <-chan struct{}, release func()) {
		t.Helper()
		probeEntered := make(chan struct{}, 1)
		probeGate := make(chan struct{})
		var releaseOnce sync.Once
		release = func() { releaseOnce.Do(func() { close(probeGate) }) }
		t.Cleanup(release)

		fake.serveRuntime(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/runtimes/"+modelID+"/capacity" {
				http.NotFound(w, r)
				return
			}
			select {
			case probeEntered <- struct{}{}:
			default:
			}
			select {
			case <-probeGate:
			case <-r.Context().Done():
				return
			}
			fake.write("status.json", json.RawMessage(doneStatus))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model_id":    modelID,
				"instance_id": testLoadID,
				"probe_usage": [][2]int{{12, 3}},
			})
		})
		return probeEntered, release
	}

	t.Run("after_load_reservation_releases_into_active_concurrency_probe", func(t *testing.T) {
		const (
			modelID = "m1-probe-after-load-res-upgrade"
			piModel = "local/m1-probe-after-load-res-upgrade"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		initialRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		initialRow["pi_model"] = piModel
		initialRow["engine"] = "llama.cpp"
		initialRow["concurrency"] = 1
		fake.write("status.json", status(initialRow))

		probedRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		probedRow["pi_model"] = piModel
		probedRow["engine"] = "llama.cpp"
		probedRow["concurrency"] = 2
		probedRow["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18851/v1",
			"gateway_model": piModel,
		}
		probedDoneRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		probedDoneRow["pi_model"] = piModel
		probedDoneRow["engine"] = "llama.cpp"
		probedDoneRow["concurrency"] = 2
		probedDoneRow["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18851/v1",
			"gateway_model": piModel,
		}
		servingFixture(probedDoneRow)
		probedDoneStatus, _ := json.Marshal(status(probedDoneRow))
		servingFixture(probedRow)["probe_key"] = strings.Repeat("d", 64)
		probedStatus, _ := json.Marshal(status(probedRow))
		probeEntered, releaseProbe := wireCapacityProbe(t, fake, modelID, probedDoneStatus)

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "llama.cpp"
		afterRow["concurrency"] = 2
		afterRow["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18851/v1",
			"gateway_model": piModel,
		}
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		loadGate := filepath.Join(fake.state, "probe-load-finish-gate")
		if err := os.WriteFile(loadGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseLoad := func() { _ = os.Remove(loadGate) }
		t.Cleanup(releaseLoad)

		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "load", 0, 2)},
				{Line: resultLine(modelID), WaitFile: "probe-load-finish-gate"},
			},
			StatusAfter: probedStatus,
		})
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"llama-b5200","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"llama-b5200","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		type actRes struct {
			refusal  *wire.LocalModelActionRefusal
			answered bool
		}
		loadDone := make(chan actRes, 1)
		go func() {
			ref, ans := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelID, Force: true}, time.Now().Add(5*time.Second))
			loadDone <- actRes{refusal: ref, answered: ans}
		}()
		waitFor(t, "load acquires reservation", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.loadReservationHeldLocked(modelID)
		})

		releaseLease()
		releaseLoad()

		loadRes := <-loadDone
		if !loadRes.answered || loadRes.refusal != nil {
			t.Fatalf("Act(load) = (%+v, %v), want accepted", loadRes.refusal, loadRes.answered)
		}
		select {
		case <-probeEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for concurrency probe to start")
		}
		waitFor(t, "load reservation released while concurrency probe remains active", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			_, probing := lib.probes[modelID]
			return !lib.loadReservationHeldLocked(modelID) && probing
		})

		// Even an extra Refresh while probing must preserve pending upgrade and waiter.
		lib.Refresh(t.Context())

		lib.mu.Lock()
		_, stillPending := lib.pendingEngineUpgrades[modelID]
		_, stillProbing := lib.probes[modelID]
		waiters := len(lib.deferredUpgradeWaiters)
		lib.mu.Unlock()
		if !stillPending || !stillProbing || waiters != 1 {
			t.Fatalf("during active concurrency probe: pending=%v probing=%v waiters=%d, want true/true/1", stillPending, stillProbing, waiters)
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
			t.Fatalf("stage calls while probing = %d, want 0", stages)
		}
		if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps != 0 {
			t.Fatalf("swap calls while probing = %d, want 0", swaps)
		}

		releaseProbe()

		waitFor(t, "deferred upgrade stages and swaps once concurrency probe completes", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.probes) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean && !lib.HasPendingUnload() && row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		if stages := countStageOnlyCalls(fake, modelID); stages < 1 {
			t.Fatalf("--stage-only calls = %d, want >= 1; calls=%v", stages, fake.calls())
		}
		if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps < 1 {
			t.Fatalf("swap calls = %d, want >= 1; calls=%v", swaps, fake.calls())
		}
	})

	t.Run("lease_released_directly_while_concurrency_probe_active", func(t *testing.T) {
		const (
			modelID = "m1-probe-direct-lease-upgrade"
			piModel = "local/m1-probe-direct-lease-upgrade"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		initialRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		initialRow["pi_model"] = piModel
		initialRow["engine"] = "llama.cpp"
		initialRow["concurrency"] = 1
		fake.write("status.json", status(initialRow))

		probedRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		probedRow["pi_model"] = piModel
		probedRow["engine"] = "llama.cpp"
		probedRow["concurrency"] = 2
		probedRow["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18852/v1",
			"gateway_model": piModel,
		}
		probedDoneRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		probedDoneRow["pi_model"] = piModel
		probedDoneRow["engine"] = "llama.cpp"
		probedDoneRow["concurrency"] = 2
		probedDoneRow["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18852/v1",
			"gateway_model": piModel,
		}
		servingFixture(probedDoneRow)
		probedDoneStatus, _ := json.Marshal(status(probedDoneRow))
		servingFixture(probedRow)["probe_key"] = strings.Repeat("d", 64)
		probeEntered, releaseProbe := wireCapacityProbe(t, fake, modelID, probedDoneStatus)

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "llama.cpp"
		afterRow["concurrency"] = 2
		afterRow["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18852/v1",
			"gateway_model": piModel,
		}
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"llama-b5200","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"llama-b5200","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		fake.write("status.json", status(probedRow))
		lib.Refresh(t.Context())
		select {
		case <-probeEntered:
		case <-time.After(5 * time.Second):
			releaseLease()
			t.Fatal("timed out waiting for concurrency probe to start")
		}

		releaseLease()
		lib.Refresh(t.Context())

		lib.mu.Lock()
		_, stillPending := lib.pendingEngineUpgrades[modelID]
		_, stillProbing := lib.probes[modelID]
		waiters := len(lib.deferredUpgradeWaiters)
		lib.mu.Unlock()
		if !stillPending || !stillProbing || waiters != 1 {
			t.Fatalf("after lease release during probe: pending=%v probing=%v waiters=%d, want true/true/1", stillPending, stillProbing, waiters)
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
			t.Fatalf("stage calls while probing = %d, want 0", stages)
		}
		if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps != 0 {
			t.Fatalf("swap calls while probing = %d, want 0", swaps)
		}

		releaseProbe()

		waitFor(t, "deferred upgrade stages and swaps once concurrency probe completes", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.probes) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean && !lib.HasPendingUnload() && row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		if stages := countStageOnlyCalls(fake, modelID); stages < 1 {
			t.Fatalf("--stage-only calls = %d, want >= 1; calls=%v", stages, fake.calls())
		}
		if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps < 1 {
			t.Fatalf("swap calls = %d, want >= 1; calls=%v", swaps, fake.calls())
		}
	})
}

func TestBusyUnloadAndRemovePreservePendingDeferredEngineUpgrade(t *testing.T) {
	for _, tc := range []struct {
		name   string
		action Action
	}{
		{
			name:   "unload_rejected_model_busy",
			action: Action{Name: ActionUnload},
		},
		{
			name:   "remove_respect_leases_rejected_model_busy",
			action: Action{Name: ActionRemove, RespectLeases: true},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const (
				modelID = "m1-busy-teardown-preserves-upgrade"
				piModel = "local/m1-busy-teardown-preserves-upgrade"
			)
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)

			beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
			beforeRow["pi_model"] = piModel
			beforeRow["engine"] = "polystrata"
			beforeRow["concurrency"] = 1
			fake.write("status.json", status(beforeRow))

			afterRow := model(modelID, "loaded")
			afterRow["pi_model"] = piModel
			afterRow["engine"] = "polystrata"
			afterRow["concurrency"] = 1
			afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
			afterStatus, _ := json.Marshal(status(afterRow))

			fake.script("upgrade-stage", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
				},
			})
			fake.script("upgrade", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
				},
				StatusAfter: afterStatus,
			})

			record := &recorder{}
			lib := New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
				Publish:          record.publish,
				RuntimeChanged:   record.runtimeChanged,
				ProgressInterval: 10 * time.Millisecond,
			})
			t.Cleanup(lib.Close)

			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}

			_, releaseLease, ok := lib.AcquireUseChecked(piModel)
			if !ok {
				t.Fatal("AcquireUseChecked failed")
			}

			refusal, answered := lib.Act(t.Context(), Action{
				Name:           ActionUpgradeEngine,
				Model:          modelID,
				DeferUntilIdle: true,
			}, soon())
			if !answered || refusal != nil {
				releaseLease()
				t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
			}

			busyAction := tc.action
			busyAction.Model = modelID
			busyRefusal, busyAnswered := lib.Act(t.Context(), busyAction, soon())
			if !busyAnswered || busyRefusal == nil || busyRefusal.Code != CodeModelBusy {
				releaseLease()
				t.Fatalf("Act(%s) while leased = (%+v, %v), want CodeModelBusy", busyAction.Name, busyRefusal, busyAnswered)
			}

			lib.mu.Lock()
			_, stillPending := lib.pendingEngineUpgrades[modelID]
			lib.mu.Unlock()
			if !stillPending {
				releaseLease()
				t.Fatalf("pendingEngineUpgrades[%q] was prematurely deleted by rejected %s", modelID, busyAction.Name)
			}
			if got := len(callsWithPrefix(fake, busyAction.Name+" ")); got != 0 {
				releaseLease()
				t.Fatalf("unexpected %s tool calls = %d, want 0", busyAction.Name, got)
			}

			releaseLease()

			waitFor(t, "preserved deferred upgrade stages and swaps after rejected busy action", func() bool {
				row := modelState(record.last(), modelID)
				lib.mu.Lock()
				clean := len(lib.pendingEngineUpgrades) == 0 &&
					len(lib.engineUpgrades) == 0 &&
					len(lib.jobs) == 0 &&
					lib.activePreLaunch == 0
				lib.mu.Unlock()
				return clean && !lib.HasPendingUnload() && row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
			})
			if stages := countStageOnlyCalls(fake, modelID); stages < 1 {
				t.Fatalf("--stage-only calls = %d, want >= 1; calls=%v", stages, fake.calls())
			}
			if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps < 1 {
				t.Fatalf("swap calls = %d, want >= 1; calls=%v", swaps, fake.calls())
			}
		})
	}
}

func TestStagedDeferredUpgradePublishPanicContainedAndCompletesSwap(t *testing.T) {
	const (
		modelID = "m1-staged-publish-panic"
		piModel = "local/m1-staged-publish-panic"
	)
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)

	beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
	beforeRow["pi_model"] = piModel
	beforeRow["engine"] = "polystrata"
	beforeRow["concurrency"] = 1
	fake.write("status.json", status(beforeRow))

	afterRow := model(modelID, "loaded")
	afterRow["pi_model"] = piModel
	afterRow["engine"] = "polystrata"
	afterRow["concurrency"] = 1
	afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
	afterStatus, _ := json.Marshal(status(afterRow))

	stageGate := filepath.Join(fake.state, "staged-pub-panic-stage-gate")
	if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	releaseStage := func() { _ = os.Remove(stageGate) }
	t.Cleanup(releaseStage)

	fake.script("upgrade-stage", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`), WaitFile: "staged-pub-panic-stage-gate"},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
		},
	})
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
		},
		StatusAfter: afterStatus,
	})

	var (
		armPanic      atomic.Bool
		publishPanics atomic.Int32
	)
	record := &recorder{}
	lib := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: 10 * time.Millisecond,
		Publish: func(snap wire.LocalModelsSnapshot) {
			record.publish(snap)
			if armPanic.Load() {
				if row := modelState(snap, modelID); row != nil && row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == engineUpgradeStateRestarting {
					publishPanics.Add(1)
					panic("injected staged deferred upgrade restarting Publish panic")
				}
			}
		},
		RuntimeChanged: record.runtimeChanged,
	})
	t.Cleanup(lib.Close)

	lib.Refresh(t.Context())
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	refusal, answered := lib.Act(t.Context(), Action{
		Name:  ActionUpgradeEngine,
		Model: modelID,
	}, soon())
	if !answered || refusal != nil {
		releaseStage()
		t.Fatalf("Act(upgrade) = (%+v, %v), want accepted", refusal, answered)
	}
	waitFor(t, "stage-only started", func() bool {
		return countStageOnlyCalls(fake, modelID) == 1
	})

	// Acquire an active lease while staging so completeEngineUpgradeStage defers with staged=true.
	_, releaseLease, ok := lib.AcquireUseChecked(piModel)
	if !ok {
		releaseStage()
		t.Fatal("AcquireUseChecked failed while staging")
	}
	releaseStage()

	waitFor(t, "staged upgrade deferred to waiting_for_idle", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		pending, exists := lib.pendingEngineUpgrades[modelID]
		return exists && pending.staged && len(lib.engineUpgrades) == 0
	})

	armPanic.Store(true)
	panicked := false
	func() {
		defer func() {
			if recover() != nil {
				panicked = true
			}
		}()
		releaseLease()
	}()
	if panicked {
		t.Fatal("releaseLease() panicked; expected publishSafely to contain staged restarting Publish panic")
	}
	if got := publishPanics.Load(); got < 1 {
		t.Fatalf("restarting Publish panics = %d, want >= 1", got)
	}

	waitFor(t, "staged deferred upgrade completes swap cleanly despite Publish panic", func() bool {
		snap := lib.Snapshot()
		row := modelState(*snap, modelID)
		lib.mu.Lock()
		clean := len(lib.pendingEngineUpgrades) == 0 &&
			len(lib.engineUpgrades) == 0 &&
			len(lib.jobs) == 0 &&
			len(lib.activeUpgradeModels) == 0 &&
			lib.activePreLaunch == 0
		lib.mu.Unlock()
		return clean &&
			!lib.HasPendingUnload() &&
			lib.ActiveJobCount() == 0 &&
			row != nil &&
			row.State == "loaded" &&
			row.EngineUpdate != nil &&
			!row.EngineUpdate.Available &&
			row.EngineUpdate.UpgradeState == ""
	})
	if stages := countStageOnlyCalls(fake, modelID); stages != 1 {
		t.Fatalf("--stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
	}
	if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps != 1 {
		t.Fatalf("swap calls = %d, want 1; calls=%v", swaps, fake.calls())
	}
	_, rel, granted := lib.AcquireUseChecked(piModel)
	if !granted {
		t.Fatal("AcquireUseChecked failed after staged swap completed")
	}
	rel()
}

func TestDeferredEngineUpgradeRechecksEligibilityBeforeLaunch(t *testing.T) {
	assertBlockedDiskInsufficient := func(t *testing.T, lib *Library, record *recorder, fake *fakeTool, modelID, piModel string, wantStages int) {
		t.Helper()
		waitFor(t, "deferred upgrade fails with DISK_INSUFFICIENT and clears occupancy", func() bool {
			snap := record.last()
			row := modelState(snap, modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean &&
				!lib.HasPendingUnload() &&
				lib.ActiveJobCount() == 0 &&
				row != nil &&
				row.State == "loaded" &&
				row.EngineUpdate != nil &&
				row.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				row.EngineUpdate.Deferred == nil &&
				row.EngineUpdate.Error != nil &&
				row.EngineUpdate.Error.Code == "DISK_INSUFFICIENT"
		})
		if stages := countStageOnlyCalls(fake, modelID); stages != wantStages {
			t.Fatalf("--stage-only calls = %d, want %d; calls=%v", stages, wantStages, fake.calls())
		}
		if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelID); swaps != 0 {
			t.Fatalf("swap calls when blocked=insufficient_disk = %d, want 0; calls=%v", swaps, fake.calls())
		}
		curSnap := lib.Snapshot()
		curRow := modelState(*curSnap, modelID)
		if curRow == nil || curRow.EngineUpdate == nil || curRow.EngineUpdate.UpgradeState != engineUpgradeStateFailed ||
			curRow.EngineUpdate.Error == nil || curRow.EngineUpdate.Error.Code != "DISK_INSUFFICIENT" {
			t.Fatalf("current snapshot EngineUpdate = %+v, want failed/DISK_INSUFFICIENT", curRow)
		}
		_, rel, granted := lib.AcquireUseChecked(piModel)
		if !granted {
			t.Fatal("AcquireUseChecked failed after blocked deferred upgrade rejection")
		}
		rel()
	}

	t.Run("unstaged_deferred_upgrade_rejected_on_insufficient_disk", func(t *testing.T) {
		const (
			modelID = "m1-unstaged-disk-blocked"
			piModel = "local/m1-unstaged-disk-blocked"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		blockedRow := modelWithEngineUpdate(modelID, "loaded", false, "insufficient_disk")
		blockedRow["pi_model"] = piModel
		blockedRow["engine"] = "polystrata"
		blockedRow["concurrency"] = 1

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		// Disk space becomes insufficient before the lease releases.
		fake.write("status.json", status(blockedRow))
		lib.Refresh(t.Context())

		releaseLease()
		assertBlockedDiskInsufficient(t, lib, record, fake, modelID, piModel, 0)
	})

	t.Run("staged_deferred_upgrade_rejected_on_insufficient_disk", func(t *testing.T) {
		const (
			modelID = "m1-staged-disk-blocked"
			piModel = "local/m1-staged-disk-blocked"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		blockedRow := modelWithEngineUpdate(modelID, "loaded", false, "insufficient_disk")
		blockedRow["pi_model"] = piModel
		blockedRow["engine"] = "polystrata"
		blockedRow["concurrency"] = 1

		stageGate := filepath.Join(fake.state, "staged-disk-blocked-gate")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseStage := func() { _ = os.Remove(stageGate) }
		t.Cleanup(releaseStage)

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`), WaitFile: "staged-disk-blocked-gate"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal != nil {
			releaseStage()
			t.Fatalf("Act(upgrade) = (%+v, %v), want accepted", refusal, answered)
		}
		waitFor(t, "stage-only started", func() bool {
			return countStageOnlyCalls(fake, modelID) == 1
		})

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			releaseStage()
			t.Fatal("AcquireUseChecked failed while staging")
		}
		releaseStage()

		waitFor(t, "staged upgrade deferred to waiting_for_idle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			pending, exists := lib.pendingEngineUpgrades[modelID]
			return exists && pending.staged && len(lib.engineUpgrades) == 0
		})

		// Disk space becomes insufficient after staging but before swap launch.
		fake.write("status.json", status(blockedRow))
		lib.Refresh(t.Context())

		releaseLease()
		assertBlockedDiskInsufficient(t, lib, record, fake, modelID, piModel, 1)
	})

	t.Run("waiter_deferred_upgrade_rejected_on_insufficient_disk", func(t *testing.T) {
		const (
			modelID = "m1-waiter-disk-blocked"
			piModel = "local/m1-waiter-disk-blocked"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		blockedRow := modelWithEngineUpdate(modelID, "loaded", false, "insufficient_disk")
		blockedRow["pi_model"] = piModel
		blockedRow["engine"] = "polystrata"
		blockedRow["concurrency"] = 1
		blockedStatus, _ := json.Marshal(status(blockedRow))

		loadGate := filepath.Join(fake.state, "waiter-disk-blocked-load-gate")
		if err := os.WriteFile(loadGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseLoad := func() { _ = os.Remove(loadGate) }
		t.Cleanup(releaseLoad)

		fake.script("load", fakeScript{
			Lines: []fakeLine{
				{Line: progressLine(modelID, "load", 0, 2)},
				{Line: resultLine(modelID), WaitFile: "waiter-disk-blocked-load-gate"},
			},
			StatusAfter: blockedStatus,
		})

		record := &recorder{}
		lib := New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		type actRes struct {
			refusal  *wire.LocalModelActionRefusal
			answered bool
		}
		loadDone := make(chan actRes, 1)
		go func() {
			ref, ans := lib.Act(t.Context(), Action{Name: ActionLoad, Model: modelID, Force: true}, time.Now().Add(5*time.Second))
			loadDone <- actRes{refusal: ref, answered: ans}
		}()
		waitFor(t, "load acquires reservation", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.loadReservationHeldLocked(modelID)
		})

		releaseLease()
		waitFor(t, "deferred upgrade waiter registered", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.deferredUpgradeWaiters) == 1
		})

		releaseLoad()
		loadRes := <-loadDone
		if !loadRes.answered || loadRes.refusal != nil {
			t.Fatalf("Act(load) = (%+v, %v), want accepted", loadRes.refusal, loadRes.answered)
		}

		assertBlockedDiskInsufficient(t, lib, record, fake, modelID, piModel, 0)
	})
}

func TestDeferredEngineUpgradeLateEligibilityBlockedDuringTeardown(t *testing.T) {
	countSwapCalls := func(fake *fakeTool, modelID string) int {
		count := 0
		for _, call := range fake.calls() {
			if strings.HasPrefix(call, "upgrade ") &&
				strings.Contains(call, "--model "+modelID) &&
				!strings.Contains(call, "--stage-only") {
				count++
			}
		}
		return count
	}

	assertLibraryClean := func(t *testing.T, lib *Library) {
		t.Helper()
		lib.mu.Lock()
		pendingCount := len(lib.pendingEngineUpgrades)
		waiterCount := len(lib.deferredUpgradeWaiters)
		overlayCount := len(lib.engineUpgrades)
		jobCount := len(lib.jobs)
		modelSlotCount := len(lib.activeUpgradeModels)
		launchSlots := lib.activeUpgradeLaunches
		preLaunch := lib.activePreLaunch
		lib.mu.Unlock()
		if pendingCount != 0 || waiterCount != 0 || overlayCount != 0 || jobCount != 0 ||
			modelSlotCount != 0 || launchSlots != 0 || preLaunch != 0 ||
			lib.HasPendingUnload() || lib.ActiveJobCount() != 0 {
			t.Fatalf("library occupancy not clean: pending=%d waiters=%d overlays=%d jobs=%d modelSlots=%d launchSlots=%d preLaunch=%d pendingUnload=%v activeJobs=%d",
				pendingCount, waiterCount, overlayCount, jobCount, modelSlotCount, launchSlots, preLaunch, lib.HasPendingUnload(), lib.ActiveJobCount())
		}
	}

	assertFailedDiskInsufficient := func(t *testing.T, lib *Library, record *recorder, modelID, piModel string) {
		t.Helper()
		lastRow := modelState(record.last(), modelID)
		if lastRow == nil || lastRow.State != "loaded" || lastRow.EngineUpdate == nil ||
			lastRow.EngineUpdate.UpgradeState != engineUpgradeStateFailed ||
			lastRow.EngineUpdate.Deferred != nil ||
			lastRow.EngineUpdate.Error == nil || lastRow.EngineUpdate.Error.Code != "DISK_INSUFFICIENT" {
			t.Fatalf("published snapshot row for %s = %+v, want loaded + failed/DISK_INSUFFICIENT", modelID, lastRow)
		}
		curSnap := lib.Snapshot()
		curRow := modelState(*curSnap, modelID)
		if curRow == nil || curRow.State != "loaded" || curRow.EngineUpdate == nil ||
			curRow.EngineUpdate.UpgradeState != engineUpgradeStateFailed ||
			curRow.EngineUpdate.Deferred != nil ||
			curRow.EngineUpdate.Error == nil || curRow.EngineUpdate.Error.Code != "DISK_INSUFFICIENT" {
			t.Fatalf("current snapshot row for %s = %+v, want loaded + failed/DISK_INSUFFICIENT", modelID, curRow)
		}
		_, rel, granted := lib.AcquireUseChecked(piModel)
		if !granted {
			t.Fatalf("AcquireUseChecked(%q) failed after blocked deferred upgrade abort", piModel)
		}
		rel()
	}

	t.Run("staged_then_deferred_blocked_during_before_model_teardown", func(t *testing.T) {
		const (
			modelID = "m1-r6-staged-teardown-blocked"
			piModel = "local/m1-r6-staged-teardown-blocked"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		blockedRow := modelWithEngineUpdate(modelID, "loaded", false, "insufficient_disk")
		blockedRow["pi_model"] = piModel
		blockedRow["engine"] = "polystrata"
		blockedRow["concurrency"] = 1

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		stageGate := filepath.Join(fake.state, "r6-staged-teardown-gate")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseStage := func() { _ = os.Remove(stageGate) }
		t.Cleanup(releaseStage)

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`), WaitFile: "r6-staged-teardown-gate"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		var (
			armTeardown       atomic.Bool
			teardownTriggered atomic.Bool
			teardownSawFence  atomic.Bool
			lib               *Library
		)
		waiterDone := make(chan error, 1)
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				if !armTeardown.Load() || !teardownTriggered.CompareAndSwap(false, true) {
					return
				}
				teardownSawFence.Store(lib.HasPendingUnload())
				go func() {
					waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
					defer cancel()
					waiterDone <- lib.WaitPendingUnloads(waitCtx)
				}()
				if err := writeFakeJSONErr(fake, "status.json", status(blockedRow)); err != nil {
					recordHookErr(hookErrCh, fmt.Errorf("write status.json in BeforeModelTeardown: %w", err))
					return
				}
				lib.Refresh(t.Context())
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal != nil {
			releaseStage()
			t.Fatalf("Act(upgrade) = (%+v, %v), want accepted", refusal, answered)
		}
		waitFor(t, "stage-only started", func() bool {
			return countStageOnlyCalls(fake, modelID) == 1
		})

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			releaseStage()
			t.Fatal("AcquireUseChecked failed while staging")
		}
		releaseStage()

		waitFor(t, "staged upgrade deferred to waiting_for_idle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			pending, exists := lib.pendingEngineUpgrades[modelID]
			return exists && pending.staged && len(lib.engineUpgrades) == 0
		})

		armTeardown.Store(true)
		releaseLease()

		assertNoHookErr(t, hookErrCh)
		if !teardownTriggered.Load() {
			t.Fatal("expected BeforeModelTeardown to fire during staged deferred upgrade handoff")
		}
		if !teardownSawFence.Load() {
			t.Fatal("expected HasPendingUnload() == true during BeforeModelTeardown")
		}
		select {
		case err := <-waiterDone:
			if err != nil {
				t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("WaitPendingUnloads remained blocked after late eligibility abort")
		}

		waitFor(t, "staged deferred upgrade aborts with DISK_INSUFFICIENT before swap", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				lib.activeUpgradeLaunches == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean &&
				!lib.HasPendingUnload() &&
				lib.ActiveJobCount() == 0 &&
				row != nil &&
				row.EngineUpdate != nil &&
				row.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				row.EngineUpdate.Error != nil &&
				row.EngineUpdate.Error.Code == "DISK_INSUFFICIENT"
		})

		if stages := countStageOnlyCalls(fake, modelID); stages != 1 {
			t.Fatalf("--stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("swap calls when Refresh committed blocked=insufficient_disk during BeforeModelTeardown = %d, want 0; calls=%v", swaps, fake.calls())
		}
		assertLibraryClean(t, lib)
		assertFailedDiskInsufficient(t, lib, record, modelID, piModel)
	})

	t.Run("batch_unstaged_peer_blocked_during_before_model_teardown", func(t *testing.T) {
		const (
			stagedID   = "m1-r6-batch-staged"
			stagedPi   = "local/m1-r6-batch-staged"
			unstagedID = "m2-r6-batch-unstaged"
			unstagedPi = "local/m2-r6-batch-unstaged"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		stagedEligible := modelWithEngineUpdate(stagedID, "loaded", true, "")
		stagedEligible["pi_model"] = stagedPi
		stagedEligible["engine"] = "polystrata"
		stagedEligible["concurrency"] = 1

		unstagedEligible := modelWithEngineUpdate(unstagedID, "loaded", true, "")
		unstagedEligible["pi_model"] = unstagedPi
		unstagedEligible["engine"] = "polystrata"
		unstagedEligible["concurrency"] = 1

		fake.write("status.json", status(stagedEligible, unstagedEligible))

		unstagedBlocked := modelWithEngineUpdate(unstagedID, "loaded", false, "insufficient_disk")
		unstagedBlocked["pi_model"] = unstagedPi
		unstagedBlocked["engine"] = "polystrata"
		unstagedBlocked["concurrency"] = 1

		stagedDone := model(stagedID, "loaded")
		stagedDone["pi_model"] = stagedPi
		stagedDone["engine"] = "polystrata"
		stagedDone["concurrency"] = 1
		stagedDone["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterSwapStatus, _ := json.Marshal(status(stagedDone, unstagedBlocked))

		stageGate := filepath.Join(fake.state, "r6-batch-peer-stage-gate")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseStage := func() { _ = os.Remove(stageGate) }
		t.Cleanup(releaseStage)

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`), WaitFile: "r6-batch-peer-stage-gate"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + stagedID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + stagedID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + stagedID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterSwapStatus,
		})

		var (
			armTeardown       atomic.Bool
			teardownTriggered atomic.Bool
			lib               *Library
		)
		waiterDone := make(chan error, 1)
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				if !armTeardown.Load() || !teardownTriggered.CompareAndSwap(false, true) {
					return
				}
				go func() {
					waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
					defer cancel()
					waiterDone <- lib.WaitPendingUnloads(waitCtx)
				}()
				// Keep stagedID eligible while marking the unstaged deferred peer blocked.
				if err := writeFakeJSONErr(fake, "status.json", status(stagedEligible, unstagedBlocked)); err != nil {
					recordHookErr(hookErrCh, fmt.Errorf("write status.json in BeforeModelTeardown: %w", err))
					return
				}
				lib.Refresh(t.Context())
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: stagedID,
		}, soon())
		if !answered || refusal != nil {
			releaseStage()
			t.Fatalf("Act(upgrade %s) = (%+v, %v), want accepted", stagedID, refusal, answered)
		}
		waitFor(t, "staged model stage-only started", func() bool {
			return countStageOnlyCalls(fake, stagedID) == 1
		})

		// Acquire default lease across both loaded models so both become idle together.
		_, releaseBatchLease, ok := lib.AcquireUseChecked("")
		if !ok {
			releaseStage()
			t.Fatal("AcquireUseChecked(\"\") failed while staging")
		}
		releaseStage()

		waitFor(t, "staged model deferred to waiting_for_idle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			pending, exists := lib.pendingEngineUpgrades[stagedID]
			return exists && pending.staged && len(lib.engineUpgrades) == 0
		})

		refusal, answered = lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          unstagedID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseBatchLease()
			t.Fatalf("Act(deferred upgrade %s) = (%+v, %v), want accepted", unstagedID, refusal, answered)
		}

		armTeardown.Store(true)
		releaseBatchLease()

		assertNoHookErr(t, hookErrCh)
		if !teardownTriggered.Load() {
			t.Fatal("expected BeforeModelTeardown to fire during batch deferred upgrade handoff")
		}
		select {
		case err := <-waiterDone:
			if err != nil {
				t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("WaitPendingUnloads remained blocked after batch deferred handoff")
		}

		waitFor(t, "eligible staged peer completes swap and blocked unstaged peer fails without staging", func() bool {
			snap := record.last()
			rowStaged := modelState(snap, stagedID)
			rowUnstaged := modelState(snap, unstagedID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				lib.activeUpgradeLaunches == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean &&
				!lib.HasPendingUnload() &&
				lib.ActiveJobCount() == 0 &&
				rowStaged != nil && rowStaged.EngineUpdate != nil && !rowStaged.EngineUpdate.Available &&
				rowUnstaged != nil && rowUnstaged.EngineUpdate != nil &&
				rowUnstaged.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				rowUnstaged.EngineUpdate.Error != nil &&
				rowUnstaged.EngineUpdate.Error.Code == "DISK_INSUFFICIENT"
		})

		if stages := countStageOnlyCalls(fake, stagedID); stages != 1 {
			t.Fatalf("staged peer --stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, stagedID); swaps != 1 {
			t.Fatalf("staged peer swap calls = %d, want 1; calls=%v", swaps, fake.calls())
		}
		if stages := countStageOnlyCalls(fake, unstagedID); stages != 0 {
			t.Fatalf("blocked unstaged peer --stage-only calls = %d, want 0; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, unstagedID); swaps != 0 {
			t.Fatalf("blocked unstaged peer swap calls = %d, want 0; calls=%v", swaps, fake.calls())
		}
		assertLibraryClean(t, lib)
		assertFailedDiskInsufficient(t, lib, record, unstagedID, unstagedPi)
		_, relStaged, granted := lib.AcquireUseChecked(stagedPi)
		if !granted {
			t.Fatalf("AcquireUseChecked(%q) failed after batch handoff settled", stagedPi)
		}
		relStaged()
	})

	t.Run("batch_both_staged_and_unstaged_peers_blocked_during_before_model_teardown", func(t *testing.T) {
		const (
			stagedID   = "m1-r6-batch-both-staged"
			stagedPi   = "local/m1-r6-batch-both-staged"
			unstagedID = "m2-r6-batch-both-unstaged"
			unstagedPi = "local/m2-r6-batch-both-unstaged"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		stagedEligible := modelWithEngineUpdate(stagedID, "loaded", true, "")
		stagedEligible["pi_model"] = stagedPi
		stagedEligible["engine"] = "polystrata"
		stagedEligible["concurrency"] = 1

		unstagedEligible := modelWithEngineUpdate(unstagedID, "loaded", true, "")
		unstagedEligible["pi_model"] = unstagedPi
		unstagedEligible["engine"] = "polystrata"
		unstagedEligible["concurrency"] = 1

		fake.write("status.json", status(stagedEligible, unstagedEligible))

		stagedBlocked := modelWithEngineUpdate(stagedID, "loaded", false, "insufficient_disk")
		stagedBlocked["pi_model"] = stagedPi
		stagedBlocked["engine"] = "polystrata"
		stagedBlocked["concurrency"] = 1

		unstagedBlocked := modelWithEngineUpdate(unstagedID, "loaded", false, "insufficient_disk")
		unstagedBlocked["pi_model"] = unstagedPi
		unstagedBlocked["engine"] = "polystrata"
		unstagedBlocked["concurrency"] = 1

		stageGate := filepath.Join(fake.state, "r6-batch-both-stage-gate")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseStage := func() { _ = os.Remove(stageGate) }
		t.Cleanup(releaseStage)

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`), WaitFile: "r6-batch-both-stage-gate"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + stagedID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + stagedID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + stagedID + `"],"failed":[],"rolled_back":[]}`)},
			},
		})

		var (
			armTeardown       atomic.Bool
			teardownTriggered atomic.Bool
			lib               *Library
		)
		waiterDone := make(chan error, 1)
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				if !armTeardown.Load() || !teardownTriggered.CompareAndSwap(false, true) {
					return
				}
				go func() {
					waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
					defer cancel()
					waiterDone <- lib.WaitPendingUnloads(waitCtx)
				}()
				if err := writeFakeJSONErr(fake, "status.json", status(stagedBlocked, unstagedBlocked)); err != nil {
					recordHookErr(hookErrCh, fmt.Errorf("write status.json in BeforeModelTeardown: %w", err))
					return
				}
				lib.Refresh(t.Context())
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: stagedID,
		}, soon())
		if !answered || refusal != nil {
			releaseStage()
			t.Fatalf("Act(upgrade %s) = (%+v, %v), want accepted", stagedID, refusal, answered)
		}
		waitFor(t, "staged model stage-only started", func() bool {
			return countStageOnlyCalls(fake, stagedID) == 1
		})

		_, releaseBatchLease, ok := lib.AcquireUseChecked("")
		if !ok {
			releaseStage()
			t.Fatal("AcquireUseChecked(\"\") failed while staging")
		}
		releaseStage()

		waitFor(t, "staged model deferred to waiting_for_idle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			pending, exists := lib.pendingEngineUpgrades[stagedID]
			return exists && pending.staged && len(lib.engineUpgrades) == 0
		})

		refusal, answered = lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          unstagedID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseBatchLease()
			t.Fatalf("Act(deferred upgrade %s) = (%+v, %v), want accepted", unstagedID, refusal, answered)
		}

		armTeardown.Store(true)
		releaseBatchLease()

		assertNoHookErr(t, hookErrCh)
		if !teardownTriggered.Load() {
			t.Fatal("expected BeforeModelTeardown to fire during batch deferred upgrade handoff")
		}
		select {
		case err := <-waiterDone:
			if err != nil {
				t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("WaitPendingUnloads remained blocked after batch abort")
		}

		waitFor(t, "both staged and unstaged peers abort with DISK_INSUFFICIENT without spawning", func() bool {
			snap := record.last()
			rowStaged := modelState(snap, stagedID)
			rowUnstaged := modelState(snap, unstagedID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				lib.activeUpgradeLaunches == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean &&
				!lib.HasPendingUnload() &&
				lib.ActiveJobCount() == 0 &&
				rowStaged != nil && rowStaged.EngineUpdate != nil &&
				rowStaged.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				rowStaged.EngineUpdate.Error != nil &&
				rowStaged.EngineUpdate.Error.Code == "DISK_INSUFFICIENT" &&
				rowUnstaged != nil && rowUnstaged.EngineUpdate != nil &&
				rowUnstaged.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				rowUnstaged.EngineUpdate.Error != nil &&
				rowUnstaged.EngineUpdate.Error.Code == "DISK_INSUFFICIENT"
		})

		if stages := countStageOnlyCalls(fake, stagedID); stages != 1 {
			t.Fatalf("staged peer --stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, stagedID); swaps != 0 {
			t.Fatalf("staged peer swap calls = %d, want 0; calls=%v", swaps, fake.calls())
		}
		if stages := countStageOnlyCalls(fake, unstagedID); stages != 0 {
			t.Fatalf("unstaged peer --stage-only calls = %d, want 0; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, unstagedID); swaps != 0 {
			t.Fatalf("unstaged peer swap calls = %d, want 0; calls=%v", swaps, fake.calls())
		}
		assertLibraryClean(t, lib)
		assertFailedDiskInsufficient(t, lib, record, stagedID, stagedPi)
		assertFailedDiskInsufficient(t, lib, record, unstagedID, unstagedPi)
	})
}

func TestDeferredEngineUpgradeBlockedDuringCmdPrepareBeforeStart(t *testing.T) {
	countSwapCalls := func(fake *fakeTool, modelID string) int {
		count := 0
		for _, call := range fake.calls() {
			if strings.HasPrefix(call, "upgrade ") &&
				strings.Contains(call, "--model "+modelID) &&
				!strings.Contains(call, "--stage-only") {
				count++
			}
		}
		return count
	}

	assertLibraryClean := func(t *testing.T, lib *Library, jobDir string) {
		t.Helper()
		lib.mu.Lock()
		pendingCount := len(lib.pendingEngineUpgrades)
		waiterCount := len(lib.deferredUpgradeWaiters)
		overlayCount := len(lib.engineUpgrades)
		jobCount := len(lib.jobs)
		modelSlotCount := len(lib.activeUpgradeModels)
		launchSlots := lib.activeUpgradeLaunches
		preLaunch := lib.activePreLaunch
		lib.mu.Unlock()
		if pendingCount != 0 || waiterCount != 0 || overlayCount != 0 || jobCount != 0 ||
			modelSlotCount != 0 || launchSlots != 0 || preLaunch != 0 ||
			lib.HasPendingUnload() || lib.ActiveJobCount() != 0 {
			t.Fatalf("library occupancy not clean: pending=%d waiters=%d overlays=%d jobs=%d modelSlots=%d launchSlots=%d preLaunch=%d pendingUnload=%v activeJobs=%d",
				pendingCount, waiterCount, overlayCount, jobCount, modelSlotCount, launchSlots, preLaunch, lib.HasPendingUnload(), lib.ActiveJobCount())
		}
		entries, err := os.ReadDir(jobDir)
		if err != nil && !os.IsNotExist(err) {
			t.Fatalf("ReadDir(%q) failed: %v", jobDir, err)
		}
		if len(entries) != 0 {
			names := make([]string, 0, len(entries))
			for _, entry := range entries {
				names = append(names, entry.Name())
			}
			t.Fatalf("temp job output files leaked after blocked abort: %v", names)
		}
	}

	assertFailedDiskInsufficient := func(t *testing.T, lib *Library, record *recorder, modelID, piModel string) {
		t.Helper()
		lastRow := modelState(record.last(), modelID)
		if lastRow == nil || lastRow.State != "loaded" || lastRow.EngineUpdate == nil ||
			lastRow.EngineUpdate.UpgradeState != engineUpgradeStateFailed ||
			lastRow.EngineUpdate.Deferred != nil ||
			lastRow.EngineUpdate.Error == nil || lastRow.EngineUpdate.Error.Code != "DISK_INSUFFICIENT" {
			t.Fatalf("published snapshot row for %s = %+v, want loaded + failed/DISK_INSUFFICIENT", modelID, lastRow)
		}
		curSnap := lib.Snapshot()
		curRow := modelState(*curSnap, modelID)
		if curRow == nil || curRow.State != "loaded" || curRow.EngineUpdate == nil ||
			curRow.EngineUpdate.UpgradeState != engineUpgradeStateFailed ||
			curRow.EngineUpdate.Deferred != nil ||
			curRow.EngineUpdate.Error == nil || curRow.EngineUpdate.Error.Code != "DISK_INSUFFICIENT" {
			t.Fatalf("current snapshot row for %s = %+v, want loaded + failed/DISK_INSUFFICIENT", modelID, curRow)
		}
		_, rel, granted := lib.AcquireUseChecked(piModel)
		if !granted {
			t.Fatalf("AcquireUseChecked(%q) failed after blocked deferred upgrade abort", piModel)
		}
		rel()
	}

	t.Run("staged_deferred_blocked_during_cmd_prepare_before_start", func(t *testing.T) {
		const (
			modelID = "m1-r7-staged-cmd-prepare-blocked"
			piModel = "local/m1-r7-staged-cmd-prepare-blocked"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		blockedRow := modelWithEngineUpdate(modelID, "loaded", false, "insufficient_disk")
		blockedRow["pi_model"] = piModel
		blockedRow["engine"] = "polystrata"
		blockedRow["concurrency"] = 1

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		stageGate := filepath.Join(fake.state, "r7-staged-cmd-prepare-gate")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseStage := func() { _ = os.Remove(stageGate) }
		t.Cleanup(releaseStage)

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`), WaitFile: "r7-staged-cmd-prepare-gate"},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterStatus,
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                    *Library
			hookTriggered          atomic.Bool
			hookSawFence           atomic.Bool
			hookSawJobFile         atomic.Bool
			publishSawClearedFence atomic.Bool
		)
		waiterDone := make(chan error, 1)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			Publish: func(snap wire.LocalModelsSnapshot) {
				record.publish(snap)
				if row := modelState(snap, modelID); row != nil && row.EngineUpdate != nil &&
					row.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
					row.EngineUpdate.Error != nil && row.EngineUpdate.Error.Code == "DISK_INSUFFICIENT" {
					publishSawClearedFence.Store(!lib.HasPendingUnload())
				}
			},
		})
		t.Cleanup(func() { engineUpgradeAfterCmdPrepareHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal != nil {
			releaseStage()
			t.Fatalf("Act(upgrade) = (%+v, %v), want accepted", refusal, answered)
		}
		waitFor(t, "stage-only started", func() bool {
			return countStageOnlyCalls(fake, modelID) == 1
		})

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			releaseStage()
			t.Fatal("AcquireUseChecked failed while staging")
		}
		releaseStage()

		waitFor(t, "staged upgrade deferred to waiting_for_idle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			pending, exists := lib.pendingEngineUpgrades[modelID]
			return exists && pending.staged && len(lib.engineUpgrades) == 0
		})

		hookErrCh := make(chan error, 2)
		engineUpgradeAfterCmdPrepareHooks.Store(lib, func(act Action) {
			if act.Model != modelID || act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			hookSawFence.Store(lib.HasPendingUnload())
			if entries, err := os.ReadDir(jobDir); err == nil && len(entries) >= 1 {
				hookSawJobFile.Store(true)
			}
			go func() {
				waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				defer cancel()
				waiterDone <- lib.WaitPendingUnloads(waitCtx)
			}()
			if err := waitForConditionErr("WaitPendingUnloads parked on swap barrier", 5*time.Second, func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return lib.unloadWaitCh != nil
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			if err := writeFakeJSONErr(fake, "status.json", status(blockedRow)); err != nil {
				recordHookErr(hookErrCh, fmt.Errorf("write status.json in post-cmd-prepare hook: %w", err))
				return
			}
			lib.Refresh(t.Context())
		})

		releaseLease()

		waitFor(t, "staged deferred upgrade aborts with DISK_INSUFFICIENT before cmd.Start", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				lib.activeUpgradeLaunches == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean &&
				!lib.HasPendingUnload() &&
				lib.ActiveJobCount() == 0 &&
				row != nil &&
				row.EngineUpdate != nil &&
				row.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				row.EngineUpdate.Error != nil &&
				row.EngineUpdate.Error.Code == "DISK_INSUFFICIENT"
		})

		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected post-cmd-prepare hook to fire before swap cmd.Start")
		}
		if !hookSawFence.Load() {
			t.Fatal("expected HasPendingUnload() == true during swap cmd preparation")
		}
		if !hookSawJobFile.Load() {
			t.Fatal("expected temp job output file to exist before final blocked check")
		}
		if !publishSawClearedFence.Load() {
			t.Fatal("expected swap barrier to be cleared under l.mu before publishSafely")
		}
		select {
		case err := <-waiterDone:
			if err != nil {
				t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("WaitPendingUnloads remained blocked after post-cmd-prepare abort")
		}

		if stages := countStageOnlyCalls(fake, modelID); stages != 1 {
			t.Fatalf("--stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("swap calls after blocked Refresh during cmd construction = %d, want 0; calls=%v", swaps, fake.calls())
		}
		assertLibraryClean(t, lib, jobDir)
		assertFailedDiskInsufficient(t, lib, record, modelID, piModel)
	})

	t.Run("unstaged_deferred_blocked_during_cmd_prepare_before_start", func(t *testing.T) {
		const (
			modelID = "m1-r7-unstaged-cmd-prepare-blocked"
			piModel = "local/m1-r7-unstaged-cmd-prepare-blocked"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		blockedRow := modelWithEngineUpdate(modelID, "loaded", false, "insufficient_disk")
		blockedRow["pi_model"] = piModel
		blockedRow["engine"] = "polystrata"
		blockedRow["concurrency"] = 1

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib              *Library
			hookTriggered    atomic.Bool
			hookSawModelSlot atomic.Bool
			hookSawJobFile   atomic.Bool
		)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(func() { engineUpgradeAfterCmdPrepareHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed before deferred upgrade")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		hookErrCh := make(chan error, 2)
		engineUpgradeAfterCmdPrepareHooks.Store(lib, func(act Action) {
			if act.Model != modelID || !act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			lib.mu.Lock()
			hookSawModelSlot.Store(lib.activeUpgradeModels[modelID] == 1)
			lib.mu.Unlock()
			if entries, err := os.ReadDir(jobDir); err == nil && len(entries) >= 1 {
				hookSawJobFile.Store(true)
			}
			if err := writeFakeJSONErr(fake, "status.json", status(blockedRow)); err != nil {
				recordHookErr(hookErrCh, fmt.Errorf("write status.json in post-cmd-prepare hook: %w", err))
				return
			}
			lib.Refresh(t.Context())
		})

		releaseLease()

		waitFor(t, "unstaged deferred upgrade aborts with DISK_INSUFFICIENT before cmd.Start", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				lib.activeUpgradeLaunches == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean &&
				!lib.HasPendingUnload() &&
				lib.ActiveJobCount() == 0 &&
				row != nil &&
				row.EngineUpdate != nil &&
				row.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				row.EngineUpdate.Error != nil &&
				row.EngineUpdate.Error.Code == "DISK_INSUFFICIENT"
		})

		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected post-cmd-prepare hook to fire before stage cmd.Start")
		}
		if !hookSawModelSlot.Load() {
			t.Fatal("expected activeUpgradeModels slot to be held during stage cmd preparation")
		}
		if !hookSawJobFile.Load() {
			t.Fatal("expected temp job output file to exist before final blocked check")
		}
		waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		if err := lib.WaitPendingUnloads(waitCtx); err != nil {
			t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
		}

		if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
			t.Fatalf("--stage-only calls after blocked Refresh during cmd construction = %d, want 0; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("swap calls after blocked Refresh during cmd construction = %d, want 0; calls=%v", swaps, fake.calls())
		}
		assertLibraryClean(t, lib, jobDir)
		assertFailedDiskInsufficient(t, lib, record, modelID, piModel)
	})

	t.Run("post_stage_immediate_swap_blocked_during_cmd_prepare_before_start", func(t *testing.T) {
		const (
			modelID = "m1-r7-post-stage-swap-cmd-prepare-blocked"
			piModel = "local/m1-r7-post-stage-swap-cmd-prepare-blocked"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		blockedRow := modelWithEngineUpdate(modelID, "loaded", false, "insufficient_disk")
		blockedRow["pi_model"] = piModel
		blockedRow["engine"] = "polystrata"
		blockedRow["concurrency"] = 1

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                    *Library
			hookTriggered          atomic.Bool
			hookSawFence           atomic.Bool
			hookSawJobFile         atomic.Bool
			publishSawClearedFence atomic.Bool
		)
		waiterDone := make(chan error, 1)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			Publish: func(snap wire.LocalModelsSnapshot) {
				record.publish(snap)
				if row := modelState(snap, modelID); row != nil && row.EngineUpdate != nil &&
					row.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
					row.EngineUpdate.Error != nil && row.EngineUpdate.Error.Code == "DISK_INSUFFICIENT" {
					publishSawClearedFence.Store(!lib.HasPendingUnload())
				}
			},
		})
		t.Cleanup(func() { engineUpgradeAfterCmdPrepareHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		hookErrCh := make(chan error, 2)
		engineUpgradeAfterCmdPrepareHooks.Store(lib, func(act Action) {
			if act.Model != modelID || act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			hookSawFence.Store(lib.HasPendingUnload())
			if entries, err := os.ReadDir(jobDir); err == nil && len(entries) >= 1 {
				hookSawJobFile.Store(true)
			}
			go func() {
				waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				defer cancel()
				waiterDone <- lib.WaitPendingUnloads(waitCtx)
			}()
			if err := waitForConditionErr("WaitPendingUnloads parked on post-stage swap barrier", 5*time.Second, func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return lib.unloadWaitCh != nil
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			if err := writeFakeJSONErr(fake, "status.json", status(blockedRow)); err != nil {
				recordHookErr(hookErrCh, fmt.Errorf("write status.json in post-stage swap hook: %w", err))
				return
			}
			lib.Refresh(t.Context())
		})

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal != nil {
			t.Fatalf("Act(upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		waitFor(t, "post-stage immediate swap aborts with DISK_INSUFFICIENT before cmd.Start", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			clean := len(lib.pendingEngineUpgrades) == 0 &&
				len(lib.deferredUpgradeWaiters) == 0 &&
				len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				lib.activeUpgradeLaunches == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean &&
				!lib.HasPendingUnload() &&
				lib.ActiveJobCount() == 0 &&
				row != nil &&
				row.EngineUpdate != nil &&
				row.EngineUpdate.UpgradeState == engineUpgradeStateFailed &&
				row.EngineUpdate.Error != nil &&
				row.EngineUpdate.Error.Code == "DISK_INSUFFICIENT"
		})

		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected post-cmd-prepare hook to fire before post-stage swap cmd.Start")
		}
		if !hookSawFence.Load() {
			t.Fatal("expected HasPendingUnload() == true during post-stage swap cmd preparation")
		}
		if !hookSawJobFile.Load() {
			t.Fatal("expected temp job output file to exist before final blocked check")
		}
		if !publishSawClearedFence.Load() {
			t.Fatal("expected swap barrier to be cleared under l.mu before publishSafely")
		}
		select {
		case err := <-waiterDone:
			if err != nil {
				t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("WaitPendingUnloads remained blocked after post-stage swap abort")
		}

		if stages := countStageOnlyCalls(fake, modelID); stages != 1 {
			t.Fatalf("--stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("swap calls after blocked Refresh during post-stage swap cmd construction = %d, want 0; calls=%v", swaps, fake.calls())
		}
		assertLibraryClean(t, lib, jobDir)
		assertFailedDiskInsufficient(t, lib, record, modelID, piModel)
	})
}

func writeFakeJSONErr(fake *fakeTool, name string, value any) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeFileAtomic(fake.state, name, encoded)
}

func waitForConditionErr(what string, timeout time.Duration, condition func() bool) error {
	deadline := time.Now().Add(timeout)
	for !condition() {
		if time.Now().After(deadline) {
			return fmt.Errorf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
	return nil
}

func recordHookErr(ch chan<- error, err error) {
	if err == nil {
		return
	}
	select {
	case ch <- err:
	default:
	}
}

func assertNoHookErr(t *testing.T, ch <-chan error) {
	t.Helper()
	select {
	case err := <-ch:
		t.Fatalf("async test hook failed: %v", err)
	default:
	}
}

func TestEngineUpgradeCloseRaceNeverSpawnsChild(t *testing.T) {
	countSwapCalls := func(fake *fakeTool, modelID string) int {
		count := 0
		for _, call := range fake.calls() {
			if strings.HasPrefix(call, "upgrade ") &&
				strings.Contains(call, "--model "+modelID) &&
				!strings.Contains(call, "--stage-only") {
				count++
			}
		}
		return count
	}
	assertClosedLibraryClean := func(t *testing.T, lib *Library, jobDir string) {
		t.Helper()
		lib.mu.Lock()
		closed := lib.closed
		pendingCount := len(lib.pendingEngineUpgrades)
		waiterCount := len(lib.deferredUpgradeWaiters)
		overlayCount := len(lib.engineUpgrades)
		jobCount := len(lib.jobs)
		modelSlotCount := len(lib.activeUpgradeModels)
		launchSlots := lib.activeUpgradeLaunches
		preLaunch := lib.activePreLaunch
		lib.mu.Unlock()
		if !closed {
			t.Fatal("expected lib.closed == true after Close")
		}
		if pendingCount != 0 || waiterCount != 0 || overlayCount != 0 || jobCount != 0 ||
			modelSlotCount != 0 || launchSlots != 0 || preLaunch != 0 ||
			lib.HasPendingUnload() || lib.ActiveJobCount() != 0 {
			t.Fatalf("closed library occupancy not clean: pending=%d waiters=%d overlays=%d jobs=%d modelSlots=%d launchSlots=%d preLaunch=%d pendingUnload=%v activeJobs=%d",
				pendingCount, waiterCount, overlayCount, jobCount, modelSlotCount, launchSlots, preLaunch, lib.HasPendingUnload(), lib.ActiveJobCount())
		}
		entries, err := os.ReadDir(jobDir)
		if err != nil {
			t.Fatalf("ReadDir(%q) failed: %v", jobDir, err)
		}
		if len(entries) != 0 {
			names := make([]string, 0, len(entries))
			for _, e := range entries {
				names = append(names, e.Name())
			}
			t.Fatalf("temp job output files leaked after Close abort: %v", names)
		}
	}

	t.Run("forced_upgrade_racing_close_after_cmd_prepare_never_spawns_child", func(t *testing.T) {
		const (
			modelID = "m1-r8-forced-close-race"
			piModel = "local/m1-r8-forced-close-race"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                 *Library
			hookTriggered       atomic.Bool
			hookSawFence        atomic.Bool
			hookSawClosedAtomic atomic.Bool
			teardownCalls       atomic.Int32
		)
		closeDone := make(chan struct{})
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				teardownCalls.Add(1)
			},
		})
		t.Cleanup(func() { engineUpgradeAfterCmdPrepareHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		engineUpgradeAfterCmdPrepareHooks.Store(lib, func(act Action) {
			if act.Model != modelID || act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			hookSawFence.Store(lib.HasPendingUnload())
			go func() {
				defer close(closeDone)
				lib.Close()
			}()
			if err := waitForConditionErr("Close to cancel lib.ctx under l.mu", 5*time.Second, func() bool {
				return lib.ctx.Err() != nil
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			lib.mu.Lock()
			atomicClosed := lib.closed && lib.launchCtx.Err() != nil && lib.ctx.Err() != nil
			lib.mu.Unlock()
			hookSawClosedAtomic.Store(atomicClosed)
		})

		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			ForceTerminate: true,
		}, soon())
		if !answered || refusal == nil || refusal.Code != CodeToolFailed {
			t.Fatalf("Act(forced upgrade racing Close) = (%+v, %v), want closed refusal", refusal, answered)
		}

		select {
		case <-closeDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Library.Close() hung while forced upgrade aborted before cmd.Start")
		}
		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected post-cmd-prepare hook to fire before forced swap cmd.Start")
		}
		if !hookSawFence.Load() {
			t.Fatal("expected HasPendingUnload() == true during forced swap cmd preparation")
		}
		if !hookSawClosedAtomic.Load() {
			t.Fatal("expected lib.closed == true and both contexts canceled atomically once Close canceled lib.ctx")
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("forced upgrade spawned %d swap subprocesses after Close began, want 0; calls=%v", swaps, fake.calls())
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
			t.Fatalf("forced upgrade spawned %d stage subprocesses after Close began, want 0; calls=%v", stages, fake.calls())
		}
		assertClosedLibraryClean(t, lib, jobDir)

		// Second Close must be idempotent and must not re-fire BeforeModelTeardown.
		teardownBeforeSecondClose := teardownCalls.Load()
		lib.Close()
		if got := teardownCalls.Load(); got != teardownBeforeSecondClose {
			t.Fatalf("second Close() invoked BeforeModelTeardown (%d -> %d), want idempotent no-op", teardownBeforeSecondClose, got)
		}
	})

	t.Run("deferred_staged_upgrade_racing_close_after_cmd_prepare_never_spawns_swap", func(t *testing.T) {
		const (
			modelID = "m1-r8-deferred-staged-close-race"
			piModel = "local/m1-r8-deferred-staged-close-race"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		stageGate := filepath.Join(fake.state, "r8-staged-close-gate")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseStage := func() { _ = os.Remove(stageGate) }
		t.Cleanup(releaseStage)

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{WaitFile: "r8-staged-close-gate", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                 *Library
			hookTriggered       atomic.Bool
			hookSawClosedAtomic atomic.Bool
		)
		closeDone := make(chan struct{})
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(func() { engineUpgradeAfterCmdPrepareHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal != nil {
			releaseStage()
			t.Fatalf("Act(upgrade) = (%+v, %v), want accepted", refusal, answered)
		}
		waitFor(t, "stage-only started", func() bool {
			return countStageOnlyCalls(fake, modelID) == 1
		})

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			releaseStage()
			t.Fatal("AcquireUseChecked failed while staging")
		}
		releaseStage()

		waitFor(t, "staged upgrade deferred to waiting_for_idle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			pending, exists := lib.pendingEngineUpgrades[modelID]
			return exists && pending.staged && len(lib.engineUpgrades) == 0
		})

		engineUpgradeAfterCmdPrepareHooks.Store(lib, func(act Action) {
			if act.Model != modelID || act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			go func() {
				defer close(closeDone)
				lib.Close()
			}()
			if err := waitForConditionErr("Close to cancel lib.ctx under l.mu", 5*time.Second, func() bool {
				return lib.ctx.Err() != nil
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			lib.mu.Lock()
			atomicClosed := lib.closed && lib.launchCtx.Err() != nil && lib.ctx.Err() != nil
			lib.mu.Unlock()
			hookSawClosedAtomic.Store(atomicClosed)
		})

		releaseLease()

		select {
		case <-closeDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Library.Close() hung while deferred staged upgrade aborted before cmd.Start")
		}
		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected post-cmd-prepare hook to fire before deferred swap cmd.Start")
		}
		if !hookSawClosedAtomic.Load() {
			t.Fatal("expected lib.closed == true and both contexts canceled atomically once Close canceled lib.ctx")
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 1 {
			t.Fatalf("--stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("deferred staged upgrade spawned %d swap subprocesses after Close began, want 0; calls=%v", swaps, fake.calls())
		}
		assertClosedLibraryClean(t, lib, jobDir)
	})

	t.Run("deferred_unstaged_upgrade_racing_close_after_cmd_prepare_never_spawns_stage", func(t *testing.T) {
		const (
			modelID = "m1-r8-deferred-unstaged-close-race"
			piModel = "local/m1-r8-deferred-unstaged-close-race"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                 *Library
			hookTriggered       atomic.Bool
			hookSawClosedAtomic atomic.Bool
		)
		closeDone := make(chan struct{})
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(func() { engineUpgradeAfterCmdPrepareHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		engineUpgradeAfterCmdPrepareHooks.Store(lib, func(act Action) {
			if act.Model != modelID || !act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			go func() {
				defer close(closeDone)
				lib.Close()
			}()
			if err := waitForConditionErr("Close to cancel lib.ctx under l.mu", 5*time.Second, func() bool {
				return lib.ctx.Err() != nil
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			lib.mu.Lock()
			atomicClosed := lib.closed && lib.launchCtx.Err() != nil && lib.ctx.Err() != nil
			lib.mu.Unlock()
			hookSawClosedAtomic.Store(atomicClosed)
		})

		releaseLease()

		select {
		case <-closeDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Library.Close() hung while deferred unstaged upgrade aborted before cmd.Start")
		}
		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected post-cmd-prepare hook to fire before stage cmd.Start")
		}
		if !hookSawClosedAtomic.Load() {
			t.Fatal("expected lib.closed == true and both contexts canceled atomically once Close canceled lib.ctx")
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
			t.Fatalf("deferred unstaged upgrade spawned %d stage subprocesses after Close began, want 0; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("deferred unstaged upgrade spawned %d swap subprocesses after Close began, want 0; calls=%v", swaps, fake.calls())
		}
		assertClosedLibraryClean(t, lib, jobDir)
	})

	t.Run("concurrent_close_and_upgrade_launch_strictly_serialized_and_idempotent", func(t *testing.T) {
		for iter := range 12 {
			forced := iter%2 == 0
			modelID := fmt.Sprintf("m-target-%02d", iter)
			piModel := "local/" + modelID
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)

			// Populate 64 rows so rowLocked scans a non-trivial slice inside the
			// final l.mu critical section while concurrent Close() races l.mu.
			rows := make([]map[string]any, 0, 65)
			for i := range 64 {
				otherID := fmt.Sprintf("m-pad-%02d", i)
				r := model(otherID, "idle")
				r["pi_model"] = "local/" + otherID
				rows = append(rows, r)
			}
			targetRow := modelWithEngineUpdate(modelID, "loaded", true, "")
			targetRow["pi_model"] = piModel
			targetRow["engine"] = "polystrata"
			targetRow["concurrency"] = 1
			rows = append(rows, targetRow)
			fake.write("status.json", status(rows...))

			fake.script("upgrade-stage", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
				},
			})
			fake.script("upgrade", fakeScript{
				Lines: []fakeLine{
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
					{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
				},
			})

			jobDir := filepath.Join(t.TempDir(), "jobs")
			var (
				lib           *Library
				teardownCount atomic.Int32
				closeTrigger  = make(chan struct{})
				triggerOnce   sync.Once
			)
			record := &recorder{}
			lib = New(Options{
				Tool:             &fake.tool,
				Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:     jobDir,
				Publish:          record.publish,
				RuntimeChanged:   record.runtimeChanged,
				ProgressInterval: 10 * time.Millisecond,
				BeforeModelTeardown: func() {
					if lib != nil {
						lib.mu.Lock()
						closed := lib.closed
						lib.mu.Unlock()
						if closed {
							teardownCount.Add(1)
						}
					}
				},
			})

			lib.Refresh(t.Context())
			if err := lib.awaitSettled(t.Context()); err != nil {
				lib.Close()
				t.Fatal(err)
			}

			var (
				startedChild atomic.Bool
				childDoneCh  = make(chan (<-chan struct{}), 1)
			)
			engineUpgradeChildStartedHooks.Store(lib, func(act Action, done <-chan struct{}) {
				if act.Model == modelID {
					startedChild.Store(true)
					select {
					case childDoneCh <- done:
					default:
					}
				}
			})
			engineUpgradeAfterCmdPrepareHooks.Store(lib, func(act Action) {
				if act.Model == modelID {
					triggerOnce.Do(func() { close(closeTrigger) })
					runtime.Gosched()
				}
			})

			var closeWG sync.WaitGroup
			closeWG.Add(2)
			for range 2 {
				go func() {
					defer closeWG.Done()
					<-closeTrigger
					lib.Close()
				}()
			}

			actCtx, cancelAct := context.WithCancel(t.Context())
			var actWG sync.WaitGroup
			if forced {
				actWG.Add(1)
				go func() {
					defer actWG.Done()
					_, _ = lib.Act(actCtx, Action{
						Name:           ActionUpgradeEngine,
						Model:          modelID,
						ForceTerminate: true,
					}, soon())
				}()
			} else {
				_, releaseLease, ok := lib.AcquireUseChecked(piModel)
				if !ok {
					cancelAct()
					triggerOnce.Do(func() { close(closeTrigger) })
					closeWG.Wait()
					engineUpgradeAfterCmdPrepareHooks.Delete(lib)
					engineUpgradeChildStartedHooks.Delete(lib)
					t.Fatalf("iter %d: AcquireUseChecked failed", iter)
				}
				refusal, answered := lib.Act(t.Context(), Action{
					Name:           ActionUpgradeEngine,
					Model:          modelID,
					DeferUntilIdle: true,
				}, soon())
				if !answered || refusal != nil {
					cancelAct()
					releaseLease()
					triggerOnce.Do(func() { close(closeTrigger) })
					closeWG.Wait()
					engineUpgradeAfterCmdPrepareHooks.Delete(lib)
					engineUpgradeChildStartedHooks.Delete(lib)
					t.Fatalf("iter %d: Act(deferred) = (%+v, %v), want accepted", iter, refusal, answered)
				}
				releaseLease()
			}

			doneWait := make(chan struct{})
			go func() {
				defer close(doneWait)
				closeWG.Wait()
			}()
			select {
			case <-doneWait:
			case <-time.After(10 * time.Second):
				cancelAct()
				actWG.Wait()
				engineUpgradeAfterCmdPrepareHooks.Delete(lib)
				engineUpgradeChildStartedHooks.Delete(lib)
				t.Fatalf("iter %d (forced=%v): concurrent Close() hung", iter, forced)
			}
			cancelAct()
			actWG.Wait()
			engineUpgradeAfterCmdPrepareHooks.Delete(lib)
			engineUpgradeChildStartedHooks.Delete(lib)

			if got := teardownCount.Load(); got != 1 {
				t.Fatalf("iter %d (forced=%v): Close() BeforeModelTeardown count = %d, want 1 (idempotent)", iter, forced, got)
			}
			if !startedChild.Load() {
				if swaps, stages := countSwapCalls(fake, modelID), countStageOnlyCalls(fake, modelID); swaps != 0 || stages != 0 {
					t.Fatalf("iter %d (forced=%v): Close aborted before start, yet saw swap=%d stage=%d calls=%v", iter, forced, swaps, stages, fake.calls())
				}
				assertClosedLibraryClean(t, lib, jobDir)
			} else {
				// Launch won the race to cmd.Start before Close took l.mu. Wait for the
				// detached child to exit so Windows releases its stdout/stderr handle and
				// removeLegacyFiles cleans up the temporary JSONL output file cleanly.
				select {
				case childDone := <-childDoneCh:
					select {
					case <-childDone:
					case <-time.After(10 * time.Second):
						t.Fatalf("iter %d (forced=%v): started upgrade child did not exit", iter, forced)
					}
				case <-time.After(10 * time.Second):
					t.Fatalf("iter %d (forced=%v): missing childDone channel for started upgrade child", iter, forced)
				}
				if total := countSwapCalls(fake, modelID) + countStageOnlyCalls(fake, modelID); total != 1 {
					t.Fatalf("iter %d (forced=%v): started upgrade child recorded %d calls, want 1; calls=%v", iter, forced, total, fake.calls())
				}
				waitFor(t, "detached child job output cleanup", func() bool {
					entries, err := os.ReadDir(jobDir)
					return err == nil && len(entries) == 0
				})
				assertClosedLibraryClean(t, lib, jobDir)
			}
		}
	})
}

func TestEngineUpgradeFinalScanCloseWaitingOnMuNeverCallsCmdStart(t *testing.T) {
	countSwapCalls := func(fake *fakeTool, modelID string) int {
		count := 0
		for _, call := range fake.calls() {
			if strings.HasPrefix(call, "upgrade ") &&
				strings.Contains(call, "--model "+modelID) &&
				!strings.Contains(call, "--stage-only") {
				count++
			}
		}
		return count
	}
	assertClosedLibraryClean := func(t *testing.T, lib *Library, jobDir string) {
		t.Helper()
		lib.mu.Lock()
		closed := lib.closed
		pendingCount := len(lib.pendingEngineUpgrades)
		waiterCount := len(lib.deferredUpgradeWaiters)
		overlayCount := len(lib.engineUpgrades)
		jobCount := len(lib.jobs)
		modelSlotCount := len(lib.activeUpgradeModels)
		launchSlots := lib.activeUpgradeLaunches
		preLaunch := lib.activePreLaunch
		lib.mu.Unlock()
		if !closed || !lib.closing.Load() {
			t.Fatalf("expected lib.closed=%v and lib.closing=%v to both be true after Close", closed, lib.closing.Load())
		}
		if pendingCount != 0 || waiterCount != 0 || overlayCount != 0 || jobCount != 0 ||
			modelSlotCount != 0 || launchSlots != 0 || preLaunch != 0 ||
			lib.HasPendingUnload() || lib.ActiveJobCount() != 0 {
			t.Fatalf("closed library occupancy not clean: pending=%d waiters=%d overlays=%d jobs=%d modelSlots=%d launchSlots=%d preLaunch=%d pendingUnload=%v activeJobs=%d",
				pendingCount, waiterCount, overlayCount, jobCount, modelSlotCount, launchSlots, preLaunch, lib.HasPendingUnload(), lib.ActiveJobCount())
		}
		entries, err := os.ReadDir(jobDir)
		if err != nil {
			t.Fatalf("ReadDir(%q) failed: %v", jobDir, err)
		}
		if len(entries) != 0 {
			names := make([]string, 0, len(entries))
			for _, e := range entries {
				names = append(names, e.Name())
			}
			t.Fatalf("temp job output files leaked after Close abort: %v", names)
		}
	}
	padStatusRows := func(target map[string]any, padCount int) map[string]any {
		rows := make([]map[string]any, 0, padCount+1)
		for i := range padCount {
			otherID := fmt.Sprintf("m-r9-pad-%04d", i)
			r := model(otherID, "idle")
			r["pi_model"] = "local/" + otherID
			rows = append(rows, r)
		}
		rows = append(rows, target)
		return status(rows...)
	}

	t.Run("forced_swap_aborts_when_close_waits_on_mu_during_final_scan", func(t *testing.T) {
		const (
			modelID = "m1-r9-forced-final-scan-close"
			piModel = "local/m1-r9-forced-final-scan-close"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", padStatusRows(beforeRow, 64))

		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                      *Library
			hookTriggered            atomic.Bool
			hookSawClosingQueuedOnMu atomic.Bool
			hookSawRefusalForClosing atomic.Bool
			teardownCalls            atomic.Int32
		)
		closeDone := make(chan struct{})
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				teardownCalls.Add(1)
			},
		})
		t.Cleanup(func() { engineUpgradeAfterFinalScanHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		engineUpgradeAfterFinalScanHooks.Store(lib, func(act Action) {
			if act.Model != modelID || act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			// Caller holds lib.mu here. Spawn Close() so it stores lib.closing=true
			// and blocks on lib.mu.Lock() before launchEngineUpgradeJob reaches cmd.Start().
			go func() {
				defer close(closeDone)
				lib.Close()
			}()
			if err := waitForConditionErr("Close to set lib.closing while waiting on lib.mu", 5*time.Second, func() bool {
				return lib.closing.Load()
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			runtime.Gosched()
			hookSawClosingQueuedOnMu.Store(lib.closing.Load() && !lib.closed && lib.ctx.Err() == nil && lib.unloading[modelID] > 0)
			// Also confirm engineUpgradePreStartRefusalLocked itself refuses once lib.closing is set.
			ref, _, blk := lib.engineUpgradePreStartRefusalLocked(lib.launchCtx, modelID, lib.stopGen)
			hookSawRefusalForClosing.Store(ref != nil && ref.Code == CodeToolFailed && !blk)
		})

		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			ForceTerminate: true,
		}, soon())
		if !answered || refusal == nil || refusal.Code != CodeToolFailed {
			t.Fatalf("Act(forced upgrade racing Close on final scan) = (%+v, %v), want closed refusal", refusal, answered)
		}

		select {
		case <-closeDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Library.Close() hung while forced swap aborted after final scan")
		}
		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected final-scan hook to fire while launchEngineUpgradeJob held l.mu")
		}
		if !hookSawClosingQueuedOnMu.Load() {
			t.Fatal("expected Close() to set lib.closing while still blocked on lib.mu (!lib.closed && lib.ctx.Err() == nil)")
		}
		if !hookSawRefusalForClosing.Load() {
			t.Fatal("expected engineUpgradePreStartRefusalLocked to refuse once lib.closing is true")
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("forced swap spawned %d subprocesses after Close entered during final scan, want 0; calls=%v", swaps, fake.calls())
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
			t.Fatalf("forced swap spawned %d stage subprocesses after Close entered during final scan, want 0; calls=%v", stages, fake.calls())
		}
		assertClosedLibraryClean(t, lib, jobDir)

		// Second Close must remain idempotent and not re-invoke BeforeModelTeardown.
		beforeSecondClose := teardownCalls.Load()
		lib.Close()
		if got := teardownCalls.Load(); got != beforeSecondClose {
			t.Fatalf("second Close() invoked BeforeModelTeardown (%d -> %d), want idempotent no-op", beforeSecondClose, got)
		}
	})

	t.Run("deferred_stage_aborts_when_close_waits_on_mu_during_final_scan", func(t *testing.T) {
		const (
			modelID = "m1-r9-deferred-stage-final-scan-close"
			piModel = "local/m1-r9-deferred-stage-final-scan-close"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", padStatusRows(beforeRow, 64))

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                      *Library
			hookTriggered            atomic.Bool
			hookSawClosingQueuedOnMu atomic.Bool
		)
		closeDone := make(chan struct{})
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(func() { engineUpgradeAfterFinalScanHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), Action{
			Name:           ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, soon())
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		engineUpgradeAfterFinalScanHooks.Store(lib, func(act Action) {
			if act.Model != modelID || !act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			go func() {
				defer close(closeDone)
				lib.Close()
			}()
			if err := waitForConditionErr("Close to set lib.closing while waiting on lib.mu", 5*time.Second, func() bool {
				return lib.closing.Load()
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			runtime.Gosched()
			hookSawClosingQueuedOnMu.Store(lib.closing.Load() && !lib.closed && lib.ctx.Err() == nil)
		})

		releaseLease()

		select {
		case <-closeDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Library.Close() hung while deferred stage aborted after final scan")
		}
		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected final-scan hook to fire before deferred stage cmd.Start")
		}
		if !hookSawClosingQueuedOnMu.Load() {
			t.Fatal("expected Close() to set lib.closing while still blocked on lib.mu (!lib.closed && lib.ctx.Err() == nil)")
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 0 {
			t.Fatalf("deferred stage spawned %d subprocesses after Close entered during final scan, want 0; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("deferred stage spawned %d swap subprocesses after Close entered during final scan, want 0; calls=%v", swaps, fake.calls())
		}
		assertClosedLibraryClean(t, lib, jobDir)
	})

	t.Run("staged_deferred_swap_aborts_when_close_waits_on_mu_during_final_scan", func(t *testing.T) {
		const (
			modelID = "m1-r9-staged-deferred-swap-final-scan-close"
			piModel = "local/m1-r9-staged-deferred-swap-final-scan-close"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["engine"] = "polystrata"
		beforeRow["concurrency"] = 1
		fake.write("status.json", padStatusRows(beforeRow, 64))

		stageGate := filepath.Join(fake.state, "r9-staged-final-scan-gate")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseStage := func() { _ = os.Remove(stageGate) }
		t.Cleanup(releaseStage)

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.22","total_bytes":100}`)},
				{WaitFile: "r9-staged-final-scan-gate", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.22","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelID + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelID + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelID + `"],"failed":[],"rolled_back":[]}`)},
			},
		})

		jobDir := filepath.Join(t.TempDir(), "jobs")
		var (
			lib                      *Library
			hookTriggered            atomic.Bool
			hookSawClosingQueuedOnMu atomic.Bool
		)
		closeDone := make(chan struct{})
		hookErrCh := make(chan error, 2)
		record := &recorder{}
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
			JobDirectory:     jobDir,
			Publish:          record.publish,
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
		})
		t.Cleanup(func() { engineUpgradeAfterFinalScanHooks.Delete(lib) })
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal != nil {
			releaseStage()
			t.Fatalf("Act(upgrade) = (%+v, %v), want accepted", refusal, answered)
		}
		waitFor(t, "stage-only started", func() bool {
			return countStageOnlyCalls(fake, modelID) == 1
		})

		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			releaseStage()
			t.Fatal("AcquireUseChecked failed while staging")
		}
		releaseStage()

		waitFor(t, "staged upgrade deferred to waiting_for_idle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			pending, exists := lib.pendingEngineUpgrades[modelID]
			return exists && pending.staged && len(lib.engineUpgrades) == 0
		})

		engineUpgradeAfterFinalScanHooks.Store(lib, func(act Action) {
			if act.Model != modelID || act.StageOnly || !hookTriggered.CompareAndSwap(false, true) {
				return
			}
			go func() {
				defer close(closeDone)
				lib.Close()
			}()
			if err := waitForConditionErr("Close to set lib.closing while waiting on lib.mu", 5*time.Second, func() bool {
				return lib.closing.Load()
			}); err != nil {
				recordHookErr(hookErrCh, err)
				return
			}
			runtime.Gosched()
			hookSawClosingQueuedOnMu.Store(
				lib.closing.Load() &&
					!lib.closed &&
					lib.ctx.Err() == nil &&
					lib.engineUpgrades[modelID] != nil &&
					lib.jobs[modelID] != nil &&
					lib.unloading[modelID] > 0,
			)
		})

		releaseLease()

		select {
		case <-closeDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Library.Close() hung while staged deferred swap aborted after final scan")
		}
		assertNoHookErr(t, hookErrCh)
		if !hookTriggered.Load() {
			t.Fatal("expected final-scan hook to fire before staged deferred swap cmd.Start")
		}
		if !hookSawClosingQueuedOnMu.Load() {
			t.Fatal("expected Close() to set lib.closing while still blocked on lib.mu with preclaimed overlay, job, and unload barrier held")
		}
		if stages := countStageOnlyCalls(fake, modelID); stages != 1 {
			t.Fatalf("--stage-only calls = %d, want 1; calls=%v", stages, fake.calls())
		}
		if swaps := countSwapCalls(fake, modelID); swaps != 0 {
			t.Fatalf("staged deferred swap spawned %d swap subprocesses after Close entered during final scan, want 0; calls=%v", swaps, fake.calls())
		}
		assertClosedLibraryClean(t, lib, jobDir)
	})
}
