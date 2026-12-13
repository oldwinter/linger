package localhealth

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestMatrixD_MidHourCrossDaySplitAndWarmupSkip(t *testing.T) {
	// Applied at 14:30 UTC (mid-day, mid-hour).
	appliedAt := time.Date(2026, 12, 10, 14, 30, 0, 0, time.UTC)
	clock := newFakeClock(appliedAt)
	store, err := OpenStore(filepath.Join(t.TempDir(), "local-health.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	rec := NewRecorder(store, clock.Now, nil)
	defer rec.Close()

	// Pre-apply turns across previous 2 UTC days INCLUDING same-hour 14:15 UTC (slow queue = 5200ms).
	for i := 1; i <= 20; i++ {
		q := uint64(5200)
		rec.RecordResponse(ResponseSample{
			Timestamp: appliedAt.Add(-time.Duration(i*2) * time.Hour),
			ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100,
			DecodeTokS: f64(25), QueueWaitMs: &q,
		})
	}
	qPreSameHr := uint64(5400)
	rec.RecordResponse(ResponseSample{
		Timestamp: appliedAt.Add(-15 * time.Minute), // 14:15 UTC
		ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100,
		DecodeTokS: f64(25), QueueWaitMs: &qPreSameHr,
	})
	rec.Flush()

	applier := newMockKnobApplier(map[string]string{KnobForegroundQuietMs: "20000"})
	exec := NewExecutor(store, applier, clock.Now)
	seedTestReport(t, store, "rep_split", []MutationStep{{
		KnobKey: KnobForegroundQuietMs, Layer: LayerDaemon, BeforeValue: "20000", AfterValue: "60000",
	}})
	applied, err := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
		ComputerID: "comp_1", ReportID: "rep_split", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-split",
	})
	if err != nil || applied.Verification == nil {
		t.Fatalf("apply failed: %v", err)
	}
	// Baseline frozen at 14:30 UTC MUST include 14:15 UTC turn (21 turns total, queued_ms_p95 ~5200..5400).
	if applied.Verification.BaselineMetrics.ValidTurns != 21 {
		t.Fatalf("expected 21 baseline turns including 14:15 UTC, got %d", applied.Verification.BaselineMetrics.ValidTurns)
	}

	// Inject noisy 5-minute warmup turn at 14:32 UTC (queued=99999ms) -> MUST be skipped!
	qWarmup := uint64(99999)
	rec.RecordResponse(ResponseSample{
		Timestamp: appliedAt.Add(2 * time.Minute), // 14:32 UTC (inside 5m warmup)
		ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100,
		DecodeTokS: f64(2), QueueWaitMs: &qWarmup,
	})
	// Inject post-tuning improved turns at 14:45 UTC + across next 48h (queued=800ms).
	qPost := uint64(800)
	rec.RecordResponse(ResponseSample{
		Timestamp: appliedAt.Add(15 * time.Minute), // 14:45 UTC (after 5m warmup)
		ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100,
		DecodeTokS: f64(26), QueueWaitMs: &qPost,
	})
	for i := 1; i <= 15; i++ {
		rec.RecordResponse(ResponseSample{
			Timestamp: appliedAt.Add(time.Duration(i*3) * time.Hour),
			ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100,
			DecodeTokS: f64(26), QueueWaitMs: &qPost,
		})
	}
	rec.Flush()

	clock.Advance(48*time.Hour + time.Minute)
	vRec, _, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
	evalVer, err := EvaluateVerification(context.Background(), store, exec, applier, vRec, clock.Now(), false)
	if err != nil {
		t.Fatalf("evaluate verification: %v", err)
	}
	if evalVer.Verification.PostValidTurns != 16 {
		t.Fatalf("expected 16 post turns (excluding 14:15 pre & 14:32 warmup), got %d", evalVer.Verification.PostValidTurns)
	}
	if evalVer.Verification.PostMetrics.QueuedMsP95 == nil || *evalVer.Verification.PostMetrics.QueuedMsP95 > 1000 {
		t.Fatalf("warmup 99999ms leaked into post_metrics! got %v", evalVer.Verification.PostMetrics.QueuedMsP95)
	}
	if evalVer.Verification.Verdict != VerdictImproved || evalVer.Verification.RollbackRecommended {
		t.Fatalf("expected improved verdict with rollback_recommended=false, got %+v", evalVer.Verification)
	}
}

