package localhealth

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

type failingRestoreApplier struct {
	*mockKnobApplier
	failOnKey map[string]error
}

func (f *failingRestoreApplier) RestoreKnob(ctx context.Context, knobKey, targetID, beforeValue string) error {
	if err := f.failOnKey[knobKey]; err != nil {
		return err
	}
	return f.mockKnobApplier.RestoreKnob(ctx, knobKey, targetID, beforeValue)
}

type staticContextProvider struct {
	rt ServiceRuntimeContext
}

func (p *staticContextProvider) SnapshotContext() ServiceRuntimeContext {
	return p.rt
}

func TestWave3C_P0_2_LeaseTTLSelfHealAndRollingBackRecoveryPreservesSkippedAndGen(t *testing.T) {
	t.Run("expired pending_apply lease auto-heals in PrepareApply", func(t *testing.T) {
		clock := newFakeClock(time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC))
		store, err := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
		if err != nil {
			t.Fatalf("open store: %v", err)
		}
		defer func() { _ = store.Close() }()

		applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
		exec := NewExecutor(store, applier, clock.Now)
		seedTestReport(t, store, "rep_ttl", []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
		})

		// First caller prepares & applies daemon, then disconnects before FinalizeSnapshot.
		prep1, err := exec.PrepareApply(PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_ttl", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-stuck",
		})
		if err != nil {
			t.Fatalf("prepare 1: %v", err)
		}
		if _, err := exec.ApplyDaemon(context.Background(), ApplyDaemonRequest{
			ComputerID: "comp_1", SnapshotID: prep1.Snapshot.SnapshotID,
		}); err != nil {
			t.Fatalf("apply daemon 1: %v", err)
		}

		// Before 90s lease expires, a second caller is properly rejected with APPLY_IN_PROGRESS.
		clock.Advance(30 * time.Second)
		_, err = exec.PrepareApply(PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_ttl", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-new-early",
		})
		var conf *ConflictError
		if !errors.As(err, &conf) || conf.ConflictCode != ConflictApplyInProgress {
			t.Fatalf("expected APPLY_IN_PROGRESS before lease expiry, got %v", err)
		}

		// After 90s lease expires, PrepareApply self-heals the stuck snapshot and unblocks!
		clock.Advance(65 * time.Second)
		prep2, err := exec.PrepareApply(PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_ttl", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-new-after-ttl",
		})
		if err != nil {
			t.Fatalf("expected PrepareApply to self-heal expired lease, got %v", err)
		}
		if prep2.Snapshot.SnapshotID == prep1.Snapshot.SnapshotID {
			t.Fatalf("expected a new snapshot after reaping expired lease")
		}
		staleRec, ok, _ := store.GetSnapshot(prep1.Snapshot.SnapshotID)
		if !ok || staleRec.Snapshot.Status != SnapshotStatusRolledBackOnError {
			t.Fatalf("expected expired applying snapshot to converge to rolled_back_on_error, got %+v", staleRec.Snapshot)
		}
	})

	t.Run("partial rollback failure persists progress as failed_needs_reconcile and allows retry", func(t *testing.T) {
		clock := newFakeClock(time.Date(2026, 12, 12, 11, 0, 0, 0, time.UTC))
		store, err := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
		if err != nil {
			t.Fatalf("open store: %v", err)
		}
		defer func() { _ = store.Close() }()

		piKey := KnobPiCompactionPrefix + "m1"
		baseApplier := newMockKnobApplier(map[string]string{
			KnobIdleUnloadTTLSec: "600",
			piKey:                "default",
		})
		flaky := &failingRestoreApplier{
			mockKnobApplier: baseApplier,
			failOnKey:       map[string]error{KnobIdleUnloadTTLSec: errors.New("transient ipc timeout")},
		}
		exec := NewExecutor(store, flaky, clock.Now)
		seedTestReport(t, store, "rep_partial_rb", []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
			{KnobKey: piKey, Layer: LayerDaemon, TargetID: "m1", BeforeValue: "default", AfterValue: "reserve=12000,keep=6000"},
		})
		applied, err := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_partial_rb", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-prb",
		})
		if err != nil {
			t.Fatalf("apply: %v", err)
		}

		// Reverse order restores piKey first (succeeds), then fails on TTL.
		if _, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
			ComputerID: "comp_1", SnapshotID: applied.Snapshot.SnapshotID,
			IdempotencyKey: "rb-prb-1", Phase: "prepare_and_apply_daemon",
		}); err == nil {
			t.Fatalf("expected partial rollback error")
		}
		rec, _, _ := store.GetSnapshot(applied.Snapshot.SnapshotID)
		if rec.Snapshot.Status != SnapshotStatusFailedNeedsReconcile {
			t.Fatalf("expected failed_needs_reconcile (not deadlocked rolling_back), got %s", rec.Snapshot.Status)
		}
		if rec.DiffSteps[1].Status != "rolled_back" {
			t.Fatalf("expected already-restored step status persisted as rolled_back, got %s", rec.DiffSteps[1].Status)
		}

		// Clear transient failure and retry rollback -> succeeds cleanly!
		delete(flaky.failOnKey, KnobIdleUnloadTTLSec)
		if _, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
			ComputerID: "comp_1", SnapshotID: applied.Snapshot.SnapshotID,
			IdempotencyKey: "rb-prb-2", Phase: "prepare_and_apply_daemon",
		}); err != nil {
			t.Fatalf("retry rollback failed: %v", err)
		}
		fin, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
			ComputerID: "comp_1", SnapshotID: applied.Snapshot.SnapshotID,
			IdempotencyKey: "rb-prb-2", Phase: "finalize",
		})
		if err != nil || fin.Snapshot.Status != SnapshotStatusRolledBack {
			t.Fatalf("finalize retried rollback failed: resp=%+v err=%v", fin, err)
		}
		if v, _ := baseApplier.ReadKnob(KnobIdleUnloadTTLSec); v != "600" {
			t.Fatalf("expected TTL restored to 600, got %s", v)
		}
	})

	t.Run("startup recovery of rolling_back skips skipped_drifted, keeps gen monotonic, settles verification and cooldown", func(t *testing.T) {
		clock := newFakeClock(time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC))
		dbPath := filepath.Join(t.TempDir(), "lh.sqlite")
		store1, err := OpenStore(dbPath, clock.Now)
		if err != nil {
			t.Fatalf("open store1: %v", err)
		}

		piKey := KnobPiCompactionPrefix + "m1"
		seedTestReport(t, store1, "rep_rb_crash", []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
			{KnobKey: piKey, Layer: LayerDaemon, TargetID: "m1", BeforeValue: "default", AfterValue: "reserve=12000,keep=6000"},
		})

		// Advance daemon_config_gen to 5 to verify startup recovery NEVER rolls it back to 1.
		for i := 0; i < 4; i++ {
			_, _ = store1.IncrementDaemonConfigGen()
		}
		_, genBeforeCrash, _ := store1.GetPolicyAndGen()
		if genBeforeCrash != 5 {
			t.Fatalf("expected gen=5 before crash, got %d", genBeforeCrash)
		}

		beforeEnv, _ := json.Marshal(snapshotStateEnvelope{Daemon: map[string]string{
			KnobIdleUnloadTTLSec: "600",
			piKey:                "default",
		}})
		appliedAt := clock.Now().Add(-1 * time.Hour).UnixMilli()
		snapRec := SnapshotRecord{
			Snapshot: TuningSnapshot{
				SnapshotID:     "snap_rb_crash",
				IdempotencyKey: "idem-rb-crash",
				ReportID:       "rep_rb_crash",
				FindingIDs:     []string{"f_1"},
				ComputerID:     "comp_1",
				ExecutionMode:  ExecutionModeUserConfirmed,
				Status:         SnapshotStatusRollingBack,
				AppliedAtMs:    &appliedAt,
				CreatedAtMs:    appliedAt,
			},
			DaemonConfigGenBefore: 1,
			BeforeStateJSON:       string(beforeEnv),
			DiffSteps: []MutationStep{
				// Step 0 was manually edited by user (1800) and marked skipped_drifted during rollback!
				{StepIndex: 0, KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200", Status: "skipped_drifted"},
				// Step 1 had not been restored yet when Daemon crashed.
				{StepIndex: 1, KnobKey: piKey, Layer: LayerDaemon, TargetID: "m1", BeforeValue: "default", AfterValue: "reserve=12000,keep=6000", Status: "done"},
			},
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 5),
		}
		if err := store1.CreateSnapshot(snapRec); err != nil {
			t.Fatalf("create rolling_back snapshot: %v", err)
		}
		if _, err := CreateVerificationBaseline(store1, snapRec, defaultPolicy(appliedAt), clock.Now()); err != nil {
			t.Fatalf("create baseline verification: %v", err)
		}
		_ = store1.Close()

		// Restart Service: live TTL is user's manual edit "1800", piKey is still tuned.
		applier := newMockKnobApplier(map[string]string{
			KnobIdleUnloadTTLSec: "1800",
			piKey:                "reserve=12000,keep=6000",
		})
		svc, err := NewService(ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    "comp_1",
			KnobApplier:   applier,
			Now:           clock.Now,
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("restart service: %v", err)
		}
		defer func() { _ = svc.Close() }()

		// 1. User's manual edit (skipped_drifted) MUST NOT be overwritten!
		if v, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); v != "1800" {
			t.Fatalf("skipped_drifted knob was overwritten on recovery: got %s, want 1800", v)
		}
		// 2. Non-drifted step WAS restored.
		if v, _ := applier.ReadKnob(piKey); v != "default" {
			t.Fatalf("pending daemon step was not restored on recovery: got %s, want default", v)
		}
		// 3. daemon_config_gen MUST remain monotonically >= genBeforeCrash (never regressed to 1).
		_, genAfterRecovery, _ := svc.Store().GetPolicyAndGen()
		if genAfterRecovery < genBeforeCrash {
			t.Fatalf("daemon_config_gen regressed from %d to %d!", genBeforeCrash, genAfterRecovery)
		}
		// 4. Snapshot converged to rolled_back, verification settled to rolled_back, 30d cooldown persisted.
		rec, _, _ := svc.Store().GetSnapshot("snap_rb_crash")
		if rec.Snapshot.Status != SnapshotStatusRolledBack {
			t.Fatalf("expected rolled_back after daemon-only rolling_back recovery, got %s", rec.Snapshot.Status)
		}
		verRec, okVer, _ := svc.Store().GetVerificationBySnapshot("snap_rb_crash")
		if !okVer || verRec.Verification.Verdict != VerdictRolledBack {
			t.Fatalf("expected verification settled to rolled_back, got %+v", verRec.Verification)
		}
		states, _ := svc.Store().ListDedupStates()
		if len(states) == 0 {
			t.Fatalf("expected 30d rollback cooldown recorded after rolling_back recovery")
		}
	})
}

