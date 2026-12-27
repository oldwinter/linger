package localmodels

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type stubIdleUnloadBackend struct {
	mu       sync.Mutex
	pinned   map[string]bool
	failIDs  map[string]error
	unloaded []string
}

func (b *stubIdleUnloadBackend) Name() string { return "stub" }

func (b *stubIdleUnloadBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	return wire.LocalModelsSnapshot{}, nil, nil
}

func (b *stubIdleUnloadBackend) Healthy(context.Context) bool { return true }

func (b *stubIdleUnloadBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return false }

func (b *stubIdleUnloadBackend) Close(context.Context) error { return nil }

func (b *stubIdleUnloadBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == "stub"
}

func (b *stubIdleUnloadBackend) IsModelPinned(modelID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.pinned[modelID]
}

func (b *stubIdleUnloadBackend) UnloadModel(_ context.Context, modelID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.failIDs[modelID]; err != nil {
		return err
	}
	b.unloaded = append(b.unloaded, modelID)
	return nil
}

func TestUnloadIdleModelsProtectsActiveLeasesPinnedAndExactID(t *testing.T) {
	t.Parallel()
	backend := &stubIdleUnloadBackend{
		pinned: map[string]bool{"qwen3-pinned": true},
		failIDs: map[string]error{
			"qwen3-fail": context.DeadlineExceeded,
		},
	}
	lib := New(Options{
		ActionTimeout: time.Second,
		Backends:      []LocalModelBackend{backend},
	})
	defer lib.Close()

	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "qwen3-8b", Name: "Qwen3 8B", Engine: "stub", State: "loaded", MemoryBytes: 4 << 30},
			{ID: "qwen3-8b-instruct", Name: "Qwen3 8B Instruct", Engine: "stub", State: "loaded", MemoryBytes: 5 << 30},
			{ID: "qwen3-pinned", Name: "Qwen3 Pinned", Engine: "stub", State: "loaded", MemoryBytes: 3 << 30},
			{ID: "qwen3-idle", Name: "Qwen3 Idle", Engine: "stub", State: "loaded", MemoryBytes: 2 << 30},
			{ID: "qwen3-fail", Name: "Qwen3 Fail", Engine: "stub", State: "loaded", MemoryBytes: 1 << 30},
		},
	}
	// Active model_invoke lease on qwen3-8b-instruct even when activeOperations is empty.
	lib.activity["qwen3-8b-instruct"] = &modelActivity{activeLeases: 1, lastUsedAt: time.Now()}
	lib.mu.Unlock()

	if lib.CanUnloadIdle("qwen3-8b-instruct") {
		t.Fatal("expected leased model qwen3-8b-instruct to report CanUnloadIdle=false")
	}
	if lib.CanUnloadIdle("qwen3-pinned") {
		t.Fatal("expected pinned model qwen3-pinned to report CanUnloadIdle=false")
	}
	if !lib.CanUnloadIdle("qwen3-8b") {
		t.Fatal("expected idle model qwen3-8b to report CanUnloadIdle=true")
	}

	// 1. Exact ID targeting: requesting "qwen3-8b" must unload ONLY "qwen3-8b" and NEVER prefix-match "qwen3-8b-instruct".
	rep := lib.UnloadIdleModels(context.Background(), "qwen3-8b")
	if rep.Requested != 1 || rep.Confirmed != 1 || rep.Failed != 0 || rep.ReclaimedBytes != 4<<30 {
		t.Fatalf("exact unload report = %+v", rep)
	}
	backend.mu.Lock()
	if len(backend.unloaded) != 1 || backend.unloaded[0] != "qwen3-8b" {
		backend.mu.Unlock()
		t.Fatalf("unexpected unloaded list: %v", backend.unloaded)
	}
	backend.mu.Unlock()

	// 2. Requesting a leased model explicitly fails with model_busy and does not unload.
	busyRep := lib.UnloadIdleModels(context.Background(), "qwen3-8b-instruct")
	if busyRep.Confirmed != 0 || busyRep.Failed != 1 || busyRep.ReclaimedBytes != 0 || len(busyRep.Failures) != 1 || busyRep.Failures[0].Code != "model_busy" {
		t.Fatalf("busy targeted unload report = %+v", busyRep)
	}

	// 3. Requesting a pinned model explicitly fails with model_pinned.
	pinRep := lib.UnloadIdleModels(context.Background(), "qwen3-pinned")
	if pinRep.Confirmed != 0 || pinRep.Failed != 1 || len(pinRep.Failures) != 1 || pinRep.Failures[0].Code != "model_pinned" {
		t.Fatalf("pinned targeted unload report = %+v", pinRep)
	}

	// 4. Bulk idle unload skips leased + pinned models, unloads qwen3-idle, and truthfully reports timeout on qwen3-fail.
	bulkRep := lib.UnloadIdleModels(context.Background(), "")
	if bulkRep.Confirmed != 1 || bulkRep.SkippedBusy != 2 || bulkRep.Failed != 1 || bulkRep.ReclaimedBytes != 2<<30 {
		t.Fatalf("bulk idle unload report = %+v", bulkRep)
	}
	if len(bulkRep.Failures) != 1 || bulkRep.Failures[0].Code != "model_unload_timeout" || bulkRep.Failures[0].ModelID != "qwen3-fail" {
		t.Fatalf("unexpected bulk failures: %+v", bulkRep.Failures)
	}

	// Ensure timeout error does not get counted as confirmed even if backend returns arbitrary error.
	backend.mu.Lock()
	backend.failIDs["qwen3-fail"] = errors.New("refused by backend")
	backend.mu.Unlock()
	errRep := lib.UnloadIdleModels(context.Background(), "qwen3-fail")
	if errRep.Confirmed != 0 || errRep.Failed != 1 || errRep.ReclaimedBytes != 0 {
		t.Fatalf("failed targeted unload report = %+v", errRep)
	}
}

