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
	reloadDepth  atomic.Int64
}

func (f *crashFenceRecordingLibrary) FenceCrashAutoRestartsForTuning(reason string) (func(), error) {
	f.fenceCalls.Add(1)
	f.fenceReasons.Store(reason)
	return func() { f.releaseCalls.Add(1) }, nil
}

// ReloadAndWaitLoaded records the fence depth observed during the reload:
// ResetLocalModelDefaults must hold the fence across its final reload.
func (f *crashFenceRecordingLibrary) ReloadAndWaitLoaded(_ context.Context, _ string, _ time.Duration) error {
	f.reloadDepth.Store(int64(f.fenceCalls.Load() - f.releaseCalls.Load()))
	return nil
}

func TestDaemonResetLocalModelDefaultsFencesCrashAutoRestart(t *testing.T) {
	t.Parallel()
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

// TestR2ActualResetToDefaultsFenceHeldDuringReload proves the real
// ResetLocalModelDefaults path holds the crash fence across its final
// reload (depth 1 during ReloadAndWaitLoaded, released afterwards).
func TestR2ActualResetToDefaultsFenceHeldDuringReload(t *testing.T) {
	t.Parallel()
	lib := &crashFenceRecordingLibrary{
		fakeTunableLibrary: &fakeTunableLibrary{
			ttl:     10 * time.Minute,
			standby: lh.StandbyPolicySkipWhenStandby,
		},
	}
	d := &Daemon{
		computerID:           "comp-reset-fence-r2",
		localModels:          lib,
		defaultIdleUnloadTTL: 10 * time.Minute,
	}

	if _, err := d.ResetLocalModelDefaults(context.Background(), "some-model:Q4_K_M"); err != nil {
		t.Fatalf("ResetLocalModelDefaults: %v", err)
	}
	if got := lib.reloadDepth.Load(); got != 1 {
		t.Fatalf("fence depth during reload = %d, want 1 (held across final reload)", got)
	}
	if got := lib.releaseCalls.Load(); got != 1 {
		t.Fatalf("fence release calls = %d, want 1 after reset", got)
	}
}
