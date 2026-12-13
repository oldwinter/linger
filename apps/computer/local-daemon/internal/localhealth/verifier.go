package localhealth

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	defaultMinPostTurns         = 15
	maxVerificationExtensionDay = 7
	fastGuardMinElapsed         = 2 * time.Hour
)

// CreateVerificationBaseline freezes pre-tuning baseline metrics over
// [applied_at - 48h, applied_at) (expanding up to 7d if sparse) and creates a
// collecting tuning_verifications record with a 5-minute post-apply warmup skip.
func CreateVerificationBaseline(store *Store, snap SnapshotRecord, policy Policy, now time.Time) (VerificationRecord, error) {
	appliedMs := now.UnixMilli()
	if snap.Snapshot.AppliedAtMs != nil && *snap.Snapshot.AppliedAtMs > 0 {
		appliedMs = *snap.Snapshot.AppliedAtMs
	}
	verHours := policy.VerificationHours
	if verHours < 6 {
		verHours = defaultVerificationHrs
	}
	baseWindowMs := int64(verHours) * 3600 * 1000
	baseStartMs := appliedMs - baseWindowMs

	modelID := primaryModelFromSteps(snap.DiffSteps)
	baseAgg, err := store.ComputeWindowAggregate(baseStartMs, appliedMs, modelID)
	if err != nil {
		return VerificationRecord{}, err
	}
	if baseAgg.Metrics.ValidTurns < defaultMinPostTurns {
		extendedStartMs := appliedMs - int64(maxVerificationExtensionDay)*24*3600*1000
		if extAgg, extErr := store.ComputeWindowAggregate(extendedStartMs, appliedMs, modelID); extErr == nil && extAgg.Metrics.ValidTurns > baseAgg.Metrics.ValidTurns {
			baseStartMs = extendedStartMs
			baseAgg = extAgg
		}
	}

	evalStartMs := appliedMs + int64(verificationWarmupMinutes)*60*1000
	evalTargetEndMs := appliedMs + baseWindowMs

	rec := VerificationRecord{
		Verification: Verification{
			VerificationID:        "ver_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16],
			SnapshotID:            snap.Snapshot.SnapshotID,
			ReportID:              snap.Snapshot.ReportID,
			ComputerID:            snap.Snapshot.ComputerID,
			BaselineStartMs:       baseStartMs,
			BaselineEndMs:         appliedMs,
			EvalStartMs:           evalStartMs,
			EvalTargetEndMs:       evalTargetEndMs,
			MinPostTurns:          defaultMinPostTurns,
			PostValidTurns:        0,
			BaselineMetrics:       baseAgg.Metrics,
			PostMetrics:           WindowMetrics{},
			Deltas:                []MetricDelta{},
			Verdict:               VerdictCollecting,
			RollbackRecommended:   false,
			AutoRollbackTriggered: false,
			UpdatedAtMs:           now.UnixMilli(),
		},
		VerdictSummary: "collecting",
	}
	if err := store.UpsertVerification(rec); err != nil {
		return VerificationRecord{}, err
	}
	return rec, nil
}