func TestUnloadIdleModelsHoldsUnloadingReservationThroughFinalize(t *testing.T) {
	t.Parallel()
	unloadHookStarted := make(chan struct{})
	releaseUnloadHook := make(chan struct{})
	sawUnloadingDuringFinalize := false

	backend := &stubIdleUnloadBackend{}
	var lib *Library
	lib = New(Options{
		ActionTimeout: time.Second,
		Backends:      []LocalModelBackend{backend},
		OnModelUnloaded: func(modelID string) {
			lib.mu.Lock()
			_, stillUnloading := lib.unloading[modelID]
			row := lib.rowByIDLocked(modelID)
			rowState := ""
			if row != nil {
				rowState = row.State
			}
			lib.mu.Unlock()
			sawUnloadingDuringFinalize = stillUnloading && rowState == "idle"
			close(unloadHookStarted)
			<-releaseUnloadHook
		},
	})
	defer lib.Close()

	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "qwen3-atomic", Name: "Qwen3 Atomic", Engine: "stub", State: "loaded", MemoryBytes: 2 << 30},
		},
	}
	lib.mu.Unlock()

	var wg sync.WaitGroup
	wg.Add(1)
	var rep IdleModelUnloadReport
	go func() {
		defer wg.Done()
		rep = lib.UnloadIdleModels(context.Background(), "qwen3-atomic")
	}()

	<-unloadHookStarted
	// While finalizeUnloadedModels is still running, l.unloading MUST still hold
	// the reservation so concurrent unload/load calls see the model as unloading.
	if lib.CanUnloadIdle("qwen3-atomic") {
		t.Fatal("expected CanUnloadIdle=false while finalizeUnloadedModels is still in progress")
	}
	close(releaseUnloadHook)
	wg.Wait()

	if rep.Confirmed != 1 || rep.Failed != 0 {
		t.Fatalf("unexpected unload report: %+v", rep)
	}
	if !sawUnloadingDuringFinalize {
		t.Fatal("expected l.unloading to stay held until after markModelsUnloaded wrote state=idle")
	}
	lib.mu.Lock()
	_, stillReserved := lib.unloading["qwen3-atomic"]
	lib.mu.Unlock()
	if stillReserved {
		t.Fatal("expected l.unloading reservation released after finalize completed")
	}
}

