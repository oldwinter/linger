// Package localhealth orchestrates Local Model Health Checkup reads,
// two-phase apply Sagas, drift detection, and rollback across TeamHub and Daemons.
package localhealth

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	defaultMinSampleTurns = 20
	defaultMinActiveHours = 24.0
	defaultWindowDays     = 7
)

func convertJSON[T any](raw any) (T, error) {
	var out T
	encoded, err := json.Marshal(raw)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(encoded, &out); err != nil {
		return out, err
	}
	return out, nil
}

func defaultHealthPolicy(nowMs int64) httpapi.LocalHealthPolicy {
	return httpapi.LocalHealthPolicy{
		Mode:                  httpapi.LocalHealthPolicyModeRecommendOnly,
		PeriodicIntervalHours: 168,
		VerificationHours:     48,
		MinSampleTurns:        defaultMinSampleTurns,
		MaxAutoRiskLevel:      httpapi.LocalHealthAutoRiskLevelLow,
		AutoRollbackEnabled:   false,
		UpdatedAtMs:           nowMs,
	}
}

func defaultSamplingProgress() httpapi.LocalHealthSamplingProgress {
	return httpapi.LocalHealthSamplingProgress{
		ValidTurns:     0,
		MinSampleTurns: defaultMinSampleTurns,
		ActiveHours:    0,
		MinActiveHours: defaultMinActiveHours,
		Ready:          false,
		WindowDays:     defaultWindowDays,
	}
}

func emptyOverview(
	computer ComputerInfo,
	online, supported, viewerIsOwner bool,
	now time.Time,
) httpapi.LocalHealthOverviewResponse {
	nowMs := now.UTC().UnixMilli()
	if nowMs < 0 {
		nowMs = 0
	}
	return httpapi.LocalHealthOverviewResponse{
		Supported:          supported,
		ComputerId:         computer.ComputerID,
		Online:             online,
		ViewerIsOwner:      viewerIsOwner,
		Writable:           false,
		EngineKind:         httpapi.LocalHealthEngineKindNone,
		Status:             httpapi.LocalHealthStatusCollecting,
		HealthScore:        0,
		DaemonConfigGen:    0,
		SamplingProgress:   defaultSamplingProgress(),
		CurrentMetrics:     httpapi.LocalHealthWindowMetrics{},
		LatestReport:       nil,
		RecentReports:      []httpapi.LocalHealthReportSummary{},
		ActiveVerification: nil,
		Snapshots:          []httpapi.LocalHealthTuningSnapshot{},
		Policy:             defaultHealthPolicy(nowMs),
	}
}

func placeholderComputerSummary(
	computer ComputerInfo,
	online, supported, viewerIsOwner bool,
	now time.Time,
) httpapi.LocalHealthComputerSummary {
	nowMs := now.UTC().UnixMilli()
	if nowMs < 0 {
		nowMs = 0
	}
	return httpapi.LocalHealthComputerSummary{
		ComputerId:             computer.ComputerID,
		ComputerName:           computer.DisplayName,
		Online:                 online,
		Supported:              supported,
		ViewerIsOwner:          viewerIsOwner,
		Writable:               false,
		EngineKind:             httpapi.LocalHealthEngineKindNone,
		Status:                 httpapi.LocalHealthStatusCollecting,
		HealthScore:            0,
		SampleTurns:            0,
		MinSampleTurns:         defaultMinSampleTurns,
		ActionableFindingCount: 0,
		RollbackRecommended:    false,
		UpdatedAtMs:            nowMs,
	}
}

