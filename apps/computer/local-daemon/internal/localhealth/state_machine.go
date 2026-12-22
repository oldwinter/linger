package localhealth

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
)

// ComputeDedupFingerprint builds the stable fingerprint:
// sha256(computer_id + "|" + rule_id + "|" + model_id + "|" + target_knob_key + "|" + target_value_bucket).
func ComputeDedupFingerprint(computerID, ruleID, modelID, targetKnobKey, targetValueBucket string) string {
	raw := strings.Join([]string{
		strings.TrimSpace(computerID),
		strings.TrimSpace(ruleID),
		strings.TrimSpace(modelID),
		strings.TrimSpace(targetKnobKey),
		strings.TrimSpace(targetValueBucket),
	}, "|")
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:16])
}

// ComputeConfigHash returns a deterministic hash of the active relevant knobs
// so Dismiss stays muted until configuration changes or severe >2x escalation.
func ComputeConfigHash(activeModelID string, overrides map[string]OverrideRecord, teamhub *TeamHubContext) string {
	var parts []string
	parts = append(parts, "model="+strings.TrimSpace(activeModelID))
	keys := make([]string, 0, len(overrides))
	for k := range overrides {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		parts = append(parts, k+"="+overrides[k].ValueJSON)
	}
	if teamhub != nil {
		routes := append([]TeamHubSystemRoute(nil), teamhub.SystemRoutes...)
		slices.SortFunc(routes, func(a, b TeamHubSystemRoute) int {
			return strings.Compare(a.WorkloadKind, b.WorkloadKind)
		})
		for _, r := range routes {
			tempPart := ""
			if r.RuntimeTemperature != nil {
				tempPart = fmt.Sprintf(":temp=%g", *r.RuntimeTemperature)
			}
			parts = append(parts, fmt.Sprintf("route:%s=%s:%s:%s%s", r.WorkloadKind, r.Mode, r.RuntimeModel, r.RuntimeReasoningEffort, tempPart))
		}
		agents := append([]TeamHubAgentConfig(nil), teamhub.Agents...)
		slices.SortFunc(agents, func(a, b TeamHubAgentConfig) int {
			return strings.Compare(a.AgentID, b.AgentID)
		})
		for _, a := range agents {
			parts = append(parts, fmt.Sprintf("agent:%s=%s:%s:%s", a.AgentID, a.RuntimeType, a.RuntimeModel, a.RuntimeReasoningEffort))
		}
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:16])
}

// NotificationDecision summarizes the anti-fatigue state machine verdict for a checkup.
type NotificationDecision struct {
	FilteredFindings    []Finding
	ShouldEmitNewReport bool
	RefreshExistingID   string
	ShouldNotify        bool
	EscalatedToCritical bool
}

// EvaluateNotificationState filters suppressed findings (rollback 30d cooldown,
// snooze, dismiss with config-hash + >2x critical breakthrough, 24h critical
// cooldown) and determines whether to emit a new report, refresh an unread
// report in place, or suppress notification.
func EvaluateNotificationState(
	nowMs int64,
	policy Policy,
	candidate Report,
	primaryMetrics map[string]float64,
	dedupStates map[string]DedupState,
	latestReport *Report,
	currentConfigHash string,
	force bool,
) NotificationDecision {
	if force {
		return NotificationDecision{
			FilteredFindings:    candidate.Findings,
			ShouldEmitNewReport: true,
			ShouldNotify:        false,
		}
	}

	kept := make([]Finding, 0, len(candidate.Findings))
	escalated := false
	hasCritical := false

	for _, f := range candidate.Findings {
		st, exists := dedupStates[f.DedupFingerprint]
		if exists {
			if suppressed, isEscalation := isFindingSuppressed(nowMs, f, primaryMetrics[f.DedupFingerprint], st, currentConfigHash); suppressed {
				continue
			} else if isEscalation {
				escalated = true
			}
		}
		if f.Severity == FindingSeverityCritical {
			hasCritical = true
		}
		kept = append(kept, f)
	}

	if len(kept) == 0 {
		return NotificationDecision{
			FilteredFindings:    []Finding{},
			ShouldEmitNewReport: false,
			ShouldNotify:        false,
		}
	}

	if latestReport != nil && latestReport.Status == ReportStatusReady && !escalated {
		// Unread report: refresh evidence in place without re-notifying.
		if !(hasCritical && latestReport.Severity != ReportSeverityCritical) {
			return NotificationDecision{
				FilteredFindings:    kept,
				ShouldEmitNewReport: false,
				RefreshExistingID:   latestReport.ReportID,
				ShouldNotify:        false,
			}
		}
		escalated = true
	}

	// Global periodic advisory throttle (default 168h = 7d).
	if !hasCritical && !escalated && latestReport != nil && latestReport.NotifiedAtMs != nil {
		intervalMs := int64(max(policy.PeriodicIntervalHours, 24)) * 3600 * 1000
		if nowMs-*latestReport.NotifiedAtMs < intervalMs {
			return NotificationDecision{
				FilteredFindings:    kept,
				ShouldEmitNewReport: false,
				ShouldNotify:        false,
			}
		}
	}

	return NotificationDecision{
		FilteredFindings:    kept,
		ShouldEmitNewReport: true,
		ShouldNotify:        true,
		EscalatedToCritical: escalated,
	}
}

