package daemon

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type arbiterLeaseTestBackend struct {
	mu        sync.Mutex
	models    []wire.LocalModel
	loadCalls atomic.Int32
}

func (b *arbiterLeaseTestBackend) Name() string { return localmodels.EngineOMLX }

func (b *arbiterLeaseTestBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []localmodels.DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	copied := make([]wire.LocalModel, len(b.models))
	copy(copied, b.models)
	var specs []localmodels.DirectPiModelSpec
	for _, m := range copied {
		if m.State == "loaded" && m.PiModel != "" {
			specs = append(specs, localmodels.DirectPiModelSpec{
				Provider: "localmodels-lib-" + m.ID,
				Model:    m.Name,
				PiModel:  m.PiModel,
				Name:     m.Name,
				API:      "openai-completions",
				BaseURL:  "http://127.0.0.1:1/v1",
			})
		}
	}
	return wire.LocalModelsSnapshot{Available: true, Models: copied}, specs, nil
}

func (b *arbiterLeaseTestBackend) Healthy(context.Context) bool { return true }
func (b *arbiterLeaseTestBackend) SupportsNativeJSONSchema(wire.LocalModel) bool {
	return false
}
func (b *arbiterLeaseTestBackend) Close(context.Context) error { return nil }
func (b *arbiterLeaseTestBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == localmodels.EngineOMLX
}

func (b *arbiterLeaseTestBackend) LoadModel(_ context.Context, modelID string) error {
	b.loadCalls.Add(1)
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := range b.models {
		if b.models[i].ID == modelID {
			b.models[i].State = "loaded"
			return nil
		}
	}
	return errors.New("unknown model")
}

func (b *arbiterLeaseTestBackend) UnloadModel(_ context.Context, modelID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := range b.models {
		if b.models[i].ID == modelID {
			b.models[i].State = "idle"
			return nil
		}
	}
	return nil
}

func newArbiterLeaseTestDaemon(t *testing.T, models []wire.LocalModel) (*Daemon, *localmodels.Library, *arbiterLeaseTestBackend, *multimodal.MemoryArbiter) {
	t.Helper()
	backend := &arbiterLeaseTestBackend{models: models}
	stateDir := t.TempDir()
	lib := localmodels.New(localmodels.Options{
		StateDirectory: stateDir,
		ActionTimeout:  2 * time.Second,
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	t.Cleanup(lib.Close)
	lib.Refresh(t.Context())

	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
		LLM: multimodal.NewSnapshotLLMController(
			lib.Snapshot,
			func(ctx context.Context, modelID string) error {
				refusal, answered := lib.Act(ctx, localmodels.Action{
					Name:  localmodels.ActionUnload,
					Model: modelID,
				}, time.Now().Add(5*time.Second))
				if !answered {
					return errors.New("unload timeout")
				}
				if refusal != nil {
					return errors.New(refusal.Code)
				}
				return nil
			},
		),
	})
	mediaSvc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = mediaSvc.Close(context.Background()) })

	d := &Daemon{
		localModels:         lib,
		localModelsStateDir: stateDir,
		localMedia:          mediaSvc,
	}
	return d, lib, backend, arb
}