func TestWave3C_P0_3_FinalizeAndRollbackStateMachineGuards(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 12, 13, 0, 0, 0, time.UTC))
	store, err := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
	exec := NewExecutor(store, applier, clock.Now)
	seedTestReport(t, store, "rep_guard", []MutationStep{
		{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
	})

	prep, err := exec.PrepareApply(PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_guard", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-g1",
	})
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if _, err := exec.ApplyDaemon(context.Background(), ApplyDaemonRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID,
	}); err != nil {
		t.Fatalf("apply daemon: %v", err)
	}

	// Finalize(succeeded) commits snapshot.
	fin1, err := exec.FinalizeSnapshot(context.Background(), FinalizeSnapshotRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, Outcome: "succeeded",
	})
	if err != nil || fin1.Snapshot.Status != SnapshotStatusApplied {
		t.Fatalf("finalize succeeded: resp=%+v err=%v", fin1, err)
	}

	// Idempotent replay of Finalize(succeeded) returns same snapshot + verification.
	fin2, err := exec.FinalizeSnapshot(context.Background(), FinalizeSnapshotRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, Outcome: "succeeded",
	})
	if err != nil || fin2.Snapshot.Status != SnapshotStatusApplied || fin2.Verification == nil {
		t.Fatalf("idempotent finalize succeeded failed: resp=%+v err=%v", fin2, err)
	}

	// Simulate TeamHub HTTP timeout blindly sending Finalize(failed_compensate) on ALREADY applied snapshot:
	// MUST return 409 ALREADY_APPLIED and leave live knob (1200) and verification untouched!
	_, err = exec.FinalizeSnapshot(context.Background(), FinalizeSnapshotRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, Outcome: "failed_compensate", ErrorDetail: "timeout",
	})
	var conf *ConflictError
	if !errors.As(err, &conf) || conf.ConflictCode != ConflictAlreadyApplied {
		t.Fatalf("expected ConflictError(ALREADY_APPLIED), got %v", err)
	}
	if v, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); v != "1200" {
		t.Fatalf("applied knob was corrupted by late failed_compensate: got %s, want 1200", v)
	}

	// RollbackDaemon(finalize) MUST fail from applied (requires rolling_back first).
	_, err = exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, IdempotencyKey: "rb-g1", Phase: "finalize",
	})
	if !errors.As(err, &conf) {
		t.Fatalf("expected ConflictError for RollbackDaemon(finalize) from applied, got %v", err)
	}

	// Proper two-phase rollback succeeds and finalize is idempotent on replay.
	if _, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, IdempotencyKey: "rb-g2", Phase: "prepare_and_apply_daemon",
	}); err != nil {
		t.Fatalf("rollback prepare: %v", err)
	}
	rbFin1, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, IdempotencyKey: "rb-g2", Phase: "finalize",
	})
	if err != nil || rbFin1.Snapshot.Status != SnapshotStatusRolledBack {
		t.Fatalf("rollback finalize: resp=%+v err=%v", rbFin1, err)
	}
	rbFin2, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, IdempotencyKey: "rb-g2", Phase: "finalize",
	})
	if err != nil || !rbFin2.AlreadyRolledBack {
		t.Fatalf("idempotent rollback finalize failed: resp=%+v err=%v", rbFin2, err)
	}

	// Late Finalize(succeeded) on rolled_back snapshot MUST return 409 ConflictError!
	_, err = exec.FinalizeSnapshot(context.Background(), FinalizeSnapshotRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, Outcome: "succeeded",
	})
	if !errors.As(err, &conf) {
		t.Fatalf("expected ConflictError for Finalize(succeeded) on rolled_back snapshot, got %v", err)
	}
}

