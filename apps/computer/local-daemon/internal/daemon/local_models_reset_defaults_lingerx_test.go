package daemon

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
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
	mu       sync.Mutex
	snap     *wire.LocalModelsSnapshot
	onAct    func()
}

func (u *unansweredActTunableLibrary) Snapshot() *wire.LocalModelsSnapshot {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.snap == nil {
		return nil
	}
	copied := *u.snap
	copied.Models = append([]wire.LocalModel(nil), u.snap.Models...)
	return &copied
}

func (u *unansweredActTunableLibrary) setSnapshot(snap *wire.LocalModelsSnapshot) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.snap = snap
}

func (u *unansweredActTunableLibrary) Act(_ context.Context, _ localmodels.Action, _ time.Time) (*wire.LocalModelActionRefusal, bool) {
	if u.onAct != nil {
		u.onAct()
	}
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

	for _, tc := range []struct {
		name     string
		answered bool
		refusal  *wire.LocalModelActionRefusal
	}{
		{
			name:     "unanswered target model reload fails without deleting overrides or marking rolled_back",
			answered: false,
		},
		{
			name:     "LOAD_NO_ROOM refusal fails without deleting overrides or marking rolled_back",
			answered: true,
			refusal: &wire.LocalModelActionRefusal{
				Code:   "LOAD_NO_ROOM",
				Detail: "not enough free memory",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lib := &unansweredActTunableLibrary{
				fakeTunableLibrary: fakeTunableLibrary{
					ttl:     30 * time.Minute,
					standby: lh.StandbyPolicySkipWhenStandby,
				},
				answered: tc.answered,
				refusal:  tc.refusal,
			}
			d := &Daemon{
				computerID:           "comp-reload-fail",
				localModels:          lib,
				defaultIdleUnloadTTL: 10 * time.Minute,
			}
			svc, err := lh.NewService(lh.ServiceOptions{
				DBPath:        filepath.Join(t.TempDir(), "lh-reload-fail.sqlite"),
				ComputerID:    d.computerID,
				KnobApplier:   &daemonHealthAdapter{daemon: d},
				DisableTicker: true,
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer func() { _ = svc.Close() }()
			d.healthService = svc

			nowMs := time.Now().UnixMilli()
			if _, err := svc.Store().SetOverride(lh.KnobIdleUnloadTTLSec, "1800", "snap-reload", true); err != nil {
				t.Fatalf("SetOverride: %v", err)
			}
			if err := svc.Store().CreateSnapshot(lh.SnapshotRecord{
				Snapshot: lh.TuningSnapshot{
					SnapshotID:     "snap-reload",
					IdempotencyKey: "idem-reload",
					ReportID:       "rep-reload",
					FindingIDs:     []string{"f-reload"},
					ComputerID:     d.computerID,
					ExecutionMode:  lh.ExecutionModeUserConfirmed,
					Status:         lh.SnapshotStatusApplied,
					CanRollback:    true,
					CreatedAtMs:    nowMs,
				},
				DiffSteps: []lh.MutationStep{
					{KnobKey: lh.KnobIdleUnloadTTLSec, Layer: lh.LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
				},
				UpdatedAtMs: nowMs,
			}); err != nil {
				t.Fatalf("CreateSnapshot: %v", err)
			}
			if err := svc.Store().UpsertVerification(lh.VerificationRecord{
				Verification: lh.Verification{
					VerificationID:  "ver-reload",
					SnapshotID:      "snap-reload",
					ReportID:        "rep-reload",
					ComputerID:      d.computerID,
					EvalTargetEndMs: nowMs + int64(time.Hour/time.Millisecond),
					Verdict:         lh.VerdictCollecting,
				},
			}); err != nil {
				t.Fatalf("UpsertVerification: %v", err)
			}

			if _, err := d.ResetLocalModelDefaults(context.Background(), "qwen3-14b:4bit"); err == nil {
				t.Fatal("expected error when target reload does not succeed")
			}
			overrides, err := svc.Store().ListOverrides()
			if err != nil {
				t.Fatalf("ListOverrides: %v", err)
			}
			if len(overrides) != 1 || overrides[lh.KnobIdleUnloadTTLSec].SnapshotID != "snap-reload" {
				t.Fatalf("overrides were deleted on reload failure: %+v", overrides)
			}
			ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-reload")
			if err != nil || !ok || ver.Verification.Verdict != lh.VerdictCollecting {
				t.Fatalf("verification verdict mutated on reload failure: %+v (err=%v)", ver, err)
			}
		})
	}
}

func TestDaemonResetLocalModelDefaultsWaitsForTerminalLoadedAndPreservesOverridesOnDelayedFailure(t *testing.T) {
	origTimeout := resetDefaultsReloadWaitTimeout
	origPoll := resetDefaultsReloadPollInterval
	resetDefaultsReloadWaitTimeout = 250 * time.Millisecond
	resetDefaultsReloadPollInterval = 10 * time.Millisecond
	t.Cleanup(func() {
		resetDefaultsReloadWaitTimeout = origTimeout
		resetDefaultsReloadPollInterval = origPoll
	})

	const modelID = "qwen3-14b:4bit"

	seedDaemon := func(t *testing.T, lib *unansweredActTunableLibrary) (*Daemon, *lh.Service) {
		t.Helper()
		d := &Daemon{
			computerID:           "comp-delayed-reload",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh-delayed.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close() })
		d.healthService = svc

		nowMs := time.Now().UnixMilli()
		if _, err := svc.Store().SetOverride(lh.KnobIdleUnloadTTLSec, "1800", "snap-delayed", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		if err := svc.Store().CreateSnapshot(lh.SnapshotRecord{
			Snapshot: lh.TuningSnapshot{
				SnapshotID:     "snap-delayed",
				IdempotencyKey: "idem-delayed",
				ReportID:       "rep-delayed",
				FindingIDs:     []string{"f-delayed"},
				ComputerID:     d.computerID,
				ExecutionMode:  lh.ExecutionModeUserConfirmed,
				Status:         lh.SnapshotStatusApplied,
				CanRollback:    true,
				CreatedAtMs:    nowMs,
			},
			DiffSteps: []lh.MutationStep{
				{KnobKey: lh.KnobIdleUnloadTTLSec, Layer: lh.LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
			},
			UpdatedAtMs: nowMs,
		}); err != nil {
			t.Fatalf("CreateSnapshot: %v", err)
		}
		if err := svc.Store().UpsertVerification(lh.VerificationRecord{
			Verification: lh.Verification{
				VerificationID:  "ver-delayed",
				SnapshotID:      "snap-delayed",
				ReportID:        "rep-delayed",
				ComputerID:      d.computerID,
				EvalTargetEndMs: nowMs + int64(time.Hour/time.Millisecond),
				Verdict:         lh.VerdictCollecting,
			},
		}); err != nil {
			t.Fatalf("UpsertVerification: %v", err)
		}
		return d, svc
	}

	t.Run("accepted Act transitioning loading -> failed does NOT delete overrides or mark rolled_back", func(t *testing.T) {
		lib := &unansweredActTunableLibrary{
			fakeTunableLibrary: fakeTunableLibrary{
				ttl:     30 * time.Minute,
				standby: lh.StandbyPolicySkipWhenStandby,
			},
			answered: true,
			snap: &wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:00Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "failed"}},
			},
		}
		lib.onAct = func() {
			lib.setSnapshot(&wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:01Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "loading"}},
			})
			go func() {
				time.Sleep(30 * time.Millisecond)
				lib.setSnapshot(&wire.LocalModelsSnapshot{
					Available:  true,
					ObservedAt: "2026-12-22T02:00:02Z",
					Models: []wire.LocalModel{{
						ID:    modelID,
						State: "failed",
						Error: &wire.LocalModelError{Code: "ENGINE_START_FAILED", Detail: "engine exited"},
					}},
				})
			}()
		}

		d, svc := seedDaemon(t, lib)
		_, err := d.ResetLocalModelDefaults(context.Background(), modelID)
		if err == nil || !strings.Contains(err.Error(), "ENGINE_START_FAILED") {
			t.Fatalf("expected ENGINE_START_FAILED error, got %v", err)
		}
		overrides, _ := svc.Store().ListOverrides()
		if len(overrides) != 1 || overrides[lh.KnobIdleUnloadTTLSec].SnapshotID != "snap-delayed" {
			t.Fatalf("override was deleted despite delayed load failure: %+v", overrides)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-delayed")
		if err != nil || !ok || ver.Verification.Verdict != lh.VerdictCollecting {
			t.Fatalf("verification mutated despite delayed load failure: %+v (err=%v)", ver, err)
		}
	})

	t.Run("accepted Act stuck in loading times out without deleting overrides or marking rolled_back", func(t *testing.T) {
		lib := &unansweredActTunableLibrary{
			fakeTunableLibrary: fakeTunableLibrary{
				ttl:     30 * time.Minute,
				standby: lh.StandbyPolicySkipWhenStandby,
			},
			answered: true,
			snap: &wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:00Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "loading"}},
			},
		}
		d, svc := seedDaemon(t, lib)
		_, err := d.ResetLocalModelDefaults(context.Background(), modelID)
		if err == nil || !strings.Contains(err.Error(), "timed out") {
			t.Fatalf("expected timeout error, got %v", err)
		}
		overrides, _ := svc.Store().ListOverrides()
		if len(overrides) != 1 {
			t.Fatalf("override was deleted despite reload timeout: %+v", overrides)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-delayed")
		if err != nil || !ok || ver.Verification.Verdict != lh.VerdictCollecting {
			t.Fatalf("verification mutated despite reload timeout: %+v (err=%v)", ver, err)
		}
	})

	t.Run("accepted Act transitioning failed -> loading -> loaded commits atomically", func(t *testing.T) {
		lib := &unansweredActTunableLibrary{
			fakeTunableLibrary: fakeTunableLibrary{
				ttl:     30 * time.Minute,
				standby: lh.StandbyPolicySkipWhenStandby,
			},
			answered: true,
			snap: &wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:00Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "failed"}},
			},
		}
		lib.onAct = func() {
			lib.setSnapshot(&wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:01Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "loading"}},
			})
			go func() {
				time.Sleep(30 * time.Millisecond)
				lib.setSnapshot(&wire.LocalModelsSnapshot{
					Available:  true,
					ObservedAt: "2026-12-22T02:00:02Z",
					Models:     []wire.LocalModel{{ID: modelID, State: "loaded"}},
				})
			}()
		}

		d, svc := seedDaemon(t, lib)
		res, err := d.ResetLocalModelDefaults(context.Background(), modelID)
		if err != nil {
			t.Fatalf("ResetLocalModelDefaults: %v", err)
		}
		if res.ReloadedModelID != modelID {
			t.Fatalf("ReloadedModelID = %q, want %q", res.ReloadedModelID, modelID)
		}
		overrides, _ := svc.Store().ListOverrides()
		if len(overrides) != 0 {
			t.Fatalf("expected overrides cleared after terminal loaded, got %+v", overrides)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-delayed")
		if err != nil || !ok || ver.Verification.Verdict != lh.VerdictRolledBack {
			t.Fatalf("expected rolled_back after terminal loaded, got %+v (err=%v)", ver, err)
		}
	})
}