func TestMatrixD_NeutralFastRegressionAutoSafeLowSampleAndDrift(t *testing.T) {
	t.Run("neutral verdict when metrics within 5 pct", func(t *testing.T) {
		baseTime := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
		clock := newFakeClock(baseTime)
		store, _ := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
		defer func() { _ = store.Close() }()
		rec := NewRecorder(store, clock.Now, nil)
		defer rec.Close()

		for i := 1; i <= 20; i++ {
			rec.RecordResponse(ResponseSample{
				Timestamp: baseTime.Add(-time.Duration(i*2) * time.Hour),
				ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(30),
			})
		}
		rec.Flush()
		applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
		exec := NewExecutor(store, applier, clock.Now)
		seedTestReport(t, store, "rep_n", []MutationStep{{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"}})
		applied, _ := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_n", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-n",
		})
		for i := 1; i <= 18; i++ {
			rec.RecordResponse(ResponseSample{
				Timestamp: baseTime.Add(time.Duration(i*2) * time.Hour),
				ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(30.5),
			})
		}
		rec.Flush()
		clock.Advance(49 * time.Hour)
		vRec, _, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
		res, _ := EvaluateVerification(context.Background(), store, exec, applier, vRec, clock.Now(), false)
		if res.Verification.Verdict != VerdictNeutral || res.Verification.RollbackRecommended {
			t.Fatalf("expected neutral verdict, got %+v", res.Verification)
		}
	})

	t.Run("fast regression guard recommend_only vs auto_safe", func(t *testing.T) {
		for _, autoSafe := range []bool{false, true} {
			baseTime := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
			clock := newFakeClock(baseTime)
			store, _ := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
			defer func() { _ = store.Close() }()
			if autoSafe {
				m := PolicyModeAutoSafe
				en := true
				_, _ = store.UpdatePolicy(PolicyPatch{Mode: &m, AutoRollbackEnabled: &en})
			}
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
			seedTestReport(t, store, "rep_reg", []MutationStep{{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"}})
			applied, _ := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
				ComputerID: "comp_1", ReportID: "rep_reg", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-reg",
			})

			// Only 3h post-apply, 6 turns, decode drops 40% (40 -> 24 tok/s) + 2 OOMs!
			for i := 1; i <= 6; i++ {
				rec.RecordResponse(ResponseSample{
					Timestamp: baseTime.Add(time.Duration(i*25) * time.Minute),
					ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(24),
				})
			}
			rec.RecordIncident(IncidentSample{Timestamp: baseTime.Add(1 * time.Hour), Kind: IncidentOOMStepdown, ModelID: "m1"})
			rec.RecordIncident(IncidentSample{Timestamp: baseTime.Add(2 * time.Hour), Kind: IncidentOOMStepdown, ModelID: "m1"})
			rec.Flush()

			clock.Advance(3 * time.Hour)
			vRec, _, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
			res, err := EvaluateVerification(context.Background(), store, exec, applier, vRec, clock.Now(), false)
			if err != nil {
				t.Fatalf("evaluate: %v", err)
			}
			if !autoSafe {
				if res.Verification.Verdict != VerdictRegressed {
					t.Fatalf("autoSafe=false: expected early regressed verdict at 3h, got %s", res.Verification.Verdict)
				}
				if !res.Verification.RollbackRecommended || res.Verification.AutoRollbackTriggered {
					t.Fatalf("recommend_only must recommend rollback without auto-triggering: %+v", res.Verification)
				}
				if v, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); v != "1200" {
					t.Fatalf("recommend_only must not mutate live knob, got %s", v)
				}
			} else {
				if res.Verification.Verdict != VerdictRolledBack {
					t.Fatalf("autoSafe=true: expected verdict rolled_back after successful auto-rollback, got %s", res.Verification.Verdict)
				}
				persistedVer, okVer, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
				if !okVer || persistedVer.Verification.Verdict != VerdictRolledBack {
					t.Fatalf("autoSafe=true: expected persisted SQLite verdict rolled_back, got %+v", persistedVer.Verification)
				}
				if !res.Verification.AutoRollbackTriggered || res.Verification.RollbackRecommended {
					t.Fatalf("auto_safe must mark auto_rollback_triggered=true and rollback_recommended=false: %+v", res.Verification)
				}
				if v, _ := applier.ReadKnob(KnobIdleUnloadTTLSec); v != "600" {
					t.Fatalf("auto_safe must restore TTL to 600, got %s", v)
				}
				states, _ := store.ListDedupStates()
				if len(states) == 0 {
					t.Fatal("expected 30d rollback cooldown persisted after auto rollback")
				}
			}
		}
	})

	t.Run("low sample extends past 48h and closes at 7d", func(t *testing.T) {
		baseTime := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
		clock := newFakeClock(baseTime)
		store, _ := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
		defer func() { _ = store.Close() }()
		rec := NewRecorder(store, clock.Now, nil)
		defer rec.Close()
		applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
		exec := NewExecutor(store, applier, clock.Now)
		seedTestReport(t, store, "rep_low", []MutationStep{{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"}})
		applied, _ := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_low", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-low",
		})
		for i := 1; i <= 4; i++ {
			rec.RecordResponse(ResponseSample{
				Timestamp: baseTime.Add(time.Duration(i*6) * time.Hour),
				ModelID:   "m1", Engine: "omlx", PromptTokens: 400, CompletionTokens: 100, DecodeTokS: f64(30),
			})
		}
		rec.Flush()
		clock.Advance(49 * time.Hour)
		vRec, _, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
		res48, _ := EvaluateVerification(context.Background(), store, exec, applier, vRec, clock.Now(), false)
		if res48.Verification.Verdict != VerdictCollecting {
			t.Fatalf("expected collecting at 48h with 4 turns, got %s", res48.Verification.Verdict)
		}
		clock.Advance(6 * 24 * time.Hour)
		res7d, _ := EvaluateVerification(context.Background(), store, exec, applier, res48, clock.Now(), false)
		if res7d.Verification.Verdict != VerdictInconclusiveLowSample {
			t.Fatalf("expected inconclusive_low_sample after 7d with 4 turns, got %s", res7d.Verification.Verdict)
		}
	})

	t.Run("manual config drift closes verification at 20h", func(t *testing.T) {
		baseTime := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
		clock := newFakeClock(baseTime)
		store, _ := OpenStore(filepath.Join(t.TempDir(), "lh.sqlite"), clock.Now)
		defer func() { _ = store.Close() }()
		applier := newMockKnobApplier(map[string]string{KnobIdleUnloadTTLSec: "600"})
		exec := NewExecutor(store, applier, clock.Now)
		seedTestReport(t, store, "rep_dr", []MutationStep{{KnobKey: KnobIdleUnloadTTLSec, Layer: LayerDaemon, BeforeValue: "600", AfterValue: "1200"}})
		applied, _ := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
			ComputerID: "comp_1", ReportID: "rep_dr", FindingIDs: []string{"f_1"}, IdempotencyKey: "idem-dr",
		})
		clock.Advance(20 * time.Hour)
		applier.SetLive(KnobIdleUnloadTTLSec, "300") // Manual user edit mid-verification!
		vRec, _, _ := store.GetVerificationBySnapshot(applied.Snapshot.SnapshotID)
		res, _ := EvaluateVerification(context.Background(), store, exec, applier, vRec, clock.Now(), false)
		if res.Verification.Verdict != VerdictInconclusiveConfigDrifted {
			t.Fatalf("expected inconclusive_config_drifted, got %s", res.Verification.Verdict)
		}
	})
}
