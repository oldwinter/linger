package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func newDriftedPrefetchTestLibrary(t *testing.T, modelID, piModel string, script fakeScript) (*Library, *fakeTool) {
	t.Helper()
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.script("upgrade", script)
	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:      modelID,
				PiModel: piModel,
				State:   "loaded",
				Engine:  "llama.cpp",
				EngineUpdate: &wire.LocalModelEngineUpdate{
					Available:     true,
					Upgradeable:   true,
					TargetVersion: "b5100",
				},
			},
		},
	}
	lib.mu.Unlock()
	return lib, fake
}

func fastStageDoneScript() fakeScript {
	return fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
		},
	}
}

func countStageOnlyCalls(fake *fakeTool, modelID string) int {
	count := 0
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "upgrade ") &&
			strings.Contains(call, "--model "+modelID) &&
			strings.Contains(call, "--stage-only") {
			count++
		}
	}
	return count
}

func waitForStageOnlyCall(t *testing.T, fake *fakeTool, modelID string, minCount int) {
	t.Helper()
	started := make(chan struct{})
	stop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()
		for {
			if countStageOnlyCalls(fake, modelID) >= minCount {
				close(started)
				return
			}
			select {
			case <-stop:
				return
			case <-ticker.C:
			}
		}
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(stop)
		t.Fatalf("timed out waiting for --stage-only invocation #%d for %q; calls=%v", minCount, modelID, fake.calls())
	}
}

func assertPrefetchPreemptZero(t *testing.T, lib *Library, contextLabel string) {
	t.Helper()
	lib.mu.Lock()
	preempt := lib.prefetchUserPreempt
	active := lib.prefetchActive
	cancelSet := lib.prefetchCancel != nil
	lib.mu.Unlock()
	if preempt != 0 {
		t.Fatalf("%s: prefetchUserPreempt = %d, want 0", contextLabel, preempt)
	}
	if active || cancelSet {
		t.Fatalf("%s: prefetchActive=%v prefetchCancelSet=%v, want false/false", contextLabel, active, cancelSet)
	}
}

func TestAcquireUseCheckedPendingLifecycleTransitionDoesNotLeakPrefetchPreempt(t *testing.T) {
	t.Run("unloading_reservation", func(t *testing.T) {
		const (
			modelID = "qwen-transition-unload"
			piModel = "localmodels-lib/qwen-transition-unload"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())

		lib.mu.Lock()
		releaseUnload, err := lib.tryReserveUnloadLocked([]string{modelID}, false)
		lib.mu.Unlock()
		if err != nil {
			t.Fatalf("tryReserveUnloadLocked failed: %v", err)
		}

		for _, selector := range []string{"", "pi-default", "default"} {
			leasedModel, release, ok := lib.AcquireUseChecked(selector)
			if ok || leasedModel != "" {
				release()
				t.Fatalf("AcquireUseChecked(%q) during unload = (%q, _, %v), want (\"\", _, false)", selector, leasedModel, ok)
			}
			assertPrefetchPreemptZero(t, lib, "immediately after AcquireUseChecked("+selector+") during unload")
		}

		releaseUnload()
		assertPrefetchPreemptZero(t, lib, "after unload transition finished")

		rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		if rep.Preempted {
			t.Fatalf("background engine prefetch starved after unload transition ended: %+v", rep)
		}
		if len(rep.Staged) != 1 || rep.Staged[0] != modelID {
			t.Fatalf("StageDriftedEnginesBackground staged = %v, want [%s] (report=%+v)", rep.Staged, modelID, rep)
		}
	})

	t.Run("engine_restarting_overlay", func(t *testing.T) {
		const (
			modelID = "qwen-transition-restart"
			piModel = "localmodels-lib/qwen-transition-restart"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())

		lib.mu.Lock()
		lib.engineUpgrades[modelID] = &engineUpgradeOverlay{
			id:         42,
			state:      engineUpgradeStateRestarting,
			restarting: true,
		}
		lib.mu.Unlock()

		for _, selector := range []string{"", "pi-default", "default", piModel} {
			leasedModel, release, ok := lib.AcquireUseChecked(selector)
			if ok || leasedModel != "" {
				release()
				t.Fatalf("AcquireUseChecked(%q) during restart = (%q, _, %v), want (\"\", _, false)", selector, leasedModel, ok)
			}
			assertPrefetchPreemptZero(t, lib, "immediately after AcquireUseChecked("+selector+") during restart")
		}

		lib.mu.Lock()
		lib.clearEngineUpgradeOverlayLocked(modelID, 42)
		lib.mu.Unlock()

		rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		if rep.Preempted {
			t.Fatalf("background engine prefetch starved after restart transition ended: %+v", rep)
		}
		if len(rep.Staged) != 1 || rep.Staged[0] != modelID {
			t.Fatalf("StageDriftedEnginesBackground staged = %v, want [%s] (report=%+v)", rep.Staged, modelID, rep)
		}
	})
}

func TestAcquireUseCheckedRepeatedEarlyReturnsNeverLeakPrefetchPreempt(t *testing.T) {
	// Nil Library must fail closed cleanly without panicking.
	var nilLib *Library
	if model, release, ok := nilLib.AcquireUseChecked(""); ok || model != "" {
		release()
		t.Fatalf("nil Library.AcquireUseChecked(\"\") = (%q, _, %v), want (\"\", _, false)", model, ok)
	}
	nilLib.AcquireUse("")()
	if nilLib.IsStandbyModel("local/any") {
		t.Fatal("nil Library.IsStandbyModel = true, want false")
	}

	const (
		loadedID   = "qwen-loaded-repeat"
		loadedPi   = "localmodels-lib/qwen-loaded-repeat"
		idleID     = "qwen-idle-repeat"
		idlePi     = "localmodels-lib/qwen-idle-repeat"
		missingPi  = "localmodels-lib/qwen-missing-repeat"
		iterations = 50
	)
	lib, _ := newDriftedPrefetchTestLibrary(t, loadedID, loadedPi, fastStageDoneScript())
	lib.mu.Lock()
	lib.current.Models = append(lib.current.Models, wire.LocalModel{
		ID:      idleID,
		PiModel: idlePi,
		State:   "idle",
		Engine:  "llama.cpp",
	})
	lib.mu.Unlock()

	// 1. 50x under pending unload transition + idle/unknown named selectors.
	lib.mu.Lock()
	releaseUnload, err := lib.tryReserveUnloadLocked([]string{loadedID}, false)
	lib.mu.Unlock()
	if err != nil {
		t.Fatalf("tryReserveUnloadLocked failed: %v", err)
	}
	for i := range iterations {
		for _, sel := range []string{"", "pi-default", "default", loadedPi, idlePi, missingPi} {
			if _, rel, ok := lib.AcquireUseChecked(sel); ok {
				rel()
				t.Fatalf("iter %d: AcquireUseChecked(%q) unexpectedly succeeded during unload", i, sel)
			}
			// Calling the returned no-op release twice must remain safe.
			noop := lib.AcquireUse(sel)
			noop()
			noop()
		}
	}
	releaseUnload()
	assertPrefetchPreemptZero(t, lib, "after 50x unload-transition failures")

	// 2. 50x under unavailable snapshot.
	lib.mu.Lock()
	lib.current.Available = false
	lib.mu.Unlock()
	for i := range iterations {
		for _, sel := range []string{"", loadedPi, missingPi} {
			if _, rel, ok := lib.AcquireUseChecked(sel); ok {
				rel()
				t.Fatalf("iter %d: AcquireUseChecked(%q) unexpectedly succeeded on unavailable snapshot", i, sel)
			}
		}
	}
	lib.mu.Lock()
	lib.current.Available = true
	lib.mu.Unlock()
	assertPrefetchPreemptZero(t, lib, "after 50x unavailable-snapshot failures")

	// 3. Background prefetch must still succeed with zero starvation.
	rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
	if rep.Preempted || len(rep.Staged) != 1 || rep.Staged[0] != loadedID {
		t.Fatalf("StageDriftedEnginesBackground after repeated failures = %+v, want Staged=[%s] Preempted=false", rep, loadedID)
	}

	// 4. Closed library must fail closed with zero counter leak.
	closedLib := New(Options{})
	closedLib.mu.Lock()
	closedLib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: loadedID, PiModel: loadedPi, State: "loaded"},
		},
	}
	closedLib.mu.Unlock()
	closedLib.Close()
	for range iterations {
		if _, rel, ok := closedLib.AcquireUseChecked(loadedPi); ok {
			rel()
			t.Fatal("AcquireUseChecked succeeded on closed library")
		}
	}
	assertPrefetchPreemptZero(t, closedLib, "after 50x closed-library calls")
}

func TestAcquireUseCheckedIdempotentReleasePreventsUnderflowAndPreservesPeerLease(t *testing.T) {
	const (
		modelA = "qwen-idem-a"
		piA    = "localmodels-lib/qwen-idem-a"
		modelB = "qwen-idem-b"
		piB    = "localmodels-lib/qwen-idem-b"
	)
	lib, _ := newDriftedPrefetchTestLibrary(t, modelA, piA, fastStageDoneScript())
	lib.mu.Lock()
	lib.current.Models = append(lib.current.Models, wire.LocalModel{
		ID:      modelB,
		PiModel: piB,
		State:   "loaded",
		Engine:  "llama.cpp",
	})
	lib.mu.Unlock()

	// Acquire two overlapping leases on modelA.
	got1, release1, ok1 := lib.AcquireUseChecked(piA)
	if !ok1 || got1 != NormalizeLocalPiModel(piA) {
		t.Fatalf("AcquireUseChecked #1 = (%q, _, %v), want (%q, _, true)", got1, ok1, NormalizeLocalPiModel(piA))
	}
	got2, release2, ok2 := lib.AcquireUseChecked(piA)
	if !ok2 || got2 != NormalizeLocalPiModel(piA) {
		release1()
		t.Fatalf("AcquireUseChecked #2 = (%q, _, %v), want (%q, _, true)", got2, ok2, NormalizeLocalPiModel(piA))
	}

	// Double/concurrent release of lease #1 must drop counts from 2 -> 1 only,
	// leaving lease #2 fully intact and prefetch still preempted.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			release1()
		}()
	}
	wg.Wait()
	release1()

	if got := lib.ActiveInferenceLeaseCount(); got != 1 {
		t.Fatalf("ActiveInferenceLeaseCount after duplicate release1 = %d, want 1", got)
	}
	lib.mu.Lock()
	preemptAfterFirst := lib.prefetchUserPreempt
	lib.mu.Unlock()
	if preemptAfterFirst != 1 {
		t.Fatalf("prefetchUserPreempt after duplicate release1 = %d, want 1", preemptAfterFirst)
	}
	if rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil); !rep.Preempted {
		t.Fatalf("expected prefetch to remain preempted while lease #2 is held, got %+v", rep)
	}

	// Double/concurrent release of lease #2 must drop counts to 0 with no underflow.
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			release2()
		}()
	}
	wg.Wait()
	release2()

	if got := lib.ActiveInferenceLeaseCount(); got != 0 {
		t.Fatalf("ActiveInferenceLeaseCount after release2 = %d, want 0", got)
	}
	assertPrefetchPreemptZero(t, lib, "after releasing both leases")

	// Multi-model default lease must acquire once per model, increment
	// prefetchUserPreempt once, and release cleanly even on double release.
	gotDefault, releaseDefault, okDefault := lib.AcquireUseChecked("")
	if !okDefault || gotDefault == "" {
		t.Fatalf("AcquireUseChecked(\"\") = (%q, _, %v), want non-empty/true", gotDefault, okDefault)
	}
	if got := lib.ActiveInferenceLeaseCount(); got != 2 {
		releaseDefault()
		t.Fatalf("ActiveInferenceLeaseCount for default multi-model lease = %d, want 2", got)
	}
	lib.mu.Lock()
	preemptDefault := lib.prefetchUserPreempt
	lib.mu.Unlock()
	if preemptDefault != 1 {
		releaseDefault()
		t.Fatalf("prefetchUserPreempt for default multi-model lease = %d, want 1", preemptDefault)
	}
	releaseDefault()
	releaseDefault()
	if got := lib.ActiveInferenceLeaseCount(); got != 0 {
		t.Fatalf("ActiveInferenceLeaseCount after default double-release = %d, want 0", got)
	}
	assertPrefetchPreemptZero(t, lib, "after default double-release")

	// Prefetch must succeed once all leases are released.
	rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
	if rep.Preempted || len(rep.Staged) != 1 || rep.Staged[0] != modelA {
		t.Fatalf("StageDriftedEnginesBackground after releases = %+v, want Staged=[%s] Preempted=false", rep, modelA)
	}

	// Verify sidecar transcribe/synthesize trackers are also idempotent on double release.
	speech := NewSpeech(SpeechOptions{})
	defer speech.Close()
	rSpeech1 := speech.trackActiveTranscribe()
	rSpeech2 := speech.trackActiveTranscribe()
	rSpeech1()
	rSpeech1()
	speech.mu.Lock()
	speechCount := speech.activeTranscribes
	speech.mu.Unlock()
	if speechCount != 1 {
		t.Fatalf("speech.activeTranscribes after double release1 = %d, want 1", speechCount)
	}
	rSpeech2()
	rSpeech2()
	speech.mu.Lock()
	speechCount = speech.activeTranscribes
	speech.mu.Unlock()
	if speechCount != 0 {
		t.Fatalf("speech.activeTranscribes after double release2 = %d, want 0", speechCount)
	}

	tts := NewTts(TtsOptions{})
	defer tts.Close()
	rTts1 := tts.trackActiveSynthesize()
	rTts2 := tts.trackActiveSynthesize()
	rTts1()
	rTts1()
	tts.mu.Lock()
	ttsCount := tts.activeSynthesizes
	tts.mu.Unlock()
	if ttsCount != 1 {
		t.Fatalf("tts.activeSynthesizes after double release1 = %d, want 1", ttsCount)
	}
	rTts2()
	rTts2()
	tts.mu.Lock()
	ttsCount = tts.activeSynthesizes
	tts.mu.Unlock()
	if ttsCount != 0 {
		t.Fatalf("tts.activeSynthesizes after double release2 = %d, want 0", ttsCount)
	}
}

