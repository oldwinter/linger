package daemon

import (
	"context"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

// TestDefaultSelectorsFailClosedAfterHealthFailureClearsDefault reproduces
// Codex Round-8 P1 #4: with NO explicit local overlay and only model A in the
// library, when "pi-default" or "" initially resolves to A, health check fails,
// refresh drops A and clears Pi's default, retrying MUST NEVER downgrade to an
// unleased (noop, nil) return.
func TestDefaultSelectorsFailClosedAfterHealthFailureClearsDefault(t *testing.T) {
	t.Parallel()
	for _, selector := range []string{"pi-default", ""} {
		name := selector
		if name == "" {
			name = "empty"
		}
		t.Run("missing_row_clears_default_"+name, func(t *testing.T) {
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

			// Health check fails and subsequent Refresh drops row A and clears
			// Pi's default (no local overlay exists in stateDir).
			backend.mu.Lock()
			backend.healthy = false
			backend.includeRowA = false
			backend.mu.Unlock()

			d := &Daemon{
				localModels:         lib,
				localModelsStateDir: stateDir,
			}

			leasedModel, release, failureCode, err := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", selector)
			defer release()
			if err == nil {
				t.Fatalf("selector %q: expected fail-closed error after health failure cleared default, got leasedModel=%q err=nil",
					selector, leasedModel)
			}
			if failureCode == "" {
				t.Fatalf("selector %q: expected non-empty failureCode", selector)
			}
			if leases := lib.ActiveUseLeaseCount(); leases != 0 {
				t.Fatalf("selector %q: ActiveUseLeaseCount() = %d, want 0", selector, leases)
			}
			if lib.IsModelLoadedReady(round7ModelAPiID) {
				t.Fatalf("selector %q: IsModelLoadedReady must be false when row A is missing", selector)
			}
		})

		t.Run("handleModelInvoke_does_not_proceed_unleased_"+name, func(t *testing.T) {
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

			backend.mu.Lock()
			backend.healthy = false
			backend.includeRowA = false
			backend.mu.Unlock()

			invoker := newFakeModelInvoker()
			close(invoker.release)
			d, stream := modelInvokeFixture(t, invoker)
			d.localModels = lib
			d.localModelsStateDir = stateDir

			cmd := modelInvokeCommand("invoke-r8-default-"+name, map[string]any{
				"model":            selector,
				"wake_local_model": true,
			})
			cmd.RuntimeType = "pi"
			if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
				t.Fatal(err)
			}
			payload := waitForModelInvoked(t, stream, "invoke-r8-default-"+name)
			if payload["outcome"] == "completed" {
				t.Fatalf("selector %q: model_invoke proceeded unleased after health failure cleared default: %+v", selector, payload)
			}
			if invoker.calls() != 0 {
				t.Fatalf("selector %q: invoker calls = %d, want 0", selector, invoker.calls())
			}
			if leases := lib.ActiveUseLeaseCount(); leases != 0 {
				t.Fatalf("selector %q: ActiveUseLeaseCount() = %d, want 0", selector, leases)
			}
		})

		t.Run("recovers_via_lastResolvedModelID_when_loadable_"+name, func(t *testing.T) {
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

			// Health check fails and Refresh observes model A became idle (no
			// longer loaded); retry uses lastResolvedModelID=A to Ensure/LoadModel
			// and recovers with a real active lease.
			backend.mu.Lock()
			backend.healthy = false
			backend.stateA = "idle"
			backend.mu.Unlock()

			d := &Daemon{
				localModels:         lib,
				localModelsStateDir: stateDir,
			}

			leasedModel, release, failureCode, err := d.ensureAndAcquireLocalModelUse(t.Context(), "pi", selector)
			if err != nil {
				t.Fatalf("selector %q: expected recovery via Ensure on lastResolvedModelID, got failureCode=%q err=%v",
					selector, failureCode, err)
			}
			defer release()
			if leasedModel != round7ModelAPiID {
				t.Fatalf("selector %q: leasedModel = %q, want %q", selector, leasedModel, round7ModelAPiID)
			}
			if leases := lib.ActiveUseLeaseCount(); leases != 1 {
				t.Fatalf("selector %q: ActiveUseLeaseCount() = %d, want 1", selector, leases)
			}
			if !lib.IsModelLoadedReady(round7ModelAPiID) {
				t.Fatalf("selector %q: expected recovered model A to be loaded & ready", selector)
			}
		})
	}
}
