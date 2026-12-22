package daemon

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type unansweredActTunableLibrary struct {
	fakeTunableLibrary
	answered bool
	refusal  *wire.LocalModelActionRefusal
}

func (u *unansweredActTunableLibrary) Act(_ context.Context, _ localmodels.Action, _ time.Time) (*wire.LocalModelActionRefusal, bool) {
	return u.refusal, u.answered
}

func TestDaemonResetLocalModelDefaultsRestoresRealTTLAndReportsNoop(t *testing.T) {
	lib := &fakeTunableLibrary{
		ttl:     30 * time.Minute,
		standby: lh.StandbyPolicySkipWhenStandby,
	}
	d := &Daemon{
		computerID:           "comp-mac-24g",
		localModels:          lib,
		defaultIdleUnloadTTL: 10 * time.Minute,
	}

	dbPath := filepath.Join(t.TempDir(), "lh.sqlite")
	svc, err := lh.NewService(lh.ServiceOptions{
		DBPath:        dbPath,
		ComputerID:    d.computerID,
		KnobApplier:   &daemonHealthAdapter{daemon: d},
		DisableTicker: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer func() { _ = svc.Close() }()
	d.healthService = svc

	if _, err := svc.Store().SetOverride(lh.KnobIdleUnloadTTLSec, "1800", "snap-1", true); err != nil {
		t.Fatalf("SetOverride: %v", err)
	}

	// First reset restores 30m -> real startup default 10m (NOT 0!).
	res, err := d.ResetLocalModelDefaults(context.Background(), "")
	if err != nil {
		t.Fatalf("ResetLocalModelDefaults: %v", err)
	}
	if res.Noop {
		t.Fatalf("expected non-noop on drifted TTL, got %+v", res)
	}
	if lib.IdleUnloadTTL() != 10*time.Minute {
		t.Fatalf("IdleUnloadTTL = %v, want 10m (real default, not 0)", lib.IdleUnloadTTL())
	}

	// Second reset with everything already at factory defaults must report Noop=true.
	noopRes, err := d.ResetLocalModelDefaults(context.Background(), "")
	if err != nil {
		t.Fatalf("second ResetLocalModelDefaults: %v", err)
	}
	if !noopRes.Noop || len(noopRes.RestoredKeys) != 0 || noopRes.RestartedOMLX {
		t.Fatalf("expected explicit noop, got %+v", noopRes)
	}
}

func TestDaemonResetLocalModelDefaultsFailsClosedOnInFlightUnavailableBackendOrUnansweredReload(t *testing.T) {
	t.Run("in-flight snapshot prevents live knob mutation", func(t *testing.T) {
		lib := &fakeTunableLibrary{
			ttl:     30 * time.Minute,
			standby: lh.StandbyPolicyWakeOnDemand,
		}
		d := &Daemon{
			computerID:           "comp-conflict",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh-conflict.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		if err := svc.Store().CreateSnapshot(lh.SnapshotRecord{
			Snapshot: lh.TuningSnapshot{
				SnapshotID:     "snap-applying",
				IdempotencyKey: "idem-applying",
				ReportID:       "rep-1",
				FindingIDs:     []string{"f-1"},
				ComputerID:     d.computerID,
				ExecutionMode:  lh.ExecutionModeUserConfirmed,
				Status:         lh.SnapshotStatusApplying,
				CreatedAtMs:    time.Now().UnixMilli(),
			},
			UpdatedAtMs: time.Now().UnixMilli(),
		}); err != nil {
			t.Fatalf("CreateSnapshot: %v", err)
		}

		_, err = d.ResetLocalModelDefaults(context.Background(), "")
		var conflict *lh.ConflictError
		if !errors.As(err, &conflict) {
			t.Fatalf("expected ConflictError, got %v", err)
		}
		if lib.IdleUnloadTTL() != 30*time.Minute {
			t.Fatalf("live TTL was mutated despite in-flight conflict: got %v, want 30m", lib.IdleUnloadTTL())
		}
		if lib.StandbyPolicy() != lh.StandbyPolicyWakeOnDemand {
			t.Fatalf("live standby policy was mutated despite in-flight conflict: got %q", lib.StandbyPolicy())
		}
	})

	t.Run("unavailable oMLX backend preserves restart-bound overrides", func(t *testing.T) {
		lib := &fakeTunableLibrary{
			ttl:     10 * time.Minute,
			standby: lh.StandbyPolicySkipWhenStandby,
		}
		d := &Daemon{
			computerID:           "comp-no-omlx",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh-no-omlx.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		if _, err := svc.Store().SetOverride(lh.KnobOMLXMemoryGuardGB, "12", "snap-omlx", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		if _, err := d.ResetLocalModelDefaults(context.Background(), ""); err == nil {
			t.Fatal("expected error when managed oMLX backend is unavailable for restart-bound override")
		}
		overrides, _ := svc.Store().ListOverrides()
		if _, exists := overrides[lh.KnobOMLXMemoryGuardGB]; !exists {
			t.Fatal("restart-bound override was deleted despite unavailable oMLX backend")
		}
	})

	t.Run("unanswered target model reload fails instead of reporting success", func(t *testing.T) {
		lib := &unansweredActTunableLibrary{
			fakeTunableLibrary: fakeTunableLibrary{
				ttl:     10 * time.Minute,
				standby: lh.StandbyPolicySkipWhenStandby,
			},
			answered: false,
		}
		d := &Daemon{
			computerID:           "comp-unanswered",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		if _, err := d.ResetLocalModelDefaults(context.Background(), "qwen3-14b:4bit"); err == nil {
			t.Fatal("expected error when Act(ActionLoad) returns answered=false")
		}
	})
}