func TestAcquireUseCheckedShortCircuitsDeferredWarmupRetryAcrossMultipleModels(t *testing.T) {
	const (
		modelA = "omlx-model-a"
		piA    = "localmodels-lib/omlx-model-a"
		modelB = "omlx-model-b"
		piB    = "localmodels-lib/omlx-model-b"
	)

	var warmedMu sync.Mutex
	warmed := make(map[string]int)
	doneCh := make(chan string, 4)

	lib := New(Options{
		WarmupOMLXPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
			warmedMu.Lock()
			warmed[target.ModelID]++
			warmedMu.Unlock()
			doneCh <- target.ModelID
			return true, nil
		},
	})
	defer lib.Close()

	now := time.Now()
	snap := &wire.LocalModelsSnapshot{
		Available:   true,
		ToolVersion: "0.2.10",
		Models: []wire.LocalModel{
			{
				ID:      modelA,
				PiModel: piA,
				State:   "loaded",
				Engine:  EngineOMLX,
				Endpoint: &wire.LocalModelEndpoint{
					BaseURL: "http://127.0.0.1:18101/v1",
				},
			},
			{
				ID:      modelB,
				PiModel: piB,
				State:   "loaded",
				Engine:  EngineOMLX,
				Endpoint: &wire.LocalModelEndpoint{
					BaseURL: "http://127.0.0.1:18102/v1",
				},
			},
		},
	}

	fpA := prefixWarmupFingerprintFor(snap.ToolVersion, PrefixWarmupTarget{
		ModelID:         modelA,
		PiModel:         piA,
		Engine:          EngineOMLX,
		WarmupMode:      PrefixWarmupModeOMLXPrefill,
		EndpointBaseURL: "http://127.0.0.1:18101/v1",
	})
	fpB := prefixWarmupFingerprintFor(snap.ToolVersion, PrefixWarmupTarget{
		ModelID:         modelB,
		PiModel:         piB,
		Engine:          EngineOMLX,
		WarmupMode:      PrefixWarmupModeOMLXPrefill,
		EndpointBaseURL: "http://127.0.0.1:18102/v1",
	})

	lib.mu.Lock()
	lib.current = snap
	lib.prefixWarmupRetries[modelA] = prefixWarmupRetryState{
		fp:           fpA,
		attempts:     1,
		nextRetryAt:  now.Add(-time.Second),
		stopGen:      lib.stopGen,
		awaitingIdle: true,
	}
	lib.prefixWarmupRetries[modelB] = prefixWarmupRetryState{
		fp:           fpB,
		attempts:     1,
		nextRetryAt:  now.Add(-time.Second),
		stopGen:      lib.stopGen,
		awaitingIdle: true,
	}
	lib.mu.Unlock()

	// Lease both loaded models via default selector, then release once.
	_, release, ok := lib.AcquireUseChecked("")
	if !ok {
		t.Fatal("AcquireUseChecked(\"\") failed for two loaded oMLX models")
	}
	release()

	seen := make(map[string]bool)
	timeout := time.After(3 * time.Second)
	for len(seen) < 2 {
		select {
		case id := <-doneCh:
			seen[id] = true
		case <-timeout:
			t.Fatalf("timed out waiting for both deferred oMLX warmups to fire; seen=%v", seen)
		}
	}

	assertPrefetchPreemptZero(t, lib, "after releasing multi-model oMLX lease")
	warmedMu.Lock()
	countA, countB := warmed[modelA], warmed[modelB]
	warmedMu.Unlock()
	if countA != 1 || countB != 1 {
		t.Fatalf("expected each deferred model warmed once, got modelA=%d modelB=%d", countA, countB)
	}
}

func TestUnloadTransitionPreemptsInFlightBackgroundPrefetch(t *testing.T) {
	const (
		modelID = "qwen-unload-preempt"
		piModel = "localmodels-lib/qwen-unload-preempt"
	)
	slowScript := fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
			{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
		},
	}
	lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

	done := make(chan EnginePrefetchReport, 1)
	go func() {
		done <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
	}()

	waitForStageOnlyCall(t, fake, modelID, 1)

	lib.mu.Lock()
	releaseUnload, err := lib.tryReserveUnloadLocked([]string{modelID}, false)
	lib.mu.Unlock()
	if err != nil {
		t.Fatalf("tryReserveUnloadLocked failed: %v", err)
	}

	select {
	case rep := <-done:
		if !rep.Preempted {
			releaseUnload()
			t.Fatalf("expected unload reservation to preempt in-flight prefetch, got %+v", rep)
		}
	case <-time.After(3 * time.Second):
		releaseUnload()
		t.Fatal("unload reservation did not preempt active --stage-only subprocess promptly")
	}

	// Calls to AcquireUseChecked during the active unload must not leak.
	if _, rel, ok := lib.AcquireUseChecked(""); ok {
		rel()
		releaseUnload()
		t.Fatal("AcquireUseChecked(\"\") succeeded while unload reservation was active")
	}
	releaseUnload()
	assertPrefetchPreemptZero(t, lib, "after unload reservation released")

	fake.script("upgrade", fastStageDoneScript())
	rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
	if rep.Preempted || len(rep.Staged) != 1 || rep.Staged[0] != modelID {
		t.Fatalf("StageDriftedEnginesBackground after unload release = %+v, want Staged=[%s] Preempted=false", rep, modelID)
	}
}

func TestStageDriftedEnginesBackgroundTransientShouldYieldReportsPreempted(t *testing.T) {
	const (
		modelID = "qwen-transient-yield"
		piModel = "localmodels-lib/qwen-transient-yield"
	)
	slowScript := fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
			{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
		},
	}
	lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

	// Flip true once while staging is active, then immediately return false so
	// post-exit isBusy() sees false and relies on the watcher's yield latch.
	var triggerYield atomic.Bool
	shouldYield := func() bool {
		return triggerYield.CompareAndSwap(true, false)
	}

	done := make(chan EnginePrefetchReport, 1)
	go func() {
		done <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", shouldYield)
	}()

	waitForStageOnlyCall(t, fake, modelID, 1)
	triggerYield.Store(true)

	var rep EnginePrefetchReport
	select {
	case rep = <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("transient shouldYield did not preempt active --stage-only subprocess promptly")
	}
	if !rep.Preempted {
		t.Fatalf("expected transient shouldYield preemption to set Preempted=true, got %+v", rep)
	}
	if len(rep.Failed) != 0 {
		t.Fatalf("expected transient shouldYield preemption not to record Failed, got %+v", rep)
	}
	assertPrefetchPreemptZero(t, lib, "after transient shouldYield preemption")
}

func TestAcquireUseCheckedTransitionAndPrefetchConcurrencyStress(t *testing.T) {
	const (
		modelA = "qwen-stress-a"
		piA    = "localmodels-lib/qwen-stress-a"
		modelB = "qwen-stress-b"
		piB    = "localmodels-lib/qwen-stress-b"
	)
	lib, _ := newDriftedPrefetchTestLibrary(t, modelA, piA, fastStageDoneScript())
	lib.mu.Lock()
	lib.current.Models = append(lib.current.Models, wire.LocalModel{
		ID:      modelB,
		PiModel: piB,
		State:   "loaded",
		Engine:  "llama.cpp",
	})
	lib.mu.Unlock()

	var (
		wg         sync.WaitGroup
		stopStress atomic.Bool
		yieldFlag  atomic.Bool
		overlaySeq atomic.Uint64
	)

	// Transition workers toggling unload reservations and engine restart overlays.
	for worker := range 4 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			target := modelA
			if id%2 == 1 {
				target = modelB
			}
			for range 120 {
				if id < 2 {
					lib.mu.Lock()
					rel, err := lib.tryReserveUnloadLocked([]string{target}, false)
					lib.mu.Unlock()
					if err == nil {
						runtime.Gosched()
						rel()
					}
				} else {
					oid := overlaySeq.Add(1)
					lib.mu.Lock()
					if _, exists := lib.engineUpgrades[target]; !exists {
						lib.engineUpgrades[target] = &engineUpgradeOverlay{
							id:         oid,
							state:      engineUpgradeStateRestarting,
							restarting: true,
						}
						lib.mu.Unlock()
						runtime.Gosched()
						lib.mu.Lock()
						lib.clearEngineUpgradeOverlayLocked(target, oid)
					}
					lib.mu.Unlock()
				}
			}
		}(worker)
	}

	// AcquireUse / AcquireUseChecked workers exercising default, named, and
	// missing selectors with duplicate releases under heavy contention.
	selectors := []string{"", "pi-default", "default", piA, piB, "localmodels-lib/missing"}
	for worker := range 8 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := range 200 {
				sel := selectors[(id+i)%len(selectors)]
				if i%3 == 0 {
					rel := lib.AcquireUse(sel)
					runtime.Gosched()
					rel()
					rel()
					continue
				}
				_, rel, ok := lib.AcquireUseChecked(sel)
				if ok {
					runtime.Gosched()
				}
				rel()
				rel()
			}
		}(worker)
	}

	// Background prefetch and observer workers checking lock/race cleanliness.
	var prefetchWG sync.WaitGroup
	for worker := range 3 {
		prefetchWG.Add(1)
		go func(id int) {
			defer prefetchWG.Done()
			for !stopStress.Load() {
				if id == 0 {
					yieldFlag.Store(!yieldFlag.Load())
					_ = lib.StageDriftedEnginesBackground(t.Context(), "darwin", yieldFlag.Load)
				} else if id == 1 {
					_ = lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
				} else {
					_ = lib.ActiveInferenceLeaseCount()
					_ = lib.ActiveJobCount()
					_ = lib.HasPendingUnload()
					_ = lib.IsModelLoadedReady(piA)
					lib.mu.Lock()
					_ = lib.isBackgroundPrefetchBlockedLocked()
					if lib.prefetchUserPreempt < 0 {
						t.Errorf("prefetchUserPreempt underflowed to %d", lib.prefetchUserPreempt)
					}
					lib.mu.Unlock()
				}
				runtime.Gosched()
			}
		}(worker)
	}

	wg.Wait()
	stopStress.Store(true)
	prefetchWG.Wait()

	// All leases, transitions, and prefetch preemption holds must settle to 0.
	if got := lib.ActiveInferenceLeaseCount(); got != 0 {
		t.Fatalf("final ActiveInferenceLeaseCount = %d, want 0", got)
	}
	if got := lib.ActiveJobCount(); got != 0 {
		t.Fatalf("final ActiveJobCount = %d, want 0", got)
	}
	if lib.HasPendingUnload() {
		t.Fatal("final HasPendingUnload = true, want false")
	}
	assertPrefetchPreemptZero(t, lib, "after concurrency stress settled")

	// Clear any staged marker recorded during the stress loop and prove
	// background engine prefetch is completely unblocked afterwards.
	lib.mu.Lock()
	clear(lib.stagedPrefetchTargets)
	lib.mu.Unlock()

	rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
	if rep.Preempted {
		t.Fatalf("StageDriftedEnginesBackground remained preempted after stress settled: %+v", rep)
	}
	if len(rep.Staged) != 1 || rep.Staged[0] != modelA {
		t.Fatalf("StageDriftedEnginesBackground after stress staged = %v, want [%s] (report=%+v)", rep.Staged, modelA, rep)
	}
}