func normalizeOverview(
	in *httpapi.LocalHealthOverviewResponse,
	computer ComputerInfo,
	online, supported, viewerIsOwner bool,
	now time.Time,
) {
	in.ComputerId = computer.ComputerID
	in.Online = online
	in.Supported = supported
	in.ViewerIsOwner = viewerIsOwner
	if !viewerIsOwner || !online || !supported {
		in.Writable = false
	}
	if in.EngineKind == "" {
		in.EngineKind = httpapi.LocalHealthEngineKindNone
	}
	if in.Status == "" {
		in.Status = httpapi.LocalHealthStatusCollecting
	}
	if in.SamplingProgress.MinSampleTurns < 1 {
		in.SamplingProgress.MinSampleTurns = defaultMinSampleTurns
	}
	if in.SamplingProgress.WindowDays < 1 {
		in.SamplingProgress.WindowDays = defaultWindowDays
	}
	if in.Policy.Mode == "" {
		in.Policy = defaultHealthPolicy(now.UTC().UnixMilli())
	} else {
		if in.Policy.PeriodicIntervalHours < 24 {
			in.Policy.PeriodicIntervalHours = 168
		}
		if in.Policy.VerificationHours < 6 {
			in.Policy.VerificationHours = 48
		}
		if in.Policy.MinSampleTurns < 5 {
			in.Policy.MinSampleTurns = defaultMinSampleTurns
		}
		if in.Policy.MaxAutoRiskLevel == "" {
			in.Policy.MaxAutoRiskLevel = httpapi.LocalHealthAutoRiskLevelLow
		}
	}
	if in.RecentReports == nil {
		in.RecentReports = []httpapi.LocalHealthReportSummary{}
	}
	if in.Snapshots == nil {
		in.Snapshots = []httpapi.LocalHealthTuningSnapshot{}
	}
	for i := range in.Snapshots {
		normalizeSnapshot(&in.Snapshots[i], computer.ComputerID)
	}
	if in.LatestReport != nil {
		normalizeReport(in.LatestReport, computer.ComputerID)
	}
	if in.ActiveVerification != nil {
		normalizeVerification(in.ActiveVerification, computer.ComputerID)
	}
	if !viewerIsOwner {
		in.LatestReport = nil
		in.RecentReports = []httpapi.LocalHealthReportSummary{}
		in.ActiveVerification = nil
		in.Snapshots = []httpapi.LocalHealthTuningSnapshot{}
	}
}

func normalizeReport(r *httpapi.LocalHealthReport, computerID string) {
	if r == nil {
		return
	}
	if r.ComputerId == "" {
		r.ComputerId = computerID
	}
	if r.TriggerMode == "" {
		r.TriggerMode = httpapi.LocalHealthTriggerModeManual
	}
	if r.Severity == "" {
		r.Severity = httpapi.LocalHealthReportSeverityHealthy
	}
	if r.Status == "" {
		r.Status = httpapi.LocalHealthReportStatusReady
	}
	if r.Findings == nil {
		r.Findings = []httpapi.LocalHealthFinding{}
	}
	for i := range r.Findings {
		normalizeFinding(&r.Findings[i])
	}
	if r.SecondaryFindings == nil {
		r.SecondaryFindings = []httpapi.LocalHealthFinding{}
	}
	for i := range r.SecondaryFindings {
		normalizeFinding(&r.SecondaryFindings[i])
	}
}

func normalizeFinding(f *httpapi.LocalHealthFinding) {
	if f.EvidenceRuleIds == nil {
		f.EvidenceRuleIds = []httpapi.LocalHealthRuleId{}
	}
	if f.EvidenceMetrics == nil {
		f.EvidenceMetrics = []httpapi.LocalHealthEvidenceMetric{}
	}
	if f.SparklinePoints == nil {
		f.SparklinePoints = []float64{}
	}
	if f.ExternalHolders == nil {
		f.ExternalHolders = []httpapi.LocalHealthExternalHolder{}
	}
	if f.ParamDiffs == nil {
		f.ParamDiffs = []httpapi.LocalHealthParamDiff{}
	}
	if f.ManualCommands == nil {
		f.ManualCommands = []httpapi.LocalHealthManualCommand{}
	}
	if f.BenefitParams == nil {
		f.BenefitParams = httpapi.LocalHealthTemplateParams{}
	}
	if f.CostParams == nil {
		f.CostParams = httpapi.LocalHealthTemplateParams{}
	}
}

func normalizeSnapshot(s *httpapi.LocalHealthTuningSnapshot, computerID string) {
	if s == nil {
		return
	}
	if s.ComputerId == "" {
		s.ComputerId = computerID
	}
	if s.FindingIds == nil {
		s.FindingIds = []string{}
	}
	if s.ParamDiffs == nil {
		s.ParamDiffs = []httpapi.LocalHealthParamDiff{}
	}
	if s.ExecutionMode == "" {
		s.ExecutionMode = httpapi.LocalHealthExecutionModeUserConfirmed
	}
}

func normalizeVerification(v *httpapi.LocalHealthVerification, computerID string) {
	if v == nil {
		return
	}
	if v.ComputerId == "" {
		v.ComputerId = computerID
	}
	if v.MinPostTurns < 1 {
		v.MinPostTurns = 15
	}
	if v.Deltas == nil {
		v.Deltas = []httpapi.LocalHealthMetricDelta{}
	}
	if v.Verdict == "" {
		v.Verdict = httpapi.LocalHealthVerificationVerdictCollecting
	}
}

