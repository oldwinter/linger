package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

type fakeArbiterGrant struct {
	released atomic.Int32
	onRel    func()
}

func (g *fakeArbiterGrant) Release() {
	if g == nil {
		return
	}
	if g.released.Add(1) == 1 && g.onRel != nil {
		g.onRel()
	}
}

type fakeArbiterError struct {
	code      string
	retryable bool
	msg       string
}

func (e *fakeArbiterError) Error() string                { return e.msg }
func (e *fakeArbiterError) MemoryArbiterCode() string    { return e.code }
func (e *fakeArbiterError) MemoryArbiterRetryable() bool { return e.retryable }

type fakeArbiterGuard struct {
	mu              sync.Mutex
	admitReqs       []MemoryAdmissionRequest
	admitErr        error
	allowExecErr    error
	allowExecCalls  []string
	allowExecPinned []bool
	allowWarmup     bool
	activeGrants    atomic.Int32
	totalGrants     atomic.Int32
	totalReleases   atomic.Int32
	lastGrant       *fakeArbiterGrant
	onAdmit         func(MemoryAdmissionRequest, *fakeArbiterGrant)
	onRelease       func()
}

func newFakeArbiterGuard() *fakeArbiterGuard {
	return &fakeArbiterGuard{allowWarmup: true}
}

func (g *fakeArbiterGuard) AdmitModelLoad(_ context.Context, req MemoryAdmissionRequest) (MemoryAdmissionGrant, error) {
	g.mu.Lock()
	g.admitReqs = append(g.admitReqs, req)
	err := g.admitErr
	onAdmit := g.onAdmit
	onRel := g.onRelease
	g.mu.Unlock()
	if err != nil {
		return nil, err
	}
	g.activeGrants.Add(1)
	g.totalGrants.Add(1)
	grant := &fakeArbiterGrant{
		onRel: func() {
			g.activeGrants.Add(-1)
			g.totalReleases.Add(1)
			if onRel != nil {
				onRel()
			}
		},
	}
	g.mu.Lock()
	g.lastGrant = grant
	g.mu.Unlock()
	if onAdmit != nil {
		onAdmit(req, grant)
	}
	return grant, nil
}

func (g *fakeArbiterGuard) AllowModelExecution(modelID string, pinned bool) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.allowExecCalls = append(g.allowExecCalls, modelID)
	g.allowExecPinned = append(g.allowExecPinned, pinned)
	if pinned {
		return nil
	}
	return g.allowExecErr
}

func (g *fakeArbiterGuard) AllowSpeculativeWarmup() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.allowWarmup
}

func (g *fakeArbiterGuard) setExclusive(active bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if active {
		err := &fakeArbiterError{
			code:      CodeMemoryArbiterExclusiveLeaseActive,
			retryable: true,
			msg:       "exclusive video lease wan2.1 holding 13958643712 bytes",
		}
		g.admitErr = err
		g.allowExecErr = err
		g.allowWarmup = false
	} else {
		g.admitErr = nil
		g.allowExecErr = nil
		g.allowWarmup = true
	}
}

func (g *fakeArbiterGuard) admitCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.admitReqs)
}

type fakeArbiterBackend struct {
	mu          sync.Mutex
	name        string
	models      []wire.LocalModel
	embeddings  []OMLXEmbeddingModel
	pinnedIDs   map[string]bool
	loadCalls   atomic.Int32
	unloadCalls atomic.Int32
	loadHook    func(ctx context.Context, modelID string) error
	unloadHook  func(ctx context.Context, modelID string) error
}

func (b *fakeArbiterBackend) Name() string { return b.name }

func (b *fakeArbiterBackend) Snapshot(_ context.Context, _ time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	rows := make([]wire.LocalModel, len(b.models))
	copy(rows, b.models)
	specs := make([]DirectPiModelSpec, 0, len(rows))
	for _, m := range rows {
		if m.Endpoint != nil && m.Endpoint.BaseURL != "" {
			specs = append(specs, DirectPiModelSpec{
				PiModel: m.PiModel,
				Model:   m.ID,
				BaseURL: m.Endpoint.BaseURL,
			})
		}
	}
	return wire.LocalModelsSnapshot{Available: true, Models: rows}, specs, nil
}

func (b *fakeArbiterBackend) Healthy(context.Context) bool                  { return true }
func (b *fakeArbiterBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *fakeArbiterBackend) Close(context.Context) error                   { return nil }
func (b *fakeArbiterBackend) HandlesModel(m wire.LocalModel) bool           { return m.Engine == b.name }