func TestStopAllCancelsPrefetchAndBlocksAcquireUseChecked(t *testing.T) {
	t.Run("cancels_in_flight_prefetch_and_blocks_concurrent_leases", func(t *testing.T) {
		const (
			modelID = "qwen-stopall-preempt"
			piModel = "localmodels-lib/qwen-stopall-preempt"
		)
		slowScript := fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
				{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
			},
		}
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

		prefetchDone := make(chan EnginePrefetchReport, 1)
		go func() {
			prefetchDone <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		}()
		waitForStageOnlyCall(t, fake, modelID, 1)

		endStop := lib.beginStopAll()
		select {
		case rep := <-prefetchDone:
			if !rep.Preempted {
				endStop()
				t.Fatalf("expected beginStopAll to cancel in-flight prefetch with Preempted=true, got %+v", rep)
			}
			if len(rep.Failed) != 0 {
				endStop()
				t.Fatalf("expected cancelled prefetch not to record Failed, got %+v", rep)
			}
		case <-time.After(3 * time.Second):
			endStop()
			t.Fatal("beginStopAll did not cancel in-flight --stage-only prefetch promptly")
		}

		var wg sync.WaitGroup
		var granted atomic.Int32
		selectors := []string{"", "pi-default", "default", piModel}
		for worker := range 8 {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				for i := range 32 {
					sel := selectors[(id+i)%len(selectors)]
					if _, rel, ok := lib.AcquireUseChecked(sel); ok {
						granted.Add(1)
						rel()
					}
					noop := lib.AcquireUse(sel)
					noop()
				}
			}(worker)
		}
		wg.Wait()
		if got := granted.Load(); got != 0 {
			endStop()
			t.Fatalf("AcquireUseChecked granted %d leases while StopAll was active, want 0", got)
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			endStop()
			t.Fatalf("ActiveInferenceLeaseCount during StopAll = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "while StopAll is active")

		// Prefetch must also fail closed while stoppingCount > 0.
		if rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil); !rep.Preempted {
			endStop()
			t.Fatalf("expected prefetch blocked while StopAll is active, got %+v", rep)
		}

		endStop()
		assertPrefetchPreemptZero(t, lib, "after StopAll finished")

		// After StopAll settles, normal leases and prefetch work again.
		fake.script("upgrade", fastStageDoneScript())
		rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		if rep.Preempted || len(rep.Staged) != 1 || rep.Staged[0] != modelID {
			t.Fatalf("StageDriftedEnginesBackground after StopAll = %+v, want Staged=[%s]", rep, modelID)
		}
	})

	t.Run("rejects_cold_disk_lease_when_stop_gen_advances_across_unlock", func(t *testing.T) {
		const (
			modelID = "qwen-disk-stopgen"
			piModel = "localmodels-lib/qwen-disk-stopgen"
		)
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())
		fake.write(runtimeIndexFilename, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []map[string]any{
				{
					"id":       modelID,
					"state":    "loaded",
					"pi_model": piModel,
					"engine":   "llama.cpp",
				},
			},
		})

		lib.mu.Lock()
		lib.current = nil
		lib.testAfterDiskLookup = func() {
			// Complete a full StopAll cycle while AcquireUseChecked is unlocked
			// for disk lookup so stoppingCount returns to 0 while stopGen bumps.
			end := lib.beginStopAll()
			end()
		}
		lib.mu.Unlock()

		leasedModel, rel, ok := lib.AcquireUseChecked(piModel)
		if ok || leasedModel != "" {
			rel()
			t.Fatalf("AcquireUseChecked across stopGen bump = (%q, _, %v), want (\"\", _, false)", leasedModel, ok)
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after stopGen rejection = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after stopGen rejection on cold disk lookup")

		// Without an intervening StopAll, the same cold disk lookup succeeds cleanly.
		lib.mu.Lock()
		lib.testAfterDiskLookup = nil
		lib.mu.Unlock()
		leasedModel, rel, ok = lib.AcquireUseChecked(piModel)
		if !ok || leasedModel != NormalizeLocalPiModel(piModel) {
			t.Fatalf("AcquireUseChecked after clearing hook = (%q, _, %v), want (%q, _, true)", leasedModel, ok, NormalizeLocalPiModel(piModel))
		}
		rel()
		assertPrefetchPreemptZero(t, lib, "after releasing cold disk lease")
	})

	t.Run("full_stop_all_cancels_prefetch_and_leaves_preempt_zero", func(t *testing.T) {
		const (
			modelID = "qwen-full-stopall"
			piModel = "localmodels-lib/qwen-full-stopall"
		)
		slowScript := fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
				{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
			},
		}
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)
		fake.write("stack-down-all.json", map[string]any{
			"schema": stackDownSchema,
			"scope":  "all",
			"ok":     true,
			"parts": []any{
				map[string]any{"name": modelID, "task": "library", "action": "stopped", "detail": ""},
			},
			"notes": []any{},
			"subsystems": map[string]any{
				"stack":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
				"library":  map[string]any{"stopped": []any{modelID}, "skipped": []any{}, "errors": []any{}},
				"sidecars": map[string]any{"stopped": []any{}, "skipped": []any{"speech", "tts"}, "errors": []any{}},
			},
		})

		prefetchDone := make(chan EnginePrefetchReport, 1)
		go func() {
			prefetchDone <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		}()
		waitForStageOnlyCall(t, fake, modelID, 1)

		res, err := lib.StopAll(t.Context(), StopOptions{Timeout: 5 * time.Second})
		if err != nil || !res.OK {
			t.Fatalf("StopAll = (%+v, %v), want OK", res, err)
		}
		select {
		case rep := <-prefetchDone:
			if !rep.Preempted {
				t.Fatalf("expected StopAll to preempt background prefetch, got %+v", rep)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("StopAll did not cancel in-flight prefetch promptly")
		}
		assertPrefetchPreemptZero(t, lib, "after full StopAll")
	})
}

func TestAcquireUseCheckedPanicDoesNotLeakLeasesOrPreempt(t *testing.T) {
	t.Run("panicking_now_on_multi_model_release", func(t *testing.T) {
		const (
			modelA = "qwen-panic-now-a"
			piA    = "localmodels-lib/qwen-panic-now-a"
			modelB = "qwen-panic-now-b"
			piB    = "localmodels-lib/qwen-panic-now-b"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelA, piA, fastStageDoneScript())
		lib.mu.Lock()
		lib.current.Models = append(lib.current.Models, wire.LocalModel{
			ID:      modelB,
			PiModel: piB,
			State:   "loaded",
			Engine:  "llama.cpp",
		})
		lib.mu.Unlock()

		_, release, ok := lib.AcquireUseChecked("")
		if !ok {
			t.Fatal("AcquireUseChecked(\"\") failed for two loaded models")
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 2 {
			t.Fatalf("ActiveInferenceLeaseCount before panic release = %d, want 2", got)
		}

		lib.mu.Lock()
		lib.now = func() time.Time { panic("injected clock panic") }
		lib.mu.Unlock()

		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			release()
		}()
		if !panicked {
			t.Fatal("expected release() to propagate injected l.now() panic")
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after panicking now() = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after panicking now() on multi-model release")

		// A duplicate release after panic must remain a safe no-op.
		release()
		assertPrefetchPreemptZero(t, lib, "after duplicate release post-panic")

		// Restore clock and confirm background prefetch is not starved.
		lib.mu.Lock()
		lib.now = time.Now
		lib.mu.Unlock()
		rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		if rep.Preempted || len(rep.Staged) != 1 || rep.Staged[0] != modelA {
			t.Fatalf("StageDriftedEnginesBackground after panicking release = %+v, want Staged=[%s]", rep, modelA)
		}
	})

	t.Run("panicking_preempt_hook_during_acquire_rolls_back_all_leases", func(t *testing.T) {
		const (
			modelA = "qwen-panic-acquire-a"
			piA    = "localmodels-lib/qwen-panic-acquire-a"
			modelB = "qwen-panic-acquire-b"
			piB    = "localmodels-lib/qwen-panic-acquire-b"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelA, piA, fastStageDoneScript())
		lib.mu.Lock()
		lib.current.Models = append(lib.current.Models, wire.LocalModel{
			ID:      modelB,
			PiModel: piB,
			State:   "loaded",
			Engine:  "llama.cpp",
		})
		lib.idlePreempt[modelA] = []*idleWarmupHandle{
			{cancel: func() { panic("injected idle-preempt cancel panic") }},
		}
		lib.mu.Unlock()

		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			_, _, _ = lib.AcquireUseChecked("")
		}()
		if !panicked {
			t.Fatal("expected AcquireUseChecked to propagate injected preempt cancel panic")
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after panicking acquire hook = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after panicking preempt cancel hook during acquire")
	})

	t.Run("panicking_publish_hook_during_deferred_upgrade_release_cleans_up", func(t *testing.T) {
		const (
			modelA = "qwen-panic-pub-a"
			piA    = "localmodels-lib/qwen-panic-pub-a"
			modelB = "qwen-panic-pub-b"
			piB    = "localmodels-lib/qwen-panic-pub-b"
		)
		lib, fake := newDriftedPrefetchTestLibrary(t, modelA, piA, fastStageDoneScript())
		lib.mu.Lock()
		lib.current.Models = append(lib.current.Models, wire.LocalModel{
			ID:      modelB,
			PiModel: piB,
			State:   "loaded",
			Engine:  "llama.cpp",
		})
		lib.mu.Unlock()

		_, release, ok := lib.AcquireUseChecked("")
		if !ok {
			t.Fatal("AcquireUseChecked(\"\") failed")
		}

		var publishPanics atomic.Int32
		lib.mu.Lock()
		lib.pendingEngineUpgrades[modelA] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelA, DeferUntilIdle: true},
			staged: true,
		}
		lib.mu.Unlock()
		lib.publish = func(wire.LocalModelsSnapshot) {
			publishPanics.Add(1)
			panic("injected publish panic")
		}

		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			release()
		}()
		if panicked {
			t.Fatal("expected publishSafely to contain injected publish panic during release()")
		}
		if got := publishPanics.Load(); got < 1 {
			t.Fatalf("injected publish panics = %d, want >= 1", got)
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after panicking publish = %d, want 0", got)
		}
		waitFor(t, "staged deferred upgrade completes cleanly after contained publish panic", func() bool {
			lib.mu.Lock()
			clean := len(lib.engineUpgrades) == 0 &&
				len(lib.jobs) == 0 &&
				len(lib.activeUpgradeModels) == 0 &&
				len(lib.pendingEngineUpgrades) == 0 &&
				lib.activePreLaunch == 0
			lib.mu.Unlock()
			return clean && !lib.HasPendingUnload() && lib.ActiveJobCount() == 0
		})
		if swaps := len(callsWithPrefix(fake, "upgrade ")) - countStageOnlyCalls(fake, modelA); swaps < 1 {
			t.Fatalf("swap calls after contained publish panic = %d, want >= 1; calls=%v", swaps, fake.calls())
		}
		assertPrefetchPreemptZero(t, lib, "after panicking publish on deferred upgrade release")
	})
}