func severityRank(s httpapi.LocalHealthSummarySeverity) int {
	switch s {
	case httpapi.LocalHealthSummarySeverityRegressed:
		return 5
	case httpapi.LocalHealthSummarySeverityCritical:
		return 4
	case httpapi.LocalHealthSummarySeverityAdvisory:
		return 3
	case httpapi.LocalHealthSummarySeverityHealthy:
		return 2
	case httpapi.LocalHealthSummarySeverityCollecting:
		return 1
	default:
		return 0
	}
}

func summarySeverityForComputer(c httpapi.LocalHealthComputerSummary) httpapi.LocalHealthSummarySeverity {
	if !c.Online || !c.Supported {
		return httpapi.LocalHealthSummarySeverityNone
	}
	if c.Status == httpapi.LocalHealthStatusRegressed || c.RollbackRecommended ||
		(c.VerificationVerdict != nil && *c.VerificationVerdict == httpapi.LocalHealthVerificationVerdictRegressed) {
		return httpapi.LocalHealthSummarySeverityRegressed
	}
	switch c.Status {
	case httpapi.LocalHealthStatusCritical:
		return httpapi.LocalHealthSummarySeverityCritical
	case httpapi.LocalHealthStatusAdvisory:
		return httpapi.LocalHealthSummarySeverityAdvisory
	case httpapi.LocalHealthStatusHealthy:
		return httpapi.LocalHealthSummarySeverityHealthy
	case httpapi.LocalHealthStatusCollecting:
		return httpapi.LocalHealthSummarySeverityCollecting
	default:
		return httpapi.LocalHealthSummarySeverityNone
	}
}

func redactSummaryForNonOwner(c *httpapi.LocalHealthComputerSummary) {
	c.ViewerIsOwner = false
	c.Writable = false
	c.ActiveReportId = nil
	c.ActiveReportFingerprint = nil
	c.TopRuleId = nil
	c.TopBottleneckCode = nil
	c.ActionableFindingCount = 0
	c.SnoozedUntilMs = nil
	c.RollbackRecommended = false
}

// extractConflictPayload decodes a structured conflict envelope returned either
// inside an HTTP error body/message or inside an ok:false response data map.
type conflictEnvelope struct {
	ConflictCode string   `json:"conflict_code"`
	Code         string   `json:"code"`
	DriftedKeys  []string `json:"drifted_keys"`
	Message      string   `json:"message"`
}

func parseConflictFromData(raw map[string]any) (conflictEnvelope, bool) {
	if raw == nil {
		return conflictEnvelope{}, false
	}
	okVal, hasOK := raw["ok"]
	if hasOK {
		if b, isBool := okVal.(bool); isBool && !b {
			env, err := convertJSON[conflictEnvelope](raw)
			if err == nil && (env.ConflictCode != "" || env.Code != "") {
				if env.ConflictCode == "" {
					env.ConflictCode = env.Code
				}
				if env.DriftedKeys == nil {
					env.DriftedKeys = []string{}
				}
				return env, true
			}
		}
	}
	if codeStr, _ := raw["conflict_code"].(string); strings.TrimSpace(codeStr) != "" {
		env, err := convertJSON[conflictEnvelope](raw)
		if err == nil {
			if env.DriftedKeys == nil {
				env.DriftedKeys = []string{}
			}
			return env, true
		}
	}
	return conflictEnvelope{}, false
}