// EvaluateVerification advances one collecting verification record at now,
// handling config drift, Fast Regression Guard (including auto_safe hook),
// 48h/N-turn settlement, 7-day sparse extension, and deterministic KPI deltas.
func EvaluateVerification(
	ctx context.Context,
	store *Store,
	exec *Executor,
	applier KnobApplier,
	ver VerificationRecord,
	now time.Time,
	externalConfigDrifted bool,
) (VerificationRecord, error) {
	if ver.Verification.Verdict != VerdictCollecting {
		return ver, nil
	}
	snapRec, found, err := store.GetSnapshot(ver.Verification.SnapshotID)
	if err != nil {
		return ver, err
	}
	if !found || snapRec.Snapshot.Status == SnapshotStatusRolledBack {
		nowMs := now.UnixMilli()
		ver.Verification.Verdict = VerdictRolledBack
		ver.Verification.EvaluatedAtMs = &nowMs
		ver.Verification.UpdatedAtMs = nowMs
		_ = store.UpsertVerification(ver)
		return ver, nil
	}

	nowMs := now.UnixMilli()
	policy, currentGen, err := store.GetPolicyAndGen()
	if err != nil {
		return ver, err
	}

	// 1. Detect manual configuration drift during the verification window.
	if externalConfigDrifted || hasVerificationConfigDrifted(store, applier, snapRec, currentGen) {
		ver.Verification.Verdict = VerdictInconclusiveConfigDrifted
		ver.Verification.RollbackRecommended = false
		ver.Verification.EvaluatedAtMs = &nowMs
		ver.Verification.UpdatedAtMs = nowMs
		ver.VerdictSummary = "configuration changed manually during verification window"
		if err := store.UpsertVerification(ver); err != nil {
			return ver, err
		}
		return ver, nil
	}

	modelID := primaryModelFromSteps(snapRec.DiffSteps)
	var postAgg WindowAggregate
	if nowMs > ver.Verification.EvalStartMs {
		postAgg, err = store.ComputeWindowAggregate(ver.Verification.EvalStartMs, nowMs, modelID)
		if err != nil {
			return ver, err
		}
	}
	deltas := computeMetricDeltas(ver.Verification.BaselineMetrics, postAgg.Metrics)
	ver.Verification.PostMetrics = postAgg.Metrics
	ver.Verification.PostValidTurns = int(postAgg.Metrics.ValidTurns)
	ver.Verification.Deltas = deltas
	ver.Verification.UpdatedAtMs = nowMs

	// 2. Fast Regression Guard:
	// - Hard-failure guard (OOM stepdowns or sustained error/cancel spikes) trips
	//   even when ValidTurns == 0 (e.g. 100% inference failure after bad tuning).
	// - Speed/TTFT regression guard requires >= minGuardTurns valid turns, or
	//   >= 2h elapsed with at least 3 valid turns so a single cold-start turn cannot misfire.
	guard := snapRec.AutoRollbackGuard
	minGuardTurns := max(guard.MinTurns, 1)
	if minGuardTurns > 5 {
		minGuardTurns = 5
	}
	elapsed := time.Duration(max(nowMs-ver.Verification.EvalStartMs, 0)) * time.Millisecond
	totalAttempts := max(postAgg.RequestCount, postAgg.Metrics.ValidTurns+postAgg.ErrorCount)
	minFastValidTurns := int64(3)
	if int64(minGuardTurns) < minFastValidTurns {
		minFastValidTurns = int64(minGuardTurns)
	}

	oomBreached := guard.MaxNewOOMStepdowns > 0 && postAgg.Metrics.OOMStepdownCount >= int64(guard.MaxNewOOMStepdowns)
	errorBreached := totalAttempts >= int64(minGuardTurns) && postAgg.ErrorCount >= int64(minGuardTurns) &&
		guard.MaxErrorRateDeltaPct > 0 && (postAgg.Metrics.ErrorRatePct-ver.Verification.BaselineMetrics.ErrorRatePct) >= guard.MaxErrorRateDeltaPct
	cancelBreached := totalAttempts >= int64(minGuardTurns) && postAgg.UserCancelCount >= int64(minGuardTurns) &&
		guard.MaxUserCancelRateDeltaPct > 0 && (postAgg.Metrics.UserCancelRatePct-ver.Verification.BaselineMetrics.UserCancelRatePct) >= guard.MaxUserCancelRateDeltaPct
	fastValidEligible := postAgg.Metrics.ValidTurns >= int64(minGuardTurns) ||
		(elapsed >= fastGuardMinElapsed && postAgg.Metrics.ValidTurns >= minFastValidTurns)

	if oomBreached || errorBreached || cancelBreached || (fastValidEligible && isGuardBreached(ver.Verification.BaselineMetrics, postAgg.Metrics, guard)) {
		return settleRegressed(ctx, store, exec, snapRec, ver, policy, nowMs, "fast_regression_guard_triggered")
	}

	// 3. Before target end (48h): remain collecting.
	if nowMs < ver.Verification.EvalTargetEndMs {
		if err := store.UpsertVerification(ver); err != nil {
			return ver, err
		}
		return ver, nil
	}

	// 4. Target window reached: require min_post_turns (15), extending up to 7d.
	// Before closing as inconclusive_low_sample, check whether hard failures or
	// sufficient guard samples already prove regression.
	minPost := max(ver.Verification.MinPostTurns, 1)
	maxEndMs := ver.Verification.BaselineEndMs + int64(maxVerificationExtensionDay)*24*3600*1000
	if postAgg.Metrics.ValidTurns < int64(minPost) {
		if oomBreached || errorBreached || cancelBreached ||
			(postAgg.Metrics.ValidTurns >= minFastValidTurns && isGuardBreached(ver.Verification.BaselineMetrics, postAgg.Metrics, guard)) {
			return settleRegressed(ctx, store, exec, snapRec, ver, policy, nowMs, "post_tuning_guard_breached")
		}
		if nowMs < maxEndMs {
			if err := store.UpsertVerification(ver); err != nil {
				return ver, err
			}
			return ver, nil
		}
		ver.Verification.Verdict = VerdictInconclusiveLowSample
		ver.Verification.RollbackRecommended = false
		ver.Verification.EvaluatedAtMs = &nowMs
		ver.VerdictSummary = "insufficient post-tuning turns within 7-day verification window"
		if err := store.UpsertVerification(ver); err != nil {
			return ver, err
		}
		return ver, nil
	}

	// 5. Full deterministic weighted verdict.
	if isGuardBreached(ver.Verification.BaselineMetrics, postAgg.Metrics, guard) {
		return settleRegressed(ctx, store, exec, snapRec, ver, policy, nowMs, "post_tuning_guard_breached")
	}

	ruleIDs := lookupSnapshotRuleIDs(store, snapRec)
	verdict, summary := scoreVerificationVerdict(ruleIDs, ver.Verification.BaselineMetrics, postAgg.Metrics, deltas)
	if verdict == VerdictRegressed {
		return settleRegressed(ctx, store, exec, snapRec, ver, policy, nowMs, summary)
	}
	ver.Verification.Verdict = verdict
	ver.Verification.RollbackRecommended = false
	ver.Verification.EvaluatedAtMs = &nowMs
	ver.VerdictSummary = summary
	if err := store.UpsertVerification(ver); err != nil {
		return ver, err
	}
	return ver, nil
}