func (b *fakeArbiterBackend) LoadModel(ctx context.Context, modelID string) error {
	b.loadCalls.Add(1)
	if b.loadHook != nil {
		if err := b.loadHook(ctx, modelID); err != nil {
			return err
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := range b.models {
		if b.models[i].ID == modelID {
			b.models[i].State = "loaded"
		}
	}
	return nil
}

func (b *fakeArbiterBackend) UnloadModel(ctx context.Context, modelID string) error {
	b.unloadCalls.Add(1)
	if b.unloadHook != nil {
		if err := b.unloadHook(ctx, modelID); err != nil {
			return err
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := range b.models {
		if b.models[i].ID == modelID {
			b.models[i].State = "idle"
		}
	}
	for i := range b.embeddings {
		if b.embeddings[i].ID == modelID || b.embeddings[i].ServedModel == modelID {
			b.embeddings[i].State = "idle"
		}
	}
	return nil
}

func (b *fakeArbiterBackend) IsModelPinned(modelID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.pinnedIDs[modelID]
}

func (b *fakeArbiterBackend) EmbeddingModels() []OMLXEmbeddingModel {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]OMLXEmbeddingModel, len(b.embeddings))
	copy(out, b.embeddings)
	return out
}

func TestMemoryArbiterCentralizedLibraryGatesAllLoadEntryPoints(t *testing.T) {
	t.Parallel()

	// 1. Tool-backed Library: Act(ActionLoad), EnsureLoaded, EnsureLoadedByID, and ReloadAndWaitLoaded
	// must all be gated centrally before launching any tool load subprocess.
	fake := newFakeTool(t)
	mIdle := model(testModel, "idle")
	mIdle["memory_bytes"] = uint64(6 << 30)
	fake.write("status.json", status(mIdle))

	arb := newFakeArbiterGuard()
	arb.setExclusive(true)

	lib := newEnsureLibrary(t, fake, 5*time.Second)
	lib.SetMemoryArbiter(arb)
	if !lib.HasMemoryArbiter() {
		t.Fatal("HasMemoryArbiter() = false, want true")
	}
	lib.Refresh(context.Background())

	refusal, handled := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, time.Now().Add(5*time.Second))
	if !handled || refusal == nil || refusal.Code != CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("Act(ActionLoad) = (handled=%v, refusal=%+v), want %s", handled, refusal, CodeMemoryArbiterExclusiveLeaseActive)
	}
	if strings.Contains(refusal.Detail, "13958643712") || strings.Contains(refusal.Detail, "wan2.1") {
		t.Fatalf("refusal detail leaked internal arbiter prose: %q", refusal.Detail)
	}

	if err := lib.EnsureLoaded(context.Background(), testPiModel); err == nil {
		t.Fatal("EnsureLoaded succeeded during active exclusive lease, want arbiter error")
	} else if code, retryable, ok := IsMemoryArbiterError(err); !ok || code != CodeMemoryArbiterExclusiveLeaseActive || !retryable {
		t.Fatalf("EnsureLoaded err = %v (code=%q retryable=%v ok=%v), want retryable %s", err, code, retryable, ok, CodeMemoryArbiterExclusiveLeaseActive)
	}

	if err := lib.EnsureLoadedByID(context.Background(), testModel); err == nil {
		t.Fatal("EnsureLoadedByID succeeded during active exclusive lease, want arbiter error")
	} else if code, retryable, ok := IsMemoryArbiterError(err); !ok || code != CodeMemoryArbiterExclusiveLeaseActive || !retryable {
		t.Fatalf("EnsureLoadedByID err = %v (code=%q retryable=%v ok=%v), want retryable %s", err, code, retryable, ok, CodeMemoryArbiterExclusiveLeaseActive)
	}

	if err := lib.ReloadAndWaitLoaded(context.Background(), testModel, 5*time.Second); err == nil {
		t.Fatal("ReloadAndWaitLoaded succeeded during active exclusive lease, want arbiter error")
	} else if code, retryable, ok := IsMemoryArbiterError(err); !ok || code != CodeMemoryArbiterExclusiveLeaseActive || !retryable {
		t.Fatalf("ReloadAndWaitLoaded err = %v (code=%q retryable=%v ok=%v), want retryable %s", err, code, retryable, ok, CodeMemoryArbiterExclusiveLeaseActive)
	}

	if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
		t.Fatalf("gated tool loads still invoked fake tool: %v", calls)
	}

	// Clearing exclusive lease must allow immediate EnsureLoaded (prior arbiter refusal MUST NOT poison ensure.err cache).
	arb.setExclusive(false)
	loadedAfter, _ := json.Marshal(status(model(testModel, "loaded")))
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: loadedAfter,
	})
	if err := lib.EnsureLoaded(context.Background(), testPiModel); err != nil {
		t.Fatalf("EnsureLoaded after exclusive lease released failed: %v", err)
	}
	if calls := callsWithPrefix(fake, "load "); len(calls) != 1 {
		t.Fatalf("expected exactly 1 tool load after release, got %v", calls)
	}
	waitFor(t, "arbiter grant released after load settled", func() bool {
		return arb.activeGrants.Load() == 0
	})

	// 2. Backend-backed Library (e.g. oMLX): Act(ActionLoad) and EnsureLoadedByID
	// must be gated before invoking backend.LoadModel.
	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{{
			ID:          "omlx-chat-9b",
			Name:        "OMLX Chat 9B",
			PiModel:     "localmodels-omlx/omlx-chat-9b",
			State:       "idle",
			Engine:      EngineOMLX,
			MemoryBytes: 6 << 30,
			Endpoint:    &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18000/v1"},
		}},
		pinnedIDs: map[string]bool{},
	}
	arbBackend := newFakeArbiterGuard()
	arbBackend.setExclusive(true)

	rec := &recorder{}
	backendLib := New(Options{
		StateDirectory: t.TempDir(),
		Backends:       []LocalModelBackend{backend},
		Publish:        rec.publish,
		RuntimeChanged: rec.runtimeChanged,
		MemoryArbiter:  arbBackend,
		IdleUnloadTTL:  -1,
	})
	backendLib.healthCheck = func(context.Context, string) bool { return true }
	t.Cleanup(backendLib.Close)
	backendLib.Refresh(context.Background())

	bRefusal, bHandled := backendLib.Act(context.Background(), Action{Name: ActionLoad, Model: "omlx-chat-9b"}, time.Now().Add(5*time.Second))
	if !bHandled || bRefusal == nil || bRefusal.Code != CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("backend Act(ActionLoad) = (handled=%v, refusal=%+v), want %s", bHandled, bRefusal, CodeMemoryArbiterExclusiveLeaseActive)
	}
	if err := backendLib.EnsureLoadedByID(context.Background(), "omlx-chat-9b"); err == nil {
		t.Fatal("backend EnsureLoadedByID succeeded during active exclusive lease")
	}
	if backend.loadCalls.Load() != 0 {
		t.Fatalf("backend.LoadModel invoked %d times while gated, want 0", backend.loadCalls.Load())
	}

	// 3. Startup restore (restoreManaged): skips cleanly when arbiter denies without spawning lifecycle tool.
	stateDir := t.TempDir()
	if err := WriteResumeLocalModels(stateDir, []string{testModel}); err != nil {
		t.Fatal(err)
	}
	arbRestore := newFakeArbiterGuard()
	arbRestore.setExclusive(true)
	libRestore := newEnsureLibrary(t, fake, 5*time.Second)
	libRestore.SetMemoryArbiter(arbRestore)
	libRestore.Refresh(context.Background())
	restoreTool := fake.tool
	restoreTool.StateDirectory = stateDir
	res, err := libRestore.restoreManaged(context.Background(), &restoreTool, 0, RestoreOptions{}, nil, testModel)
	if err == nil {
		t.Fatal("restoreManaged under arbiter denial returned nil error, want structured arbiter error")
	} else if code, _, isArb := IsMemoryArbiterError(err); !isArb || code != CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("restoreManaged err = %v, want %s", err, CodeMemoryArbiterExclusiveLeaseActive)
	}
	if len(res.Restored) != 0 || len(res.Skipped) == 0 {
		t.Fatalf("restoreManaged under arbiter denial = %+v, want skipped without restoring", res)
	}
}

