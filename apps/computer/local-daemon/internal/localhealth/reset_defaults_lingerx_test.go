package localhealth

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type resetDefaultsFailingApplier struct {
	*mockKnobApplier
	failRestoreKey string
	failErr        error
}

func (f *resetDefaultsFailingApplier) RestoreKnob(ctx context.Context, knobKey, targetID, beforeValue string) error {
	if f.failRestoreKey != "" && knobKey == f.failRestoreKey {
		return f.failErr
	}
	return f.mockKnobApplier.RestoreKnob(ctx, knobKey, targetID, beforeValue)
}

func TestResetToDefaultsRestoresRealTTLAndPreservesUnrelatedSnapshots(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	dbPath := filepath.Join(t.TempDir(), "local-health.sqlite")
	applier := newMockKnobApplier(map[string]string{
		KnobIdleUnloadTTLSec:     "1800",
		KnobOMLXMaxContextTokens: "32768",
		"daemon.unrelated.knob":  "custom",
	})
	svc, err := NewService(ServiceOptions{
		DBPath:        dbPath,
		ComputerID:    "comp-reset",
		ComputerName:  "Reset Mac",
		KnobApplier:   applier,
		Now:           func() time.Time { return now },
		DisableTicker: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer func() { _ = svc.Close() }()

	if _, err := svc.Store().SetOverride(KnobIdleUnloadTTLSec, "1800", "snap-local", true); err != nil {
		t.Fatalf("SetOverride ttl: %v", err)
	}
	if _, err := svc.Store().SetOverride(KnobOMLXMaxContextTokens, "32768", "snap-local", true); err != nil {
		t.Fatalf("SetOverride ctx: %v", err)
	}
	if _, err := svc.Store().SetOverride("daemon.unrelated.knob", "custom", "snap-other", true); err != nil {
		t.Fatalf("SetOverride unrelated: %v", err)
	}

	// 1. Pure local-model applied snapshot whose EVERY diff step is restored with matching SnapshotID -> cancelled.
	localSnap := SnapshotRecord{
		Snapshot: TuningSnapshot{
			SnapshotID:     "snap-local",
			IdempotencyKey: "idem-local",
			ReportID:       "rep-1",
			FindingIDs:     []string{"f-1"},
			ComputerID:     "comp-reset",
			ExecutionMode:  ExecutionModeUserConfirmed,
			Status:         SnapshotStatusApplied,
			CanRollback:    true,
			CreatedAtMs:    now.UnixMilli(),
		},
		DiffSteps: []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
			{KnobKey: KnobOMLXMaxContextTokens, Layer: LayerDaemon, BeforeValue: "0", AfterValue: "32768"},
		},
		UpdatedAtMs: now.UnixMilli(),
	}
	if err := svc.Store().CreateSnapshot(localSnap); err != nil {
		t.Fatalf("CreateSnapshot local: %v", err)
	}
	if err := svc.Store().UpsertVerification(VerificationRecord{
		Verification: Verification{
			VerificationID:  "ver-local",
			SnapshotID:      "snap-local",
			ReportID:        "rep-1",
			ComputerID:      "comp-reset",
			EvalTargetEndMs: now.Add(24 * time.Hour).UnixMilli(),
			Verdict:         VerdictCollecting,
		},
	}); err != nil {
		t.Fatalf("UpsertVerification local: %v", err)
	}

	// 2. Snapshot whose step belongs to a DIFFERENT SnapshotID (snap-local overwrote its override)
	// AND includes a second knob NOT restored here -> MUST NOT be cancelled!
	partialSnap := SnapshotRecord{
		Snapshot: TuningSnapshot{
			SnapshotID:     "snap-partial",
			IdempotencyKey: "idem-partial",
			ReportID:       "rep-partial",
			FindingIDs:     []string{"f-partial"},
			ComputerID:     "comp-reset",
			ExecutionMode:  ExecutionModeUserConfirmed,
			Status:         SnapshotStatusApplied,
			CanRollback:    true,
			CreatedAtMs:    now.UnixMilli(),
		},
		DiffSteps: []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
			{KnobKey: KnobStandbyPolicy, Layer: LayerDaemon, BeforeValue: StandbyPolicySkipWhenStandby, AfterValue: StandbyPolicyWakeOnDemand},
		},
		UpdatedAtMs: now.UnixMilli(),
	}
	if err := svc.Store().CreateSnapshot(partialSnap); err != nil {
		t.Fatalf("CreateSnapshot partial: %v", err)
	}
	if err := svc.Store().UpsertVerification(VerificationRecord{
		Verification: Verification{
			VerificationID:  "ver-partial",
			SnapshotID:      "snap-partial",
			ReportID:        "rep-partial",
			ComputerID:      "comp-reset",
			EvalTargetEndMs: now.Add(24 * time.Hour).UnixMilli(),
			Verdict:         VerdictCollecting,
		},
	}); err != nil {
		t.Fatalf("UpsertVerification partial: %v", err)
	}

	// 3. Mixed Daemon + TeamHub snapshot -> MUST NOT be touched or cancelled.
	mixedSnap := SnapshotRecord{
		Snapshot: TuningSnapshot{
			SnapshotID:     "snap-mixed",
			IdempotencyKey: "idem-mixed",
			ReportID:       "rep-2",
			FindingIDs:     []string{"f-2"},
			ComputerID:     "comp-reset",
			ExecutionMode:  ExecutionModeUserConfirmed,
			Status:         SnapshotStatusApplied,
			CanRollback:    true,
			CreatedAtMs:    now.UnixMilli(),
		},
		DiffSteps: []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
			{KnobKey: "teamhub.agent.route", Layer: LayerTeamHub, BeforeValue: "a", AfterValue: "b"},
		},
		UpdatedAtMs: now.UnixMilli(),
	}
	if err := svc.Store().CreateSnapshot(mixedSnap); err != nil {
		t.Fatalf("CreateSnapshot mixed: %v", err)
	}
	if err := svc.Store().UpsertVerification(VerificationRecord{
		Verification: Verification{
			VerificationID:  "ver-mixed",
			SnapshotID:      "snap-mixed",
			ReportID:        "rep-2",
			ComputerID:      "comp-reset",
			EvalTargetEndMs: now.Add(24 * time.Hour).UnixMilli(),
			Verdict:         VerdictCollecting,
		},
	}); err != nil {
		t.Fatalf("UpsertVerification mixed: %v", err)
	}

	// 4. Pending-reconcile snapshot -> MUST NOT be closed!
	reconcileSnap := SnapshotRecord{
		Snapshot: TuningSnapshot{
			SnapshotID:     "snap-reconcile",
			IdempotencyKey: "idem-reconcile",
			ReportID:       "rep-3",
			FindingIDs:     []string{"f-3"},
			ComputerID:     "comp-reset",
			ExecutionMode:  ExecutionModeUserConfirmed,
			Status:         SnapshotStatusFailedNeedsReconcile,
			CanRollback:    true,
			CreatedAtMs:    now.UnixMilli(),
		},
		DiffSteps: []MutationStep{
			{KnobKey: KnobOMLXMaxContextTokens, Layer: LayerDaemon, BeforeValue: "0", AfterValue: "32768"},
		},
		UpdatedAtMs: now.UnixMilli(),
	}
	if err := svc.Store().CreateSnapshot(reconcileSnap); err != nil {
		t.Fatalf("CreateSnapshot reconcile: %v", err)
	}

	res, err := svc.ResetToDefaults(context.Background(), "comp-reset", ResetDefaultsOptions{
		DefaultIdleUnloadTTLSec: 600,
	})
	if err != nil {
		t.Fatalf("ResetToDefaults: %v", err)
	}
	if res.Noop {
		t.Fatalf("expected non-noop reset")
	}
	if res.ClearedOverrides != 2 {
		t.Fatalf("ClearedOverrides = %d, want 2", res.ClearedOverrides)
	}
	// Idle TTL must restore to real default 600, NOT "0"!
	if got, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); got != "600" {
		t.Fatalf("restored idle TTL = %q, want %q", got, "600")
	}
	if got, _ := applier.ReadKnob(KnobOMLXMaxContextTokens); got != "0" {
		t.Fatalf("restored max_context = %q, want 0", got)
	}
	// Unrelated override must remain untouched.
	remaining, err := svc.Store().ListOverrides()
	if err != nil {
		t.Fatalf("ListOverrides: %v", err)
	}
	if len(remaining) != 1 || remaining["daemon.unrelated.knob"].ValueJSON != "custom" {
		t.Fatalf("unexpected remaining overrides: %+v", remaining)
	}
	// Partial/mismatched snapshot verification must remain collecting.
	partialVer, ok, err := svc.Store().GetVerificationBySnapshot("snap-partial")
	if err != nil || !ok || partialVer.Verification.Verdict != VerdictCollecting {
		t.Fatalf("partial snapshot verification should remain collecting, got %+v (err=%v)", partialVer, err)
	}
	// Mixed snapshot verification must remain collecting.
	mixedVer, ok, err := svc.Store().GetVerificationBySnapshot("snap-mixed")
	if err != nil || !ok || mixedVer.Verification.Verdict != VerdictCollecting {
		t.Fatalf("mixed snapshot verification should remain collecting, got %+v (err=%v)", mixedVer, err)
	}
	// Pending-reconcile snapshot must remain failed_needs_reconcile.
	recSnap, ok, err := svc.Store().GetSnapshot("snap-reconcile")
	if err != nil || !ok || recSnap.Snapshot.Status != SnapshotStatusFailedNeedsReconcile {
		t.Fatalf("reconcile snapshot status = %v, want failed_needs_reconcile", recSnap.Snapshot.Status)
	}
	// Pure local-model snapshot verification was rolled back.
	localVer, ok, err := svc.Store().GetVerificationBySnapshot("snap-local")
	if err != nil || !ok || localVer.Verification.Verdict != VerdictRolledBack {
		t.Fatalf("local snapshot verification verdict = %v, want rolled_back", localVer.Verification.Verdict)
	}

	// Second call with no local overrides and no restart must report Noop=true.
	second, err := svc.ResetToDefaults(context.Background(), "comp-reset", ResetDefaultsOptions{
		DefaultIdleUnloadTTLSec: 600,
	})
	if err != nil {
		t.Fatalf("second ResetToDefaults: %v", err)
	}
	if !second.Noop || len(second.RestoredKeys) != 0 {
		t.Fatalf("expected noop on second reset, got %+v", second)
	}
}

