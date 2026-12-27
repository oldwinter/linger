package localmodels

import (
	"context"
	"testing"
	"time"
)

// TestForceActionLoadNeverBypassesActiveLeases reproduces Codex Round-8 P1 #5:
// per contracts/runner-gateway/envelope.schema.json, load.force overrides ONLY
// memory safety limits and MUST NEVER bypass active inference use leases for
// either Action.UnloadFirst or HEALTH_CHECK_FAILED pre-load reset unloads.
func TestForceActionLoadNeverBypassesActiveLeases(t *testing.T) {
	t.Parallel()
	const (
		modelA = testModel
		modelB = "qwen3-8b:Q4_K_M"
	)

	t.Run("load_force_with_unload_first_refused_while_model_A_leased", func(t *testing.T) {
		fake := newFakeTool(t)
		rowA := model(modelA, "loaded")
		rowB := model(modelB, "idle")
		fake.write("status.json", status(rowA, rowB))
		fake.script("load", fakeScript{
			Lines: []fakeLine{{Line: resultLine(modelB)}},
		})
		record := &recorder{}
		lib := newIdleTestLibrary(t, fake, record, newTestClock(time.Now()), 0, time.Hour)
		lib.Refresh(context.Background())

		_, release, ok := lib.AcquireUseChecked(testPiModel)
		if !ok {
			t.Fatal("expected AcquireUseChecked to succeed for loaded model A")
		}
		defer release()

		refusal, answered := lib.Act(context.Background(), Action{
			Name:        ActionLoad,
			Model:       modelB,
			UnloadFirst: []string{modelA},
			Force:       true,
		}, soon())
		if !answered || refusal == nil || refusal.Code != CodeModelBusy {
			t.Fatalf("load B + unload_first=[A] + force=true while A leased = (%+v, %v), want CodeModelBusy", refusal, answered)
		}
		if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
			t.Fatalf("expected 0 load calls when UnloadFirst target A is leased, got %v", calls)
		}
		if calls := callsWithPrefix(fake, "unload "); len(calls) != 0 {
			t.Fatalf("expected 0 unload calls when UnloadFirst target A is leased, got %v", calls)
		}
		if leases := lib.ActiveUseLeaseCount(); leases != 1 {
			t.Fatalf("ActiveUseLeaseCount() = %d, want 1 (lease on A must stay intact)", leases)
		}
		lib.mu.Lock()
		rowAfter := lib.rowByIDLocked(modelA)
		stateAfter := ""
		if rowAfter != nil {
			stateAfter = rowAfter.State
		}
		lib.mu.Unlock()
		if stateAfter != "loaded" {
			t.Fatalf("model A state after refused force load = %q, want loaded", stateAfter)
		}
	})

	t.Run("load_force_on_health_check_failed_model_A_refused_while_leased", func(t *testing.T) {
		fake := newFakeTool(t)
		failedA := model(modelA, "failed")
		failedA["error"] = map[string]any{
			"code":   "HEALTH_CHECK_FAILED",
			"detail": "health probe timed out",
		}
		fake.write("status.json", status(failedA))
		fake.script("unload", fakeScript{
			Lines: []fakeLine{{Line: resultLine(modelA)}},
		})
		fake.script("load", fakeScript{
			Lines: []fakeLine{{Line: resultLine(modelA)}},
		})
		record := &recorder{}
		lib := newIdleTestLibrary(t, fake, record, newTestClock(time.Now()), 0, time.Hour)
		lib.Refresh(context.Background())

		// Hold an active lease on model A (e.g., acquired before health check failed).
		lib.mu.Lock()
		lib.activity[modelA] = &modelActivity{activeLeases: 1, lastUsedAt: time.Now()}
		lib.mu.Unlock()

		refusal, answered := lib.Act(context.Background(), Action{
			Name:  ActionLoad,
			Model: modelA,
			Force: true,
		}, soon())
		if !answered || refusal == nil || refusal.Code != CodeModelBusy {
			t.Fatalf("load A (HEALTH_CHECK_FAILED) + force=true while A leased = (%+v, %v), want CodeModelBusy", refusal, answered)
		}
		if calls := callsWithPrefix(fake, "unload "); len(calls) != 0 {
			t.Fatalf("expected 0 reset unload calls while A is leased, got %v", calls)
		}
		if calls := callsWithPrefix(fake, "load "); len(calls) != 0 {
			t.Fatalf("expected 0 load calls while A is leased, got %v", calls)
		}
		if leases := lib.ActiveUseLeaseCount(); leases != 1 {
			t.Fatalf("ActiveUseLeaseCount() = %d, want 1 (lease on A must stay intact)", leases)
		}
	})
}
