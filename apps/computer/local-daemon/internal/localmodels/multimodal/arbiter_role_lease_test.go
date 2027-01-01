package multimodal

import (
	"context"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestMemoryArbiterRoleQualifiedAuxiliaryLeaseIsolation(t *testing.T) {
	t.Parallel()

	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      14_000_000_000,
	})
	t.Cleanup(arbiter.Close)

	auxKeys := []string{
		localmodels.AuxiliaryLeaseKey("omlx-aux--team--alpha"),
		localmodels.AuxiliaryLeaseKey("team/alpha"),
		localmodels.AuxiliaryLeaseKey("team--alpha"),
		"omlx-aux--team--alpha",
	}
	rel, err := arbiter.AcquireModelUseLease(auxKeys, true)
	if err != nil {
		t.Fatalf("AcquireModelUseLease: %v", err)
	}
	defer rel()

	// Colliding chat wire IDs ("team--alpha") and potential stripped forms
	// ("aux:team--alpha") MUST NOT see an active lease.
	if arbiter.HasActiveModelUseLease("team--alpha", "team/alpha", "aux:team--alpha", "aux:omlx-aux--team--alpha") {
		t.Fatal("HasActiveModelUseLease reported active chat lease for role-qualified @aux keys")
	}
	if !arbiter.HasActiveModelUseLease(localmodels.AuxiliaryLeaseKey("team--alpha")) {
		t.Fatal("HasActiveModelUseLease did not report active lease for @aux:team--alpha")
	}
	if _, unloadErr := arbiter.BeginModelUnload([]string{localmodels.AuxiliaryLeaseKey("team--alpha")}); !errors.Is(unloadErr, ErrModelUseLeaseBusy) {
		t.Fatalf("BeginModelUnload(@aux:team--alpha) err = %v, want ErrModelUseLeaseBusy", unloadErr)
	}
	finishChatUnload, chatUnloadErr := arbiter.BeginModelUnload([]string{"team--alpha"})
	if chatUnloadErr != nil {
		t.Fatalf("BeginModelUnload(chat team--alpha) blocked by @aux lease: %v", chatUnloadErr)
	}
	finishChatUnload()

	// Verify SnapshotLLMController preserves AuxiliaryModelFootprint.Pinned=false
	// even when chat pinnedFn returns true for a primary chat ID.
	ctrl := NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "team--alpha", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 5_800_000_000},
				},
			}
		},
		func(context.Context, string) error { return nil },
	).WithPinnedCheck(func(id string) bool {
		return id == "team--alpha" || id == "omlx-aux--team--alpha"
	}).WithAuxiliaryModels(func() []LoadedModelInfo {
		return []LoadedModelInfo{
			{ID: "omlx-aux--team--alpha", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 3_000_000_000, Pinned: false},
		}
	})
	loaded, err := ctrl.LoadedModels(context.Background())
	if err != nil || len(loaded) != 2 {
		t.Fatalf("LoadedModels() = (%+v, %v), want 2 entries", loaded, err)
	}
	if !loaded[0].Pinned || loaded[1].Pinned {
		t.Fatalf("LoadedModels() pin flags = [%v, %v], want [true, false]", loaded[0].Pinned, loaded[1].Pinned)
	}
}