func settleRegressed(
	ctx context.Context,
	store *Store,
	exec *Executor,
	snapRec SnapshotRecord,
	ver VerificationRecord,
	policy Policy,
	nowMs int64,
	summary string,
) (VerificationRecord, error) {
	ver.Verification.Verdict = VerdictRegressed
	ver.Verification.RollbackRecommended = true
	ver.Verification.EvaluatedAtMs = &nowMs
	ver.VerdictSummary = summary

	// Auto-rollback hook: strictly disabled under production default mode=recommend_only;
	// executes only when policy.Mode == auto_safe && policy.AutoRollbackEnabled && local-only snapshot.
	if policy.Mode == PolicyModeAutoSafe && policy.AutoRollbackEnabled && exec != nil && isDaemonOnlySnapshot(snapRec) {
		if _, rbErr := exec.RollbackDaemon(ctx, RollbackDaemonRequest{
			ComputerID:     snapRec.Snapshot.ComputerID,
			SnapshotID:     snapRec.Snapshot.SnapshotID,
			IdempotencyKey: "auto_rb_" + snapRec.Snapshot.SnapshotID,
			Phase:          "prepare_and_apply_daemon",
			Force:          true,
			Reason:         "auto_rollback_guard",
		}); rbErr == nil {
			if _, finErr := exec.RollbackDaemon(ctx, RollbackDaemonRequest{
				ComputerID:     snapRec.Snapshot.ComputerID,
				SnapshotID:     snapRec.Snapshot.SnapshotID,
				IdempotencyKey: "auto_rb_" + snapRec.Snapshot.SnapshotID,
				Phase:          "finalize",
				Force:          true,
				Reason:         "auto_rollback_guard",
			}); finErr == nil {
				ver.Verification.Verdict = VerdictRolledBack
				ver.Verification.AutoRollbackTriggered = true
				ver.Verification.RollbackRecommended = false
			}
		}
	}

	if err := store.UpsertVerification(ver); err != nil {
		return ver, err
	}
	return ver, nil
}

func isDaemonOnlySnapshot(snap SnapshotRecord) bool {
	for _, st := range snap.DiffSteps {
		if st.Layer != LayerDaemon {
			return false
		}
	}
	return len(snap.DiffSteps) > 0
}

func hasVerificationConfigDrifted(store *Store, applier KnobApplier, snap SnapshotRecord, currentGen int64) bool {
	if snap.DaemonConfigGenAfter != nil && currentGen > *snap.DaemonConfigGenAfter {
		return true
	}
	var afterEnv snapshotStateEnvelope
	if snap.AfterStateJSON != "" {
		_ = json.Unmarshal([]byte(snap.AfterStateJSON), &afterEnv)
	}
	overrides, _ := store.ListOverrides()
	for _, st := range snap.DiffSteps {
		if st.Layer != LayerDaemon {
			continue
		}
		expected := afterEnv.Daemon[st.KnobKey]
		if expected == "" {
			expected = st.AfterValue
		}
		if applier != nil {
			if liveVal, ok := applier.ReadKnob(st.KnobKey); ok && !equivalentKnobValue(liveVal, expected) {
				return true
			}
		} else if ov, ok := overrides[st.KnobKey]; ok {
			var s string
			if json.Unmarshal([]byte(ov.ValueJSON), &s) == nil && !equivalentKnobValue(s, expected) {
				return true
			}
		}
	}
	return false
}

