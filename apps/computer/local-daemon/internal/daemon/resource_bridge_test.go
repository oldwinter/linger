package daemon

import (
	"errors"
	"sync/atomic"
	"testing"

	hosttelemetry "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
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

func TestCancelOperationByIDPreservesFullLedgerIdentity(t *testing.T) {
	var cancelled atomic.Bool
	d := &Daemon{
		activeOperations: map[string]*activeOperation{
			"op-ledger-live": {
				identity: OperationIdentity{
					ProtocolVersion:     "2",
					HostAccess:          "local",
					TenantID:            "tenant-1",
					RunnerID:            "runner-1",
					OwnerActorID:        "actor-1",
					RegistrationID:      "reg-1",
					AssignmentRevision:  3,
					AgentID:             "agent-1",
					OperationID:         "op-ledger-live",
					ConnectionEpoch:     7,
					RunnerRevision:      2,
					Generation:          1,
					ExecutionLeaseID:    "lease-1",
					WorkspaceGrantID:    "grant-1",
					RuntimeType:         "codex",
					OperationKind:       "turn",
					ExecutionContextKey: "ctx-key-abc",
					RuntimeInstanceID:   "rt-inst-xyz",
					ContextViewRef:      `{"context_view_id":"view-1","revision":4}`,
				},
				cancel: func() { cancelled.Store(true) },
			},
		},
	}

	found, _, err := d.CancelOperationByID("op-ledger-live", "Stopped from Resource Manager")
	if errors.Is(err, ErrLedgerIdentityConflict) {
		t.Fatalf("CancelOperationByID triggered ErrLedgerIdentityConflict: %v", err)
	}
	if err != nil {
		t.Fatalf("CancelOperationByID unexpected error: %v", err)
	}
	if !found {
		t.Fatal("expected found=true for active operation")
	}
	if !cancelled.Load() {
		t.Fatal("expected active operation cancel callback to be invoked")
	}
	if got := d.activeOperations["op-ledger-live"].reason; got != "Stopped from Resource Manager" {
		t.Fatalf("cancel reason = %q, want %q", got, "Stopped from Resource Manager")
	}
}

func TestSampleHostMemorySnapshotSeparatesNativeAndRatioPressure(t *testing.T) {
	prev := CurrentMemoryPressurePolicy()
	t.Cleanup(func() { SetMemoryPressurePolicy(prev) })

	const gib int64 = 1 << 30
	SetMemoryPressurePolicy(MemoryPressurePolicy{
		StaggerEnabled:      true,
		SwapWarningBytes:    4 * gib,
		SwapCriticalBytes:   8 * gib,
		RAMWarningAvailPct:  5,
		RAMCriticalAvailPct: 2,
	})

	// 1. Linux/Windows non-native snapshot at 7% avail RAM, 0 swap -> MUST be "normal"
	// under custom warn=5%/crit=2% policy (and wire pressure stays empty).
	dNonNative := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				RAMTotalBytes:     100 * gib,
				RAMAvailableBytes: 7 * gib,
				SwapUsedBytes:     0,
				HasPressure:       false,
				NativePressure:    false,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		},
	}
	wirePressure, _, _, _, effective := dNonNative.sampleHostMemorySnapshot()
	if wirePressure != "" || effective != "normal" {
		t.Fatalf("non-native 7%% avail under warn=5%%/crit=2%% got wire=%q effective=%q, want wire=\"\" effective=\"normal\"", wirePressure, effective)
	}

	// 2. Non-native snapshot with legacy synthesized Pressure string (NativePressure=false)
	// must NOT override custom warn=5%/crit=2% thresholds.
	dDerived := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				Pressure:          "critical",
				HasPressure:       true,
				NativePressure:    false,
				RAMTotalBytes:     100 * gib,
				RAMAvailableBytes: 7 * gib,
				SwapUsedBytes:     0,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		},
	}
	wirePressure, _, _, _, effective = dDerived.sampleHostMemorySnapshot()
	if wirePressure != "" || effective != "normal" {
		t.Fatalf("derived pressure must not override custom policy: got wire=%q effective=%q", wirePressure, effective)
	}

	// 3. Native kernel pressure (e.g. macOS kern.memorystatus_vm_pressure_level)
	// is respected when StaggerEnabled=true, and ignored when StaggerEnabled=false.
	dNative := &Daemon{
		sampleHostMemory: func() hosttelemetry.HostMemorySnapshot {
			return hosttelemetry.HostMemorySnapshot{
				Pressure:          "warning",
				HasPressure:       true,
				NativePressure:    true,
				RAMTotalBytes:     100 * gib,
				RAMAvailableBytes: 25 * gib,
				SwapUsedBytes:     0,
				HasRAMTotal:       true,
				HasRAMAvailable:   true,
				HasSwap:           true,
			}
		},
	}
	wirePressure, _, _, _, effective = dNative.sampleHostMemorySnapshot()
	if wirePressure != "warning" || effective != "warning" {
		t.Fatalf("native macOS kernel warning got wire=%q effective=%q, want warning/warning", wirePressure, effective)
	}

	SetMemoryPressurePolicy(MemoryPressurePolicy{
		StaggerEnabled:      false,
		SwapWarningBytes:    4 * gib,
		SwapCriticalBytes:   8 * gib,
		RAMWarningAvailPct:  5,
		RAMCriticalAvailPct: 2,
	})
	_, _, _, _, effective = dNative.sampleHostMemorySnapshot()
	if effective != "normal" {
		t.Fatalf("staggerEnabled=false must yield effectivePressure=normal, got %q", effective)
	}
}