func TestDaemonLocalModelLeaseRespectsExclusiveLeaseAndRestoresAfterRelease(t *testing.T) {
	const (
		modelID = "qwen3.5-9b"
		piModel = "localmodels-lib-qwen3.5-9b/Qwen3.5-9B"
	)
	d, lib, backend, arb := newArbiterLeaseTestDaemon(t, []wire.LocalModel{
		{
			ID:          modelID,
			Name:        "Qwen3.5-9B",
			Engine:      localmodels.EngineOMLX,
			State:       "idle",
			PiModel:     piModel,
			MemoryBytes: (7 << 30) + (512 << 20),
		},
	})

	// 1. Wan2.1 acquires ExclusiveLease.
	lease, err := arb.AcquireExclusive(t.Context(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: (7 << 30) + (512 << 20),
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}

	// 2. Competing LLM wake/load MUST be blocked before EnsureLoaded / LoadModel runs.
	_, release, failureCode, err := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", piModel)
	defer release()
	if !errors.Is(err, multimodal.ErrMemoryArbiterExclusiveLeaseActive) {
		t.Fatalf("ensureAndAcquireLocalModelUse during ExclusiveLease err = %v, want ErrMemoryArbiterExclusiveLeaseActive", err)
	}
	if failureCode == "" {
		t.Fatal("expected non-empty failureCode when blocked by ExclusiveLease")
	}
	var loadErr *localmodels.LocalModelLoadError
	if !errors.As(err, &loadErr) || loadErr.Code != multimodal.CodeArbiterExclusiveLeaseActive {
		t.Fatalf("expected wrapped *LocalModelLoadError with code %s, got %+v", multimodal.CodeArbiterExclusiveLeaseActive, loadErr)
	}
	if calls := backend.loadCalls.Load(); calls != 0 {
		t.Fatalf("backend.LoadModel called %d time(s) during ExclusiveLease, want 0", calls)
	}
	if active := lib.ActiveUseLeaseCount(); active != 0 {
		t.Fatalf("ActiveUseLeaseCount() = %d, want 0", active)
	}

	// 3. wake_local_model=false healthy check also blocks during ExclusiveLease.
	_, healthyRelease, ok := d.acquireLocalModelUseForHealthyCheck(t.Context(), "pi", piModel)
	healthyRelease()
	if ok {
		t.Fatal("expected acquireLocalModelUseForHealthyCheck=false during ExclusiveLease")
	}

	// 4. Cloud / non-local models remain completely unaffected by local MemoryArbiter.
	_, cloudRelease, cloudCode, cloudErr := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", "anthropic/claude-sonnet-4")
	cloudRelease()
	if cloudErr != nil || cloudCode != "" {
		t.Fatalf("non-local model blocked by ExclusiveLease: code=%q err=%v", cloudCode, cloudErr)
	}

	// 5. Releasing ExclusiveLease restores LLM admission immediately.
	lease.Release()
	leasedModel, releaseAfter, failureCodeAfter, errAfter := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", piModel)
	if errAfter != nil || failureCodeAfter != "" {
		t.Fatalf("ensureAndAcquireLocalModelUse after ExclusiveLease release failed: code=%q err=%v", failureCodeAfter, errAfter)
	}
	defer releaseAfter()
	if leasedModel != piModel {
		t.Fatalf("leasedModel = %q, want %q", leasedModel, piModel)
	}
	if calls := backend.loadCalls.Load(); calls != 1 {
		t.Fatalf("backend.LoadModel calls after release = %d, want 1", calls)
	}
}

func TestDaemonLocalModelLeaseEnforcesSoftYieldHeadroomAndAllowsSmallModel(t *testing.T) {
	const (
		bigModelID   = "qwen3.5-9b"
		bigPiModel   = "localmodels-lib-qwen3.5-9b/Qwen3.5-9B"
		smallModelID = "qwen3-1.7b"
		smallPiModel = "localmodels-lib-qwen3-1.7b/Qwen3-1.7B"
	)
	d, lib, backend, arb := newArbiterLeaseTestDaemon(t, []wire.LocalModel{
		{
			ID:          bigModelID,
			Name:        "Qwen3.5-9B",
			Engine:      localmodels.EngineOMLX,
			State:       "loaded",
			PiModel:     bigPiModel,
			MemoryBytes: (7 << 30) + (512 << 20),
		},
		{
			ID:          smallModelID,
			Name:        "Qwen3-1.7B",
			Engine:      localmodels.EngineOMLX,
			State:       "idle",
			PiModel:     smallPiModel,
			MemoryBytes: 2 << 30,
		},
	})

	// mflux Flux2-Klein-4B (10.7 GiB) triggers SoftYield, unloading Qwen3.5-9B.
	// Remaining headroom: 15.5 - 1.30 - 10.7 = 3.5 GiB.
	lease, err := arb.Acquire(t.Context(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityImage,
		ModelID:            multimodal.PresetFlux2Klein4BID,
		EstimatedPeakBytes: (10 << 30) + (717 << 20),
	})
	if err != nil {
		t.Fatalf("Acquire SoftYield: %v", err)
	}
	defer lease.Release()
	if lease.Strategy != multimodal.StrategySoftYield {
		t.Fatalf("strategy = %s, want %s", lease.Strategy, multimodal.StrategySoftYield)
	}
	lib.Refresh(t.Context())

	// Re-loading the 7.5 GiB model exceeds remaining 3.5 GiB headroom -> rejected!
	_, relBig, bigCode, bigErr := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", bigPiModel)
	relBig()
	if !errors.Is(bigErr, multimodal.ErrMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("big model during SoftYield err = %v, want ErrMemoryArbiterInsufficientHeadroom", bigErr)
	}
	if bigCode == "" {
		t.Fatal("expected non-empty failureCode for headroom rejection")
	}
	if calls := backend.loadCalls.Load(); calls != 0 {
		t.Fatalf("expected 0 LoadModel calls for rejected big model, got %d", calls)
	}

	// Loading the small 2.0 GiB model fits within 3.5 GiB remaining headroom -> allowed!
	leasedSmall, relSmall, smallCode, smallErr := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", smallPiModel)
	if smallErr != nil || smallCode != "" {
		t.Fatalf("small 2 GiB model during SoftYield failed: code=%q err=%v", smallCode, smallErr)
	}
	defer relSmall()
	if leasedSmall != smallPiModel {
		t.Fatalf("leasedSmall = %q, want %q", leasedSmall, smallPiModel)
	}
	if calls := backend.loadCalls.Load(); calls != 1 {
		t.Fatalf("expected 1 LoadModel call for small fitting model, got %d", calls)
	}
}

func TestDaemonHandleModelInvokeBlockedCleanlyDuringExclusiveLease(t *testing.T) {
	const (
		modelID = "qwen3.5-9b"
		piModel = "localmodels-lib-qwen3.5-9b/Qwen3.5-9B"
	)
	backend := &arbiterLeaseTestBackend{
		models: []wire.LocalModel{
			{
				ID:          modelID,
				Name:        "Qwen3.5-9B",
				Engine:      localmodels.EngineOMLX,
				State:       "idle",
				PiModel:     piModel,
				MemoryBytes: (7 << 30) + (512 << 20),
			},
		},
	}
	stateDir := t.TempDir()
	lib := localmodels.New(localmodels.Options{
		StateDirectory: stateDir,
		ActionTimeout:  2 * time.Second,
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	lib.Refresh(t.Context())

	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
	})
	mediaSvc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() { _ = mediaSvc.Close(context.Background()) }()

	lease, err := arb.AcquireExclusive(t.Context(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: (7 << 30) + (512 << 20),
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	defer lease.Release()

	invoker := newFakeModelInvoker()
	close(invoker.release)
	d, stream := modelInvokeFixture(t, invoker)
	d.localModels = lib
	d.localModelsStateDir = stateDir
	d.localMedia = mediaSvc

	cmd := modelInvokeCommand("invoke-exclusive-blocked", map[string]any{
		"model":            piModel,
		"wake_local_model": true,
	})
	cmd.RuntimeType = "pi"
	if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	payload := waitForModelInvoked(t, stream, "invoke-exclusive-blocked")
	if payload["outcome"] != "runtime_unavailable" {
		t.Fatalf("expected outcome=runtime_unavailable during ExclusiveLease, got %+v", payload)
	}
	if invoker.calls() != 0 {
		t.Fatalf("expected 0 invoker calls during ExclusiveLease, got %d", invoker.calls())
	}
	if backend.loadCalls.Load() != 0 {
		t.Fatalf("expected 0 backend LoadModel calls during ExclusiveLease, got %d", backend.loadCalls.Load())
	}
}
