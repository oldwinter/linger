//go:build darwin && cgo

package uiruntime

import "testing"

func TestRoundThreeCgoFatalTapDisabledClearsRunningAndAllowsFreshGeneration(t *testing.T) {
	m := &darwinCGEventTapMonitor{
		running: true,
		runID:   1,
		handle:  7719123,
	}
	var gotHealth MonitorStatusEvent
	darwinTapRegistryMu.Lock()
	darwinTapRegistry[7719123] = &darwinTapRegistration{
		monitor:  m,
		runID:    1,
		onHealth: func(v MonitorStatusEvent) { gotHealth = v },
	}
	darwinTapRegistryMu.Unlock()
	t.Cleanup(func() {
		darwinTapRegistryMu.Lock()
		delete(darwinTapRegistry, 7719123)
		darwinTapRegistryMu.Unlock()
	})

	lingerDarwinHealthCallback(7719123, 3)

	if !gotHealth.Fatal || gotHealth.Health != MonitorHealthUnavailable || gotHealth.Reason != "tap_disabled" {
		t.Fatalf("expected fatal tap_disabled health event, got %+v", gotHealth)
	}
	m.mu.Lock()
	stillRunning := m.running
	m.mu.Unlock()
	if stillRunning {
		t.Fatal("fatal tap_disabled MUST clear m.running so subsequent StartWithHealth launches a fresh generation")
	}
	// Duplicate fatal delivery for the same handle must be deduplicated cleanly.
	gotHealth = MonitorStatusEvent{}
	lingerDarwinHealthCallback(7719123, 3)
	if gotHealth.Fatal {
		t.Fatal("expected duplicate fatal tap_disabled callback to be ignored after registry removal")
	}
}
