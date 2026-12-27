package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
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
