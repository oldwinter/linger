package localhealth

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

type fakeResetApplier struct {
	restored map[string]string
}

func (f *fakeResetApplier) ReadKnob(string) (string, bool) { return "", false }
func (f *fakeResetApplier) ApplyKnob(context.Context, MutationStep) error {
	return nil
}
func (f *fakeResetApplier) RestoreKnob(_ context.Context, knobKey, _ string, beforeValue string) error {
	if f.restored == nil {
		f.restored = make(map[string]string)
	}
	f.restored[knobKey] = beforeValue
	return nil
}

func TestServiceResetToDefaultsClearsOverrides(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "local-health.sqlite")
	applier := &fakeResetApplier{}
	svc, err := NewService(ServiceOptions{
		DBPath:        dbPath,
		ComputerID:    "comp-1",
		ComputerName:  "Test Mac",
		KnobApplier:   applier,
		DisableTicker: true,
		Now:           func() time.Time { return time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer func() { _ = svc.Close() }()

	if _, err := svc.Store().SetOverride(KnobIdleUnloadTTLSec, `"1800"`, "snap_1", true); err != nil {
		t.Fatalf("SetOverride idle ttl: %v", err)
	}
	if _, err := svc.Store().SetOverride(KnobStandbyPolicy, `"wake_on_demand"`, "snap_1", true); err != nil {
		t.Fatalf("SetOverride standby: %v", err)
	}

	res, err := svc.ResetToDefaults(context.Background(), "comp-1")
	if err != nil {
		t.Fatalf("ResetToDefaults: %v", err)
	}
	if res.ClearedOverrides != 2 || len(res.RestoredKeys) != 2 {
		t.Fatalf("unexpected reset result: %+v", res)
	}
	if applier.restored[KnobIdleUnloadTTLSec] != "0" || applier.restored[KnobStandbyPolicy] != StandbyPolicySkipWhenStandby {
		t.Fatalf("unexpected restored values: %+v", applier.restored)
	}
	remaining, err := svc.Store().ListOverrides()
	if err != nil {
		t.Fatalf("ListOverrides: %v", err)
	}
	if len(remaining) != 0 {
		t.Fatalf("expected 0 remaining overrides, got %d", len(remaining))
	}
}
