package daemon

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
)

// crashFenceRecordingLibrary wraps the fake tunable library and records
// crash auto-restart fencing, proving ResetLocalModelDefaults fences and
// drains auto-restart for the whole reset (tuning restart + final reload).
type crashFenceRecordingLibrary struct {
	*fakeTunableLibrary
	fenceCalls   atomic.Int32
	releaseCalls atomic.Int32
	fenceReasons atomic.Value // string
}

func (f *crashFenceRecordingLibrary) FenceCrashAutoRestartsForTuning(reason string) func() {
	f.fenceCalls.Add(1)
	f.fenceReasons.Store(reason)
	return func() { f.releaseCalls.Add(1) }
}

func TestDaemonResetLocalModelDefaultsFencesCrashAutoRestart(t *testing.T) {
	lib := &crashFenceRecordingLibrary{
		fakeTunableLibrary: &fakeTunableLibrary{
			ttl:     10 * time.Minute,
			standby: lh.StandbyPolicySkipWhenStandby,
		},
	}
	d := &Daemon{
		computerID:           "comp-reset-fence",
		localModels:          lib,
		defaultIdleUnloadTTL: 10 * time.Minute,
	}

	if _, err := d.ResetLocalModelDefaults(context.Background(), ""); err != nil {
		t.Fatalf("ResetLocalModelDefaults: %v", err)
	}
	if got := lib.fenceCalls.Load(); got != 1 {
		t.Fatalf("fence calls = %d, want 1 (ResetToDefaults must fence crash auto-restart)", got)
	}
	if got := lib.releaseCalls.Load(); got != 1 {
		t.Fatalf("fence release calls = %d, want 1 after reset completes", got)
	}
	if reason, _ := lib.fenceReasons.Load().(string); reason != "reset_to_defaults" {
		t.Fatalf("fence reason = %q, want reset_to_defaults", reason)
	}
}
