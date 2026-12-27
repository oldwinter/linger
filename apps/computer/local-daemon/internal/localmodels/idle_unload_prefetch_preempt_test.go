package localmodels

import (
	"context"
	"encoding/json"
	"runtime"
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

	deadline := time.Now().Add(3 * time.Second)
	for {
		lib.mu.Lock()
		active := lib.prefetchActive
		lib.mu.Unlock()
		if active {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for background prefetch to become active")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)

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
	lib, _ := newDriftedPrefetchTestLibrary(t, modelID, piModel, slowScript)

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

	deadline := time.Now().Add(3 * time.Second)
	for {
		lib.mu.Lock()
		active := lib.prefetchActive
		lib.mu.Unlock()
		if active {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for background prefetch to become active")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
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