func TestWave3C_P1_1_100PercentErrorBlindSpotAndTwoHourNoiseFloor(t *testing.T) {
	t.Run("100 pct inference errors (ValidTurns=0) immediately trigger regressed instead of inconclusive_low_sample", func(t *testing.T) {
		baseTime := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
		clock := newFakeClock(baseTime)
		store, _ := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
		defer func() { _ = store.Close() }()
		rec := NewRecorder(store, clock.Now, nil)
		defer rec.Close()

		// Healthy baseline: 20 valid turns, 0% errors.
		for i := 1; i <= 20; i++ {
			rec.RecordResponse(ResponseSample{
				Timestamp: baseTime.Add(-time.Duration(i) * time.Hour),
				ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(35),
			})
		}
		rec.Flush()

		applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
		exec := NewExecutor(store, applier, clock.Now)
		seedTestReport(t, store, "rep_err", []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
		})
		applied, err := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_err", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-err",
		})
		if err != nil {
			t.Fatalf("apply: %v", err)
		}

		// After warmup, every single request fails (10 errors, 0 valid turns, 0 OOMs).
		for i := 1; i <= 10; i++ {
			rec.RecordTerminal(TerminalSample{
				Timestamp: baseTime.Add(time.Duration(10+i*5) * time.Minute),
				ModelID:   "m1", Engine: "omlx", Failed: true,
			})
		}
		rec.Flush()
		clock.Advance(90 * time.Minute)

		vRec, _, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
		res, err := EvaluateVerification(context.Background(), store, exec, applier, vRec, clock.Now(), false)
		if err != nil {
			t.Fatalf("evaluate: %v", err)
		}
		if res.Verification.Verdict != VerdictRegressed || !res.Verification.RollbackRecommended {
			t.Fatalf("expected 100%% error rate with ValidTurns=0 to trigger regressed, got %+v", res.Verification)
		}
	})

	t.Run("2h fast guard requires >=3 valid turns for speed regression (1 noisy turn does not misfire)", func(t *testing.T) {
		baseTime := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
		clock := newFakeClock(baseTime)
		store, _ := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
		defer func() { _ = store.Close() }()
		rec := NewRecorder(store, clock.Now, nil)
		defer rec.Close()

		for i := 1; i <= 20; i++ {
			rec.RecordResponse(ResponseSample{
				Timestamp: baseTime.Add(-time.Duration(i) * time.Hour),
				ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(40),
			})
		}
		rec.Flush()

		applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
		exec := NewExecutor(store, applier, clock.Now)
		seedTestReport(t, store, "rep_noise", []MutationStep{
			{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
		})
		applied, _ := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_noise", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-noise",
		})

		// Only 1 slow cold turn after 2.5h -> MUST remain collecting!
		rec.RecordResponse(ResponseSample{
			Timestamp: baseTime.Add(30 * time.Minute),
			ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(15),
		})
		rec.Flush()
		clock.Advance(150 * time.Minute)
		vRec, _, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
		res1, _ := EvaluateVerification(context.Background(), store, exec, applier, vRec, clock.Now(), false)
		if res1.Verification.Verdict != VerdictCollecting {
			t.Fatalf("single noisy turn at 2.5h must not trigger fast rollback, got %s", res1.Verification.Verdict)
		}

		// Adding 2 more slow turns (total 3 valid turns >= 3) at >= 2h DOES trip fast regression guard.
		rec.RecordResponse(ResponseSample{
			Timestamp: baseTime.Add(60 * time.Minute),
			ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(16),
		})
		rec.RecordResponse(ResponseSample{
			Timestamp: baseTime.Add(90 * time.Minute),
			ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(17),
		})
		rec.Flush()
		res3, _ := EvaluateVerification(context.Background(), store, exec, applier, res1, clock.Now(), false)
		if res3.Verification.Verdict != VerdictRegressed {
			t.Fatalf("3 slow turns after 2.5h should trigger fast regression guard, got %s", res3.Verification.Verdict)
		}
	})
}