func isGuardBreached(base, post WindowMetrics, guard AutoRollbackGuard) bool {
	if guard.MaxNewOOMStepdowns > 0 && post.OOMStepdownCount >= int64(guard.MaxNewOOMStepdowns) {
		return true
	}
	if guard.MaxErrorRateDeltaPct > 0 && (post.ErrorRatePct-base.ErrorRatePct) >= guard.MaxErrorRateDeltaPct {
		return true
	}
	if guard.MaxUserCancelRateDeltaPct > 0 && (post.UserCancelRatePct-base.UserCancelRatePct) >= guard.MaxUserCancelRateDeltaPct {
		return true
	}
	if guard.MaxDecodeTokSDropPct > 0 && base.DecodeTokSP50 != nil && post.DecodeTokSP50 != nil && *base.DecodeTokSP50 > 0 {
		dropPct := ((*base.DecodeTokSP50 - *post.DecodeTokSP50) / *base.DecodeTokSP50) * 100.0
		if dropPct >= guard.MaxDecodeTokSDropPct {
			return true
		}
	}
	if guard.MaxTTFTMsIncreasePct > 0 && base.TTFTMsP95 != nil && post.TTFTMsP95 != nil && *base.TTFTMsP95 > 0 {
		incPct := ((*post.TTFTMsP95 - *base.TTFTMsP95) / *base.TTFTMsP95) * 100.0
		if incPct >= guard.MaxTTFTMsIncreasePct {
			return true
		}
	}
	return false
}

func computeMetricDeltas(base, post WindowMetrics) []MetricDelta {
	deltas := []MetricDelta{}
	addFloatPtr := func(key, unit string, higherIsBetter bool, b, p *float64) {
		if b == nil || p == nil {
			return
		}
		deltas = append(deltas, buildDelta(key, unit, *b, *p, higherIsBetter))
	}
	addFloatPtr("decode_tok_s_p50", "tok/s", true, base.DecodeTokSP50, post.DecodeTokSP50)
	addFloatPtr("ttft_ms_p95", "ms", false, base.TTFTMsP95, post.TTFTMsP95)
	addFloatPtr("queued_ms_p95", "ms", false, base.QueuedMsP95, post.QueuedMsP95)
	addFloatPtr("cache_hit_rate_pct", "%", true, base.CacheHitRatePct, post.CacheHitRatePct)
	addFloatPtr("reasoning_token_ratio_pct", "%", false, base.ReasoningTokenRatioPct, post.ReasoningTokenRatioPct)

	if base.ErrorRatePct > 0 || post.ErrorRatePct > 0 {
		deltas = append(deltas, buildDelta("error_rate_pct", "%", base.ErrorRatePct, post.ErrorRatePct, false))
	}
	if base.UserCancelRatePct > 0 || post.UserCancelRatePct > 0 {
		deltas = append(deltas, buildDelta("user_cancel_rate_pct", "%", base.UserCancelRatePct, post.UserCancelRatePct, false))
	}
	if base.ColdLoadRatePct > 0 || post.ColdLoadRatePct > 0 {
		deltas = append(deltas, buildDelta("cold_load_rate_pct", "%", base.ColdLoadRatePct, post.ColdLoadRatePct, false))
	}
	if base.StandbyRejectCount > 0 || post.StandbyRejectCount > 0 {
		deltas = append(deltas, buildDelta("standby_reject_count", "count", float64(base.StandbyRejectCount), float64(post.StandbyRejectCount), false))
	}
	if base.OOMStepdownCount > 0 || post.OOMStepdownCount > 0 {
		deltas = append(deltas, buildDelta("oom_stepdown_count", "count", float64(base.OOMStepdownCount), float64(post.OOMStepdownCount), false))
	}
	return deltas
}

func buildDelta(key, unit string, before, after float64, higherIsBetter bool) MetricDelta {
	var pct float64
	if before != 0 {
		pct = round1(((after - before) / math.Abs(before)) * 100.0)
	} else if after != 0 {
		pct = 100.0
	}
	dir := DeltaNeutral
	if higherIsBetter {
		if pct >= 10.0 || (unit == "%" && after-before >= 10.0) {
			dir = DeltaImproved
		} else if pct <= -15.0 || (unit == "%" && after-before <= -15.0) {
			dir = DeltaRegressed
		}
	} else {
		if pct <= -15.0 || (before > 0 && after == 0) {
			dir = DeltaImproved
		} else if pct >= 15.0 || (before == 0 && after > 0) {
			dir = DeltaRegressed
		}
	}
	return MetricDelta{
		MetricKey:   key,
		BeforeValue: round1(before),
		AfterValue:  round1(after),
		DeltaPct:    pct,
		Unit:        unit,
		Direction:   dir,
	}
}

