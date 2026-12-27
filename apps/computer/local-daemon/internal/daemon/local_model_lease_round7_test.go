package daemon

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type round7HealthRefreshBackend struct {
	mu            sync.Mutex
	healthy       bool
	available     bool
	includeRowA   bool
	stateA        string
	recoverOnLoad bool
	loadCalls     int
	snapCalls     int
}

const (
	round7ModelAID   = "qwen3-r7-a"
	round7ModelAPiID = "localmodels-lib-qwen3-r7-a/Qwen3-R7-A"
)

func (b *round7HealthRefreshBackend) Name() string { return localmodels.EngineOMLX }

func (b *round7HealthRefreshBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []localmodels.DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.snapCalls++
	if !b.available {
		return wire.LocalModelsSnapshot{Available: false}, nil, errors.New("backend unavailable")
	}
	var models []wire.LocalModel
	var specs []localmodels.DirectPiModelSpec
	if b.includeRowA {
		models = append(models, wire.LocalModel{
			ID:          round7ModelAID,
			Name:        "Qwen3 R7 A",
			Engine:      localmodels.EngineOMLX,
			State:       b.stateA,
			PiModel:     round7ModelAPiID,
			MemoryBytes: 2 << 30,
		})
		if b.stateA == "loaded" {
			specs = append(specs, localmodels.DirectPiModelSpec{
				Provider: "localmodels-lib-qwen3-r7-a",
				Model:    "Qwen3-R7-A",
				PiModel:  round7ModelAPiID,
				Name:     "Qwen3 R7 A",
				API:      "openai-completions",
				BaseURL:  "http://127.0.0.1:1/v1",
			})
		}
	}
	return wire.LocalModelsSnapshot{
		Available: true,
		Models:    models,
	}, specs, nil
}

func (b *round7HealthRefreshBackend) Healthy(context.Context) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.healthy
}

func (b *round7HealthRefreshBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return false }
func (b *round7HealthRefreshBackend) Close(context.Context) error                   { return nil }
func (b *round7HealthRefreshBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == localmodels.EngineOMLX
}

func (b *round7HealthRefreshBackend) LoadModel(context.Context, string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.loadCalls++
	if !b.recoverOnLoad {
		return errors.New("cannot load")
	}
	b.available = true
	b.includeRowA = true
	b.stateA = "loaded"
	b.healthy = true
	return nil
}

func TestEnsureAndAcquireLocalModelUsePositiveReadinessOnHealthFailureAndMissingOrUnavailableRefresh(t *testing.T) {
	t.Parallel()
	t.Run("missing_row_after_failed_health_check_fails_closed_and_releases_lease", func(t *testing.T) {
		backend := &round7HealthRefreshBackend{
			healthy:     true,
			available:   true,
			includeRowA: true,
			stateA:      "loaded",
		}
		stateDir := t.TempDir()
		lib := localmodels.New(localmodels.Options{
			StateDirectory: stateDir,
			ActionTimeout:  2 * time.Second,
			Backends:       []localmodels.LocalModelBackend{backend},
		})
		defer lib.Close()
		lib.Refresh(t.Context())

		// Cached snapshot now has A with State="loaded". Next, live health check
		// fails and subsequent Refresh drops A completely from snapshot.Models.
		backend.mu.Lock()
		backend.healthy = false
		backend.includeRowA = false
		backend.mu.Unlock()

		d := &Daemon{
			localModels:         lib,
			localModelsStateDir: stateDir,
		}

		leasedModel, release, failureCode, err := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", round7ModelAPiID)
		defer release()
		if err == nil {
			t.Fatalf("expected fail-closed error when refreshed snapshot drops model A, got leasedModel=%q", leasedModel)
		}
		if failureCode == "" {
			t.Fatal("expected non-empty failureCode on unavailable local model")
		}
		if leases := lib.ActiveUseLeaseCount(); leases != 0 {
			t.Fatalf("stale active lease leaked after missing-row refresh: ActiveUseLeaseCount() = %d, want 0", leases)
		}
		if lib.IsModelLoadedReady(round7ModelAPiID) {
			t.Fatal("IsModelLoadedReady must return false when model row is missing")
		}
	})

	t.Run("unavailable_snapshot_after_failed_health_check_fails_closed_and_releases_lease", func(t *testing.T) {
		backend := &round7HealthRefreshBackend{
			healthy:     true,
			available:   true,
			includeRowA: true,
			stateA:      "loaded",
		}
		stateDir := t.TempDir()
		lib := localmodels.New(localmodels.Options{
			StateDirectory: stateDir,
			ActionTimeout:  2 * time.Second,
			Backends:       []localmodels.LocalModelBackend{backend},
		})
		defer lib.Close()
		lib.Refresh(t.Context())

		// Live health check fails and subsequent Refresh returns Available=false.
		backend.mu.Lock()
		backend.healthy = false
		backend.available = false
		backend.mu.Unlock()

		d := &Daemon{
			localModels:         lib,
			localModelsStateDir: stateDir,
		}

		leasedModel, release, _, err := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", round7ModelAPiID)
		defer release()
		if err == nil {
			t.Fatalf("expected fail-closed error when refreshed snapshot is unavailable, got leasedModel=%q", leasedModel)
		}
		if leases := lib.ActiveUseLeaseCount(); leases != 0 {
			t.Fatalf("stale active lease leaked after unavailable refresh: ActiveUseLeaseCount() = %d, want 0", leases)
		}
		if lib.IsModelLoadedReady(round7ModelAPiID) {
			t.Fatal("IsModelLoadedReady must return false when snapshot.Available is false")
		}
	})

	t.Run("idle_after_failed_health_check_recovers_only_after_ensure_restores_loaded_ready", func(t *testing.T) {
		backend := &round7HealthRefreshBackend{
			healthy:       true,
			available:     true,
			includeRowA:   true,
			stateA:        "loaded",
			recoverOnLoad: true,
		}
		stateDir := t.TempDir()
		lib := localmodels.New(localmodels.Options{
			StateDirectory: stateDir,
			ActionTimeout:  2 * time.Second,
			Backends:       []localmodels.LocalModelBackend{backend},
		})
		defer lib.Close()
		lib.Refresh(t.Context())

		// Live health check fails and Refresh observes model A became idle;
		// EnsureLoaded triggers LoadModel which restores State="loaded" & healthy.
		backend.mu.Lock()
		backend.healthy = false
		backend.stateA = "idle"
		backend.mu.Unlock()

		d := &Daemon{
			localModels:         lib,
			localModelsStateDir: stateDir,
		}

		leasedModel, release, _, err := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", round7ModelAPiID)
		if err != nil {
			t.Fatalf("expected recovery after Ensure restored loaded=true, got err=%v", err)
		}
		if leasedModel != round7ModelAPiID {
			release()
			t.Fatalf("leasedModel = %q, want %q", leasedModel, round7ModelAPiID)
		}
		if !lib.IsModelLoadedReady(round7ModelAPiID) {
			release()
			t.Fatal("expected IsModelLoadedReady=true after recovery")
		}
		if leases := lib.ActiveUseLeaseCount(); leases != 1 {
			release()
			t.Fatalf("ActiveUseLeaseCount() = %d, want 1 while lease held", leases)
		}
		release()
		if leases := lib.ActiveUseLeaseCount(); leases != 0 {
			t.Fatalf("ActiveUseLeaseCount() = %d after release, want 0", leases)
		}
	})
}