func TestSpeechAndTtsUnloadIdleByIDRejectsEmptyMismatchAndBusyAtomically(t *testing.T) {
	t.Parallel()
	speech := NewSpeech(SpeechOptions{})
	defer speech.Close()
	speech.mu.Lock()
	speech.current = &wire.LocalSpeechSnapshot{
		Available: true,
		Runtime: &wire.LocalSpeechRuntime{
			ActiveModel:   "whisper-small",
			RamUsedBytes:  512 << 20,
			VramUsedBytes: 256 << 20,
		},
	}
	speech.mu.Unlock()

	tts := NewTts(TtsOptions{})
	defer tts.Close()
	tts.mu.Lock()
	tts.current = &wire.LocalTtsSnapshot{
		Available: true,
		Runtime: &wire.LocalTtsRuntime{
			ActiveModel:   "kokoro-82m",
			RamUsedBytes:  300 << 20,
			VramUsedBytes: 200 << 20,
		},
	}
	tts.mu.Unlock()

	deadline := time.Now().Add(2 * time.Second)

	// 1. Empty suffix with requireExact=true MUST be rejected (never wildcard-unload).
	if res := speech.UnloadIdleByID(context.Background(), "", true, deadline); res.Failed != 1 || res.FailureCode != "invalid_model_id" {
		t.Fatalf("empty speech target = %+v, want invalid_model_id", res)
	}
	if res := tts.UnloadIdleByID(context.Background(), "   ", true, deadline); res.Failed != 1 || res.FailureCode != "invalid_model_id" {
		t.Fatalf("empty tts target = %+v, want invalid_model_id", res)
	}

	// 2. Mismatched exact ID MUST fail with model_not_found.
	if res := speech.UnloadIdleByID(context.Background(), "whisper-large", true, deadline); res.Failed != 1 || res.FailureCode != "model_not_found" {
		t.Fatalf("mismatched speech target = %+v, want model_not_found", res)
	}
	if res := tts.UnloadIdleByID(context.Background(), "other-tts", true, deadline); res.Failed != 1 || res.FailureCode != "model_not_found" {
		t.Fatalf("mismatched tts target = %+v, want model_not_found", res)
	}

	// 3. Concurrent active transcribe / synthesize leases MUST block atomic unload cleanly under -race.
	releaseSpeech := speech.trackActiveTranscribe()
	releaseTts := tts.trackActiveSynthesize()
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			res := speech.UnloadIdleByID(context.Background(), "whisper-small", true, deadline)
			if res.Confirmed != 0 || res.SkippedBusy != 1 || res.FailureCode != "model_busy" {
				t.Errorf("busy speech unload = %+v, want model_busy", res)
			}
		}()
		go func() {
			defer wg.Done()
			res := tts.UnloadIdleByID(context.Background(), "kokoro-82m", true, deadline)
			if res.Confirmed != 0 || res.SkippedBusy != 1 || res.FailureCode != "model_busy" {
				t.Errorf("busy tts unload = %+v, want model_busy", res)
			}
		}()
	}
	wg.Wait()
	releaseSpeech()
	releaseTts()
}

type blockingUnloadBackend struct {
	stubIdleUnloadBackend
	started chan string
	release chan struct{}
}

func (b *blockingUnloadBackend) UnloadModel(ctx context.Context, modelID string) error {
	select {
	case b.started <- modelID:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-b.release:
	case <-ctx.Done():
		return ctx.Err()
	}
	return b.stubIdleUnloadBackend.UnloadModel(ctx, modelID)
}

