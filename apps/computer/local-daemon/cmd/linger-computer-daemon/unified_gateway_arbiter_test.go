package main

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type gatewayArbiterTestBackend struct {
	mu        sync.Mutex
	models    []wire.LocalModel
	loadCalls atomic.Int32
}

func (b *gatewayArbiterTestBackend) Name() string { return localmodels.EngineOMLX }

func (b *gatewayArbiterTestBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []localmodels.DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	copied := make([]wire.LocalModel, len(b.models))
	copy(copied, b.models)
	return wire.LocalModelsSnapshot{Available: true, Models: copied}, nil, nil
}

func (b *gatewayArbiterTestBackend) Healthy(context.Context) bool { return true }
func (b *gatewayArbiterTestBackend) SupportsNativeJSONSchema(wire.LocalModel) bool {
	return false
}
func (b *gatewayArbiterTestBackend) Close(context.Context) error { return nil }
func (b *gatewayArbiterTestBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == localmodels.EngineOMLX
}

func (b *gatewayArbiterTestBackend) LoadModel(_ context.Context, modelID string) error {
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

func TestUnifiedGatewayCatalogEnsureLoadedRespectsMemoryArbiterLeases(t *testing.T) {
	backend := &gatewayArbiterTestBackend{
		models: []wire.LocalModel{
			{
				ID:          "qwen3.5-9b",
				Name:        "Qwen3.5-9B",
				Engine:      localmodels.EngineOMLX,
				State:       "idle",
				PiModel:     "localmodels-lib-qwen3.5-9b/Qwen3.5-9B",
				MemoryBytes: (7 << 30) + (512 << 20),
			},
			{
				ID:          "qwen3-1.7b",
				Name:        "Qwen3-1.7B",
				Engine:      localmodels.EngineOMLX,
				State:       "idle",
				PiModel:     "localmodels-lib-qwen3-1.7b/Qwen3-1.7B",
				MemoryBytes: 2 << 30,
			},
		},
	}
	lib := localmodels.New(localmodels.Options{
		StateDirectory: t.TempDir(),
		ActionTimeout:  2 * time.Second,
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	defer lib.Close()
	lib.Refresh(t.Context())

	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
	})
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() { _ = mediaSvc.Close(context.Background()) }()

	catalog := &localModelsCatalogAdapter{
		library:    lib,
		localMedia: mediaSvc,
	}

	// 1. ExclusiveLease blocks EnsureLoaded without touching the backend.
	exLease, err := arb.AcquireExclusive(t.Context(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: (7 << 30) + (512 << 20),
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	if err := catalog.EnsureLoaded(t.Context(), "qwen3.5-9b"); !errors.Is(err, multimodal.ErrMemoryArbiterExclusiveLeaseActive) {
		t.Fatalf("EnsureLoaded during ExclusiveLease err = %v, want ErrMemoryArbiterExclusiveLeaseActive", err)
	}
	if backend.loadCalls.Load() != 0 {
		t.Fatalf("expected 0 LoadModel calls during ExclusiveLease, got %d", backend.loadCalls.Load())
	}
	exLease.Release()

	// 2. SoftYield / active 10.7 GiB image lease blocks 7.5 GiB LLM but allows 2.0 GiB LLM.
	imgLease, err := arb.Acquire(t.Context(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityImage,
		ModelID:            multimodal.PresetFlux2Klein4BID,
		EstimatedPeakBytes: (10 << 30) + (717 << 20),
	})
	if err != nil {
		t.Fatalf("Acquire image lease: %v", err)
	}
	if err := catalog.EnsureLoaded(t.Context(), "qwen3.5-9b"); !errors.Is(err, multimodal.ErrMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("EnsureLoaded big model during image lease err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
	}
	if err := catalog.EnsureLoaded(t.Context(), "qwen3-1.7b"); err != nil {
		t.Fatalf("EnsureLoaded small model during image lease: %v", err)
	}
	imgLease.Release()

	// 3. Releasing image lease restores loading the 7.5 GiB LLM.
	if err := catalog.EnsureLoaded(t.Context(), "qwen3.5-9b"); err != nil {
		t.Fatalf("EnsureLoaded big model after release: %v", err)
	}
}
