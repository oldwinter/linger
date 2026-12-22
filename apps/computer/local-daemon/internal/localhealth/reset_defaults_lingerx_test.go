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