func TestWave3C_P1_3_TerminalIdempotencyKeyReturnsConflictNot500(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 12, 14, 0, 0, 0, time.UTC))
	store, _ := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
	defer func() { _ = store.Close() }()

	applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
	exec := NewExecutor(store, applier, clock.Now)
	seedTestReport(t, store, "rep_idem", []MutationStep{
		{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
	})

	prep, err := exec.PrepareApply(PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_idem", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-reused",
	})
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if _, err := exec.FinalizeSnapshot(context.Background(), FinalizeSnapshotRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID, Outcome: "failed_compensate", ErrorDetail: "transient",
	}); err != nil {
		t.Fatalf("compensate: %v", err)
	}

	// Reusing the same idempotency_key after rolled_back_on_error MUST return ConflictError (409), never SQLite UNIQUE 500.
	_, err = exec.PrepareApply(PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_idem", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-reused",
	})
	var conf *ConflictError
	if !errors.As(err, &conf) {
		t.Fatalf("expected 409 ConflictError on terminal idempotency_key reuse, got %T: %v", err, err)
	}
}

func TestWave3C_P1_7_P1_8_P1_12_P2_7_ServiceDismissSnoozeRunAndRedaction(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 12, 15, 0, 0, 0, time.UTC))
	dbPath := filepath.Join(t.TempDir(), "lh.sqlite")
	provider := &staticContextProvider{
		rt: ServiceRuntimeContext{
			ComputerID:   "comp_svc",
			ComputerName: "Mac Studio",
			EngineKind:   EngineKindOMLXManaged,
			ActiveModel: ModelContext{
				ModelID:       "qwen3-14b-q4",
				Engine:        "omlx",
				State:         "loaded",
				Concurrency:   2,
				ContextTokens: 32768,
			},
			Host: HostContext{
				TotalMemoryGB:         32,
				FreeMemoryGB:          16,
				IdleUnloadTTLSec:      600,
				OMLXMaxConcurrentReqs: 2,
			},
		},
	}
	applier := newMockKnobApplier(map[string]string{
		KnobMaxConcurrencyPrefix + "qwen3-14b-q4": "2",
		KnobOMLXMaxConcurrentReqs:                 "2",
	})
	svc, err := NewService(ServiceOptions{
		DBPath:          dbPath,
		ComputerID:      "comp_svc",
		ComputerName:    "Mac Studio",
		ContextProvider: provider,
		KnobApplier:     applier,
		Now:             clock.Now,
		DisableTicker:   true,
	})
	if err != nil {
		t.Fatalf("new service: %v", err)
	}
	defer func() { _ = svc.Close() }()

	// Seed 25 turns + 2 oMLX stalls to trigger R10 (critical, EvidenceMetrics[0]=2, PrimaryMetric=20.0).
	for i := 1; i <= 25; i++ {
		svc.Recorder().RecordResponse(ResponseSample{
			Timestamp: clock.Now().Add(-time.Duration(i*30) * time.Minute),
			ModelID:   "qwen3-14b-q4", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(30),
		})
	}
	svc.Recorder().RecordIncident(IncidentSample{Timestamp: clock.Now().Add(-2 * time.Hour), Kind: IncidentOMLXStall, ModelID: "qwen3-14b-q4", Engine: "omlx"})
	svc.Recorder().RecordIncident(IncidentSample{Timestamp: clock.Now().Add(-1 * time.Hour), Kind: IncidentOMLXStall, ModelID: "qwen3-14b-q4", Engine: "omlx"})
	svc.Recorder().Flush()

	runResp, err := svc.RunCheckup(context.Background(), "comp_svc", true, nil)
	if err != nil || len(runResp.Report.Findings) == 0 {
		t.Fatalf("expected R10 finding, got resp=%+v err=%v", runResp.Report, err)
	}
	r10 := runResp.Report.Findings[0]
	if r10.RuleID != RuleR10OMLXStallOrErrorSpike {
		t.Fatalf("expected R10, got %s", r10.RuleID)
	}

	// P2-7: Non-owner Overview MUST strip LatestReport, RecentReports, ActiveVerification, Snapshots at Daemon boundary.
	nonOwnerOv, err := svc.Overview(context.Background(), "comp_svc", false, nil)
	if err != nil {
		t.Fatalf("non-owner overview: %v", err)
	}
	if nonOwnerOv.LatestReport != nil || len(nonOwnerOv.RecentReports) != 0 || nonOwnerOv.ActiveVerification != nil || len(nonOwnerOv.Snapshots) != 0 {
		t.Fatalf("expected non-owner overview sensitive fields stripped at daemon, got %+v", nonOwnerOv)
	}

	// P1-8: Snooze clears critical/advisory status immediately in Overview and Summary!
	if _, err := svc.Dismiss(DismissRequest{
		ComputerID: "comp_svc", ReportID: runResp.Report.ReportID, Action: DismissActionSnooze, SnoozeDays: 7,
	}); err != nil {
		t.Fatalf("snooze: %v", err)
	}
	ovSnoozed, _ := svc.Overview(context.Background(), "comp_svc", true, nil)
	if ovSnoozed.Status != StatusHealthy {
		t.Fatalf("expected status=healthy while report is actively snoozed, got %s", ovSnoozed.Status)
	}
	sumSnoozed, _ := svc.Summary(context.Background(), "comp_svc")
	if sumSnoozed.Status != StatusHealthy || sumSnoozed.ActionableFindingCount != 0 {
		t.Fatalf("expected summary healthy & 0 actionable while snoozed, got %+v", sumSnoozed)
	}

	// P1-7: Dismiss R10 stores PrimaryMetricVal (20.0, NOT EvidenceMetrics[0]=2) so next 15m tick does NOT break through!
	if _, err := svc.Dismiss(DismissRequest{
		ComputerID: "comp_svc", ReportID: runResp.Report.ReportID, Action: DismissActionDismiss, FindingID: r10.FindingID,
	}); err != nil {
		t.Fatalf("dismiss R10: %v", err)
	}
	st, okSt, _ := svc.Store().GetDedupState(r10.DedupFingerprint)
	if !okSt || st.DismissedMetricVal < 19.9 {
		t.Fatalf("expected R10 DismissedMetricVal stored as PrimaryMetric (20.0), got %v", st.DismissedMetricVal)
	}
	clock.Advance(15 * time.Minute)
	svc.EvaluateBackgroundTick(context.Background(), TriggerPeriodic)
	ovAfterDismissTick, _ := svc.Overview(context.Background(), "comp_svc", true, nil)
	if ovAfterDismissTick.Status == StatusCritical {
		t.Fatalf("R10 broke through Dismiss on unchanged metric (status=%s)", ovAfterDismissTick.Status)
	}

	// P1-12: RunCheckup(force=false) during throttle MUST return a persisted report_id (not unpersisted 404).
	throttledRun, err := svc.RunCheckup(context.Background(), "comp_svc", false, nil)
	if err != nil {
		t.Fatalf("throttled run: %v", err)
	}
	if _, found, _ := svc.Store().GetReport(throttledRun.Report.ReportID); !found {
		t.Fatalf("RunCheckup(force=false) returned unpersisted report_id %q", throttledRun.Report.ReportID)
	}

	// P1-8: advisory -> critical escalation penetrates active Snooze!
	snoozeUntil := clock.Now().Add(7 * 24 * time.Hour).UnixMilli()
	decEsc := EvaluateNotificationState(
		clock.Now().UnixMilli(),
		defaultPolicy(clock.Now().UnixMilli()),
		Report{
			ReportID: "chk_esc",
			Severity: ReportSeverityCritical,
			Findings: []Finding{{FindingID: "f_e", RuleID: RuleR03QueueContention, DedupFingerprint: "fp_e", Severity: FindingSeverityCritical}},
		},
		map[string]float64{"fp_e": 9000},
		map[string]DedupState{"fp_e": {DedupFingerprint: "fp_e", LastSeverity: FindingSeverityAdvisory, SnoozedUntilMs: snoozeUntil}},
		nil, "cfg", false,
	)
	if len(decEsc.FilteredFindings) != 1 || !decEsc.EscalatedToCritical {
		t.Fatalf("expected advisory->critical escalation to penetrate snooze, got %+v", decEsc)
	}

	// P1-6: EngineKindNone with no applied snapshot stays hidden_cloud_only even if reports/turns exist.
	statusCloud, _, _ := deriveStatusAndScore(EngineKindNone, WindowAggregate{Metrics: WindowMetrics{ValidTurns: 30}}, defaultPolicy(clock.Now().UnixMilli()), true, runResp.Report, false, Verification{}, false, clock.Now().UnixMilli())
	if statusCloud != StatusHiddenCloudOnly {
		t.Fatalf("expected hidden_cloud_only when engineKind=none and no applied snapshot, got %s", statusCloud)
	}
}

