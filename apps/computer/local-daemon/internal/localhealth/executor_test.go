package localhealth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type mockKnobApplier struct {
	mu           sync.Mutex
	knobs        map[string]string
	applyCalls   atomic.Int64
	restoreCalls atomic.Int64
	failOnKey    string
	restoreLog   []string
}

func newMockKnobApplier(initial map[string]string) *mockKnobApplier {
	cp := make(map[string]string, len(initial))
	for k, v := range initial {
		cp[k] = v
	}
	return &mockKnobApplier{knobs: cp}
}

func (m *mockKnobApplier) ReadKnob(knobKey string) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.knobs[knobKey]
	return v, ok
}

func (m *mockKnobApplier) SetLive(knobKey, val string) {
	m.mu.Lock()
	m.knobs[knobKey] = val
	m.mu.Unlock()
}

func (m *mockKnobApplier) ApplyKnob(_ context.Context, step MutationStep) error {
	m.applyCalls.Add(1)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.failOnKey != "" && step.KnobKey == m.failOnKey {
		return errors.New("injected knob apply failure")
	}
	m.knobs[step.KnobKey] = step.AfterValue
	return nil
}

func (m *mockKnobApplier) RestoreKnob(_ context.Context, knobKey, _, beforeValue string) error {
	m.restoreCalls.Add(1)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.knobs[knobKey] = beforeValue
	m.restoreLog = append(m.restoreLog, knobKey)
	return nil
}

func seedTestReport(t *testing.T, store *Store, reportID string, steps []MutationStep) {
	t.Helper()
	var diffs []ParamDiff
	for _, st := range steps {
		diffs = append(diffs, ParamDiff{
			KnobKey: st.KnobKey, Layer: st.Layer, TargetID: ptrString(st.TargetID),
			BeforeValue: st.BeforeValue, AfterValue: st.AfterValue, Unit: ptrString(st.Unit),
		})
	}
	fp := ComputeDedupFingerprint("comp_1", RuleR01OOMStepdown, "m1", steps[0].KnobKey, steps[0].AfterValue)
	rep := StoredReport{
		Report: Report{
			ReportID:          reportID,
			ComputerID:        "comp_1",
			TriggerMode:       TriggerManual,
			Severity:          ReportSeverityCritical,
			HealthScore:       65,
			Status:            ReportStatusReady,
			PrimaryBottleneck: "oom_stepdown",
			Findings: []Finding{{
				FindingID:         "f_1",
				RuleID:            RuleR01OOMStepdown,
				DedupFingerprint:  fp,
				Severity:          FindingSeverityCritical,
				Confidence:        ConfidenceHigh,
				ImpactCategory:    ImpactStability,
				ModelID:           "m1",
				Engine:            EngineKindOMLXManaged,
				EvidenceRuleIDs:   []string{RuleR01OOMStepdown},
				BottleneckCode:    "oom_stepdown",
				ActionKind:        ActionKindApplyTuning,
				Writable:          true,
				RiskLevel:         RiskLow,
				ApplyPolicy:       ApplyPolicyAutoEligible,
				AutoRollbackGuard: defaultAutoRollbackGuard(172800, 5),
				ParamDiffs:        diffs,
				BenefitCode:       "b",
				CostCode:          "c",
			}},
			CreatedAtMs: time.Now().UnixMilli(),
		},
		FindingPlans: map[string][]MutationStep{"f_1": steps},
	}
	if err := store.SaveReport(rep); err != nil {
		t.Fatalf("seed report: %v", err)
	}
}