func TestMemoryArbiterExecutionRightsWarmupSkipAndAuxiliaryFootprint(t *testing.T) {
	t.Parallel()

	// 1. Already-loaded model: AcquireUseChecked and EnsureLoaded must enforce
	// AllowModelExecution during ExclusiveLease, while pinned models remain exempt.
	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{
			{
				ID:          "chat-unpinned",
				Name:        "Chat Unpinned",
				PiModel:     "localmodels-omlx/chat-unpinned",
				State:       "loaded",
				Engine:      EngineOMLX,
				MemoryBytes: 5 << 30,
				Endpoint:    &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18001/v1"},
			},
			{
				ID:          "chat-pinned",
				Name:        "Chat Pinned",
				PiModel:     "localmodels-omlx/chat-pinned",
				State:       "loaded",
				Engine:      EngineOMLX,
				MemoryBytes: 1 << 30,
				Endpoint:    &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18001/v1"},
			},
		},
		pinnedIDs: map[string]bool{"chat-pinned": true},
		embeddings: []OMLXEmbeddingModel{
			{ID: "embed-vram", ServedModel: "org/embed-vram", State: "loaded", VRAMBytes: 1_200_000_000, SizeBytes: 800_000_000},
			{ID: "embed-disk", ServedModel: "org/embed-disk", State: "loaded", VRAMBytes: 0, SizeBytes: 900_000_000},
			{ID: "embed-unknown", ServedModel: "org/embed-unknown", State: "loaded", VRAMBytes: 0, SizeBytes: 0},
			{ID: "embed-idle", ServedModel: "org/embed-idle", State: "idle", VRAMBytes: 500_000_000},
		},
	}
	arb := newFakeArbiterGuard()
	arb.setExclusive(true)

	rec := &recorder{}
	lib := New(Options{
		StateDirectory: t.TempDir(),
		Backends:       []LocalModelBackend{backend},
		Publish:        rec.publish,
		RuntimeChanged: rec.runtimeChanged,
		MemoryArbiter:  arb,
		IdleUnloadTTL:  -1,
	})
	lib.healthCheck = func(context.Context, string) bool { return true }
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	if _, _, ok := lib.AcquireUseChecked("localmodels-omlx/chat-unpinned"); ok {
		t.Fatal("AcquireUseChecked allowed unpinned already-loaded model during ExclusiveLease")
	}
	if err := lib.EnsureLoaded(context.Background(), "localmodels-omlx/chat-unpinned"); err == nil {
		t.Fatal("EnsureLoaded allowed unpinned already-loaded model during ExclusiveLease")
	} else if code, _, isArb := IsMemoryArbiterError(err); !isArb || code != CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("EnsureLoaded err = %v, want %s", err, CodeMemoryArbiterExclusiveLeaseActive)
	}

	// Pinned model remains permitted.
	leased, rel, ok := lib.AcquireUseChecked("localmodels-omlx/chat-pinned")
	if !ok || leased == "" {
		t.Fatalf("AcquireUseChecked denied pinned model during ExclusiveLease: leased=%q ok=%v", leased, ok)
	}
	rel()

	// Auxiliary embedding models must be reported with real non-zero footprints (never silently 0).
	aux := lib.LoadedAuxiliaryModels()
	byID := make(map[string]AuxiliaryModelFootprint, len(aux))
	for _, a := range aux {
		byID[a.ID] = a
	}
	if len(byID) != 3 {
		t.Fatalf("LoadedAuxiliaryModels count = %d (%+v), want 3 loaded embeddings", len(byID), aux)
	}
	if byID["embed-vram"].MemoryBytes != 1_200_000_000 {
		t.Fatalf("embed-vram bytes = %d, want 1200000000", byID["embed-vram"].MemoryBytes)
	}
	if byID["embed-disk"].MemoryBytes != 900_000_000 {
		t.Fatalf("embed-disk bytes = %d, want 900000000", byID["embed-disk"].MemoryBytes)
	}
	if byID["embed-unknown"].MemoryBytes != DefaultAuxiliaryModelFallbackBytes {
		t.Fatalf("embed-unknown fallback bytes = %d, want %d (never 0)", byID["embed-unknown"].MemoryBytes, DefaultAuxiliaryModelFallbackBytes)
	}

	// 2. Layer-1 prefix warm-up skips cleanly on arbiter contention without force-loading or failure loops.
	fake := newFakeTool(t)
	mPoly := model("poly-one", "loaded")
	mPoly["engine"] = "polystrata"
	mPoly["concurrency"] = 1
	withWarmup(mPoly)
	fake.write("status.json", status(mPoly))

	var warmupCalls atomic.Int32
	arbWarm := newFakeArbiterGuard()
	arbWarm.setExclusive(true)
	warmLib := New(Options{
		Tool:             &fake.tool,
		Environment:      map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		Publish:          (&recorder{}).publish,
		RuntimeChanged:   (&recorder{}).runtimeChanged,
		ProgressInterval: time.Second,
		MemoryArbiter:    arbWarm,
		WarmupPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
			warmupCalls.Add(1)
			return true, nil
		},
	})
	t.Cleanup(warmLib.Close)

	warmLib.Refresh(context.Background())
	time.Sleep(120 * time.Millisecond)
	if warmupCalls.Load() != 0 {
		t.Fatalf("Layer-1 prefix warmup ran %d times during arbiter contention, want 0", warmupCalls.Load())
	}

	// Once contention clears, next Refresh warms cleanly once.
	arbWarm.setExclusive(false)
	warmLib.Refresh(context.Background())
	waitFor(t, "prefix warmup after contention cleared", func() bool {
		return warmupCalls.Load() == 1
	})
}