func parseApplyConflictFromError(err error) (*ApplyConflictError, bool) {
	var dcErr *DaemonControlError
	if !errors.As(err, &dcErr) {
		return nil, false
	}
	code := strings.ToUpper(strings.TrimSpace(dcErr.Code))
	drifted := append([]string{}, dcErr.DriftedKeys...)
	msg := dcErr.Message
	// Also parse JSON-encoded conflict detail embedded in Daemon error.message.
	var embedded conflictEnvelope
	if strings.HasPrefix(strings.TrimSpace(dcErr.Message), "{") &&
		json.Unmarshal([]byte(dcErr.Message), &embedded) == nil {
		if embedded.ConflictCode != "" {
			code = strings.ToUpper(strings.TrimSpace(embedded.ConflictCode))
		} else if embedded.Code != "" {
			code = strings.ToUpper(strings.TrimSpace(embedded.Code))
		}
		if len(embedded.DriftedKeys) > 0 {
			drifted = append([]string{}, embedded.DriftedKeys...)
		}
		if strings.TrimSpace(embedded.Message) != "" {
			msg = strings.TrimSpace(embedded.Message)
		}
	}
	switch code {
	case string(httpapi.LocalHealthApplyConflictApplyInProgress):
		return &ApplyConflictError{
			Code:        httpapi.LocalHealthApplyConflictApplyInProgress,
			Message:     nonEmptyOr(msg, "A tuning application is already in progress on this Local Computer."),
			DriftedKeys: nonNilStrings(drifted),
			Retryable:   true,
		}, true
	case string(httpapi.LocalHealthApplyConflictConfigDrifted):
		return &ApplyConflictError{
			Code:        httpapi.LocalHealthApplyConflictConfigDrifted,
			Message:     nonEmptyOr(msg, "Local configuration changed since the health report was generated."),
			DriftedKeys: nonNilStrings(drifted),
			Retryable:   false,
		}, true
	default:
		return nil, false
	}
}

