package localmodels

import (
	"context"
	"errors"
	"sync"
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
