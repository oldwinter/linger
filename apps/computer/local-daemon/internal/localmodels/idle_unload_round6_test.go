package localmodels

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestAcquireUseCheckedRejectsIdleModelRow(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	record := &recorder{}
	library := newIdleTestLibrary(t, fake, record, newTestClock(time.Now()), 0, time.Hour)
	library.Refresh(context.Background())

	leasedModel, rel, ok := library.AcquireUseChecked(testPiModel)
	if ok || leasedModel != "" {
		rel()
		t.Fatalf("AcquireUseChecked on idle row = (%q, _, %v), want (\"\", _, false)", leasedModel, ok)
	}
	if leases := library.ActiveUseLeaseCount(); leases != 0 {
		t.Fatalf("ActiveUseLeaseCount after rejected idle acquire = %d, want 0", leases)
	}
	rel()
}

func TestLegacyToolNonForceActionUnloadAndUnloadFirstRespectActiveLeases(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	idleAfter, _ := json.Marshal(status(model(testModel, "idle")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: idleAfter,
	})
	record := &recorder{}
	library := newIdleTestLibrary(t, fake, record, newTestClock(time.Now()), 0, time.Hour)
	library.Refresh(context.Background())

	leasedModel, release, ok := library.AcquireUseChecked(testPiModel)
	if !ok || leasedModel != NormalizeLocalPiModel(testPiModel) {
		t.Fatalf("AcquireUseChecked(loaded) = (%q, _, %v), want (%q, _, true)", leasedModel, ok, NormalizeLocalPiModel(testPiModel))
	}

	// 1. Legacy tool path (runAction): non-force ActionUnload MUST be refused
	// with CodeModelBusy while an active lease is held.
	refusal, answered := library.Act(context.Background(), Action{
		Name:  ActionUnload,
		Model: testModel,
	}, soon())
	if !answered || refusal == nil || refusal.Code != CodeModelBusy {
		t.Fatalf("non-force legacy ActionUnload while leased = (%+v, %v), want CodeModelBusy", refusal, answered)
	}
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 0 {
		t.Fatalf("legacy tool unload was executed while leased: %v", calls)
	}

	// 2. Non-force ActionLoad with UnloadFirst targeting the leased model MUST
	// also be refused with CodeModelBusy.
	loadRefusal, loadAnswered := library.Act(context.Background(), Action{
		Name:        ActionLoad,
		Model:       "other-model:Q4_K_M",
		UnloadFirst: []string{testModel},
	}, soon())
	if !loadAnswered || loadRefusal == nil || loadRefusal.Code != CodeModelBusy {
		t.Fatalf("non-force ActionLoad(UnloadFirst=[leased]) = (%+v, %v), want CodeModelBusy", loadRefusal, loadAnswered)
	}

	// 3. After releasing the lease, non-force ActionUnload succeeds normally.
	release()
	refusalAfter, answeredAfter := library.Act(context.Background(), Action{
		Name:  ActionUnload,
		Model: testModel,
	}, soon())
	if !answeredAfter || refusalAfter != nil {
		t.Fatalf("non-force legacy ActionUnload after release = (%+v, %v), want (nil, true)", refusalAfter, answeredAfter)
	}
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 1 {
		t.Fatalf("expected 1 legacy unload after release, got %v", calls)
	}
}

func TestForceActionUnloadAllowedWhileLeased(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	idleAfter, _ := json.Marshal(status(model(testModel, "idle")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: idleAfter,
	})
	record := &recorder{}
	library := newIdleTestLibrary(t, fake, record, newTestClock(time.Now()), 0, time.Hour)
	library.Refresh(context.Background())

	_, release, ok := library.AcquireUseChecked(testPiModel)
	if !ok {
		t.Fatal("expected AcquireUseChecked to succeed on loaded model")
	}
	defer release()

	refusal, answered := library.Act(context.Background(), Action{
		Name:  ActionUnload,
		Model: testModel,
		Force: true,
	}, soon())
	if !answered || refusal != nil {
		t.Fatalf("forced ActionUnload while leased = (%+v, %v), want (nil, true)", refusal, answered)
	}
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 1 {
		t.Fatalf("expected 1 forced unload call, got %v", calls)
	}
}