func scoreVerificationVerdict(ruleIDs []string, base, post WindowMetrics, deltas []MetricDelta) (string, string) {
	hasCoreRegression := false
	hasAnyImprovement := false
	for _, d := range deltas {
		if d.Direction == DeltaRegressed {
			hasCoreRegression = true
		}
		if d.Direction == DeltaImproved {
			hasAnyImprovement = true
		}
	}
	if hasCoreRegression {
		return VerdictRegressed, "one or more core metrics regressed after tuning"
	}

	for _, ruleID := range ruleIDs {
		switch ruleID {
		case RuleR01OOMStepdown, RuleR10OMLXStallOrErrorSpike:
			if (base.OOMStepdownCount > 0 && post.OOMStepdownCount == 0) ||
				(base.OMLXStallCount > 0 && post.OMLXStallCount == 0) ||
				(base.ErrorRatePct > 0 && post.ErrorRatePct <= base.ErrorRatePct*0.5) {
				return VerdictImproved, fmt.Sprintf("%s target stability improved", ruleID)
			}
		case RuleR03QueueContention:
			if base.QueuedMsP95 != nil && post.QueuedMsP95 != nil && *base.QueuedMsP95 > 0 &&
				((*base.QueuedMsP95-*post.QueuedMsP95) / *base.QueuedMsP95) >= 0.25 {
				return VerdictImproved, "foreground queue wait p95 reduced by >=25%"
			}
		case RuleR04KVCacheThrash:
			if base.CacheHitRatePct != nil && post.CacheHitRatePct != nil &&
				(*post.CacheHitRatePct-*base.CacheHitRatePct) >= 15.0 {
				return VerdictImproved, "KV cache hit rate increased by >=15pp"
			}
		case RuleR05DecodeTooSlowForTier, RuleR06ReasoningBloat:
			decodeUp := base.DecodeTokSP50 != nil && post.DecodeTokSP50 != nil && *base.DecodeTokSP50 > 0 &&
				((*post.DecodeTokSP50-*base.DecodeTokSP50) / *base.DecodeTokSP50) >= 0.15
			ttftDown := base.TTFTMsP50 != nil && post.TTFTMsP50 != nil && *base.TTFTMsP50 > 0 &&
				((*base.TTFTMsP50-*post.TTFTMsP50) / *base.TTFTMsP50) >= 0.15
			cancelDown := base.UserCancelRatePct > 0 && (base.UserCancelRatePct-post.UserCancelRatePct) >= 5.0
			if decodeUp || ttftDown || cancelDown {
				return VerdictImproved, "inference responsiveness improved"
			}
		case RuleR07TTLTooShortColdChurn:
			if base.ColdLoadRatePct > 0 && ((base.ColdLoadRatePct-post.ColdLoadRatePct)/base.ColdLoadRatePct) >= 0.30 {
				return VerdictImproved, "cold load churn reduced by >=30%"
			}
		case RuleR09StandbyBgStarvation:
			if base.StandbyRejectCount > 0 && float64(post.StandbyRejectCount) <= float64(base.StandbyRejectCount)*0.20 {
				return VerdictImproved, "background standby rejections reduced by >=80%"
			}
		}
	}

	if hasAnyImprovement {
		return VerdictImproved, "measured inference metrics improved"
	}
	return VerdictNeutral, "no statistically meaningful change detected"
}

func primaryModelFromSteps(steps []MutationStep) string {
	for _, st := range steps {
		if strings.HasPrefix(st.KnobKey, KnobMaxConcurrencyPrefix) ||
			strings.HasPrefix(st.KnobKey, KnobPiCompactionPrefix) ||
			strings.HasPrefix(st.KnobKey, KnobOMLXA8PrefillPrefix) {
			if st.TargetID != "" {
				return st.TargetID
			}
		}
	}
	return ""
}

func lookupSnapshotRuleIDs(store *Store, snap SnapshotRecord) []string {
	rep, found, err := store.GetReport(snap.Snapshot.ReportID)
	if err != nil || !found {
		return nil
	}
	fidSet := make(map[string]bool, len(snap.Snapshot.FindingIDs))
	for _, id := range snap.Snapshot.FindingIDs {
		fidSet[id] = true
	}
	var rules []string
	for _, f := range append(append([]Finding(nil), rep.Report.Findings...), rep.Report.SecondaryFindings...) {
		if fidSet[f.FindingID] {
			rules = append(rules, f.RuleID)
		}
	}
	return rules
}