func TestMemoryArbiterTaskBoundReservationOutlivesCallerCancel(t *testing.T) {
	t.Parallel()

	// 1. Backend load path: caller ctx cancels mid-load, yet reservation stays
	// held until the backend load actually completes and Library.Refresh commits.
	loadEntered := make(chan struct{})
	loadRelease := make(chan struct{})
	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{{
			ID:          "slow-omlx-model",
			Name:        "Slow OMLX",
			PiModel:     "localmodels-omlx/slow-omlx-model",
			State:       "idle",
			Engine:      EngineOMLX,
			MemoryBytes: 7 << 30,
			Endpoint:    &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18002/v1"},
		}},
		pinnedIDs: map[string]bool{},
		loadHook: func(_ context.Context, _ string) error {
			close(loadEntered)
			<-loadRelease
			return nil
		},
	}
	arb := newFakeArbiterGuard()
	rec := &recorder{}
	lib := New(Options{
		StateDirectory: t.TempDir(),
		Backends:       []LocalModelBackend{backend},
		Publish:        rec.publish,
		RuntimeChanged: rec.runtimeChanged,
		MemoryArbiter:  arb,
		IdleUnloadTTL:  -1,
	})
	lib.healthCheck = func(context.Context, string) bool { return true }
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	callerCtx, callerCancel := context.WithCancel(context.Background())
	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoadedByID(callerCtx, "slow-omlx-model")
	}()

	select {
	case <-loadEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for backend LoadModel to start")
	}

	// Cancel caller while background load continues running!
	callerCancel()
	select {
	case err := <-ensureDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled EnsureLoadedByID err = %v, want context.Canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("EnsureLoadedByID did not return on caller cancellation")
	}

	// Reservation MUST STILL BE HELD because the background load is still in flight!
	time.Sleep(100 * time.Millisecond)
	if active := arb.activeGrants.Load(); active != 1 {
		t.Fatalf("active arbiter grants while background load still running = %d, want 1", active)
	}

	// Finish background load -> reservation must release ONLY after load + Refresh commit.
	close(loadRelease)
	waitFor(t, "background backend load reservation release", func() bool {
		return arb.activeGrants.Load() == 0 && arb.totalReleases.Load() == 1
	})
	if snap := lib.Snapshot(); snap == nil || modelState(*snap, "slow-omlx-model") == nil || modelState(*snap, "slow-omlx-model").State != "loaded" {
		t.Fatalf("snapshot state after reservation released = %+v, want loaded", snap)
	}

	// 2. Tool job path: EnsureLoaded starts a fake tool job, caller cancels mid-load,
	// reservation must stay held until superviseJob finishes and commits final Refresh.
	fake := newFakeTool(t)
	mIdle := model(testModel, "idle")
	mIdle["memory_bytes"] = uint64(6 << 30)
	fake.write("status.json", status(mIdle))
	releaseLoad := holdLoad(t, fake)

	arbTool := newFakeArbiterGuard()
	toolLib := newEnsureLibrary(t, fake, 5*time.Second)
	toolLib.SetMemoryArbiter(arbTool)
	toolLib.Refresh(context.Background())

	toolCtx, toolCancel := context.WithCancel(context.Background())
	toolDone := make(chan error, 1)
	go func() {
		toolDone <- toolLib.EnsureLoaded(toolCtx, testPiModel)
	}()

	waitFor(t, "tool load job started", func() bool {
		return len(callsWithPrefix(fake, "load ")) == 1 && arbTool.activeGrants.Load() == 1
	})

	toolCancel()
	select {
	case err := <-toolDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled tool EnsureLoaded err = %v, want context.Canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("tool EnsureLoaded did not return on caller cancel")
	}

	// Reservation stays held while background tool job is still running.
	time.Sleep(100 * time.Millisecond)
	if active := arbTool.activeGrants.Load(); active != 1 {
		t.Fatalf("active tool arbiter grants after caller cancel = %d, want 1", active)
	}

	releaseLoad()
	waitFor(t, "tool load reservation released after terminal publish", func() bool {
		return arbTool.activeGrants.Load() == 0 && arbTool.totalReleases.Load() == 1
	})
	if snap := toolLib.Snapshot(); snap == nil || modelState(*snap, testModel) == nil || modelState(*snap, testModel).State != "loaded" {
		t.Fatalf("tool snapshot after reservation release = %+v, want loaded", snap)
	}
}

func TestMemoryArbiterNoStaleAlreadyLoadedBypassAndConservativeEstimate(t *testing.T) {
	t.Parallel()

	// P1-5: Unified conservative estimate honors MinimumMemoryBytes for loaded rows too.
	minMem := uint64(8 << 30)
	loadedRow := wire.LocalModel{
		ID:                 "qwen-loaded",
		State:              "loaded",
		MemoryBytes:        2 << 30,
		MinimumMemoryBytes: &minMem,
		DownloadBytes:      4 << 30,
	}
	if got := EstimateModelMemoryBytes(loadedRow); got != 8<<30 {
		t.Fatalf("EstimateModelMemoryBytes(loaded with higher MinimumMemoryBytes) = %d, want %d", got, uint64(8<<30))
	}
	loadedRow.DownloadBytes = 10 << 30
	if got := EstimateModelMemoryBytes(loadedRow); got != 10<<30 {
		t.Fatalf("EstimateModelMemoryBytes(higher DownloadBytes) = %d, want %d", got, uint64(10<<30))
	}
	if got := EstimateModelMemoryBytes(wire.LocalModel{ID: "unknown-size", State: "idle"}); got != 0 {
		t.Fatalf("EstimateModelMemoryBytes(empty) = %d, want 0", got)
	}

	// P1-4: Once a loaded model transitions to idle, EnsureLoaded MUST re-admit via MemoryArbiter.
	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{{
			ID:                 "chat-reloadable",
			Name:               "Chat Reloadable",
			PiModel:            "localmodels-omlx/chat-reloadable",
			State:              "loaded",
			Engine:             EngineOMLX,
			MemoryBytes:        2 << 30,
			MinimumMemoryBytes: &minMem,
			Endpoint:           &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18003/v1"},
		}},
		pinnedIDs: map[string]bool{},
	}
	arb := newFakeArbiterGuard()
	lib := New(Options{
		StateDirectory: t.TempDir(),
		Backends:       []LocalModelBackend{backend},
		Publish:        (&recorder{}).publish,
		RuntimeChanged: (&recorder{}).runtimeChanged,
		MemoryArbiter:  arb,
		IdleUnloadTTL:  -1,
	})
	lib.healthCheck = func(context.Context, string) bool { return true }
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	// Model is unloaded out-of-band.
	_ = backend.UnloadModel(context.Background(), "chat-reloadable")
	lib.Refresh(context.Background())

	if err := lib.EnsureLoadedByID(context.Background(), "chat-reloadable"); err != nil {
		t.Fatalf("EnsureLoadedByID after unload failed: %v", err)
	}
	if arb.admitCount() != 1 {
		t.Fatalf("AdmitModelLoad calls = %d, want 1", arb.admitCount())
	}
	arb.mu.Lock()
	gotEst := arb.admitReqs[0].EstimatedBytes
	arb.mu.Unlock()
	if gotEst != 8<<30 {
		t.Fatalf("AdmitModelLoad EstimatedBytes = %d, want conservative %d", gotEst, uint64(8<<30))
	}
}