func isFindingSuppressed(nowMs int64, f Finding, metricVal float64, st DedupState, currentConfigHash string) (suppressed bool, escalated bool) {
	// 1. 30-day post-rollback anti-nag cooldown always wins.
	if st.RollbackCooldownUntilMs > nowMs {
		return true, false
	}
	// 2. Active snooze window (advisory -> critical escalation penetrates snooze).
	if st.SnoozedUntilMs > nowMs {
		if st.LastSeverity == FindingSeverityAdvisory && f.Severity == FindingSeverityCritical {
			return false, true
		}
		return true, false
	}
	// 3. Dismissed state: silent for >=30d (or while config hash unchanged),
	// unless escalated to critical AND metric worsened > 2x.
	if st.DismissedAtMs > 0 {
		dismissWindowMs := int64(dismissCooldownDays) * 24 * 3600 * 1000
		sameConfig := st.DismissedConfigHash != "" && st.DismissedConfigHash == currentConfigHash
		withinDismissWindow := nowMs-st.DismissedAtMs < dismissWindowMs
		if sameConfig || withinDismissWindow {
			worsenedOver2x := f.Severity == FindingSeverityCritical &&
				st.DismissedMetricVal > 0 && metricVal > st.DismissedMetricVal*2.0
			if !worsenedOver2x {
				return true, false
			}
			return false, true
		}
	}
	// 4. Advisory -> Critical escalation penetrates advisory cooldown.
	if st.LastSeverity == FindingSeverityAdvisory && f.Severity == FindingSeverityCritical {
		return false, true
	}
	// 5. Critical 24h per-fingerprint cooldown.
	if f.Severity == FindingSeverityCritical && st.LastSeverity == FindingSeverityCritical && st.CooldownUntilMs > nowMs {
		return true, false
	}
	// 6. Regular advisory cooldown.
	if f.Severity == FindingSeverityAdvisory && st.CooldownUntilMs > nowMs {
		return true, false
	}
	return false, false
}

// RecordNotifiedFindings updates checkup_dedup_state after a report is notified.
func RecordNotifiedFindings(store *Store, nowMs int64, policy Policy, findings []Finding) error {
	if store == nil {
		return nil
	}
	advisoryCooldownMs := int64(max(policy.PeriodicIntervalHours, 24)) * 3600 * 1000
	criticalCooldownMs := int64(criticalCooldownHours) * 3600 * 1000
	for _, f := range findings {
		st, _, err := store.GetDedupState(f.DedupFingerprint)
		if err != nil {
			return err
		}
		st.DedupFingerprint = f.DedupFingerprint
		st.RuleID = f.RuleID
		st.ModelID = f.ModelID
		st.LastSeverity = f.Severity
		st.LastNotifiedAtMs = nowMs
		if f.Severity == FindingSeverityCritical {
			st.CooldownUntilMs = nowMs + criticalCooldownMs
		} else {
			st.CooldownUntilMs = nowMs + advisoryCooldownMs
		}
		if err := store.UpsertDedupState(st); err != nil {
			return err
		}
	}
	return nil
}

// RecordRollbackCooldown writes a 30-day anti-nag cooldown for every rolled-back fingerprint.
func RecordRollbackCooldown(store *Store, nowMs int64, findings []Finding) error {
	if store == nil {
		return nil
	}
	until := nowMs + int64(rollbackCooldownDays)*24*3600*1000
	for _, f := range findings {
		st, _, err := store.GetDedupState(f.DedupFingerprint)
		if err != nil {
			return err
		}
		st.DedupFingerprint = f.DedupFingerprint
		st.RuleID = f.RuleID
		st.ModelID = f.ModelID
		if st.LastSeverity == "" {
			st.LastSeverity = f.Severity
		}
		st.RollbackCooldownUntilMs = until
		if err := store.UpsertDedupState(st); err != nil {
			return err
		}
	}
	return nil
}