func TestResetToDefaultsPreservesOverridesOnRestoreOrRestartOrUnavailableBackend(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)

	t.Run("hot knob restore failure keeps all overrides", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "lh-restore-fail.sqlite")
		applier := &resetDefaultsFailingApplier{
			mockKnobApplier: newMockKnobApplier(map[string]string{
				KnobIdleUnloadTTLSec: "1800",
			}),
			failRestoreKey: KnobIdleUnloadTTLSec,
			failErr:        errors.New("simulated restore error"),
		}
		svc, err := NewService(ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    "comp-1",
			KnobApplier:   applier,
			Now:           func() time.Time { return now },
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()

		if _, err := svc.Store().SetOverride(KnobIdleUnloadTTLSec, "1800", "snap-1", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		restartCalled := false
		_, err = svc.ResetToDefaults(context.Background(), "comp-1", ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: 600,
			RestartOMLX: func(context.Context, bool) (bool, error) {
				restartCalled = true
				return true, nil
			},
		})
		if err == nil {
			t.Fatal("expected restore error, got nil")
		}
		if restartCalled {
			t.Fatal("RestartOMLX should not run after hot knob restore failure")
		}
		overrides, _ := svc.Store().ListOverrides()
		if _, exists := overrides[KnobIdleUnloadTTLSec]; !exists {
			t.Fatal("override was deleted despite restore failure")
		}
	})

	t.Run("restart failure keeps all overrides including restart-bound keys", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "lh-restart-fail.sqlite")
		applier := newMockKnobApplier(map[string]string{
			KnobOMLXMemoryGuardGB: "12",
		})
		svc, err := NewService(ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    "comp-2",
			KnobApplier:   applier,
			Now:           func() time.Time { return now },
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()

		if _, err := svc.Store().SetOverride(KnobOMLXMemoryGuardGB, "12", "snap-2", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		sawRequireRestart := false
		_, err = svc.ResetToDefaults(context.Background(), "comp-2", ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: 600,
			RestartOMLX: func(_ context.Context, requireRestart bool) (bool, error) {
				sawRequireRestart = requireRestart
				return false, errors.New("omlx failed to restart")
			},
		})
		if err == nil {
			t.Fatal("expected restart error, got nil")
		}
		if !sawRequireRestart {
			t.Fatal("expected requireRestart=true for restart-bound override")
		}
		overrides, _ := svc.Store().ListOverrides()
		if _, exists := overrides[KnobOMLXMemoryGuardGB]; !exists {
			t.Fatal("oMLX override was deleted despite restart failure")
		}
	})

	t.Run("nil RestartOMLX fails closed when restart-bound overrides exist", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "lh-nil-restart.sqlite")
		svc, err := NewService(ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    "comp-3",
			KnobApplier:   newMockKnobApplier(map[string]string{}),
			Now:           func() time.Time { return now },
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()

		if _, err := svc.Store().SetOverride(KnobOMLXMaxConcurrentReqs, "4", "snap-3", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		if _, err := svc.ResetToDefaults(context.Background(), "comp-3", ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: 600,
		}); err == nil {
			t.Fatal("expected error when RestartOMLX is nil for restart-bound override")
		}
		overrides, _ := svc.Store().ListOverrides()
		if _, exists := overrides[KnobOMLXMaxConcurrentReqs]; !exists {
			t.Fatal("restart-bound override was deleted without restart handler")
		}
	})

	t.Run("ConfirmReload failure keeps all overrides and collecting verifications untouched", func(t *testing.T) {
		dbPath := filepath.Join(t.TempDir(), "lh-confirm-reload-fail.sqlite")
		applier := newMockKnobApplier(map[string]string{
			KnobIdleUnloadTTLSec: "1800",
		})
		svc, err := NewService(ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    "comp-4",
			KnobApplier:   applier,
			Now:           func() time.Time { return now },
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()

		if _, err := svc.Store().SetOverride(KnobIdleUnloadTTLSec, "1800", "snap-4", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		if err := svc.Store().CreateSnapshot(SnapshotRecord{
			Snapshot: TuningSnapshot{
				SnapshotID:     "snap-4",
				IdempotencyKey: "idem-4",
				ReportID:       "rep-4",
				FindingIDs:     []string{"f-4"},
				ComputerID:     "comp-4",
				ExecutionMode:  ExecutionModeUserConfirmed,
				Status:         SnapshotStatusApplied,
				CanRollback:    true,
				CreatedAtMs:    now.UnixMilli(),
			},
			DiffSteps: []MutationStep{
				{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
			},
			UpdatedAtMs: now.UnixMilli(),
		}); err != nil {
			t.Fatalf("CreateSnapshot: %v", err)
		}
		if err := svc.Store().UpsertVerification(VerificationRecord{
			Verification: Verification{
				VerificationID:  "ver-4",
				SnapshotID:      "snap-4",
				ReportID:        "rep-4",
				ComputerID:      "comp-4",
				EvalTargetEndMs: now.Add(24 * time.Hour).UnixMilli(),
				Verdict:         VerdictCollecting,
			},
		}); err != nil {
			t.Fatalf("UpsertVerification: %v", err)
		}

		_, err = svc.ResetToDefaults(context.Background(), "comp-4", ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: 600,
			ConfirmReload: func(context.Context) error {
				return errors.New("LOAD_NO_ROOM")
			},
		})
		if err == nil {
			t.Fatal("expected ConfirmReload error, got nil")
		}
		overrides, _ := svc.Store().ListOverrides()
		if len(overrides) != 1 || overrides[KnobIdleUnloadTTLSec].SnapshotID != "snap-4" {
			t.Fatalf("override was deleted despite ConfirmReload failure: %+v", overrides)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-4")
		if err != nil || !ok || ver.Verification.Verdict != VerdictCollecting {
			t.Fatalf("collecting verification mutated despite ConfirmReload failure: %+v (err=%v)", ver, err)
		}
	})
}

func TestResetToDefaultsDoesNotCancelEmptyLiveOnlyOrMixedSnapshotIDs(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	dbPath := filepath.Join(t.TempDir(), "lh-snapshot-id-strict.sqlite")
	applier := newMockKnobApplier(map[string]string{
		KnobIdleUnloadTTLSec:     "1800",
		KnobForegroundQuietMs:    "500",
		KnobOMLXMaxContextTokens: "32768",
		KnobStandbyPolicy:        StandbyPolicyWakeOnDemand,
	})
	svc, err := NewService(ServiceOptions{
		DBPath:        dbPath,
		ComputerID:    "comp-strict",
		KnobApplier:   applier,
		Now:           func() time.Time { return now },
		DisableTicker: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer func() { _ = svc.Close() }()

	// 1. Override with EMPTY SnapshotID -> MUST NOT cancel snap-empty.
	if _, err := svc.Store().SetOverride(KnobIdleUnloadTTLSec, "1800", "", true); err != nil {
		t.Fatalf("SetOverride empty: %v", err)
	}
	// 2. KnobStandbyPolicy has NO persisted override (restored ONLY via RestoreDriftedLiveKnobs) -> MUST NOT cancel snap-live.
	// 3. Mixed owners: ForegroundQuietMs owned by snap-mixed, MaxContextTokens owned by snap-other -> MUST NOT cancel snap-mixed.
	if _, err := svc.Store().SetOverride(KnobForegroundQuietMs, "500", "snap-mixed", true); err != nil {
		t.Fatalf("SetOverride mixed-1: %v", err)
	}
	if _, err := svc.Store().SetOverride(KnobOMLXMaxContextTokens, "32768", "snap-other", true); err != nil {
		t.Fatalf("SetOverride mixed-2: %v", err)
	}

	makeCollecting := func(snapID string, steps []MutationStep) {
		t.Helper()
		if err := svc.Store().CreateSnapshot(SnapshotRecord{
			Snapshot: TuningSnapshot{
				SnapshotID:     snapID,
				IdempotencyKey: "idem-" + snapID,
				ReportID:       "rep-" + snapID,
				FindingIDs:     []string{"f-" + snapID},
				ComputerID:     "comp-strict",
				ExecutionMode:  ExecutionModeUserConfirmed,
				Status:         SnapshotStatusApplied,
				CanRollback:    true,
				CreatedAtMs:    now.UnixMilli(),
			},
			DiffSteps:   steps,
			UpdatedAtMs: now.UnixMilli(),
		}); err != nil {
			t.Fatalf("CreateSnapshot %s: %v", snapID, err)
		}
		if err := svc.Store().UpsertVerification(VerificationRecord{
			Verification: Verification{
				VerificationID:  "ver-" + snapID,
				SnapshotID:      snapID,
				ReportID:        "rep-" + snapID,
				ComputerID:      "comp-strict",
				EvalTargetEndMs: now.Add(24 * time.Hour).UnixMilli(),
				Verdict:         VerdictCollecting,
			},
		}); err != nil {
			t.Fatalf("UpsertVerification %s: %v", snapID, err)
		}
	}

	makeCollecting("snap-empty", []MutationStep{
		{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
	})
	makeCollecting("snap-live", []MutationStep{
		{KnobKey: KnobStandbyPolicy, Layer: LayerDaemon, BeforeValue: StandbyPolicySkipWhenStandby, AfterValue: StandbyPolicyWakeOnDemand},
	})
	makeCollecting("snap-mixed", []MutationStep{
		{KnobKey: KnobForegroundQuietMs, Layer: LayerDaemon, BeforeValue: "0", AfterValue: "500"},
		{KnobKey: KnobOMLXMaxContextTokens, Layer: LayerDaemon, BeforeValue: "0", AfterValue: "32768"},
	})
	// Exact single-owner snapshot MUST be cancelled.
	makeCollecting("snap-other", []MutationStep{
		{KnobKey: KnobOMLXMaxContextTokens, Layer: LayerDaemon, BeforeValue: "0", AfterValue: "32768"},
	})

	res, err := svc.ResetToDefaults(context.Background(), "comp-strict", ResetDefaultsOptions{
		DefaultIdleUnloadTTLSec: 600,
		RestoreDriftedLiveKnobs: func(context.Context) ([]string, error) {
			return []string{KnobStandbyPolicy}, nil
		},
	})
	if err != nil {
		t.Fatalf("ResetToDefaults: %v", err)
	}
	if res.CancelledSnapshots != 1 {
		t.Fatalf("CancelledSnapshots = %d, want 1 (only snap-other)", res.CancelledSnapshots)
	}

	for _, snapID := range []string{"snap-empty", "snap-live", "snap-mixed"} {
		ver, ok, err := svc.Store().GetVerificationBySnapshot(snapID)
		if err != nil || !ok || ver.Verification.Verdict != VerdictCollecting {
			t.Fatalf("snapshot %s verification should stay collecting, got %+v (err=%v)", snapID, ver, err)
		}
	}
	otherVer, ok, err := svc.Store().GetVerificationBySnapshot("snap-other")
	if err != nil || !ok || otherVer.Verification.Verdict != VerdictRolledBack {
		t.Fatalf("exact-owner snap-other should be rolled_back, got %+v (err=%v)", otherVer, err)
	}
}

func TestResetToDefaultsAtomicSQLiteRollbackOnInjectedDeleteAndVerificationFailure(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)

	seedService := func(t *testing.T) *Service {
		t.Helper()
		dbPath := filepath.Join(t.TempDir(), "lh-atomic-tx.sqlite")
		applier := newMockKnobApplier(map[string]string{
			KnobIdleUnloadTTLSec:     "1800",
			KnobOMLXMaxContextTokens: "32768",
		})
		svc, err := NewService(ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    "comp-tx",
			KnobApplier:   applier,
			Now:           func() time.Time { return now },
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close() })

		if _, err := svc.Store().SetOverride(KnobIdleUnloadTTLSec, "1800", "snap-tx", true); err != nil {
			t.Fatalf("SetOverride 1: %v", err)
		}
		if _, err := svc.Store().SetOverride(KnobOMLXMaxContextTokens, "32768", "snap-tx", true); err != nil {
			t.Fatalf("SetOverride 2: %v", err)
		}
		if err := svc.Store().CreateSnapshot(SnapshotRecord{
			Snapshot: TuningSnapshot{
				SnapshotID:     "snap-tx",
				IdempotencyKey: "idem-tx",
				ReportID:       "rep-tx",
				FindingIDs:     []string{"f-tx"},
				ComputerID:     "comp-tx",
				ExecutionMode:  ExecutionModeUserConfirmed,
				Status:         SnapshotStatusApplied,
				CanRollback:    true,
				CreatedAtMs:    now.UnixMilli(),
			},
			DiffSteps: []MutationStep{
				{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
				{KnobKey: KnobOMLXMaxContextTokens, Layer: LayerDaemon, BeforeValue: "0", AfterValue: "32768"},
			},
			UpdatedAtMs: now.UnixMilli(),
		}); err != nil {
			t.Fatalf("CreateSnapshot: %v", err)
		}
		if err := svc.Store().UpsertVerification(VerificationRecord{
			Verification: Verification{
				VerificationID:  "ver-tx",
				SnapshotID:      "snap-tx",
				ReportID:        "rep-tx",
				ComputerID:      "comp-tx",
				EvalTargetEndMs: now.Add(24 * time.Hour).UnixMilli(),
				Verdict:         VerdictCollecting,
			},
		}); err != nil {
			t.Fatalf("UpsertVerification: %v", err)
		}
		return svc
	}

	t.Run("injected second override delete failure rolls back first delete, gen bump, and verification", func(t *testing.T) {
		svc := seedService(t)
		_, genBefore, err := svc.Store().GetPolicyAndGen()
		if err != nil {
			t.Fatalf("GetPolicyAndGen: %v", err)
		}
		// Inject a SQLite trigger that aborts when deleting the 2nd sorted override key.
		if _, err := svc.Store().db.Exec(`
CREATE TRIGGER fail_second_override_delete
BEFORE DELETE ON tuning_overrides
WHEN OLD.override_key = '` + KnobOMLXMaxContextTokens + `'
BEGIN
  SELECT RAISE(ABORT, 'injected second delete failure');
END;`); err != nil {
			t.Fatalf("create trigger: %v", err)
		}

		_, err = svc.ResetToDefaults(context.Background(), "comp-tx", ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: 600,
		})
		if err == nil {
			t.Fatal("expected ResetToDefaults error on injected second override delete failure")
		}
		overrides, err := svc.Store().ListOverrides()
		if err != nil {
			t.Fatalf("ListOverrides: %v", err)
		}
		if len(overrides) != 2 {
			t.Fatalf("partial override deletion leaked after rollback! overrides=%+v, want 2", overrides)
		}
		_, genAfter, err := svc.Store().GetPolicyAndGen()
		if err != nil {
			t.Fatalf("GetPolicyAndGen after: %v", err)
		}
		if genAfter != genBefore {
			t.Fatalf("daemon_config_gen mutated despite rollback: before=%d after=%d", genBefore, genAfter)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-tx")
		if err != nil || !ok || ver.Verification.Verdict != VerdictCollecting {
			t.Fatalf("verification verdict mutated despite rollback: %+v (err=%v)", ver, err)
		}
	})

	t.Run("injected verification update failure rolls back all override deletes and gen bump", func(t *testing.T) {
		svc := seedService(t)
		_, genBefore, err := svc.Store().GetPolicyAndGen()
		if err != nil {
			t.Fatalf("GetPolicyAndGen: %v", err)
		}
		if _, err := svc.Store().db.Exec(`
CREATE TRIGGER fail_verification_cancel
BEFORE UPDATE ON tuning_verifications
WHEN NEW.snapshot_id = 'snap-tx' AND NEW.verdict = '` + string(VerdictRolledBack) + `'
BEGIN
  SELECT RAISE(ABORT, 'injected verification cancel failure');
END;`); err != nil {
			t.Fatalf("create trigger: %v", err)
		}

		_, err = svc.ResetToDefaults(context.Background(), "comp-tx", ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: 600,
		})
		if err == nil {
			t.Fatal("expected ResetToDefaults error on injected verification cancel failure")
		}
		overrides, err := svc.Store().ListOverrides()
		if err != nil {
			t.Fatalf("ListOverrides: %v", err)
		}
		if len(overrides) != 2 {
			t.Fatalf("overrides were deleted despite verification failure! overrides=%+v, want 2", overrides)
		}
		_, genAfter, err := svc.Store().GetPolicyAndGen()
		if err != nil {
			t.Fatalf("GetPolicyAndGen after: %v", err)
		}
		if genAfter != genBefore {
			t.Fatalf("daemon_config_gen mutated despite rollback: before=%d after=%d", genBefore, genAfter)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-tx")
		if err != nil || !ok || ver.Verification.Verdict != VerdictCollecting {
			t.Fatalf("verification verdict mutated despite rollback: %+v (err=%v)", ver, err)
		}
	})
}

func TestResetToDefaultsConcurrentWithBackgroundAutoRollbackNoDeadlock(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	dbPath := filepath.Join(t.TempDir(), "lh-lock-order.sqlite")
	applier := newMockKnobApplier(map[string]string{
		KnobIdleUnloadTTLSec: "1800",
	})
	svc, err := NewService(ServiceOptions{
		DBPath:        dbPath,
		ComputerID:    "comp-lock",
		KnobApplier:   applier,
		Now:           func() time.Time { return now },
		DisableTicker: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer func() { _ = svc.Close() }()

	modeAutoSafe := PolicyModeAutoSafe
	autoRollback := true
	if _, err := svc.Store().UpdatePolicy(PolicyPatch{
		Mode:                &modeAutoSafe,
		AutoRollbackEnabled: &autoRollback,
	}); err != nil {
		t.Fatalf("UpdatePolicy: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 30; i++ {
			svc.EvaluateBackgroundTick(ctx, TriggerPeriodic)
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 30; i++ {
			_, _ = svc.Store().SetOverride(KnobIdleUnloadTTLSec, "1800", "snap-race", true)
			_, _ = svc.ResetToDefaults(ctx, "comp-lock", ResetDefaultsOptions{
				DefaultIdleUnloadTTLSec: 600,
			})
		}
	}()

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("deadlock detected between EvaluateBackgroundTick and ResetToDefaults (AB/BA lock inversion)")
	}
}