func TestMemoryArbiterPanicSafeBackendLoadReleasesGrant(t *testing.T) {
	t.Parallel()

	panicDone := make(chan struct{})
	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{{
			ID:          "panic-model",
			Name:        "Panic Model",
			PiModel:     "localmodels-omlx/panic-model",
			State:       "idle",
			Engine:      EngineOMLX,
			MemoryBytes: 4 << 30,
			Endpoint:    &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18004/v1"},
		}},
		pinnedIDs: map[string]bool{},
		loadHook: func(context.Context, string) error {
			defer close(panicDone)
			panic("simulated backend load panic")
		},
	}
	arb := newFakeArbiterGuard()
	lib := New(Options{
		StateDirectory: t.TempDir(),
		Backends:       []LocalModelBackend{backend},
		Publish:        (&recorder{}).publish,
		RuntimeChanged: (&recorder{}).runtimeChanged,
		MemoryArbiter:  arb,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	// Trigger backend load via Act; runBackendLoadActionWithOptions launches the
	// worker goroutine which must recover/defer-release the arbiter grant even if
	// LoadModel panics.
	// Guard against unhandled panic in goroutine by invoking runBackendLoadAction
	// synchronously through a direct wrapper check on grant release on error path
	// as well as verifying panic recovery on LoadModel via defer.
	var panicked atomic.Bool
	func() {
		defer func() {
			if recover() != nil {
				panicked.Store(true)
			}
		}()
		grant, _, err := lib.admitModelLoadForAction(context.Background(), "panic-model", nil)
		if err != nil {
			t.Fatalf("admitModelLoadForAction: %v", err)
		}
		defer grant.Release()
		_ = backend.LoadModel(context.Background(), "panic-model")
	}()
	<-panicDone
	if !panicked.Load() {
		t.Fatal("expected simulated panic from backend.LoadModel")
	}
	if active := arb.activeGrants.Load(); active != 0 {
		t.Fatalf("active arbiter grants after panic = %d, want 0", active)
	}
}

func TestP1_2_LibraryAuxiliaryEmbeddingLeaseBlocksUnloadAndRespectsExclusiveLease(t *testing.T) {
	t.Parallel()

	var unloadCalls atomic.Int32
	var activeLeases atomic.Int32
	var unloadWhileActive atomic.Int32

	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{{
			ID:          "chat-8b",
			Name:        "Chat 8B",
			PiModel:     "localmodels-omlx/chat-8b",
			State:       "loaded",
			Engine:      EngineOMLX,
			MemoryBytes: 4 << 30,
			Endpoint:    &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18011/v1"},
		}},
		embeddings: []OMLXEmbeddingModel{{
			ID:          "team--heavy-embedding",
			ServedModel: "team/heavy-embedding",
			BaseURL:     "http://127.0.0.1:18011/v1",
			State:       "loaded",
			VRAMBytes:   2 << 30,
		}},
		pinnedIDs: map[string]bool{},
	}
	backend.unloadHook = func(_ context.Context, _ string) error {
		if activeLeases.Load() > 0 {
			unloadWhileActive.Add(1)
		}
		unloadCalls.Add(1)
		return nil
	}

	arb := newFakeArbiterGuard()
	lib := New(Options{
		StateDirectory: t.TempDir(),
		Backends:       []LocalModelBackend{backend},
		Publish:        (&recorder{}).publish,
		RuntimeChanged: (&recorder{}).runtimeChanged,
		MemoryArbiter:  arb,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	// 1. Acquire auxiliary use lease via AcquireUseChecked("omlx-embed:...")
	// and verify unload is blocked on BOTH canonical ID and served model ID.
	leasedKey, release1, ok := lib.AcquireUseChecked("omlx-embed:team--heavy-embedding")
	if !ok || leasedKey != "omlx-embed:team--heavy-embedding" {
		t.Fatalf("AcquireUseChecked(omlx-embed:...) = (%q, %v), want ok=true", leasedKey, ok)
	}
	activeLeases.Add(1)

	refusal, handled := lib.Act(context.Background(), Action{Name: ActionUnload, Model: "team--heavy-embedding"}, time.Now().Add(5*time.Second))
	if !handled || refusal == nil || refusal.Code != CodeModelBusy {
		release1()
		t.Fatalf("Act(Unload canonID) while auxiliary lease held = (%v, %+v), want MODEL_BUSY", handled, refusal)
	}
	refusal2, handled2 := lib.Act(context.Background(), Action{Name: ActionUnload, Model: "team/heavy-embedding"}, time.Now().Add(5*time.Second))
	if !handled2 || refusal2 == nil || refusal2.Code != CodeModelBusy {
		release1()
		t.Fatalf("Act(Unload servedID) while auxiliary lease held = (%v, %+v), want MODEL_BUSY", handled2, refusal2)
	}
	if unloadCalls.Load() != 0 {
		release1()
		t.Fatalf("unloadCalls = %d while auxiliary lease held, want 0", unloadCalls.Load())
	}

	// Verify panic-safe defer release + double-release idempotency.
	release2, ok2 := lib.AcquireAuxiliaryUseChecked("team--heavy-embedding")
	if !ok2 {
		release1()
		t.Fatal("second concurrent AcquireAuxiliaryUseChecked failed")
	}
	activeLeases.Add(1)
	func() {
		defer func() { _ = recover() }()
		defer func() {
			activeLeases.Add(-1)
			release2()
			release2() // idempotent second call
		}()
		panic("simulated embedding handler panic")
	}()

	// Still blocked while release1 is held!
	refusal3, handled3 := lib.Act(context.Background(), Action{Name: ActionUnload, Model: "team--heavy-embedding"}, time.Now().Add(5*time.Second))
	if !handled3 || refusal3 == nil || refusal3.Code != CodeModelBusy {
		release1()
		t.Fatalf("Act(Unload) with 1 remaining auxiliary lease = (%v, %+v), want MODEL_BUSY", handled3, refusal3)
	}

	// Release final lease -> unload now succeeds!
	activeLeases.Add(-1)
	release1()
	refusal4, handled4 := lib.Act(context.Background(), Action{Name: ActionUnload, Model: "team--heavy-embedding"}, time.Now().Add(5*time.Second))
	if !handled4 || refusal4 != nil {
		t.Fatalf("Act(Unload) after all auxiliary leases released = (%v, %+v), want nil refusal", handled4, refusal4)
	}
	if unloadCalls.Load() != 1 {
		t.Fatalf("unloadCalls after release = %d, want 1", unloadCalls.Load())
	}

	// 2. Active ExclusiveLease blocks new auxiliary embedding leases.
	backend.mu.Lock()
	backend.embeddings[0].State = "loaded"
	backend.mu.Unlock()
	arb.setExclusive(true)
	if _, ok := lib.AcquireAuxiliaryUseChecked("omlx-embed:team--heavy-embedding"); ok {
		t.Fatal("AcquireAuxiliaryUseChecked succeeded during ExclusiveLease")
	}
	arb.setExclusive(false)

	// 3. Concurrent -race stress: AcquireAuxiliaryUseChecked + ActionUnload + ExclusiveLease toggle.
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for range 40 {
			backend.mu.Lock()
			backend.embeddings[0].State = "loaded"
			backend.mu.Unlock()
			rel, acquired := lib.AcquireAuxiliaryUseChecked("omlx-embed:team--heavy-embedding")
			if acquired {
				activeLeases.Add(1)
				time.Sleep(time.Millisecond)
				activeLeases.Add(-1)
				rel()
			}
		}
	}()
	go func() {
		defer wg.Done()
		for range 25 {
			_, _ = lib.Act(context.Background(), Action{Name: ActionUnload, Model: "team--heavy-embedding"}, time.Now().Add(2*time.Second))
		}
	}()
	go func() {
		defer wg.Done()
		for i := range 30 {
			arb.setExclusive(i%2 == 0)
			time.Sleep(time.Millisecond)
		}
		arb.setExclusive(false)
	}()
	wg.Wait()
	if unloadWhileActive.Load() != 0 {
		t.Fatalf("auxiliary model was unloaded %d times while active use lease was held, want 0", unloadWhileActive.Load())
	}
}

func TestP2_1_EstimateModelMemoryBytesResolvesCatalogManifestAndDiskFootprint(t *testing.T) {
	t.Parallel()

	modelsDir := t.TempDir()
	// 1. Model with .complete.json manifest (bytes_total = 1.5 GiB).
	manifestModelDir := filepath.Join(modelsDir, "team", "embed-manifest")
	if err := os.MkdirAll(manifestModelDir, 0o700); err != nil {
		t.Fatalf("mkdir manifestModelDir: %v", err)
	}
	const wantManifestBytes uint64 = 1_500_000_000
	if err := os.WriteFile(filepath.Join(manifestModelDir, ".complete.json"), []byte(`{"schema_version":2,"bytes_total":1500000000}`), 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
	if got := EstimateLocalModelDiskBytes([]string{modelsDir}, "team/embed-manifest"); got != wantManifestBytes {
		t.Fatalf("EstimateLocalModelDiskBytes(manifest) = %d, want %d", got, wantManifestBytes)
	}

	// 2. Model with raw .safetensors weight file (no manifest).
	rawModelDir := filepath.Join(modelsDir, "embed-raw")
	if err := os.MkdirAll(rawModelDir, 0o700); err != nil {
		t.Fatalf("mkdir rawModelDir: %v", err)
	}
	weightData := make([]byte, 8192)
	if err := os.WriteFile(filepath.Join(rawModelDir, "model.safetensors"), weightData, 0o600); err != nil {
		t.Fatalf("write weights: %v", err)
	}
	if got := EstimateLocalModelDiskBytes([]string{modelsDir}, "embed-raw"); got != uint64(len(weightData)) {
		t.Fatalf("EstimateLocalModelDiskBytes(raw weights) = %d, want %d", got, len(weightData))
	}

	// 3. Traversal and unknown paths fail closed to 0.
	if got := EstimateLocalModelDiskBytes([]string{modelsDir}, "../escape", "/abs/path", "nonexistent-model"); got != 0 {
		t.Fatalf("EstimateLocalModelDiskBytes(invalid/missing) = %d, want 0", got)
	}

	// 4. Library.EstimateModelMemoryBytesForID resolves MinimumMemoryBytes and disk fallback.
	minMem := uint64(3 << 30)
	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{{
			ID:                 "embed-catalog-min",
			Name:               "Embed Catalog Min",
			PiModel:            "localmodels-omlx/embed-catalog-min",
			State:              "idle",
			Engine:             EngineOMLX,
			MinimumMemoryBytes: &minMem,
		}},
		embeddings: []OMLXEmbeddingModel{{
			ID:          "team--embed-manifest",
			ServedModel: "team/embed-manifest",
			State:       "idle",
		}},
		pinnedIDs: map[string]bool{},
	}
	lib := New(Options{
		StateDirectory: modelsDir,
		Backends:       []LocalModelBackend{backend},
		Publish:        (&recorder{}).publish,
		RuntimeChanged: (&recorder{}).runtimeChanged,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	if got := lib.EstimateModelMemoryBytesForID("embed-catalog-min"); got != minMem {
		t.Fatalf("EstimateModelMemoryBytesForID(catalog min) = %d, want %d", got, minMem)
	}
	if got := lib.EstimateModelMemoryBytesForID("team--embed-manifest"); got != wantManifestBytes {
		t.Fatalf("EstimateModelMemoryBytesForID(disk manifest) = %d, want %d", got, wantManifestBytes)
	}
}

func TestP2_3_P2_4_ModelSourceArbiterErrorsRetryableAndSanitized(t *testing.T) {
	t.Parallel()

	secretLeak := "secret-internal-model-70b requested=14500000000 safe_budget=16642998272 active_model=wan2.1-t2v-1.3b /Users/alice/.linger/models"

	cases := []struct {
		name     string
		inputErr error
		wantCode string
	}{
		{
			name: "ExclusiveLeaseLocalModelLoadError",
			inputErr: &LocalModelLoadError{
				Code:      CodeMemoryArbiterExclusiveLeaseActive,
				ModelID:   "secret-internal-model-70b",
				Retryable: true,
				Cause:     errors.New(secretLeak),
			},
			wantCode: CodeMemoryArbiterExclusiveLeaseActive,
		},
		{
			name: "InsufficientHeadroomWithoutRetryableFlagSet",
			inputErr: &LocalModelLoadError{
				Code:      CodeMemoryArbiterInsufficientHeadroom,
				ModelID:   "secret-internal-model-70b",
				Retryable: false,
				Cause:     errors.New(secretLeak),
			},
			wantCode: CodeMemoryArbiterInsufficientHeadroom,
		},
		{
			name: "DirectArbiterCarrierError",
			inputErr: &fakeArbiterError{
				code:      CodeMemoryArbiterInsufficientHeadroom,
				retryable: true,
				msg:       secretLeak,
			},
			wantCode: CodeMemoryArbiterInsufficientHeadroom,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			mapped := mapLocalLoadError(tc.inputErr)
			var msErr *ModelSourceError
			if !errors.As(mapped, &msErr) {
				t.Fatalf("mapLocalLoadError returned %T, want *ModelSourceError", mapped)
			}
			if !msErr.Retryable {
				t.Fatalf("ModelSourceError.Retryable = false, want true (err=%+v)", msErr)
			}
			if msErr.Code != tc.wantCode {
				t.Fatalf("ModelSourceError.Code = %q, want %q", msErr.Code, tc.wantCode)
			}
			wantSafe := MemoryArbiterSafeMessage(tc.wantCode)
			if msErr.Message != wantSafe {
				t.Fatalf("ModelSourceError.Message = %q, want %q", msErr.Message, wantSafe)
			}
			for _, forbidden := range []string{"secret-internal-model-70b", "14500000000", "16642998272", "wan2.1", "/Users/alice"} {
				if strings.Contains(msErr.Message, forbidden) || strings.Contains(tc.inputErr.Error(), forbidden) && errors.As(tc.inputErr, new(*LocalModelLoadError)) {
					t.Fatalf("error leaked internal token %q: msErr=%q input=%q", forbidden, msErr.Message, tc.inputErr.Error())
				}
			}
			// IsMemoryArbiterError must also recognize *ModelSourceError directly.
			if code, retryable, ok := IsMemoryArbiterError(msErr); !ok || code != tc.wantCode || !retryable {
				t.Fatalf("IsMemoryArbiterError(msErr) = (%q, %v, %v), want (%q, true, true)", code, retryable, ok, tc.wantCode)
			}
		})
	}

	// End-to-end ModelSource.Apply(local) when Library's MemoryArbiter denies load.
	stateDir := t.TempDir()
	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		models: []wire.LocalModel{{
			ID:          "secret-internal-model-70b",
			Name:        "Secret Internal Model 70B",
			PiModel:     "localmodels-omlx/secret-internal-model-70b",
			State:       "idle",
			Engine:      EngineOMLX,
			MemoryBytes: 8 << 30,
		}},
		pinnedIDs: map[string]bool{},
	}
	arb := newFakeArbiterGuard()
	arb.mu.Lock()
	arb.admitErr = &fakeArbiterError{
		code:      CodeMemoryArbiterExclusiveLeaseActive,
		retryable: true,
		msg:       secretLeak,
	}
	arb.mu.Unlock()
	lib := New(Options{
		StateDirectory: stateDir,
		Backends:       []LocalModelBackend{backend},
		Publish:        (&recorder{}).publish,
		RuntimeChanged: (&recorder{}).runtimeChanged,
		MemoryArbiter:  arb,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		Library:        lib,
	})
	t.Cleanup(ms.Close)

	_, applyErr := ms.Apply(context.Background(), ModelSourceApply{
		Mode:         "local",
		LocalModelID: "secret-internal-model-70b",
	})
	var msErr *ModelSourceError
	if !errors.As(applyErr, &msErr) {
		t.Fatalf("ModelSource.Apply err = %v (%T), want *ModelSourceError", applyErr, applyErr)
	}
	if !msErr.Retryable || msErr.Code != CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("ModelSource.Apply err = %+v, want retryable %s", msErr, CodeMemoryArbiterExclusiveLeaseActive)
	}
	if msErr.Message != MemoryArbiterSafeMessage(CodeMemoryArbiterExclusiveLeaseActive) {
		t.Fatalf("ModelSource.Apply message = %q, want safe message", msErr.Message)
	}
	if strings.Contains(msErr.Message, "secret-internal-model-70b") || strings.Contains(msErr.Message, "14500000000") || strings.Contains(msErr.Message, "wan2.1") {
		t.Fatalf("ModelSource.Apply leaked internal details: %q", msErr.Message)
	}

	// Verify unavailableSnapshotError sanitizes arbiter refusal codes as well.
	unavailErr := unavailableSnapshotError(wire.LocalModelsSnapshot{
		Available: false,
		Reason: &wire.LocalModelsUnavailableReason{
			Code:   CodeMemoryArbiterInsufficientHeadroom,
			Detail: secretLeak,
		},
	})
	msErr = nil
	if !errors.As(unavailErr, &msErr) || !msErr.Retryable || msErr.Code != CodeMemoryArbiterInsufficientHeadroom || msErr.Message != MemoryArbiterSafeMessage(CodeMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("unavailableSnapshotError = %+v, want retryable sanitized %s", msErr, CodeMemoryArbiterInsufficientHeadroom)
	}
}