func TestUnstagedDeferredEngineUpgradeHandoffBlocksBackgroundPrefetch(t *testing.T) {
	t.Run("continuous_occupancy_across_unstaged_handoff_and_pre_accept", func(t *testing.T) {
		const (
			modelID = "qwen-upgrade-handoff"
			piModel = "localmodels-lib/qwen-upgrade-handoff"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		// Hold upgrade-stage before emitting stage_start so the subprocess is
		// spawned and leavePreLaunch has returned while superviseEngineUpgrade
		// has not yet populated lib.engineUpgrades[modelID].
		preAcceptGate := filepath.Join(fake.state, "gate-pre-accept")
		if err := os.WriteFile(preAcceptGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{WaitFile: "gate-pre-accept", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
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
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		lib.Refresh(t.Context())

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
			t.Fatalf("Act(upgrade_engine, defer_until_idle) = (%+v, %v), want accepted", refusal, answered)
		}

		// Hammer StageDriftedEnginesBackground concurrently across the lease
		// release handoff and while the unstaged upgrade waits before stage_start.
		var stopHammer atomic.Bool
		var slipped atomic.Int32
		var hammerWG sync.WaitGroup
		for range 6 {
			hammerWG.Add(1)
			go func() {
				defer hammerWG.Done()
				for !stopHammer.Load() {
					rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
					if !rep.Preempted || len(rep.Staged) > 0 {
						slipped.Add(1)
					}
					runtime.Gosched()
				}
			}()
		}

		releaseLease()
		waitForStageOnlyCall(t, fake, modelID, 1)

		// Even after leavePreLaunch has returned and before stage_start arrives,
		// background prefetch must remain deterministically blocked.
		waitFor(t, "launcher exited pre-launch while upgrade awaits stage_start", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.activePreLaunch == 0 && lib.activeUpgradeLaunches > 0
		})
		if rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil); !rep.Preempted {
			_ = os.Remove(preAcceptGate)
			stopHammer.Store(true)
			hammerWG.Wait()
			t.Fatalf("background prefetch slipped in before stage_start: %+v", rep)
		}

		stopHammer.Store(true)
		hammerWG.Wait()
		if got := slipped.Load(); got != 0 {
			_ = os.Remove(preAcceptGate)
			t.Fatalf("background prefetch slipped through handoff %d times, want 0", got)
		}
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			_ = os.Remove(preAcceptGate)
			t.Fatalf("expected exactly 1 --stage-only call (the deferred upgrade), got %d; calls=%v", got, fake.calls())
		}

		_ = os.Remove(preAcceptGate)
		waitFor(t, "deferred unstaged upgrade completes", func() bool {
			row := modelState(record.last(), modelID)
			return row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		waitCtx, cancelWait := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancelWait()
		if err := lib.WaitPendingUnloads(waitCtx); err != nil {
			t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
		}
		if got := lib.ActiveJobCount(); got != 0 {
			t.Fatalf("final ActiveJobCount = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after deferred unstaged upgrade completed")
	})

	t.Run("delayed_publish_observes_cleared_swap_barrier_and_zero_active_jobs", func(t *testing.T) {
		const (
			modelID = "qwen-upgrade-delayed-publish"
			piModel = "localmodels-lib/qwen-upgrade-delayed-publish"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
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
		publishEntered := make(chan struct{})
		releasePublish := make(chan struct{})
		var (
			gatedOnce         sync.Once
			publishSawActive  atomic.Int32
			publishSawPending atomic.Bool
			lib               *Library
		)
		lib = New(Options{
			Tool:             &fake.tool,
			Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PYTHONHOME": "/elsewhere", "PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			RuntimeChanged:   record.runtimeChanged,
			ProgressInterval: 10 * time.Millisecond,
			Publish: func(snap wire.LocalModelsSnapshot) {
				record.publish(snap)
				if row := modelState(snap, modelID); row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available {
					gatedOnce.Do(func() {
						publishSawActive.Store(int32(lib.ActiveJobCount()))
						publishSawPending.Store(lib.HasPendingUnload())
						close(publishEntered)
						select {
						case <-releasePublish:
						case <-t.Context().Done():
						}
					})
				}
			},
		})
		t.Cleanup(func() {
			select {
			case <-releasePublish:
			default:
				close(releasePublish)
			}
			lib.Close()
		})

		lib.Refresh(t.Context())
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
			t.Fatalf("Act(upgrade_engine, defer_until_idle) = (%+v, %v), want accepted", refusal, answered)
		}

		releaseLease()

		select {
		case <-publishEntered:
		case <-time.After(15 * time.Second):
			t.Fatal("timed out waiting for gated final upgrade Publish callback")
		}

		// Even while the final Publish callback is still blocked, the swap
		// unload barrier must already be cleared so ActiveJobCount is 0,
		// WaitPendingUnloads returns immediately, and leases can be acquired.
		if got := publishSawActive.Load(); got != 0 {
			t.Fatalf("ActiveJobCount inside final Publish = %d, want 0", got)
		}
		if publishSawPending.Load() {
			t.Fatal("HasPendingUnload inside final Publish = true, want false")
		}
		if got := lib.ActiveJobCount(); got != 0 {
			t.Fatalf("ActiveJobCount while final Publish blocked = %d, want 0", got)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload while final Publish blocked = true, want false")
		}
		waitCtx, cancelWait := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancelWait()
		if err := lib.WaitPendingUnloads(waitCtx); err != nil {
			t.Fatalf("WaitPendingUnloads while final Publish blocked returned %v, want nil", err)
		}
		_, relAfter, granted := lib.AcquireUseChecked(piModel)
		if !granted {
			t.Fatalf("AcquireUseChecked(%q) while final Publish blocked = false, want true", piModel)
		}
		relAfter()

		close(releasePublish)
		assertPrefetchPreemptZero(t, lib, "after delayed final publish unblocked")
	})

	t.Run("enter_pre_launch_cancels_in_flight_background_prefetch", func(t *testing.T) {
		const (
			modelID = "qwen-prelaunch-cancel-prefetch"
			piModel = "localmodels-lib/qwen-prelaunch-cancel-prefetch"
		)
		slowScript := fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
				{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
			},
		}
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

		done := make(chan EnginePrefetchReport, 1)
		go func() {
			done <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		}()
		waitForStageOnlyCall(t, fake, modelID, 1)

		_, _, refusal := lib.enterPreLaunch()
		if refusal != nil {
			t.Fatalf("enterPreLaunch() refused unexpectedly: %+v", refusal)
		}
		defer func() {
			lib.leavePreLaunch()
			lib.wg.Done()
		}()

		select {
		case rep := <-done:
			if !rep.Preempted {
				t.Fatalf("expected enterPreLaunch to cancel in-flight prefetch, got %+v", rep)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("enterPreLaunch did not cancel in-flight --stage-only prefetch promptly")
		}
	})
}

func TestStageDriftedEnginesBackgroundDuplicateCallDoesNotConsumeOneShotShouldYield(t *testing.T) {
	const (
		modelID = "qwen-dup-oneshot"
		piModel = "localmodels-lib/qwen-dup-oneshot"
	)
	slowScript := fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
			{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
		},
	}
	lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

	dupsDone := make(chan struct{})
	closeDupsDone := sync.OnceFunc(func() { close(dupsDone) })
	t.Cleanup(closeDupsDone)

	var oneShot atomic.Bool
	var primaryConsumed atomic.Bool
	var dupInvocations atomic.Int32

	primaryShouldYield := func() bool {
		// Wait until all concurrent duplicate callers have returned before
		// allowing the primary's periodic yield watcher to consume oneShot and
		// clear prefetchActive; otherwise scheduling lag (such as on Windows CI)
		// can let a straggling duplicate miss deduplication and launch a new
		// 30s primary pass.
		select {
		case <-dupsDone:
		default:
			return false
		}
		if oneShot.CompareAndSwap(true, false) {
			primaryConsumed.Store(true)
			return true
		}
		return false
	}
	dupShouldYield := func() bool {
		dupInvocations.Add(1)
		return oneShot.CompareAndSwap(true, false)
	}

	primaryDone := make(chan EnginePrefetchReport, 1)
	go func() {
		primaryDone <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", primaryShouldYield)
	}()
	waitForStageOnlyCall(t, fake, modelID, 1)

	// Arm the one-shot CAS signal and fire concurrent duplicate callers sharing
	// the same signal; duplicates must deduplicate under l.mu BEFORE calling
	// shouldYield so the in-flight primary task consumes the signal.
	oneShot.Store(true)
	var dupWG sync.WaitGroup
	for range 16 {
		dupWG.Add(1)
		go func() {
			defer dupWG.Done()
			rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", dupShouldYield)
			if !rep.Preempted {
				t.Errorf("duplicate StageDriftedEnginesBackground = %+v, want Preempted=true", rep)
			}
		}()
	}
	dupWG.Wait()
	closeDupsDone()

	if got := dupInvocations.Load(); got != 0 {
		t.Fatalf("duplicate callers invoked shouldYield %d times, want 0", got)
	}

	select {
	case rep := <-primaryDone:
		if !rep.Preempted {
			t.Fatalf("primary prefetch report = %+v, want Preempted=true", rep)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("primary prefetch did not observe one-shot shouldYield signal")
	}
	if !primaryConsumed.Load() {
		t.Fatal("expected in-flight primary prefetch task to consume the one-shot CAS signal")
	}
	assertPrefetchPreemptZero(t, lib, "after duplicate one-shot yield test")
}

func TestDeferredPrefixWarmupRetrySkipsUnloadingRestartingAndStoppedModels(t *testing.T) {
	const (
		modelA = "omlx-stale-a"
		piA    = "localmodels-lib/omlx-stale-a"
		modelB = "omlx-stale-b"
		piB    = "localmodels-lib/omlx-stale-b"
	)

	newTwoOMLXLib := func(t *testing.T) (*Library, map[string]prefixWarmupFingerprint, *wire.LocalModelsSnapshot, func() map[string]int, <-chan string) {
		t.Helper()
		var warmedMu sync.Mutex
		warmed := make(map[string]int)
		warmedCh := make(chan string, 8)
		lib := New(Options{
			WarmupOMLXPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
				warmedMu.Lock()
				warmed[target.ModelID]++
				warmedMu.Unlock()
				warmedCh <- target.ModelID
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		now := time.Now()
		snap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelA,
					PiModel:  piA,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18201/v1"},
				},
				{
					ID:       modelB,
					PiModel:  piB,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18202/v1"},
				},
			},
		}
		fpA := prefixWarmupFingerprintFor(snap.ToolVersion, PrefixWarmupTarget{
			ModelID:         modelA,
			PiModel:         piA,
			Engine:          EngineOMLX,
			WarmupMode:      PrefixWarmupModeOMLXPrefill,
			EndpointBaseURL: "http://127.0.0.1:18201/v1",
		})
		fpB := prefixWarmupFingerprintFor(snap.ToolVersion, PrefixWarmupTarget{
			ModelID:         modelB,
			PiModel:         piB,
			Engine:          EngineOMLX,
			WarmupMode:      PrefixWarmupModeOMLXPrefill,
			EndpointBaseURL: "http://127.0.0.1:18202/v1",
		})
		lib.mu.Lock()
		lib.current = snap
		lib.prefixWarmupRetries[modelA] = prefixWarmupRetryState{
			fp:           fpA,
			attempts:     1,
			nextRetryAt:  now.Add(-time.Second),
			stopGen:      lib.stopGen,
			awaitingIdle: true,
		}
		lib.prefixWarmupRetries[modelB] = prefixWarmupRetryState{
			fp:           fpB,
			attempts:     1,
			nextRetryAt:  now.Add(-time.Second),
			stopGen:      lib.stopGen,
			awaitingIdle: true,
		}
		lib.mu.Unlock()

		readWarmed := func() map[string]int {
			warmedMu.Lock()
			defer warmedMu.Unlock()
			out := make(map[string]int, len(warmed))
			for k, v := range warmed {
				out[k] = v
			}
			return out
		}
		return lib, map[string]prefixWarmupFingerprint{modelA: fpA, modelB: fpB}, snap, readWarmed, warmedCh
	}

	t.Run("skips_unloading_model_and_warms_healthy_peer", func(t *testing.T) {
		lib, targets, _, readWarmed, warmedCh := newTwoOMLXLib(t)
		lib.mu.Lock()
		releaseUnload, err := lib.tryReserveUnloadLocked([]string{modelA}, false)
		stopGen := lib.stopGen
		lib.mu.Unlock()
		if err != nil {
			t.Fatalf("tryReserveUnloadLocked failed: %v", err)
		}
		defer releaseUnload()

		lib.reconcileIdleDeferredPrefixWarmupRetries(targets, stopGen)
		select {
		case id := <-warmedCh:
			if id != modelB {
				t.Fatalf("unexpected warmed model %q, want only %q", id, modelB)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for healthy peer warmup")
		}
		waitFor(t, "warmup goroutines settled", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupInFlight) == 0
		})
		counts := readWarmed()
		if counts[modelA] != 0 || counts[modelB] != 1 {
			t.Fatalf("warmed counts = %v, want modelA=0 modelB=1", counts)
		}
	})

	t.Run("skips_restarting_model_and_warms_healthy_peer", func(t *testing.T) {
		lib, targets, staleSnap, readWarmed, warmedCh := newTwoOMLXLib(t)
		staleCopy := cloneSnapshot(*staleSnap)
		lib.mu.Lock()
		lib.engineUpgrades[modelA] = &engineUpgradeOverlay{
			id:         99,
			state:      engineUpgradeStateRestarting,
			restarting: true,
		}
		stopGen := lib.stopGen
		lib.mu.Unlock()

		// Both live retry and direct stale-snapshot reconcile must skip modelA.
		lib.reconcileIdleDeferredPrefixWarmupRetries(targets, stopGen)
		lib.reconcilePrefixWarmups(&staleCopy, stopGen)
		select {
		case id := <-warmedCh:
			if id != modelB {
				t.Fatalf("unexpected warmed model %q, want only %q", id, modelB)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for healthy peer warmup")
		}
		waitFor(t, "warmup goroutines settled", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupInFlight) == 0
		})
		counts := readWarmed()
		if counts[modelA] != 0 || counts[modelB] != 1 {
			t.Fatalf("warmed counts = %v, want modelA=0 modelB=1", counts)
		}
	})

	t.Run("skips_model_that_transitioned_to_idle_in_live_snapshot", func(t *testing.T) {
		lib, targets, _, readWarmed, warmedCh := newTwoOMLXLib(t)
		lib.mu.Lock()
		lib.current.Models[0].State = "idle"
		stopGen := lib.stopGen
		lib.mu.Unlock()

		lib.reconcileIdleDeferredPrefixWarmupRetries(targets, stopGen)
		select {
		case id := <-warmedCh:
			if id != modelB {
				t.Fatalf("unexpected warmed model %q, want only %q", id, modelB)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for healthy peer warmup")
		}
		waitFor(t, "warmup goroutines settled", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupInFlight) == 0
		})
		counts := readWarmed()
		if counts[modelA] != 0 || counts[modelB] != 1 {
			t.Fatalf("warmed counts = %v, want modelA=0 modelB=1", counts)
		}
	})

	t.Run("skips_all_models_during_and_after_stop_all", func(t *testing.T) {
		lib, targets, _, readWarmed, _ := newTwoOMLXLib(t)
		lib.mu.Lock()
		staleStopGen := lib.stopGen
		lib.mu.Unlock()

		endStop := lib.beginStopAll()
		lib.reconcileIdleDeferredPrefixWarmupRetries(targets, staleStopGen)
		endStop()
		// Even after stoppingCount returns to 0, staleStopGen must not fire.
		lib.reconcileIdleDeferredPrefixWarmupRetries(targets, staleStopGen)

		counts := readWarmed()
		if counts[modelA] != 0 || counts[modelB] != 0 {
			t.Fatalf("warmed counts after StopAll = %v, want all 0", counts)
		}
	})
}