func parseRollbackConflictFromError(err error) (*RollbackConflictError, bool) {
	var dcErr *DaemonControlError
	if !errors.As(err, &dcErr) {
		return nil, false
	}
	code := strings.ToUpper(strings.TrimSpace(dcErr.Code))
	drifted := append([]string{}, dcErr.DriftedKeys...)
	msg := dcErr.Message
	var embedded conflictEnvelope
	if strings.HasPrefix(strings.TrimSpace(dcErr.Message), "{") &&
		json.Unmarshal([]byte(dcErr.Message), &embedded) == nil {
		if embedded.ConflictCode != "" {
			code = strings.ToUpper(strings.TrimSpace(embedded.ConflictCode))
		} else if embedded.Code != "" {
			code = strings.ToUpper(strings.TrimSpace(embedded.Code))
		}
		if len(embedded.DriftedKeys) > 0 {
			drifted = append([]string{}, embedded.DriftedKeys...)
		}
		if strings.TrimSpace(embedded.Message) != "" {
			msg = strings.TrimSpace(embedded.Message)
		}
	}
	switch code {
	case string(httpapi.LocalHealthRollbackConflictManualDriftDetected):
		return &RollbackConflictError{
			Code:        httpapi.LocalHealthRollbackConflictManualDriftDetected,
			Message:     nonEmptyOr(msg, "Manual configuration edits were detected after this tuning snapshot was applied."),
			DriftedKeys: nonNilStrings(drifted),
			Retryable:   false,
		}, true
	case string(httpapi.LocalHealthRollbackConflictRollbackInProgress):
		return &RollbackConflictError{
			Code:        httpapi.LocalHealthRollbackConflictRollbackInProgress,
			Message:     nonEmptyOr(msg, "A rollback is already in progress on this Local Computer."),
			DriftedKeys: nonNilStrings(drifted),
			Retryable:   true,
		}, true
	default:
		return nil, false
	}
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func nonEmptyOr(val, fallback string) string {
	if strings.TrimSpace(val) != "" {
		return strings.TrimSpace(val)
	}
	return fallback
}

func appendUniqueStrings(dst []string, items ...string) []string {
	if dst == nil {
		dst = []string{}
	}
	seen := make(map[string]struct{}, len(dst))
	for _, existing := range dst {
		seen[existing] = struct{}{}
	}
	for _, item := range items {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		if _, exists := seen[item]; !exists {
			seen[item] = struct{}{}
			dst = append(dst, item)
		}
	}
	return dst
}

// formatSystemRouteSummary produces the canonical summary string used in
// param_diffs (e.g. "follow_another_me", "custom:<model>@<effort>", or
// "custom:<model>@<effort>|temp=<value>" when a custom temperature is set).
func formatSystemRouteSummary(route SystemRouteRecord) string {
	mode := strings.TrimSpace(route.Mode)
	if mode == "" || mode == string(httpapi.SystemModelRouteModeFollowAnotherMe) {
		return string(httpapi.SystemModelRouteModeFollowAnotherMe)
	}
	model := strings.TrimSpace(route.RuntimeModel)
	effort := strings.TrimSpace(route.RuntimeReasoningEffort)
	if model == "" {
		model = strings.TrimSpace(route.LocalRuntimeType)
	}
	base := fmt.Sprintf("custom:%s", model)
	if effort != "" {
		base = fmt.Sprintf("custom:%s@%s", model, effort)
	}
	if route.RuntimeTemperature != nil && !math.IsNaN(*route.RuntimeTemperature) && !math.IsInf(*route.RuntimeTemperature, 0) {
		rounded := math.Round(*route.RuntimeTemperature*100) / 100
		return fmt.Sprintf("%s|temp=%g", base, rounded)
	}
	return base
}

func parseKnobKeyTarget(knobKey, prefix, explicitTarget string) string {
	if strings.TrimSpace(explicitTarget) != "" {
		return strings.TrimSpace(explicitTarget)
	}
	return strings.TrimSpace(strings.TrimPrefix(knobKey, prefix))
}

// detectTeamHubDrift compares the current TeamHub routes and agent state against
// a snapshot's TeamHub-layer param_diffs to identify manually edited keys before
// invoking Daemon rollback.
func detectTeamHubDrift(
	diffs []httpapi.LocalHealthParamDiff,
	routesByKind map[string]SystemRouteRecord,
	agentsByID map[string]ComputerAgentRecord,
) []string {
	drifted := []string{}
	for _, diff := range diffs {
		if diff.Layer != httpapi.LocalHealthParamLayerTeamhub {
			continue
		}
		target := ""
		if diff.TargetId != nil {
			target = *diff.TargetId
		}
		switch {
		case strings.HasPrefix(diff.KnobKey, "teamhub.system_route:"):
			kind := parseKnobKeyTarget(diff.KnobKey, "teamhub.system_route:", target)
			cur, ok := routesByKind[kind]
			if !ok {
				if strings.TrimSpace(diff.AfterValue) != "" &&
					strings.TrimSpace(diff.AfterValue) != string(httpapi.SystemModelRouteModeFollowAnotherMe) {
					drifted = appendUniqueStrings(drifted, diff.KnobKey)
				}
				continue
			}
			actual := formatSystemRouteSummary(cur)
			if strings.TrimSpace(diff.AfterValue) != "" && actual != strings.TrimSpace(diff.AfterValue) {
				drifted = appendUniqueStrings(drifted, diff.KnobKey)
			}
		case strings.HasPrefix(diff.KnobKey, "teamhub.agent_reasoning_effort:"):
			agentID := parseKnobKeyTarget(diff.KnobKey, "teamhub.agent_reasoning_effort:", target)
			cur, ok := agentsByID[agentID]
			if !ok {
				drifted = appendUniqueStrings(drifted, diff.KnobKey)
				continue
			}
			effectiveEffort := strings.TrimSpace(cur.RuntimeReasoningEffort)
			if cur.PendingRuntimeType != "" {
				effectiveEffort = strings.TrimSpace(cur.PendingReasoningEffort)
			}
			if strings.TrimSpace(diff.AfterValue) != "" && effectiveEffort != strings.TrimSpace(diff.AfterValue) {
				drifted = appendUniqueStrings(drifted, diff.KnobKey)
			}
		case strings.HasPrefix(diff.KnobKey, "teamhub.agent_model:"):
			agentID := parseKnobKeyTarget(diff.KnobKey, "teamhub.agent_model:", target)
			cur, ok := agentsByID[agentID]
			if !ok {
				drifted = appendUniqueStrings(drifted, diff.KnobKey)
				continue
			}
			effectiveModel := strings.TrimSpace(cur.RuntimeModel)
			if cur.PendingRuntimeType != "" {
				effectiveModel = strings.TrimSpace(cur.PendingRuntimeModel)
			}
			if strings.TrimSpace(diff.AfterValue) != "" && effectiveModel != strings.TrimSpace(diff.AfterValue) {
				drifted = appendUniqueStrings(drifted, diff.KnobKey)
			}
		}
	}
	return drifted
}

func isUnsupportedError(err error) bool {
	if errors.Is(err, ErrUnsupported) {
		return true
	}
	var dcErr *DaemonControlError
	if errors.As(err, &dcErr) {
		return dcErr.Unsupported
	}
	return false
}

func isOfflineError(err error) bool {
	if errors.Is(err, ErrComputerOffline) {
		return true
	}
	var dcErr *DaemonControlError
	if errors.As(err, &dcErr) {
		return dcErr.Offline || dcErr.Status == http.StatusServiceUnavailable && dcErr.Code == "LOCAL_COMPUTER_OFFLINE"
	}
	return false
}