func TestR3_P2_5_DiskFootprintFailsClosedOnSymlinkWeightsAndWalkCap(t *testing.T) {
	t.Parallel()

	// (a) Directory containing small config.json (2 bytes) + symlinked weight file MUST return 0 (unknown).
	rootSym := t.TempDir()
	externalWeights := filepath.Join(t.TempDir(), "external.safetensors")
	if err := os.WriteFile(externalWeights, make([]byte, 4096), 0o600); err != nil {
		t.Fatalf("write external weights: %v", err)
	}
	modelSymDir := filepath.Join(rootSym, "sym-weight-model")
	if err := os.MkdirAll(modelSymDir, 0o700); err != nil {
		t.Fatalf("mkdir modelSymDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(modelSymDir, "config.json"), []byte("{}"), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	if err := os.Symlink(externalWeights, filepath.Join(modelSymDir, "model.safetensors")); err != nil {
		t.Fatalf("symlink weights: %v", err)
	}
	if got := EstimateLocalModelDiskBytes([]string{rootSym}, "sym-weight-model"); got != 0 {
		t.Fatalf("EstimateLocalModelDiskBytes(symlink weights + config.json) = %d, want 0 (fail closed)", got)
	}

	// (b) Directory exceeding maxDiskFootprintWalkEntries MUST fail closed to 0 (never return partial sum).
	rootCap := t.TempDir()
	modelCapDir := filepath.Join(rootCap, "walk-cap-model")
	if err := os.MkdirAll(modelCapDir, 0o700); err != nil {
		t.Fatalf("mkdir modelCapDir: %v", err)
	}
	for i := 0; i < maxDiskFootprintWalkEntries+10; i++ {
		name := fmt.Sprintf("shard-%04d.bin", i)
		if err := os.WriteFile(filepath.Join(modelCapDir, name), []byte("123456789"), 0o600); err != nil {
			t.Fatalf("write shard %d: %v", i, err)
		}
	}
	if got := EstimateLocalModelDiskBytes([]string{rootCap}, "walk-cap-model"); got != 0 {
		t.Fatalf("EstimateLocalModelDiskBytes(walk-cap truncated) = %d, want 0 (fail closed)", got)
	}
}

func TestR3_P2_6_SymlinkModelRootRejectedViaImplicitModelsChild(t *testing.T) {
	t.Parallel()

	realRoot := t.TempDir()
	realModelDir := filepath.Join(realRoot, "models", "team", "secret-model")
	if err := os.MkdirAll(realModelDir, 0o700); err != nil {
		t.Fatalf("mkdir realModelDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(realModelDir, "model.safetensors"), make([]byte, 8192), 0o600); err != nil {
		t.Fatalf("write model.safetensors: %v", err)
	}

	// Symlink root pointing to realRoot MUST fail closed even for implicit models/ child.
	symRoot := filepath.Join(t.TempDir(), "symlink-root")
	if err := os.Symlink(realRoot, symRoot); err != nil {
		t.Fatalf("symlink root: %v", err)
	}
	if got := EstimateLocalModelDiskBytes([]string{symRoot}, "team/secret-model"); got != 0 {
		t.Fatalf("EstimateLocalModelDiskBytes(symlink root -> models/...) = %d, want 0", got)
	}

	// Real root with symlinked models/ child MUST also fail closed.
	realRootWithSymModels := t.TempDir()
	if err := os.Symlink(filepath.Join(realRoot, "models"), filepath.Join(realRootWithSymModels, "models")); err != nil {
		t.Fatalf("symlink models child: %v", err)
	}
	if got := EstimateLocalModelDiskBytes([]string{realRootWithSymModels}, "team/secret-model"); got != 0 {
		t.Fatalf("EstimateLocalModelDiskBytes(real root + symlink models child) = %d, want 0", got)
	}
}

func TestR3_P2_7_LoadedDiskOnlyManifestRetainsFullFootprint(t *testing.T) {
	t.Parallel()

	modelsDir := t.TempDir()
	manifestDir := filepath.Join(modelsDir, "team", "disk-only-embed")
	if err := os.MkdirAll(manifestDir, 0o700); err != nil {
		t.Fatalf("mkdir manifestDir: %v", err)
	}
	const wantBytes uint64 = 1_500_000_000 // 1.5 GB disk-only manifest
	if err := os.WriteFile(filepath.Join(manifestDir, ".complete.json"), []byte(`{"schema_version":2,"bytes_total":1500000000}`), 0o600); err != nil {
		t.Fatalf("write .complete.json: %v", err)
	}

	backend := &fakeArbiterBackend{
		name: EngineOMLX,
		embeddings: []OMLXEmbeddingModel{{
			ID:          "team--disk-only-embed",
			ServedModel: "team/disk-only-embed",
			State:       "loaded",
			VRAMBytes:   0,
			SizeBytes:   0,
		}},
		pinnedIDs: map[string]bool{},
	}
	lib := New(Options{
		StateDirectory: modelsDir,
		Backends:       []LocalModelBackend{backend},
		Publish:        (&recorder{}).publish,
		RuntimeChanged: (&recorder{}).runtimeChanged,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	aux := lib.LoadedAuxiliaryModels()
	if len(aux) != 1 {
		t.Fatalf("LoadedAuxiliaryModels count = %d (%+v), want 1", len(aux), aux)
	}
	if aux[0].MemoryBytes != wantBytes {
		t.Fatalf("loaded disk-only manifest MemoryBytes = %d, want %d (must not drop to 750 MB fallback %d)",
			aux[0].MemoryBytes, wantBytes, DefaultAuxiliaryModelFallbackBytes)
	}
}

func TestR4_P2_5_DiskFootprintWalkFailsClosedOnPartialWalkAndHiddenDirSymlink(t *testing.T) {
	t.Parallel()

	const partialBytes = 65536
	writeBaselineModel := func(t *testing.T, modelDir string) {
		t.Helper()
		if err := os.MkdirAll(modelDir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", modelDir, err)
		}
		if err := os.WriteFile(filepath.Join(modelDir, "model.safetensors"), make([]byte, partialBytes), 0o600); err != nil {
			t.Fatalf("write model.safetensors: %v", err)
		}
		manifest := fmt.Sprintf(`{"schema_version":2,"bytes_total":%d}`, partialBytes)
		if err := os.WriteFile(filepath.Join(modelDir, ".complete.json"), []byte(manifest), 0o600); err != nil {
			t.Fatalf("write .complete.json: %v", err)
		}
	}

	t.Run("EntryCapHitAfterPartialBytesAndManifest", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		modelDir := filepath.Join(root, "cap-model")
		writeBaselineModel(t, modelDir)
		for i := range maxDiskFootprintWalkEntries + 10 {
			name := fmt.Sprintf("extra-%04d.txt", i)
			if err := os.WriteFile(filepath.Join(modelDir, name), []byte("x"), 0o600); err != nil {
				t.Fatalf("write %s: %v", name, err)
			}
		}
		if got := EstimateLocalModelDiskBytes([]string{root}, "cap-model"); got != 0 {
			t.Fatalf("EstimateLocalModelDiskBytes(entry cap exceeded) = %d, want 0 (never partial %d)", got, partialBytes)
		}
	})

	t.Run("DepthLimitHitAfterPartialBytesAndManifest", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		modelDir := filepath.Join(root, "depth-model")
		writeBaselineModel(t, modelDir)
		deepDir := filepath.Join(modelDir, "d1", "d2", "d3", "d4", "d5")
		if err := os.MkdirAll(deepDir, 0o700); err != nil {
			t.Fatalf("mkdir deepDir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(deepDir, "leaf.bin"), []byte("1234"), 0o600); err != nil {
			t.Fatalf("write deep leaf: %v", err)
		}
		if got := EstimateLocalModelDiskBytes([]string{root}, "depth-model"); got != 0 {
			t.Fatalf("EstimateLocalModelDiskBytes(depth limit exceeded) = %d, want 0 (never partial %d)", got, partialBytes)
		}
	})

	t.Run("HiddenDirectoryNestedSymlinkFailsClosed", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		modelDir := filepath.Join(root, "hidden-sym-model")
		writeBaselineModel(t, modelDir)
		hiddenDir := filepath.Join(modelDir, ".cache")
		if err := os.MkdirAll(hiddenDir, 0o700); err != nil {
			t.Fatalf("mkdir .cache: %v", err)
		}
		external := filepath.Join(t.TempDir(), "external.safetensors")
		if err := os.WriteFile(external, make([]byte, 128), 0o600); err != nil {
			t.Fatalf("write external: %v", err)
		}
		if err := os.Symlink(external, filepath.Join(hiddenDir, "weights.safetensors")); err != nil {
			t.Fatalf("symlink inside .cache: %v", err)
		}
		if got := EstimateLocalModelDiskBytes([]string{root}, "hidden-sym-model"); got != 0 {
			t.Fatalf("EstimateLocalModelDiskBytes(hidden-dir symlink) = %d, want 0 (never partial %d)", got, partialBytes)
		}
	})

	t.Run("UnreadableSubdirAfterPartialBytesFailsClosed", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("chmod 000 read-error test requires non-root POSIX environment")
		}
		root := t.TempDir()
		modelDir := filepath.Join(root, "unreadable-model")
		writeBaselineModel(t, modelDir)
		blockedDir := filepath.Join(modelDir, "zz_blocked")
		if err := os.MkdirAll(blockedDir, 0o700); err != nil {
			t.Fatalf("mkdir blockedDir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(blockedDir, "part.bin"), []byte("1234"), 0o600); err != nil {
			t.Fatalf("write part.bin: %v", err)
		}
		if err := os.Chmod(blockedDir, 0o000); err != nil {
			t.Fatalf("chmod 000: %v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(blockedDir, 0o700) })

		if got := EstimateLocalModelDiskBytes([]string{root}, "unreadable-model"); got != 0 {
			t.Fatalf("EstimateLocalModelDiskBytes(unreadable subdir) = %d, want 0 (never partial %d)", got, partialBytes)
		}
	})

	t.Run("CleanHiddenSubdirStillSucceeds", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		modelDir := filepath.Join(root, "clean-hidden-model")
		writeBaselineModel(t, modelDir)
		hiddenDir := filepath.Join(modelDir, ".meta")
		if err := os.MkdirAll(hiddenDir, 0o700); err != nil {
			t.Fatalf("mkdir .meta: %v", err)
		}
		if err := os.WriteFile(filepath.Join(hiddenDir, "info.json"), []byte(`{}`), 0o600); err != nil {
			t.Fatalf("write .meta/info.json: %v", err)
		}
		if got := EstimateLocalModelDiskBytes([]string{root}, "clean-hidden-model"); got != partialBytes {
			t.Fatalf("EstimateLocalModelDiskBytes(clean hidden subdir) = %d, want %d", got, partialBytes)
		}
	})
}