func TestStageDriftedEnginesBackgroundPanickingAndBlockingShouldYield(t *testing.T) {
	t.Run("panicking_before_stage_recovers_and_preempts", func(t *testing.T) {
		const (
			modelID = "qwen-yield-panic-before"
			piModel = "localmodels-lib/qwen-yield-panic-before"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())

		rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", func() bool {
			panic("injected pre-stage shouldYield panic")
		})
		if !rep.Preempted {
			t.Fatalf("expected panicking shouldYield to preempt safely, got %+v", rep)
		}
		assertPrefetchPreemptZero(t, lib, "after pre-stage panicking shouldYield")
	})

	t.Run("panicking_in_watcher_recovers_and_preempts_without_crash", func(t *testing.T) {
		const (
			modelID = "qwen-yield-panic-watcher"
			piModel = "localmodels-lib/qwen-yield-panic-watcher"
		)
		slowScript := fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
				{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
			},
		}
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

		var armPanic atomic.Bool
		done := make(chan EnginePrefetchReport, 1)
		go func() {
			done <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", func() bool {
				if armPanic.Load() {
					panic("injected watcher shouldYield panic")
				}
				return false
			})
		}()
		waitForStageOnlyCall(t, fake, modelID, 1)
		armPanic.Store(true)

		select {
		case rep := <-done:
			if !rep.Preempted || len(rep.Failed) != 0 {
				t.Fatalf("expected panicking watcher to preempt without Failed, got %+v", rep)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("panicking watcher did not preempt active --stage-only promptly")
		}
		assertPrefetchPreemptZero(t, lib, "after watcher panicking shouldYield")
	})

	t.Run("blocking_in_watcher_does_not_stall_cancel_join", func(t *testing.T) {
		const (
			modelID = "qwen-yield-block-watcher"
			piModel = "localmodels-lib/qwen-yield-block-watcher"
		)
		slowScript := fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
				{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
			},
		}
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		var armBlock atomic.Bool
		blockedInWatcher := make(chan struct{})
		unblockWatcher := make(chan struct{})
		var blockOnce sync.Once
		defer close(unblockWatcher)

		done := make(chan EnginePrefetchReport, 1)
		go func() {
			done <- lib.StageDriftedEnginesBackground(ctx, "darwin", func() bool {
				if armBlock.Load() {
					blockOnce.Do(func() { close(blockedInWatcher) })
					<-unblockWatcher
					return true
				}
				return false
			})
		}()
		waitForStageOnlyCall(t, fake, modelID, 1)
		armBlock.Store(true)

		select {
		case <-blockedInWatcher:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for watcher to enter blocking shouldYield")
		}

		// Cancel while shouldYield is still blocked; StageDriftedEnginesBackground
		// must return promptly without waiting for unblockWatcher.
		cancel()
		select {
		case rep := <-done:
			if !rep.Preempted || len(rep.Failed) != 0 {
				t.Fatalf("expected cancelled blocking watcher to preempt cleanly, got %+v", rep)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("blocking shouldYield stalled post-cancel join")
		}
		assertPrefetchPreemptZero(t, lib, "after blocking watcher detached on cancel")
	})

	t.Run("blocking_before_stage_unblocks_promptly_on_cancel", func(t *testing.T) {
		const (
			modelID = "qwen-yield-block-before"
			piModel = "localmodels-lib/qwen-yield-block-before"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		entered := make(chan struct{})
		unblock := make(chan struct{})
		var once sync.Once
		defer close(unblock)

		done := make(chan EnginePrefetchReport, 1)
		go func() {
			done <- lib.StageDriftedEnginesBackground(ctx, "darwin", func() bool {
				once.Do(func() { close(entered) })
				<-unblock
				return false
			})
		}()

		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for pre-stage shouldYield to block")
		}

		cancel()
		select {
		case rep := <-done:
			if !rep.Preempted {
				t.Fatalf("expected cancelled pre-stage blocking shouldYield to preempt, got %+v", rep)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("blocking pre-stage shouldYield stalled cancel")
		}
		assertPrefetchPreemptZero(t, lib, "after blocking pre-stage shouldYield cancelled")
	})
}

func TestAcquireUseCheckedRejectsStaleLeaseAfterFullStopAllDuringPreemptCancel(t *testing.T) {
	t.Run("full_stop_all_completes_during_unlocked_preempt_cancel", func(t *testing.T) {
		for _, selector := range []string{"localmodels-lib/qwen-preempt-stopall", ""} {
			name := "named"
			if selector == "" {
				name = "default"
			}
			t.Run(name, func(t *testing.T) {
				const (
					modelID     = "qwen-preempt-stopall"
					piModel     = "localmodels-lib/qwen-preempt-stopall"
					endpointURL = "http://127.0.0.1:18301/v1"
				)
				lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())
				fake.write("stack-down-all.json", map[string]any{
					"schema": stackDownSchema,
					"scope":  "all",
					"ok":     true,
					"parts": []any{
						map[string]any{"name": modelID, "task": "library", "action": "stopped", "detail": ""},
					},
					"notes": []any{},
					"subsystems": map[string]any{
						"stack":    map[string]any{"stopped": []any{}, "skipped": []any{}, "errors": []any{}},
						"library":  map[string]any{"stopped": []any{modelID}, "skipped": []any{}, "errors": []any{}},
						"sidecars": map[string]any{"stopped": []any{}, "skipped": []any{"speech", "tts"}, "errors": []any{}},
					},
				})

				var stopErr error
				var stopOK bool
				var stoppingAfter int
				var stopGenAfter uint64
				lib.mu.Lock()
				lib.current.Models[0].Endpoint = &wire.LocalModelEndpoint{BaseURL: endpointURL}
				lib.observePiModelLocked(modelID, piModel, endpointURL)
				startStopGen := lib.stopGen
				lib.idlePreempt[modelID] = []*idleWarmupHandle{
					{
						cancel: func() {
							res, err := lib.StopAll(t.Context(), StopOptions{Timeout: 5 * time.Second})
							stopOK, stopErr = res.OK, err
							lib.mu.Lock()
							stoppingAfter = lib.stoppingCount
							stopGenAfter = lib.stopGen
							lib.mu.Unlock()
						},
					},
				}
				lib.mu.Unlock()

				leasedModel, release, ok := lib.AcquireUseChecked(selector)
				if stopErr != nil || !stopOK {
					if ok {
						release()
					}
					t.Fatalf("StopAll inside preempt cancel = (ok=%v, err=%v), want ok/nil", stopOK, stopErr)
				}
				if stoppingAfter != 0 || stopGenAfter <= startStopGen {
					if ok {
						release()
					}
					t.Fatalf("expected full StopAll completion (stoppingCount=%d stopGen=%d startStopGen=%d)", stoppingAfter, stopGenAfter, startStopGen)
				}
				if ok || leasedModel != "" {
					release()
					t.Fatalf("AcquireUseChecked(%q) after full StopAll during preempt cancel = (%q, _, %v), want (\"\", _, false)", selector, leasedModel, ok)
				}
				release()
				release()
				if got := lib.ActiveInferenceLeaseCount(); got != 0 {
					t.Fatalf("ActiveInferenceLeaseCount after stale lease rejection = %d, want 0", got)
				}
				assertPrefetchPreemptZero(t, lib, "after stale lease rejected post-StopAll")
			})
		}
	})

	t.Run("model_reloaded_or_idled_during_unlocked_preempt_cancel", func(t *testing.T) {
		const (
			modelID     = "qwen-preempt-epoch"
			piModel     = "localmodels-lib/qwen-preempt-epoch"
			endpointURL = "http://127.0.0.1:18302/v1"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())
		lib.mu.Lock()
		lib.current.Models[0].Endpoint = &wire.LocalModelEndpoint{BaseURL: endpointURL}
		lib.observePiModelLocked(modelID, piModel, endpointURL)
		lib.idlePreempt[modelID] = []*idleWarmupHandle{
			{
				cancel: func() {
					// Simulate an unload+reload changing the continuous load identity
					// without bumping stopGen while AcquireUseChecked is unlocked.
					lib.mu.Lock()
					lib.current.Models[0].Endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18399/v1"}
					lib.observePiModelLocked(modelID, piModel, "http://127.0.0.1:18399/v1")
					lib.mu.Unlock()
				},
			},
		}
		lib.mu.Unlock()

		leasedModel, release, ok := lib.AcquireUseChecked(piModel)
		if ok || leasedModel != "" {
			release()
			t.Fatalf("AcquireUseChecked after epoch swap during preempt cancel = (%q, _, %v), want (\"\", _, false)", leasedModel, ok)
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after epoch mismatch = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after epoch mismatch during preempt cancel")
	})
}

