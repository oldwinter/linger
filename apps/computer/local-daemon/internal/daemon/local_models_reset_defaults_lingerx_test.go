package daemon

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
)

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
