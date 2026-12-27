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