func TestEmptyModelAcquireUseAndChecksNeverLeaseUnloadingModelConcurrent(t *testing.T) {
	t.Parallel()
	backend := &blockingUnloadBackend{
		started: make(chan string, 1),
		release: make(chan struct{}),
	}
	lib := New(Options{
		ActionTimeout: 2 * time.Second,
		Backends:      []LocalModelBackend{backend},
	})
	defer lib.Close()

	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "qwen3-unload", Name: "Qwen3 Unload", Engine: "stub", State: "loaded", PiModel: "localmodels-lib/qwen3-unload", MemoryBytes: 2 << 30},
			{ID: "qwen3-keep", Name: "Qwen3 Keep", Engine: "stub", State: "loaded", PiModel: "localmodels-lib/qwen3-keep", MemoryBytes: 2 << 30},
		},
	}
	lib.mu.Unlock()

	var unloadWG sync.WaitGroup
	var rep IdleModelUnloadReport
	unloadWG.Add(1)
	go func() {
		defer unloadWG.Done()
		rep = lib.UnloadIdleModels(context.Background(), "qwen3-unload")
	}()

	if got := <-backend.started; got != "qwen3-unload" {
		t.Fatalf("unexpected unloading model %q", got)
	}

	// While qwen3-unload is reserved in l.unloading (row.State is still "loaded"):
	// 1. IsLoadedHealthy(ctx, "") MUST return false (never bypass unloading check).
	if lib.IsLoadedHealthy(context.Background(), "") {
		t.Fatal("expected IsLoadedHealthy(ctx, \"\") == false while unload reservation is active")
	}
	if !lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload() == true while unload reservation is active")
	}

	// 2. EnsureLoaded(ctx, "") MUST wait for the active unload reservation to finish.
	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoaded(context.Background(), "")
	}()
	select {
	case err := <-ensureDone:
		t.Fatalf("EnsureLoaded(ctx, \"\") returned early while unload was still active: err=%v", err)
	case <-time.After(30 * time.Millisecond):
	}

	// 3. Concurrent empty-model and named-model AcquireUse calls MUST NEVER
	// lease the unloading model qwen3-unload, while remaining race-free.
	var callersWG sync.WaitGroup
	var leasedUnloading atomic.Bool
	for range 8 {
		callersWG.Add(2)
		go func() {
			defer callersWG.Done()
			rel := lib.AcquireUse("")
			lib.mu.Lock()
			if act := lib.activity["qwen3-unload"]; act != nil && act.activeLeases > 0 {
				leasedUnloading.Store(true)
			}
			lib.mu.Unlock()
			rel()
		}()
		go func() {
			defer callersWG.Done()
			rel := lib.AcquireUse("localmodels-lib/qwen3-unload")
			lib.mu.Lock()
			if act := lib.activity["qwen3-unload"]; act != nil && act.activeLeases > 0 {
				leasedUnloading.Store(true)
			}
			lib.mu.Unlock()
			rel()
		}()
	}
	callersWG.Wait()
	if leasedUnloading.Load() {
		t.Fatal("AcquireUse granted a use lease to a model reserved for unloading")
	}

	close(backend.release)
	unloadWG.Wait()

	if rep.Confirmed != 1 || rep.Failed != 0 {
		t.Fatalf("unexpected unload report: %+v", rep)
	}
	select {
	case err := <-ensureDone:
		if err != nil {
			t.Fatalf("EnsureLoaded(ctx, \"\") error after unload finished: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("EnsureLoaded(ctx, \"\") did not wake after unload finished")
	}
	if lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload() == false after unload completed")
	}
	if !lib.IsLoadedHealthy(context.Background(), "") {
		t.Fatal("expected IsLoadedHealthy(ctx, \"\") == true after unload completed")
	}
}