func TestWave3C_P1_10_P2_8_KVDegradedNoDoubleCountR10NoFakeBeforeAndBoundaryMemPressure(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 12, 14, 30, 0, 0, time.UTC))
	store, err := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()
	rec := NewRecorder(store, clock.Now, nil)
	defer rec.Close()

	// P1-10: RecordResponse with KVDegradedReason writes hourly + incident, but aggregate MUST count 1 (not 2!).
	rec.RecordResponse(ResponseSample{
		Timestamp:        clock.Now().Add(-10 * time.Minute),
		ModelID:          "m1",
		Engine:           "omlx",
		PromptTokens:     5000,
		CompletionTokens: 100,
		DecodeTokS:       f64(25),
		KVDegradedReason: "prefix_evicted",
	})
	// P2-8: Boundary-hour memory pressure marker MUST be counted inside [now-2h, now).
	rec.RecordMemoryPressureHour("m1", "omlx", clock.Now().Add(-5*time.Minute))
	rec.Flush()

	agg, err := store.ComputeWindowAggregate(clock.Now().Add(-2*time.Hour).UnixMilli(), clock.Now().UnixMilli(), "m1")
	if err != nil {
		t.Fatalf("aggregate: %v", err)
	}
	if agg.KVDegradedCount != 1 {
		t.Fatalf("expected KVDegradedCount=1 (no double counting), got %d", agg.KVDegradedCount)
	}
	if agg.MemPressureHours != 1 {
		t.Fatalf("expected MemPressureHours=1 on boundary hour, got %d", agg.MemPressureHours)
	}

	// P1-10: R10 with Concurrency=1 MUST NOT fabricate before="2" -> after="1".
	res := EvaluateCheckup(EvalInput{
		ComputerID: "comp_1",
		Now:        clock.Now(),
		Force:      true,
		Policy:     defaultPolicy(clock.Now().UnixMilli()),
		EngineKind: EngineKindLlamaCpp,
		ActiveModel: ModelContext{
			ModelID:       "m1",
			Engine:        "llamacpp",
			State:         "loaded",
			Concurrency:   1,
			ContextTokens: 32768,
		},
		Window24h: WindowAggregate{
			Metrics: WindowMetrics{ValidTurns: 15, ErrorRatePct: 25.0, OMLXStallCount: 3},
		},
		Window7d: WindowAggregate{
			Metrics: WindowMetrics{ValidTurns: 25, ErrorRatePct: 25.0},
		},
	})
	if len(res.Report.Findings) == 0 {
		t.Fatalf("expected R10 finding")
	}
	for _, d := range res.Report.Findings[0].ParamDiffs {
		if d.KnobKey == KnobMaxConcurrencyPrefix+"m1" && d.BeforeValue == "2" {
			t.Fatalf("R10 fabricated before=2 for a concurrency=1 model: %+v", d)
		}
	}

	// P1-10: R08 fires when MemoryPressure == "warning" (real OS telemetry spelling).
	r08Res := EvaluateCheckup(EvalInput{
		ComputerID: "comp_1",
		Now:        clock.Now(),
		Force:      true,
		Policy:     defaultPolicy(clock.Now().UnixMilli()),
		EngineKind: EngineKindOMLXManaged,
		ActiveModel: ModelContext{
			ModelID:                "m1",
			Engine:                 "omlx",
			State:                  "loaded",
			AvgIdleResidentMinutes: 60,
		},
		Host: HostContext{
			TotalMemoryGB:    24,
			IdleUnloadTTLSec: 3600,
			MemoryPressure:   "warning",
		},
		Window7d: WindowAggregate{
			Metrics:          WindowMetrics{ValidTurns: 30},
			ActiveHours:      30,
			MemPressureHours: 6,
		},
	})
	foundR08 := false
	for _, f := range r08Res.Report.Findings {
		if f.RuleID == RuleR08TTLTooLongMemPressure {
			foundR08 = true
		}
	}
	if !foundR08 {
		t.Fatalf("expected R08 to trigger on MemoryPressure='warning', got %+v", r08Res.Report.Findings)
	}
}
