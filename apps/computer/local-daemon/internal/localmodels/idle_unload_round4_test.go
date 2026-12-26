package localmodels

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestRestartingReservationBlocksWaitPendingUnloadsAndEmptyModelAcquire(t *testing.T) {
	t.Parallel()
	const (
		modelID = "qwen3-restarting"
		piModel = "localmodels-lib/qwen3-restarting"
	)

	lib := New(Options{})
	defer lib.Close()

	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:      modelID,
				Name:    "Qwen3 Restarting",
				PiModel: piModel,
				State:   "loaded",
			},
		},
	}
	// Mark ONLY engine upgrade restarting (l.unloading remains empty).
	lib.engineUpgrades[modelID] = &engineUpgradeOverlay{
		id:         42,
		state:      engineUpgradeStateRestarting,
		restarting: true,
	}
	lib.mu.Unlock()

	if !lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload() == true while restarting reservation is active")
	}
	if !lib.RequiresUseLease("") {
		t.Fatal("expected RequiresUseLease(\"\") == true while a model is restarting")
	}
	if !lib.RequiresUseLease(piModel) {
		t.Fatal("expected RequiresUseLease(piModel) == true for known local model")
	}
	if lib.RequiresUseLease("anthropic/claude-opus-4-6") {
		t.Fatal("expected RequiresUseLease(cloudModel) == false")
	}
	if lib.IsLoadedHealthy(context.Background(), "") {
		t.Fatal("expected IsLoadedHealthy(ctx, \"\") == false while restarting")
	}
	if !lib.IsStandbyModel(piModel) {
		t.Fatal("expected IsStandbyModel(piModel) == true while restarting")
	}

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- lib.WaitPendingUnloads(context.Background())
	}()

	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoaded(context.Background(), "")
	}()

	select {
	case err := <-waitDone:
		t.Fatalf("WaitPendingUnloads returned early during restarting-only reservation: %v", err)
	case err := <-ensureDone:
		t.Fatalf("EnsureLoaded(\"\") returned early during restarting-only reservation: %v", err)
	case <-time.After(30 * time.Millisecond):
	}

	// Concurrent AcquireUseChecked calls (empty and named) MUST NOT lease a restarting model.
	var wg sync.WaitGroup
	var leasedWhileRestarting atomic.Bool
	for range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, rel, ok := lib.AcquireUseChecked("")
			if ok {
				leasedWhileRestarting.Store(true)
			}
			rel()
		}()
		go func() {
			defer wg.Done()
			_, rel, ok := lib.AcquireUseChecked(piModel)
			if ok {
				leasedWhileRestarting.Store(true)
			}
			rel()
		}()
	}
	wg.Wait()
	if leasedWhileRestarting.Load() {
		t.Fatal("AcquireUseChecked granted a lease while restarting reservation was active")
	}

	// Clearing the restarting overlay under l.mu must broadcast and wake all waiters.
	lib.mu.Lock()
	lib.clearEngineUpgradeOverlayLocked(modelID, 42)
	lib.mu.Unlock()

	for name, ch := range map[string]chan error{"WaitPendingUnloads": waitDone, "EnsureLoaded": ensureDone} {
		select {
		case err := <-ch:
			if err != nil {
				t.Fatalf("%s returned error after restarting cleared: %v", name, err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s did not wake after restarting overlay cleared", name)
		}
	}

	if lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload() == false after restarting cleared")
	}

	// After restarting finishes, empty-model AcquireUseChecked must lease the loaded model.
	leasedModel, rel, ok := lib.AcquireUseChecked("")
	if !ok || leasedModel != piModel {
		t.Fatalf("expected AcquireUseChecked(\"\") == (%q, _, true) after restarting cleared, got (%q, _, %v)", piModel, leasedModel, ok)
	}
	lib.mu.Lock()
	leases := lib.activity[modelID].activeLeases
	lib.mu.Unlock()
	if leases != 1 {
		t.Fatalf("activeLeases = %d, want 1", leases)
	}
	rel()
	lib.mu.Lock()
	leasesAfter := lib.activity[modelID].activeLeases
	lib.mu.Unlock()
	if leasesAfter != 0 {
		t.Fatalf("activeLeases after release = %d, want 0", leasesAfter)
	}
}