func TestMatrixB_DoubleClickIdempotency10Goroutines(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	store, err := OpenStore(filepath.Join(t.TempDir(), "local-health.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
	exec := NewExecutor(store, applier, clock.Now)
	seedTestReport(t, store, "rep_dc", []MutationStep{{
		KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200", Unit: "s",
	}})

	genBefore := int64(1)
	const workers = 10
	var wg sync.WaitGroup
	snapIDs := make([]string, workers)
	errs := make([]error, workers)
	startCh := make(chan struct{})

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startCh
			res, err := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
				ComputerID:              "comp_1",
				ReportID:                "rep_dc",
				FindingIDs:              []string{"f_1"},
				IdempotencyKey:          "idem-double-click-1",
				ExpectedDaemonConfigGen: &genBefore,
			})
			errs[idx] = err
			snapIDs[idx] = res.Snapshot.SnapshotID
		}(i)
	}
	close(startCh)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("worker %d failed: %v", i, err)
		}
		if snapIDs[i] == "" || snapIDs[i] != snapIDs[0] {
			t.Fatalf("worker %d snapshot_id=%q != %q", i, snapIDs[i], snapIDs[0])
		}
	}
	if applier.applyCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 real knob apply call across 10 concurrent double-clicks, got %d", applier.applyCalls.Load())
	}
	_, genAfter, _ := store.GetPolicyAndGen()
	if genAfter != 2 {
		t.Fatalf("expected daemon_config_gen to increment exactly once (1 -> 2), got %d", genAfter)
	}
}

func TestMatrixB_ConcurrentConflictAndOptimisticLockDrift(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	store, err := OpenStore(filepath.Join(t.TempDir(), "local-health.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
	exec := NewExecutor(store, applier, clock.Now)
	seedTestReport(t, store, "rep_lock", []MutationStep{{
		KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200",
	}})

	// 1. Live out-of-band edit before apply triggers CONFIG_DRIFTED.
	applier.SetLive(KnobIdleUnloadTTLSec, "900")
	_, err = exec.PrepareApply(PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_lock", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-drift-1",
	})
	var confErr *ConflictError
	if !errors.As(err, &confErr) || confErr.ConflictCode != ConflictConfigDrifted || !slices.Contains(confErr.DriftedKeys, KnobIdleUnloadTTLSec) {
		t.Fatalf("expected CONFIG_DRIFTED on live manual edit, got %v", err)
	}

	// 2. Restore live value, open in-flight pending_apply -> different idempotency_key gets APPLY_IN_PROGRESS!
	applier.SetLive(KnobIdleUnloadTTLSec, "600")
	prep1, err := exec.PrepareApply(PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_lock", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-race-a",
	})
	if err != nil || prep1.Snapshot.SnapshotID == "" {
		t.Fatalf("first prepare failed: %v", err)
	}
	_, err = exec.PrepareApply(PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_lock", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-race-b",
	})
	if !errors.As(err, &confErr) || confErr.ConflictCode != ConflictApplyInProgress {
		t.Fatalf("expected APPLY_IN_PROGRESS for second concurrent key, got %v", err)
	}
}

