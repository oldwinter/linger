package localhealth

import (
	"path/filepath"
	"testing"
	"time"
)

func TestMatrixA_AntiFatigueStateMachine(t *testing.T) {
	clock := newFakeClock(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	store, err := OpenStore(filepath.Join(t.TempDir(), "local-health.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	policy := defaultPolicy(clock.Now().UnixMilli())
	fp := ComputeDedupFingerprint("comp_1", RuleR03QueueContention, "m1", KnobForegroundQuietMs, "60000")
	advFinding := Finding{
		FindingID:        "f_1",
		RuleID:           RuleR03QueueContention,
		DedupFingerprint: fp,
		Severity:         FindingSeverityAdvisory,
		ModelID:          "m1",
	}
	cand := Report{
		ReportID: "chk_1",
		Severity: ReportSeverityAdvisory,
		Findings: []Finding{advFinding},
	}

	// 1. First emission notifies and writes 7d cooldown.
	dec1 := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 4000}, map[string]DedupState{}, nil, "cfg_a", false)
	if !dec1.ShouldEmitNewReport || !dec1.ShouldNotify {
		t.Fatalf("expected initial report to emit & notify, got %+v", dec1)
	}
	nowMs := clock.Now().UnixMilli()
	_ = RecordNotifiedFindings(store, nowMs, policy, dec1.FilteredFindings)
	latestUnread := &Report{
		ReportID:     "chk_1",
		Severity:     ReportSeverityAdvisory,
		Status:       ReportStatusReady,
		NotifiedAtMs: &nowMs,
	}

	// 2. Unread report refreshes in place without re-notifying (after clearing per-finding cooldown or within unread window).
	clock.Advance(8 * 24 * time.Hour)
	states, _ := store.ListDedupStates()
	decUnread := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 4200}, states, latestUnread, "cfg_a", false)
	if decUnread.ShouldNotify || decUnread.RefreshExistingID != "chk_1" {
		t.Fatalf("expected unread report in-place refresh without notify, got %+v", decUnread)
	}

	// Mark report viewed, re-notify at day 8, then check 7d periodic throttle at day 10.
	latestViewed := &Report{
		ReportID:     "chk_2",
		Severity:     ReportSeverityAdvisory,
		Status:       ReportStatusViewed,
		NotifiedAtMs: func() *int64 { v := clock.Now().UnixMilli(); return &v }(),
	}
	_ = RecordNotifiedFindings(store, clock.Now().UnixMilli(), policy, []Finding{advFinding})
	clock.Advance(2 * 24 * time.Hour)
	states, _ = store.ListDedupStates()
	decThrottle := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 4200}, states, latestViewed, "cfg_a", false)
	if decThrottle.ShouldEmitNewReport || decThrottle.ShouldNotify {
		t.Fatalf("expected 7d advisory throttle to suppress repeat notification, got %+v", decThrottle)
	}

	// 3. advisory -> critical escalation penetrates advisory cooldown immediately!
	critFinding := advFinding
	critFinding.Severity = FindingSeverityCritical
	candCrit := Report{ReportID: "chk_3", Severity: ReportSeverityCritical, Findings: []Finding{critFinding}}
	decEsc := EvaluateNotificationState(clock.Now().UnixMilli(), policy, candCrit, map[string]float64{fp: 9500}, states, latestViewed, "cfg_a", false)
	if !decEsc.ShouldEmitNewReport || !decEsc.ShouldNotify || !decEsc.EscalatedToCritical {
		t.Fatalf("expected advisory->critical escalation to bypass cooldown, got %+v", decEsc)
	}

	// Critical 24h cooldown blocks repeat critical within 24h.
	_ = RecordNotifiedFindings(store, clock.Now().UnixMilli(), policy, []Finding{critFinding})
	clock.Advance(12 * time.Hour)
	states, _ = store.ListDedupStates()
	decCritCD := EvaluateNotificationState(clock.Now().UnixMilli(), policy, candCrit, map[string]float64{fp: 9500}, states, latestViewed, "cfg_a", false)
	if decCritCD.ShouldNotify || len(decCritCD.FilteredFindings) != 0 {
		t.Fatalf("expected 24h critical cooldown suppression, got %+v", decCritCD)
	}

	// 4. Snooze(7d): suppressed until expiry, resurfaces after expiry.
	clock.Advance(24 * time.Hour)
	snoozeUntil := clock.Now().Add(7 * 24 * time.Hour).UnixMilli()
	_ = store.UpsertDedupState(DedupState{
		DedupFingerprint: fp, RuleID: RuleR03QueueContention, ModelID: "m1",
		LastSeverity: FindingSeverityAdvisory, SnoozedUntilMs: snoozeUntil,
	})
	states, _ = store.ListDedupStates()
	clock.Advance(6 * 24 * time.Hour)
	decSnoozed := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 4200}, states, nil, "cfg_a", false)
	if len(decSnoozed.FilteredFindings) != 0 {
		t.Fatalf("expected finding suppressed during snooze, got %+v", decSnoozed)
	}
	clock.Advance(2 * 24 * time.Hour)
	decAfterSnooze := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 4200}, states, nil, "cfg_a", false)
	if len(decAfterSnooze.FilteredFindings) != 1 {
		t.Fatalf("expected finding to resurface after snooze expiry, got %+v", decAfterSnooze)
	}

	// 5. Dismiss: silent for 30d while config hash unchanged; resurfaces on critical >2x worsening OR config hash change.
	_ = store.UpsertDedupState(DedupState{
		DedupFingerprint: fp, RuleID: RuleR03QueueContention, ModelID: "m1",
		LastSeverity: FindingSeverityAdvisory, DismissedAtMs: clock.Now().UnixMilli(),
		DismissedConfigHash: "cfg_a", DismissedMetricVal: 4000,
	})
	states, _ = store.ListDedupStates()
	clock.Advance(10 * 24 * time.Hour)
	decDisSame := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 6000}, states, nil, "cfg_a", false)
	if len(decDisSame.FilteredFindings) != 0 {
		t.Fatalf("expected dismissed finding muted with same config hash, got %+v", decDisSame)
	}
	// Critical + >2x worsening (9000 > 8000) breaks through dismiss!
	decDisBreak := EvaluateNotificationState(clock.Now().UnixMilli(), policy, candCrit, map[string]float64{fp: 9000}, states, nil, "cfg_a", false)
	if len(decDisBreak.FilteredFindings) != 1 || !decDisBreak.EscalatedToCritical {
		t.Fatalf("expected >2x critical escalation to break through dismiss, got %+v", decDisBreak)
	}
	// Config hash change after 30d allows resurfacing.
	clock.Advance(25 * 24 * time.Hour)
	decDisCfgChanged := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 4500}, states, nil, "cfg_b", false)
	if len(decDisCfgChanged.FilteredFindings) != 1 {
		t.Fatalf("expected dismissed finding to resurface after 30d + config hash change, got %+v", decDisCfgChanged)
	}

	// 6. Post-rollback 30-day anti-nag cooldown strictly suppresses even critical same-fingerprint proposals.
	_ = RecordRollbackCooldown(store, clock.Now().UnixMilli(), []Finding{advFinding})
	states, _ = store.ListDedupStates()
	clock.Advance(29 * 24 * time.Hour)
	decRB29 := EvaluateNotificationState(clock.Now().UnixMilli(), policy, candCrit, map[string]float64{fp: 12000}, states, nil, "cfg_c", false)
	if len(decRB29.FilteredFindings) != 0 {
		t.Fatalf("expected 30d rollback cooldown to suppress re-proposal on day 29, got %+v", decRB29)
	}
	clock.Advance(2 * 24 * time.Hour)
	decRB31 := EvaluateNotificationState(clock.Now().UnixMilli(), policy, cand, map[string]float64{fp: 4500}, states, nil, "cfg_c", false)
	if len(decRB31.FilteredFindings) != 1 {
		t.Fatalf("expected finding eligible again on day 31 after rollback, got %+v", decRB31)
	}
}