func TestEngineUpgradeErrorHoldsOccupancyUntilChildExits(t *testing.T) {
	t.Run("direct_stage_only_error_blocks_second_stage_only_until_child_exits", func(t *testing.T) {
		const (
			modelID = "qwen-upgrade-err-direct"
			piModel = "localmodels-lib/qwen-upgrade-err-direct"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		exitGate := filepath.Join(fake.state, "gate-direct-error-exit")
		if err := os.WriteFile(exitGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(exitGate) })

		// Emit an immediate error event, then hold the child process open until
		// exitGate is removed so we can deterministically verify occupancy while
		// the failing child is still tearing down.
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","code":"DOWNLOAD_FAILED","detail":"staging mirror interrupted"}`)},
				{WaitFile: "gate-direct-error-exit", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false,"upgraded":[],"failed":["` + modelID + `"],"rolled_back":[]}`)},
			},
		})

		record := &recorder{}
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		lib.Refresh(t.Context())

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal == nil || refusal.Code != "DOWNLOAD_FAILED" {
			t.Fatalf("Act(upgrade_engine) = (%+v, %v), want DOWNLOAD_FAILED refusal", refusal, answered)
		}

		// Even though the error refusal was delivered, child #1 has not exited.
		// Occupancy must remain held and block both background prefetch and any
		// second direct upgrade --stage-only call.
		waitFor(t, "pre-launch exited while upgrade launch slot stays held", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 1 && lib.activeUpgradeModels[modelID] == 1
		})
		if got := lib.ActiveJobCount(); got != 1 {
			t.Fatalf("ActiveJobCount while failing upgrade child is still running = %d, want 1", got)
		}

		for range 8 {
			if rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil); !rep.Preempted || len(rep.Staged) > 0 {
				t.Fatalf("background prefetch launched second --stage-only before first child exited: %+v", rep)
			}
		}
		secondRefusal, secondAnswered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !secondAnswered || secondRefusal == nil || secondRefusal.Code != "JOB_RUNNING" {
			t.Fatalf("second Act while first child still exiting = (%+v, %v), want JOB_RUNNING", secondRefusal, secondAnswered)
		}
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			t.Fatalf("stage-only calls before first child exited = %d, want 1; calls=%v", got, fake.calls())
		}

		// Allow child #1 to finish exiting; occupancy must then drop cleanly to 0.
		if err := os.Remove(exitGate); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "failing direct upgrade child exits and releases occupancy", func() bool {
			lib.mu.Lock()
			cleared := lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0
			lib.mu.Unlock()
			return cleared && lib.ActiveJobCount() == 0
		})
		assertPrefetchPreemptZero(t, lib, "after failing direct upgrade child exited")

		// A fresh background prefetch pass now succeeds cleanly.
		fake.script("upgrade-stage", fastStageDoneScript())
		rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		if rep.Preempted || len(rep.Staged) != 1 || rep.Staged[0] != modelID {
			t.Fatalf("StageDriftedEnginesBackground after child exit = %+v, want Staged=[%s]", rep, modelID)
		}
	})

	t.Run("deferred_stage_only_error_blocks_second_stage_only_until_child_exits", func(t *testing.T) {
		const (
			modelID = "qwen-upgrade-err-deferred"
			piModel = "localmodels-lib/qwen-upgrade-err-deferred"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		exitGate := filepath.Join(fake.state, "gate-deferred-error-exit")
		if err := os.WriteFile(exitGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(exitGate) })

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","code":"DOWNLOAD_FAILED","detail":"deferred staging mirror interrupted"}`)},
				{WaitFile: "gate-deferred-error-exit", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false,"upgraded":[],"failed":["` + modelID + `"],"rolled_back":[]}`)},
			},
		})

		record := &recorder{}
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		lib.Refresh(t.Context())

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
			t.Fatalf("Act(upgrade_engine, defer_until_idle) = (%+v, %v), want accepted", refusal, answered)
		}

		releaseLease()
		waitForStageOnlyCall(t, fake, modelID, 1)
		waitFor(t, "deferred upgrade entered activeUpgradeLaunches", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 1 && lib.activeUpgradeModels[modelID] == 1
		})

		// Hammer both background prefetch and direct upgrade past multiple tail
		// poll intervals while the error event has been consumed and the child is
		// still alive on exitGate.
		deadline := time.Now().Add(300 * time.Millisecond)
		for time.Now().Before(deadline) {
			if rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil); !rep.Preempted || len(rep.Staged) > 0 {
				t.Fatalf("background prefetch slipped in while deferred error child still running: %+v", rep)
			}
			r, ans := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: modelID}, soon())
			if !ans || r == nil || r.Code != "JOB_RUNNING" {
				t.Fatalf("direct Act slipped in while deferred error child still running: (%+v, %v)", r, ans)
			}
			time.Sleep(15 * time.Millisecond)
		}
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			t.Fatalf("stage-only calls before deferred child exited = %d, want 1; calls=%v", got, fake.calls())
		}

		if err := os.Remove(exitGate); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "deferred failing child exits and records failure notice", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			cleared := lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0
			lib.mu.Unlock()
			return cleared && lib.ActiveJobCount() == 0 && row != nil && row.EngineUpdate != nil && row.EngineUpdate.UpgradeState == engineUpgradeStateFailed
		})
	})
}

func TestStageDriftedEnginesBackgroundDetachedPredicateNeverStealsNextPassOneShotCAS(t *testing.T) {
	t.Run("detached_watcher_never_loops_or_steals_pass2_oneshot_cas", func(t *testing.T) {
		const (
			modelID = "qwen-detached-watcher-cas"
			piModel = "localmodels-lib/qwen-detached-watcher-cas"
		)
		slowScript := fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
				{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
			},
		}
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

		ctx1, cancel1 := context.WithCancel(t.Context())
		defer cancel1()

		var (
			oneShot          atomic.Bool
			armPass1Block    atomic.Bool
			pass1WatcherCall atomic.Int32
			pass1ExtraCalls  atomic.Int32
			pass1StoleCAS    atomic.Bool
			pass2Consumed    atomic.Bool
			pass2Invoked     atomic.Int32
		)
		pass1Blocked := make(chan struct{})
		unblockPass1 := make(chan struct{})
		var blockOnce sync.Once
		unblockOnce := sync.OnceFunc(func() { close(unblockPass1) })
		defer unblockOnce()

		pass1ShouldYield := func() bool {
			if !armPass1Block.Load() {
				return false
			}
			n := pass1WatcherCall.Add(1)
			if n == 1 {
				blockOnce.Do(func() { close(pass1Blocked) })
				<-unblockPass1
				return false
			}
			// A buggy detached watcher looping after its slow call returned false
			// would arrive here and steal Pass 2's one-shot CAS signal.
			pass1ExtraCalls.Add(1)
			if oneShot.CompareAndSwap(true, false) {
				pass1StoleCAS.Store(true)
				return true
			}
			return false
		}
		pass2ShouldYield := func() bool {
			pass2Invoked.Add(1)
			if oneShot.CompareAndSwap(true, false) {
				pass2Consumed.Store(true)
				return true
			}
			return false
		}

		pass1Done := make(chan EnginePrefetchReport, 1)
		go func() {
			pass1Done <- lib.StageDriftedEnginesBackground(ctx1, "darwin", pass1ShouldYield)
		}()
		waitForStageOnlyCall(t, fake, modelID, 1)
		armPass1Block.Store(true)

		select {
		case <-pass1Blocked:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pass 1 watcher to block inside shouldYield")
		}

		// Cancel Pass 1; it must detach promptly while its old watcher goroutine
		// is still blocked in shouldYield.
		cancel1()
		select {
		case rep1 := <-pass1Done:
			if !rep1.Preempted || len(rep1.Failed) != 0 {
				t.Fatalf("Pass 1 report = %+v, want Preempted=true Failed=[]", rep1)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Pass 1 stalled waiting on blocking watcher")
		}
		assertPrefetchPreemptZero(t, lib, "immediately after Pass 1 detached")

		// While Pass 1's detached predicate is still in flight, Pass 2 must fail
		// closed without starting or invoking its predicate.
		if repOverlap := lib.StageDriftedEnginesBackground(t.Context(), "darwin", pass2ShouldYield); !repOverlap.Preempted {
			t.Fatalf("overlapping Pass 2 while Pass 1 predicate still in flight = %+v, want Preempted=true", repOverlap)
		}
		if got := pass2Invoked.Load(); got != 0 {
			t.Fatalf("overlapping Pass 2 invoked shouldYield %d times, want 0", got)
		}

		// Unblock Pass 1's slow call; it must exit without making any second
		// shouldYield call even if a tick accumulated while it was blocked.
		unblockOnce()
		waitFor(t, "Pass 1 detached watcher exits", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.prefetchYieldInFlight == 0
		})
		if got := pass1ExtraCalls.Load(); got != 0 {
			t.Fatalf("detached Pass 1 watcher invoked shouldYield %d extra times after cancel, want 0", got)
		}

		// Start Pass 2 and arm the one-shot CAS; Pass 2 alone must consume it.
		pass2Done := make(chan EnginePrefetchReport, 1)
		go func() {
			pass2Done <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", pass2ShouldYield)
		}()
		waitForStageOnlyCall(t, fake, modelID, 2)
		oneShot.Store(true)

		select {
		case rep2 := <-pass2Done:
			if !rep2.Preempted || len(rep2.Failed) != 0 {
				t.Fatalf("Pass 2 report = %+v, want Preempted=true Failed=[]", rep2)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("Pass 2 did not observe its own one-shot CAS signal")
		}
		if pass1StoleCAS.Load() {
			t.Fatal("detached Pass 1 watcher stole Pass 2 one-shot CAS signal")
		}
		if !pass2Consumed.Load() {
			t.Fatal("expected Pass 2 to consume its own one-shot CAS signal")
		}
		assertPrefetchPreemptZero(t, lib, "after Pass 2 consumed one-shot CAS")
	})

	t.Run("detached_prestage_eval_fences_pass2_and_never_steals_cas", func(t *testing.T) {
		const (
			modelID = "qwen-detached-eval-cas"
			piModel = "localmodels-lib/qwen-detached-eval-cas"
		)
		slowScript := fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
				{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
			},
		}
		lib, fake := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

		ctx1, cancel1 := context.WithCancel(t.Context())
		defer cancel1()

		var (
			oneShot       atomic.Bool
			pass1StoleCAS atomic.Bool
			pass2Consumed atomic.Bool
			pass2Invoked  atomic.Int32
		)
		pass1Entered := make(chan struct{})
		unblockPass1 := make(chan struct{})
		var enterOnce sync.Once
		unblockOnce := sync.OnceFunc(func() { close(unblockPass1) })
		defer unblockOnce()

		pass1ShouldYield := func() bool {
			enterOnce.Do(func() { close(pass1Entered) })
			<-unblockPass1
			if oneShot.CompareAndSwap(true, false) {
				pass1StoleCAS.Store(true)
				return true
			}
			return false
		}
		pass2ShouldYield := func() bool {
			pass2Invoked.Add(1)
			if oneShot.CompareAndSwap(true, false) {
				pass2Consumed.Store(true)
				return true
			}
			return false
		}

		pass1Done := make(chan EnginePrefetchReport, 1)
		go func() {
			pass1Done <- lib.StageDriftedEnginesBackground(ctx1, "darwin", pass1ShouldYield)
		}()
		select {
		case <-pass1Entered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pass 1 pre-stage evalShouldYield to block")
		}

		cancel1()
		select {
		case rep1 := <-pass1Done:
			if !rep1.Preempted {
				t.Fatalf("Pass 1 report = %+v, want Preempted=true", rep1)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Pass 1 stalled on blocking pre-stage shouldYield")
		}

		// Pass 2 must be fenced while Pass 1's detached evalShouldYield goroutine
		// is still running, so Pass 1 cannot unblock into Pass 2 and steal CAS.
		if repOverlap := lib.StageDriftedEnginesBackground(t.Context(), "darwin", pass2ShouldYield); !repOverlap.Preempted {
			t.Fatalf("overlapping Pass 2 = %+v, want Preempted=true", repOverlap)
		}
		if got := pass2Invoked.Load(); got != 0 {
			t.Fatalf("overlapping Pass 2 invoked shouldYield %d times, want 0", got)
		}

		unblockOnce()
		waitFor(t, "Pass 1 detached evalShouldYield exits", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.prefetchYieldInFlight == 0
		})

		pass2Done := make(chan EnginePrefetchReport, 1)
		go func() {
			pass2Done <- lib.StageDriftedEnginesBackground(t.Context(), "darwin", pass2ShouldYield)
		}()
		waitForStageOnlyCall(t, fake, modelID, 1)
		oneShot.Store(true)

		select {
		case rep2 := <-pass2Done:
			if !rep2.Preempted || len(rep2.Failed) != 0 {
				t.Fatalf("Pass 2 report = %+v, want Preempted=true Failed=[]", rep2)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("Pass 2 did not observe one-shot CAS after Pass 1 exited")
		}
		if pass1StoleCAS.Load() {
			t.Fatal("Pass 1 stole Pass 2 one-shot CAS")
		}
		if !pass2Consumed.Load() {
			t.Fatal("expected Pass 2 to consume its own one-shot CAS")
		}
	})
}

func TestQueuedPrefixWarmupRetryAbortsWhenStopAllStartsWhileWaitingOnPredecessor(t *testing.T) {
	setupQueuedRetry := func(t *testing.T) (*Library, string, func(), *atomic.Int32) {
		t.Helper()
		const (
			modelA = "omlx-queued-stopall"
			piA    = "localmodels-lib/omlx-queued-stopall"
		)
		w1Entered := make(chan struct{})
		releaseW1 := make(chan struct{})
		var w1Once sync.Once
		releaseOnce := sync.OnceFunc(func() { close(releaseW1) })

		var calls atomic.Int32
		lib := New(Options{
			WarmupOMLXPrefix: func(_ context.Context, _ PrefixWarmupTarget) (bool, error) {
				n := calls.Add(1)
				if n == 1 {
					w1Once.Do(func() { close(w1Entered) })
					<-releaseW1
					return false, context.Canceled
				}
				return true, nil
			},
		})
		// Register Close before releaseOnce so LIFO t.Cleanup unblocks W1
		// before Close waits on in-flight warmup goroutines.
		t.Cleanup(lib.Close)
		t.Cleanup(releaseOnce)

		now := time.Now()
		snap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelA,
					PiModel:  piA,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18401/v1"},
				},
			},
		}
		fpA := prefixWarmupFingerprintFor(snap.ToolVersion, PrefixWarmupTarget{
			ModelID:         modelA,
			PiModel:         piA,
			Engine:          EngineOMLX,
			WarmupMode:      PrefixWarmupModeOMLXPrefill,
			EndpointBaseURL: "http://127.0.0.1:18401/v1",
		})
		lib.mu.Lock()
		lib.current = snap
		lib.prefixWarmupRetries[modelA] = prefixWarmupRetryState{
			fp:          fpA,
			attempts:    1,
			nextRetryAt: now.Add(-time.Second),
			stopGen:     lib.stopGen,
		}
		stopGen := lib.stopGen
		lib.mu.Unlock()

		// Launch predecessor W1 and hold it inside WarmupOMLXPrefix.
		lib.reconcilePrefixWarmups(snap, stopGen)
		select {
		case <-w1Entered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for predecessor warmup W1 to start")
		}

		// AcquireUse preempts W1 (removing it from prefixWarmups and marking
		// retry awaitingIdle) while W1 is still unwinding before closing done.
		_, releaseLease, ok := lib.AcquireUseChecked(piA)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		// Release lease to queue retry W2 waiting on W1's done channel.
		releaseLease()
		waitFor(t, "queued retry W2 waiting on predecessor W1", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmupInFlight[modelA]) == 2
		})
		return lib, modelA, releaseOnce, &calls
	}

	t.Run("stop_all_begins_while_queued_retry_waits_on_predecessor", func(t *testing.T) {
		lib, modelA, releaseW1, calls := setupQueuedRetry(t)

		endStop := lib.beginStopAll()
		releaseW1()

		waitFor(t, "predecessor and aborted retry exit cleanly", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupInFlight[modelA]) == 0
		})
		endStop()

		if got := calls.Load(); got != 1 {
			t.Fatalf("WarmupOMLXPrefix call count = %d, want 1 (queued retry must not launch during StopAll)", got)
		}
	})

	t.Run("full_stop_all_cycle_completes_before_predecessor_exits", func(t *testing.T) {
		lib, modelA, releaseW1, calls := setupQueuedRetry(t)

		// Even if StopAll completes (stoppingCount back to 0, stopGen bumped)
		// before W1 exits, queued retry W2 must abort cleanly.
		endStop := lib.beginStopAll()
		endStop()
		releaseW1()

		waitFor(t, "predecessor and aborted retry exit cleanly after StopAll cycle", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupInFlight[modelA]) == 0
		})
		if got := calls.Load(); got != 1 {
			t.Fatalf("WarmupOMLXPrefix call count = %d, want 1 (queued retry must not launch after StopAll)", got)
		}
	})

	t.Run("unload_reservation_while_waiting_aborts_without_context_cancel", func(t *testing.T) {
		lib, modelA, releaseW1, calls := setupQueuedRetry(t)

		// tryReserveUnloadLocked does not cancel W2's context directly, so W2
		// wakes strictly from <-prevDone and must re-check live state under l.mu.
		lib.mu.Lock()
		releaseUnload, err := lib.tryReserveUnloadLocked([]string{modelA}, false)
		lib.mu.Unlock()
		if err != nil {
			t.Fatalf("tryReserveUnloadLocked failed: %v", err)
		}
		defer releaseUnload()

		releaseW1()
		waitFor(t, "predecessor and aborted retry exit cleanly during unload", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupInFlight[modelA]) == 0
		})
		if got := calls.Load(); got != 1 {
			t.Fatalf("WarmupOMLXPrefix call count = %d, want 1 (queued retry must not launch during unload)", got)
		}
	})
}

func TestDeferredEngineUpgradeCancelPanicBeforeHandoffRollsBackPreLaunchAndActiveJobs(t *testing.T) {
	t.Run("idle_preempt_cancel_panic_inside_prepare_rolls_back", func(t *testing.T) {
		const (
			modelA = "qwen-panic-handoff-a"
			piA    = "localmodels-lib/qwen-panic-handoff-a"
			modelB = "qwen-panic-handoff-b"
			piB    = "localmodels-lib/qwen-panic-handoff-b"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelA, piA, fastStageDoneScript())
		lib.mu.Lock()
		lib.current.Models = append(lib.current.Models, wire.LocalModel{
			ID:      modelB,
			PiModel: piB,
			State:   "loaded",
			Engine:  "llama.cpp",
		})
		lib.mu.Unlock()

		_, release, ok := lib.AcquireUseChecked("")
		if !ok {
			t.Fatal("AcquireUseChecked(\"\") failed")
		}

		// Queue staged deferred upgrades on both models; modelA succeeds
		// prepareDeferredEngineUpgradeLocked while modelB panics inside
		// cancelPrefixWarmupLocked before descriptor handoff completes.
		lib.mu.Lock()
		lib.pendingEngineUpgrades[modelA] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelA, DeferUntilIdle: true},
			staged: true,
		}
		lib.pendingEngineUpgrades[modelB] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelB, DeferUntilIdle: true},
			staged: true,
		}
		lib.idlePreempt[modelB] = []*idleWarmupHandle{
			{cancel: func() { panic("injected cancel panic before descriptor handoff") }},
		}
		lib.mu.Unlock()

		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			release()
		}()
		if !panicked {
			t.Fatal("expected release() to propagate injected cancel panic")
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
			t.Fatalf("ActiveJobCount after cancel panic before handoff = %d, want 0", got)
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after cancel panic = %d, want 0", got)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload after cancel panic = true, want false")
		}
		assertPrefetchPreemptZero(t, lib, "after cancel panic before descriptor handoff")

		// Background prefetch must remain completely unblocked.
		rep := lib.StageDriftedEnginesBackground(t.Context(), "darwin", nil)
		if rep.Preempted || len(rep.Staged) != 1 || rep.Staged[0] != modelA {
			t.Fatalf("StageDriftedEnginesBackground after cancel panic = %+v, want Staged=[%s]", rep, modelA)
		}
	})

	t.Run("prefix_warmup_cancel_panic_inside_prepare_rolls_back", func(t *testing.T) {
		const (
			modelID = "qwen-panic-warmup-cancel"
			piModel = "localmodels-lib/qwen-panic-warmup-cancel"
		)
		lib, _ := newDriftedPrefetchTestLibrary(t, modelID, piModel, fastStageDoneScript())

		_, release, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}

		lib.mu.Lock()
		lib.pendingEngineUpgrades[modelID] = pendingEngineUpgrade{
			action: Action{Name: ActionUpgradeEngine, Model: modelID, DeferUntilIdle: true},
			staged: true,
		}
		lib.prefixWarmups[modelID] = &activePrefixWarmup{
			fp:     prefixWarmupFingerprint{PiModel: piModel, WarmupMode: PrefixWarmupModeStrataPin},
			cancel: func() { panic("injected prefix warmup cancel panic") },
			done:   make(chan struct{}),
		}
		lib.mu.Unlock()

		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			release()
		}()
		if !panicked {
			t.Fatal("expected release() to propagate injected prefix warmup cancel panic")
		}

		lib.mu.Lock()
		preLaunch := lib.activePreLaunch
		preLaunchZeroNil := lib.preLaunchZero == nil
		warmupsLen := len(lib.prefixWarmups)
		lib.mu.Unlock()

		if preLaunch != 0 || !preLaunchZeroNil {
			t.Fatalf("after panic: activePreLaunch=%d preLaunchZeroNil=%v, want 0/true", preLaunch, preLaunchZeroNil)
		}
		if warmupsLen != 0 {
			t.Fatalf("after panic: prefixWarmups=%d, want 0", warmupsLen)
		}
		if got := lib.ActiveJobCount(); got != 0 {
			t.Fatalf("ActiveJobCount after prefix warmup cancel panic = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after prefix warmup cancel panic")
	})
}

func TestEngineUpgradePerModelOccupancyBlocksConcurrentStageOnly(t *testing.T) {
	t.Run("concurrent_direct_upgrades_never_spawn_two_stage_only", func(t *testing.T) {
		const (
			modelID = "qwen-concurrent-direct-stage"
			piModel = "localmodels-lib/qwen-concurrent-direct-stage"
			callers = 8
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		stageGate := filepath.Join(fake.state, "gate-concurrent-direct-stage")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{WaitFile: "gate-concurrent-direct-stage", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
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
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		t.Cleanup(func() { _ = os.Remove(stageGate) })
		lib.Refresh(t.Context())

		type actOutcome struct {
			refusal  *wire.LocalModelActionRefusal
			answered bool
		}
		start := make(chan struct{})
		outcomes := make(chan actOutcome, callers)
		var wg sync.WaitGroup
		for range callers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				refusal, answered := lib.Act(t.Context(), Action{
					Name:  ActionUpgradeEngine,
					Model: modelID,
				}, soon())
				outcomes <- actOutcome{refusal: refusal, answered: answered}
			}()
		}
		close(start)

		// All losing callers must be refused immediately with JOB_RUNNING while
		// the single winning --stage-only child is still blocked on stageGate.
		refused := 0
		for range callers - 1 {
			select {
			case out := <-outcomes:
				if !out.answered || out.refusal == nil || out.refusal.Code != "JOB_RUNNING" {
					t.Fatalf("concurrent direct Act outcome before stage_start = (%+v, %v), want JOB_RUNNING refusal", out.refusal, out.answered)
				}
				refused++
			case <-time.After(3 * time.Second):
				t.Fatalf("timed out waiting for losing direct callers to get JOB_RUNNING (got %d/%d)", refused, callers-1)
			}
		}

		waitForStageOnlyCall(t, fake, modelID, 1)
		waitFor(t, "single direct upgrade entered activeUpgradeLaunches", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 1 && lib.activeUpgradeModels[modelID] == 1
		})
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			t.Fatalf("--stage-only call count while gated = %d, want 1; calls=%v", got, fake.calls())
		}
		if got := lib.ActiveJobCount(); got != 1 {
			t.Fatalf("ActiveJobCount while single direct upgrade gated = %d, want 1", got)
		}

		// Unblock the single winner and verify clean completion.
		if err := os.Remove(stageGate); err != nil {
			t.Fatal(err)
		}
		select {
		case winner := <-outcomes:
			if !winner.answered || winner.refusal != nil {
				t.Fatalf("winning direct Act outcome = (%+v, %v), want accepted", winner.refusal, winner.answered)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for winning direct Act to accept")
		}
		wg.Wait()

		waitFor(t, "winning direct upgrade completes", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			cleared := lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0
			lib.mu.Unlock()
			return cleared && lib.ActiveJobCount() == 0 && row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			t.Fatalf("final --stage-only call count = %d, want 1; calls=%v", got, fake.calls())
		}
		assertPrefetchPreemptZero(t, lib, "after concurrent direct upgrades settled")
	})

	t.Run("deferred_handoff_racing_direct_upgrade_never_spawns_two_stage_only", func(t *testing.T) {
		const (
			modelID = "qwen-deferred-race-direct"
			piModel = "localmodels-lib/qwen-deferred-race-direct"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))

		stageGate := filepath.Join(fake.state, "gate-deferred-race-direct")
		if err := os.WriteFile(stageGate, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{WaitFile: "gate-deferred-race-direct", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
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
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		t.Cleanup(func() { _ = os.Remove(stageGate) })
		lib.Refresh(t.Context())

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
			t.Fatalf("Act(upgrade_engine, defer_until_idle) = (%+v, %v), want accepted", refusal, answered)
		}

		// Race direct upgrade callers against the exact deferred release handoff
		// window (before cmd.Start and before stage_start).
		var (
			stopRacers atomic.Bool
			badResult  atomic.Int32
			racerWG    sync.WaitGroup
		)
		start := make(chan struct{})
		for range 4 {
			racerWG.Add(1)
			go func() {
				defer racerWG.Done()
				<-start
				for !stopRacers.Load() {
					r, ans := lib.Act(t.Context(), Action{
						Name:  ActionUpgradeEngine,
						Model: modelID,
					}, soon())
					if !ans || r == nil || r.Code != "JOB_RUNNING" {
						badResult.Add(1)
					}
					runtime.Gosched()
				}
			}()
		}

		close(start)
		releaseLease()

		// Immediately after releaseLease returns (while deferred launch is in
		// pre-launch), both normal and ForceTerminate direct calls must be
		// refused with JOB_RUNNING because per-model occupancy is already held.
		if r, ans := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: modelID}, soon()); !ans || r == nil || r.Code != "JOB_RUNNING" {
			stopRacers.Store(true)
			racerWG.Wait()
			t.Fatalf("immediate post-release direct Act = (%+v, %v), want JOB_RUNNING", r, ans)
		}
		if r, ans := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: modelID, ForceTerminate: true}, soon()); !ans || r == nil || r.Code != "JOB_RUNNING" {
			stopRacers.Store(true)
			racerWG.Wait()
			t.Fatalf("immediate post-release ForceTerminate direct Act = (%+v, %v), want JOB_RUNNING", r, ans)
		}

		waitForStageOnlyCall(t, fake, modelID, 1)
		waitFor(t, "deferred upgrade entered activeUpgradeLaunches", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 1 && lib.activeUpgradeModels[modelID] == 1
		})

		stopRacers.Store(true)
		racerWG.Wait()
		if got := badResult.Load(); got != 0 {
			t.Fatalf("racing direct Act slipped past deferred handoff %d times, want 0", got)
		}
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			t.Fatalf("--stage-only call count during deferred handoff race = %d, want 1; calls=%v", got, fake.calls())
		}

		if err := os.Remove(stageGate); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "deferred upgrade finishes after handoff race", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			cleared := lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0
			lib.mu.Unlock()
			return cleared && lib.ActiveJobCount() == 0 && row != nil && row.State == "loaded" && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
		if got := countStageOnlyCalls(fake, modelID); got != 1 {
			t.Fatalf("final --stage-only call count = %d, want 1; calls=%v", got, fake.calls())
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after deferred handoff racing direct upgrade")
	})

	t.Run("early_launch_failure_releases_per_model_occupancy", func(t *testing.T) {
		const (
			modelID = "qwen-early-fail-occupancy"
			piModel = "localmodels-lib/qwen-early-fail-occupancy"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		beforeRow := modelWithEngineUpdate(modelID, "loaded", true, "")
		beforeRow["pi_model"] = piModel
		beforeRow["concurrency"] = 1
		fake.write("status.json", status(beforeRow))

		record := &recorder{}
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		lib.Refresh(t.Context())

		// Point jobDirectory at a non-directory file so jobOutput() fails
		// before cmd.Start() and must roll back per-model occupancy.
		blockerFile := filepath.Join(t.TempDir(), "not-a-dir")
		if err := os.WriteFile(blockerFile, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		origJobDir := lib.jobDirectory
		lib.jobDirectory = blockerFile

		refusal, answered := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered || refusal == nil || refusal.Code != CodeToolFailed {
			t.Fatalf("Act with failing jobOutput = (%+v, %v), want %s", refusal, answered, CodeToolFailed)
		}

		waitFor(t, "early launch failure releases pre-launch and per-model occupancy", func() bool {
			lib.mu.Lock()
			cleared := lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0
			lib.mu.Unlock()
			return cleared && lib.ActiveJobCount() == 0
		})
		assertPrefetchPreemptZero(t, lib, "after early launch failure")

		// Restore jobDirectory and verify a subsequent upgrade is not stuck in JOB_RUNNING.
		lib.jobDirectory = origJobDir
		afterRow := model(modelID, "loaded")
		afterRow["pi_model"] = piModel
		afterRow["engine"] = "polystrata"
		afterRow["concurrency"] = 1
		afterRow["engine_update"] = map[string]any{"available": false, "upgradeable": false}
		afterStatus, _ := json.Marshal(status(afterRow))
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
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

		refusal2, answered2 := lib.Act(t.Context(), Action{
			Name:  ActionUpgradeEngine,
			Model: modelID,
		}, soon())
		if !answered2 || refusal2 != nil {
			t.Fatalf("subsequent Act after early launch failure = (%+v, %v), want accepted", refusal2, answered2)
		}
		waitFor(t, "subsequent upgrade completes after early failure rollback", func() bool {
			row := modelState(record.last(), modelID)
			lib.mu.Lock()
			cleared := lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0
			lib.mu.Unlock()
			return cleared && lib.ActiveJobCount() == 0 && row != nil && row.EngineUpdate != nil && !row.EngineUpdate.Available
		})
	})
}

func TestMultiModelAcquireUseRollbackTriggersLastLeaseZeroHandoff(t *testing.T) {
	t.Run("rollback_promotes_valid_peer_deferred_upgrade_and_allows_idle_unload", func(t *testing.T) {
		const (
			modelA = "qwen-rollback-handoff-a"
			piA    = "localmodels-lib/qwen-rollback-handoff-a"
			modelB = "qwen-rollback-handoff-b"
			piB    = "localmodels-lib/qwen-rollback-handoff-b"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		rowALoaded := modelWithEngineUpdate(modelA, "loaded", true, "")
		rowALoaded["pi_model"] = piA
		rowALoaded["concurrency"] = 1

		rowBLoaded := model(modelB, "loaded")
		rowBLoaded["pi_model"] = piB
		rowBLoaded["concurrency"] = 1

		rowBIdle := model(modelB, "idle")
		rowBIdle["pi_model"] = piB
		rowBIdle["concurrency"] = 1

		rowAUpgraded := model(modelA, "loaded")
		rowAUpgraded["pi_model"] = piA
		rowAUpgraded["engine"] = "polystrata"
		rowAUpgraded["engine_label"] = "PolyStrata 0.2.20-poly.1 · CUDA"
		rowAUpgraded["concurrency"] = 1
		rowAUpgraded["engine_update"] = map[string]any{"available": false, "upgradeable": false}

		rowAIdle := model(modelA, "idle")
		rowAIdle["pi_model"] = piA
		rowAIdle["engine"] = "polystrata"
		rowAIdle["concurrency"] = 1
		rowAIdle["engine_update"] = map[string]any{"available": false, "upgradeable": false}

		fake.write("status.json", status(rowALoaded, rowBLoaded))

		afterBUnloadStatus, _ := json.Marshal(status(rowALoaded, rowBIdle))
		afterAUpgradeStatus, _ := json.Marshal(status(rowAUpgraded, rowBIdle))
		afterAUnloadStatus, _ := json.Marshal(status(rowAIdle, rowBIdle))

		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(modelB)}},
			StatusAfter: afterBUnloadStatus,
		})
		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelA + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelA + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelA + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterAUpgradeStatus,
		})

		record := &recorder{}
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		lib.Refresh(t.Context())

		var hookErr error
		lib.mu.Lock()
		lib.idlePreempt[modelA] = []*idleWarmupHandle{
			{
				cancel: func() {
					// During the unlocked cancel window, modelA holds activeLeases == 1
					// so DeferUntilIdle queues waiting_for_idle, while force-unloading
					// modelB forces the multi-model AcquireUseChecked to roll back.
					refusal, answered := lib.Act(t.Context(), Action{
						Name:           ActionUpgradeEngine,
						Model:          modelA,
						DeferUntilIdle: true,
					}, soon())
					if !answered || refusal != nil {
						hookErr = context.DeadlineExceeded
						return
					}
					row := modelState(record.last(), modelA)
					if row == nil || row.EngineUpdate == nil || row.EngineUpdate.UpgradeState != engineUpgradeStateWaitingForIdle {
						hookErr = context.Canceled
						return
					}
					unloadRefusal, unloadAnswered := lib.Act(t.Context(), Action{
						Name:  ActionUnload,
						Model: modelB,
						Force: true,
					}, soon())
					if !unloadAnswered || unloadRefusal != nil {
						hookErr = context.DeadlineExceeded
					}
				},
			},
		}
		lib.mu.Unlock()

		leasedModel, release, ok := lib.AcquireUseChecked("")
		if ok || leasedModel != "" {
			release()
			t.Fatalf("AcquireUseChecked(\"\") after modelB force-unload = (%q, _, %v), want (\"\", _, false)", leasedModel, ok)
		}
		if hookErr != nil {
			t.Fatalf("unlocked cancel window setup failed: %v", hookErr)
		}

		// Rollback must trigger modelA's last-lease-zero handoff so its deferred
		// upgrade executes and completes instead of stranding in waiting_for_idle.
		waitFor(t, "modelA deferred upgrade completes after multi-model acquire rollback", func() bool {
			row := modelState(record.last(), modelA)
			lib.mu.Lock()
			pendingLen := len(lib.pendingEngineUpgrades)
			cleared := lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0 && len(lib.engineUpgrades) == 0
			lib.mu.Unlock()
			return pendingLen == 0 &&
				cleared &&
				lib.ActiveJobCount() == 0 &&
				row != nil &&
				row.State == "loaded" &&
				row.EngineUpdate != nil &&
				!row.EngineUpdate.Available &&
				row.EngineUpdate.UpgradeState == ""
		})
		if got := countStageOnlyCalls(fake, modelA); got != 1 {
			t.Fatalf("--stage-only calls for modelA = %d, want 1; calls=%v", got, fake.calls())
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after rollback = %d, want 0", got)
		}
		if got := lib.ActiveJobCount(); got != 0 {
			t.Fatalf("ActiveJobCount after rollback upgrade = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after multi-model rollback deferred upgrade")

		// Because modelA is no longer stranded in waiting_for_idle, idle unload
		// must now be allowed and succeed cleanly.
		if !lib.CanUnloadIdle(modelA) {
			t.Fatal("CanUnloadIdle(modelA) = false after rollback completed deferred upgrade, want true")
		}
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(modelA)}},
			StatusAfter: afterAUnloadStatus,
		})
		unloadReport := lib.UnloadIdleModels(t.Context(), modelA)
		if unloadReport.Confirmed != 1 || unloadReport.SkippedBusy != 0 || unloadReport.Failed != 0 {
			t.Fatalf("UnloadIdleModels(modelA) = %+v, want Confirmed=1 SkippedBusy=0 Failed=0", unloadReport)
		}
	})

	t.Run("rollback_clears_unloading_model_deferral_and_promotes_valid_peer", func(t *testing.T) {
		const (
			modelA = "qwen-rollback-mixed-a"
			piA    = "localmodels-lib/qwen-rollback-mixed-a"
			modelB = "qwen-rollback-mixed-b"
			piB    = "localmodels-lib/qwen-rollback-mixed-b"
		)
		fake := newFakeTool(t)
		writeEngineUpgradeCapableKit(t, fake)

		rowALoaded := modelWithEngineUpdate(modelA, "loaded", true, "")
		rowALoaded["pi_model"] = piA
		rowALoaded["concurrency"] = 1

		rowBLoaded := modelWithEngineUpdate(modelB, "loaded", true, "")
		rowBLoaded["pi_model"] = piB
		rowBLoaded["concurrency"] = 1

		rowAUpgraded := model(modelA, "loaded")
		rowAUpgraded["pi_model"] = piA
		rowAUpgraded["engine"] = "polystrata"
		rowAUpgraded["concurrency"] = 1
		rowAUpgraded["engine_update"] = map[string]any{"available": false, "upgradeable": false}

		fake.write("status.json", status(rowALoaded, rowBLoaded))
		afterAUpgradeStatus, _ := json.Marshal(status(rowAUpgraded, rowBLoaded))

		fake.script("upgrade-stage", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.20-poly.1-cu128","total":100}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.20-poly.1-cu128","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}`)},
			},
		})
		fake.script("upgrade", fakeScript{
			Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"` + modelA + `","was_loaded":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"` + modelA + `","ok":true,"was_loaded":true,"rolled_back":false}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["` + modelA + `"],"failed":[],"rolled_back":[]}`)},
			},
			StatusAfter: afterAUpgradeStatus,
		})

		record := &recorder{}
		lib := newLibrary(t, fake, record, 10*time.Millisecond)
		lib.Refresh(t.Context())

		var releaseBUnload func()
		var hookFailed bool
		lib.mu.Lock()
		lib.idlePreempt[modelA] = []*idleWarmupHandle{
			{
				cancel: func() {
					if r, ans := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: modelA, DeferUntilIdle: true}, soon()); !ans || r != nil {
						hookFailed = true
						return
					}
					if r, ans := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: modelB, DeferUntilIdle: true}, soon()); !ans || r != nil {
						hookFailed = true
						return
					}
					lib.mu.Lock()
					var err error
					releaseBUnload, err = lib.tryReserveUnloadLocked([]string{modelB}, true)
					lib.mu.Unlock()
					if err != nil {
						hookFailed = true
					}
				},
			},
		}
		lib.mu.Unlock()

		leasedModel, release, ok := lib.AcquireUseChecked("")
		if releaseBUnload != nil {
			defer releaseBUnload()
		}
		if ok || leasedModel != "" {
			release()
			t.Fatalf("AcquireUseChecked(\"\") while modelB unloading = (%q, _, %v), want (\"\", _, false)", leasedModel, ok)
		}
		if hookFailed {
			t.Fatal("unlocked cancel hook setup failed")
		}

		// modelA must upgrade and finish; modelB's waiting_for_idle deferral
		// must be cleared without launching an upgrade while modelB is unloading.
		waitFor(t, "modelA finishes upgrade and modelB waiting_for_idle is cleared", func() bool {
			snap := record.last()
			rowA := modelState(snap, modelA)
			rowB := modelState(snap, modelB)
			lib.mu.Lock()
			pendingLen := len(lib.pendingEngineUpgrades)
			cleared := lib.activePreLaunch == 0 && lib.activeUpgradeLaunches == 0 && len(lib.activeUpgradeModels) == 0 && len(lib.engineUpgrades) == 0
			lib.mu.Unlock()
			return pendingLen == 0 &&
				cleared &&
				rowA != nil && rowA.EngineUpdate != nil && !rowA.EngineUpdate.Available &&
				rowB != nil && rowB.EngineUpdate != nil && rowB.EngineUpdate.UpgradeState == ""
		})
		if got := countStageOnlyCalls(fake, modelA); got != 1 {
			t.Fatalf("--stage-only calls for modelA = %d, want 1", got)
		}
		if got := countStageOnlyCalls(fake, modelB); got != 0 {
			t.Fatalf("--stage-only calls for unloading modelB = %d, want 0", got)
		}
		if releaseBUnload != nil {
			releaseBUnload()
			releaseBUnload = nil
		}
		waitCtx, cancelWait := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancelWait()
		if err := lib.WaitPendingUnloads(waitCtx); err != nil {
			t.Fatalf("WaitPendingUnloads returned %v, want nil", err)
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount = %d, want 0", got)
		}
		if got := lib.ActiveJobCount(); got != 0 {
			t.Fatalf("ActiveJobCount = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after mixed unloading/valid peer rollback")
	})

	t.Run("rollback_triggers_idle_deferred_warmup_retry_for_valid_peer", func(t *testing.T) {
		const (
			modelA = "omlx-rollback-retry-a"
			piA    = "localmodels-lib/omlx-rollback-retry-a"
			modelB = "omlx-rollback-retry-b"
			piB    = "localmodels-lib/omlx-rollback-retry-b"
		)
		warmedA := make(chan struct{}, 1)
		lib := New(Options{
			WarmupOMLXPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
				if target.ModelID == modelA {
					select {
					case warmedA <- struct{}{}:
					default:
					}
				}
				return true, nil
			},
		})
		t.Cleanup(lib.Close)

		now := time.Now()
		snap := &wire.LocalModelsSnapshot{
			Available:   true,
			ToolVersion: "0.2.10",
			Models: []wire.LocalModel{
				{
					ID:       modelA,
					PiModel:  piA,
					State:    "loaded",
					Engine:   EngineOMLX,
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18501/v1"},
				},
				{
					ID:       modelB,
					PiModel:  piB,
					State:    "loaded",
					Engine:   "llama.cpp",
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18502/v1"},
				},
			},
		}
		fpA := prefixWarmupFingerprintFor(snap.ToolVersion, PrefixWarmupTarget{
			ModelID:         modelA,
			PiModel:         piA,
			Engine:          EngineOMLX,
			WarmupMode:      PrefixWarmupModeOMLXPrefill,
			EndpointBaseURL: "http://127.0.0.1:18501/v1",
		})
		doneCh := make(chan struct{})
		close(doneCh)

		lib.mu.Lock()
		lib.current = snap
		lib.prefixWarmupRetries[modelA] = prefixWarmupRetryState{
			fp:          fpA,
			attempts:    1,
			nextRetryAt: now.Add(-time.Second),
			stopGen:     lib.stopGen,
		}
		lib.prefixWarmups[modelA] = &activePrefixWarmup{
			fp: fpA,
			cancel: func() {
				// Simulate modelB transitioning to idle while AcquireUseChecked("")
				// is unlocked to run preemptCancels after marking modelA's retry
				// awaitingIdle.
				lib.mu.Lock()
				lib.current.Models[1].State = "idle"
				lib.mu.Unlock()
			},
			done: doneCh,
		}
		lib.mu.Unlock()

		leasedModel, release, ok := lib.AcquireUseChecked("")
		if ok || leasedModel != "" {
			release()
			t.Fatalf("AcquireUseChecked(\"\") after modelB became idle = (%q, _, %v), want (\"\", _, false)", leasedModel, ok)
		}

		select {
		case <-warmedA:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for rollback to trigger modelA idle-deferred prefix warmup retry")
		}
		waitFor(t, "modelA warmup retry finishes cleanly", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			_, warmed := lib.prefixWarmed[modelA]
			return warmed && len(lib.prefixWarmups) == 0 && len(lib.prefixWarmupRetries) == 0
		})
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount = %d, want 0", got)
		}
		if got := lib.ActiveJobCount(); got != 0 {
			t.Fatalf("ActiveJobCount = %d, want 0", got)
		}
		assertPrefetchPreemptZero(t, lib, "after rollback triggered idle-deferred warmup retry")
	})
}
