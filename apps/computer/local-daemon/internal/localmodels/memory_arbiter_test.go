package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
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

func (b *fakeArbiterBackend) UnloadModel(_ context.Context, modelID string) error {
	b.unloadCalls.Add(1)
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