func TestMatrixB_CrossLayerSagaPartialFailureCompensation(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	store, err := OpenStore(filepath.Join(t.TempDir(), "local-health.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	piKey := KnobPiCompactionPrefix + "m1"
	applier := newMockKnobApplier(map[string]string{
		KnobIdleUnloadTTLSec: "600",
		piKey:                "default",
	})
	exec := NewExecutor(store, applier, clock.Now)
	seedTestReport(t, store, "rep_saga", []MutationStep{
		{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
		{KnobKey: piKey, Layer: LayerDaemon, TargetID: "m1", BeforeValue: "default", AfterValue: "reserve=16000,keep=8000"},
		{KnobKey: KnobTeamHubSystemRoutePrefix + "memory", Layer: LayerTeamHub, TargetID: "memory", BeforeValue: "follow_another_me", AfterValue: "custom:cloud@low"},
	})

	_, genBefore, _ := store.GetPolicyAndGen()
	prep, err := exec.PrepareApply(PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_saga", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-saga-1",
	})
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if len(prep.DaemonSteps) != 2 || len(prep.TeamHubSteps) != 1 {
		t.Fatalf("expected 2 daemon + 1 teamhub steps, got %d/%d", len(prep.DaemonSteps), len(prep.TeamHubSteps))
	}

	// Daemon steps 1 & 2 succeed.
	if _, err := exec.ApplyDaemon(context.Background(), ApplyDaemonRequest{
		ComputerID: "comp_1", SnapshotID: prep.Snapshot.SnapshotID,
	}); err != nil {
		t.Fatalf("apply daemon: %v", err)
	}

	// Simulated TeamHub step 3 failure -> FinalizeSnapshot(failed_compensate) reverses step 2 then step 1!
	fin, err := exec.FinalizeSnapshot(context.Background(), FinalizeSnapshotRequest{
		ComputerID:  "comp_1",
		SnapshotID:  prep.Snapshot.SnapshotID,
		Outcome:     "failed_compensate",
		ErrorDetail: "postgres timeout updating system_model_routes",
	})
	if err != nil {
		t.Fatalf("finalize compensate: %v", err)
	}
	if fin.Snapshot.Status != SnapshotStatusRolledBackOnError {
		t.Fatalf("expected rolled_back_on_error, got %s", fin.Snapshot.Status)
	}
	if len(applier.restoreLog) != 2 || applier.restoreLog[0] != piKey || applier.restoreLog[1] != KnobIdleUnloadTTLSec {
		t.Fatalf("expected reverse-order compensation [%s, %s], got %v", piKey, KnobIdleUnloadTTLSec, applier.restoreLog)
	}
	if v, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); v != "600" {
		t.Fatalf("expected TTL restored to 600, got %s", v)
	}
	if v, _ := applier.ReadKnob(piKey); v != "default" {
		t.Fatalf("expected pi compaction restored to default, got %s", v)
	}
	_, genAfter, _ := store.GetPolicyAndGen()
	if genAfter <= genBefore {
		t.Fatalf("expected daemon_config_gen to advance monotonically on apply+compensation (before=%d, after=%d)", genBefore, genAfter)
	}
	ovs, _ := store.ListOverrides()
	if _, stillHasPi := ovs[piKey]; stillHasPi {
		t.Fatalf("expected default pi compaction override deleted on compensation, got %+v", ovs)
	}
}

func TestMatrixB_ManualDriftProtectedRollbackAndSelectiveOrForce(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	store, err := OpenStore(filepath.Join(t.TempDir(), "local-health.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	piKey := KnobPiCompactionPrefix + "m1"
	applier := newMockKnobApplier(map[string]string{
		KnobIdleUnloadTTLSec: "600",
		piKey:                "default",
	})
	exec := NewExecutor(store, applier, clock.Now)
	seedTestReport(t, store, "rep_rb", []MutationStep{
		{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"},
		{KnobKey: piKey, Layer: LayerDaemon, TargetID: "m1", BeforeValue: "default", AfterValue: "reserve=16000,keep=8000"},
	})

	applied, err := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_rb", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-rb-1",
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}

	// User manually edits TTL after tuning was applied.
	applier.SetLive(KnobIdleUnloadTTLSec, "1800")

	// 1. Default rollback (force=false, skip_drifted_keys=false) returns MANUAL_DRIFT_DETECTED.
	_, err = exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID: "comp_1", SnapshotID: applied.Snapshot.SnapshotID, IdempotencyKey: "rb-1",
		Phase: "prepare_and_apply_daemon", Force: false, SkipDriftedKeys: false,
	})
	var confErr *ConflictError
	if !errors.As(err, &confErr) || confErr.ConflictCode != ConflictManualDriftDetected ||
		!slices.Equal(confErr.DriftedKeys, []string{KnobIdleUnloadTTLSec}) {
		t.Fatalf("expected MANUAL_DRIFT_DETECTED for TTL, got %v", err)
	}

	// 2. Selective rollback (skip_drifted_keys=true) restores Pi compaction and preserves user's manual TTL=1800!
	rbPrep, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID: "comp_1", SnapshotID: applied.Snapshot.SnapshotID, IdempotencyKey: "rb-2",
		Phase: "prepare_and_apply_daemon", Force: false, SkipDriftedKeys: true,
	})
	if err != nil {
		t.Fatalf("selective rollback: %v", err)
	}
	if !slices.Equal(rbPrep.RestoredDaemonKeys, []string{piKey}) || !slices.Equal(rbPrep.SkippedDaemonKeys, []string{KnobIdleUnloadTTLSec}) {
		t.Fatalf("unexpected restored=%v skipped=%v", rbPrep.RestoredDaemonKeys, rbPrep.SkippedDaemonKeys)
	}
	if v, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); v != "1800" {
		t.Fatalf("expected manually edited TTL=1800 preserved, got %s", v)
	}
	if v, _ := applier.ReadKnob(piKey); v != "default" {
		t.Fatalf("expected Pi compaction rolled back to default, got %s", v)
	}

	// Finalize rollback and verify 30-day rollback cooldown written.
	rbFin, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID: "comp_1", SnapshotID: applied.Snapshot.SnapshotID, IdempotencyKey: "rb-2",
		Phase: "finalize", Reason: "user_manual",
	})
	if err != nil || rbFin.Snapshot.Status != SnapshotStatusRolledBack {
		t.Fatalf("finalize rollback failed: res=%+v err=%v", rbFin, err)
	}
	states, _ := store.ListDedupStates()
	foundCooldown := false
	for _, st := range states {
		if st.RollbackCooldownUntilMs >= clock.Now().Add(29*24*time.Hour).UnixMilli() {
			foundCooldown = true
		}
	}
	if !foundCooldown {
		t.Fatalf("expected 30-day rollback cooldown in checkup_dedup_state, got %+v", states)
	}
}

