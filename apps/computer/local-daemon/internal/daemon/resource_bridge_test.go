package daemon

import (
	"testing"
)

func TestCancelOperationByIDReturnsNotFoundForExpiredOperation(t *testing.T) {
	d := &Daemon{
		activeOperations: map[string]*activeOperation{},
	}
	found, reap, err := d.CancelOperationByID("op-already-finished", "Stopped from Resource Manager")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if found {
		t.Fatal("expected found=false for non-active expired operation")
	}
	if reap.Matched != 0 || reap.Signaled != 0 || reap.Killed != 0 {
		t.Fatalf("expired stop_operation must not reap lineage, got %+v", reap)
	}
}

func TestMemoryPressurePolicyToWireMatchesDefaultsAndCustomSettings(t *testing.T) {
	const gib = uint64(1 << 30)

	defWire := DefaultMemoryPressurePolicy().ToWire()
	if !defWire.StaggerEnabled {
		t.Fatal("expected default stagger_enabled=true")
	}
	if defWire.SwapWarningBytes == nil || *defWire.SwapWarningBytes != 4*gib ||
		defWire.SwapWarningExitBytes == nil || *defWire.SwapWarningExitBytes != 3*gib ||
		defWire.SwapCriticalBytes == nil || *defWire.SwapCriticalBytes != 8*gib ||
		defWire.SwapCriticalExitBytes == nil || *defWire.SwapCriticalExitBytes != 6*gib {
		t.Fatalf("unexpected default swap thresholds: %+v", defWire)
	}
	if defWire.RamWarningAvailPct == nil || *defWire.RamWarningAvailPct != 15 ||
		defWire.RamWarningExitAvailPct == nil || *defWire.RamWarningExitAvailPct != 20 ||
		defWire.RamCriticalAvailPct == nil || *defWire.RamCriticalAvailPct != 8 ||
		defWire.RamCriticalExitAvailPct == nil || *defWire.RamCriticalExitAvailPct != 12 {
		t.Fatalf("unexpected default RAM thresholds: %+v", defWire)
	}

	disabled := MemoryPressurePolicy{
		StaggerEnabled:      false,
		SwapWarningBytes:    int64(6 * gib),
		SwapCriticalBytes:   int64(12 * gib),
		RAMWarningAvailPct:  20,
		RAMCriticalAvailPct: 10,
	}
	customWire := disabled.ToWire()
	if customWire.StaggerEnabled {
		t.Fatal("expected custom stagger_enabled=false")
	}
	if *customWire.SwapWarningBytes != 6*gib || *customWire.SwapCriticalBytes != 12*gib {
		t.Fatalf("unexpected custom swap bytes: warn=%d crit=%d", *customWire.SwapWarningBytes, *customWire.SwapCriticalBytes)
	}
	if *customWire.SwapWarningExitBytes >= *customWire.SwapWarningBytes ||
		*customWire.SwapCriticalExitBytes >= *customWire.SwapCriticalBytes ||
		*customWire.SwapCriticalExitBytes <= *customWire.SwapWarningExitBytes {
		t.Fatalf("invalid custom swap exit hysteresis ordering: %+v", customWire)
	}
	if *customWire.RamWarningExitAvailPct <= *customWire.RamWarningAvailPct ||
		*customWire.RamCriticalExitAvailPct <= *customWire.RamCriticalAvailPct ||
		*customWire.RamCriticalExitAvailPct >= *customWire.RamWarningExitAvailPct {
		t.Fatalf("invalid custom RAM exit hysteresis ordering: %+v", customWire)
	}
}