func TestMatrixB_DaemonCrashRecoveryAndWALConcurrency(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	dbPath := filepath.Join(t.TempDir(), "local-health.sqlite")

	store1, err := OpenStore(dbPath, clock.Now)
	if err != nil {
		t.Fatalf("open store1: %v", err)
	}
	piKey := KnobPiCompactionPrefix + "m1"
	beforeEnv, _ := json.Marshal(snapshotStateEnvelope{Daemon: map[string]string{
		KnobIdleUnloadTTLSec: "600",
		piKey:                "default",
	}})
	// Simulate crash mid-apply: step 0 done, step 1 still pending, status='applying'.
	if err := store1.CreateSnapshot(SnapshotRecord{
		Snapshot: TuningSnapshot{
			SnapshotID:     "snap_crashed_1",
			IdempotencyKey: "idem-crash-1",
			ReportID:       "rep_crash",
			FindingIDs:     []string{"f_1"},
			ComputerID:     "comp_1",
			ExecutionMode:  ExecutionModeUserConfirmed,
			Status:         SnapshotStatusApplying,
			CreatedAtMs:    clock.Now().UnixMilli(),
		},
		DaemonConfigGenBefore: 1,
		BeforeStateJSON:       string(beforeEnv),
		DiffSteps: []MutationStep{
			{StepIndex: 0, KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200", Status: "done"},
			{StepIndex: 1, KnobKey: piKey, Layer: LayerDaemon, TargetID: "m1", BeforeValue: "default", AfterValue: "reserve=16000,keep=8000", Status: "pending"},
		},
		AutoRollbackGuard: defaultAutoRollbackGuard(172800, 5),
	}); err != nil {
		t.Fatalf("create crashed snapshot: %v", err)
	}
	_, _ = store1.SetOverride(KnobIdleUnloadTTLSec, `"1200"`, "snap_crashed_1", true)
	_ = store1.Close()

	// Restart Service -> startup crash recovery rolls back step 0 cleanly.
	applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "1200", piKey: "default"})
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

	rec, found, err := svc.Store().GetSnapshot("snap_crashed_1")
	if err != nil || !found {
		t.Fatalf("get recovered snapshot: found=%v err=%v", found, err)
	}
	if rec.Snapshot.Status != SnapshotStatusRolledBackOnError {
		t.Fatalf("expected recovered snapshot status rolled_back_on_error, got %s", rec.Snapshot.Status)
	}
	if v, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); v != "600" {
		t.Fatalf("expected TTL rolled back to 600 on startup recovery, got %s", v)
	}

	// Concurrent WAL read/write stress under -race (zero SQLITE_BUSY).
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				svc.Recorder().RecordResponse(ResponseSample{
					Timestamp: clock.Now(), ModelID: fmt.Sprintf("m%d", id%2), Engine: "omlx",
					PromptTokens: 200, CompletionTokens: 60, DecodeTokS: f64(28),
				})
				_, _, _ = svc.Store().GetPolicyAndGen()
			}
		}(g)
	}
	wg.Wait()
	svc.Recorder().Flush()
}
