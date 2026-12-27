package audit

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"time"
)

// BuildComplianceReport evaluates events and assembles a complete
// ComplianceReport envelope containing report_meta, summary, events, and
// integrity_proof.
func BuildComplianceReport(meta ReportMeta, events []AuditEvent, opts EvaluateOptions) ComplianceReport {
	if meta.SchemaVersion == "" {
		meta.SchemaVersion = ReportSchemaVersion
	}
	if meta.VerifierCLI == "" {
		meta.VerifierCLI = DefaultVerifierCommand
	}
	if !meta.GeneratedAt.IsZero() {
		meta.GeneratedAt = meta.GeneratedAt.UTC()
	}
	if !meta.WindowStart.IsZero() {
		meta.WindowStart = meta.WindowStart.UTC()
	}
	if !meta.WindowEnd.IsZero() {
		meta.WindowEnd = meta.WindowEnd.UTC()
	}

	copied := cloneEvents(events)
	summary, _ := EvaluateCompliance(copied, opts)
	proof := BuildIntegrityProof(copied)
	if len(copied) == 0 && opts.WindowAnchorPrevHash != "" {
		proof.FirstPrevHash = opts.WindowAnchorPrevHash
		proof.HeadHash = opts.WindowAnchorPrevHash
	}

	return ComplianceReport{
		ReportMeta:     meta,
		Summary:        summary,
		Events:         copied,
		IntegrityProof: proof,
	}
}

// ExportJSON serializes report as canonical, deterministic UTF-8 JSON
// compatible with `lingerx-license-tool verify-audit`.
func ExportJSON(report ComplianceReport) ([]byte, error) {
	if report.ReportMeta.SchemaVersion == "" {
		report.ReportMeta.SchemaVersion = ReportSchemaVersion
	}
	if report.ReportMeta.VerifierCLI == "" {
		report.ReportMeta.VerifierCLI = DefaultVerifierCommand
	}
	if report.Events == nil {
		report.Events = []AuditEvent{}
	}
	if report.Summary.RedactedCategoryCounts == nil {
		report.Summary.RedactedCategoryCounts = map[string]int{}
	}

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(report); err != nil {
		return nil, fmt.Errorf("encode compliance report JSON: %w", err)
	}
	return buf.Bytes(), nil
}

// ReportVerificationResult describes the outcome of offline verification on a
// JSON compliance report (matching `lingerx-license-tool verify-audit`).
type ReportVerificationResult struct {
	Valid             bool                    `json:"valid"`
	ChainResult       ChainVerificationResult `json:"chain_result"`
	RecomputedSummary ComplianceSummary       `json:"recomputed_summary"`
	SummaryMatches    bool                    `json:"summary_matches"`
	MismatchReason    string                  `json:"mismatch_reason,omitempty"`
}

// VerifyReportJSON parses an exported JSON ComplianceReport and verifies its
// integrity_proof, per-event canonical SHA-256 digests, contiguous sequence
// linkage, and summary/verdict consistency.
func VerifyReportJSON(raw []byte) (ReportVerificationResult, error) {
	var report ComplianceReport
	if err := json.Unmarshal(raw, &report); err != nil {
		return ReportVerificationResult{}, fmt.Errorf("parse compliance report JSON: %w", err)
	}

	chainRes := VerifyChainWithProof(report.Events, report.IntegrityProof)
	evalOpts := EvaluateOptions{
		// Never trust the untrusted input report's AirgapLockContinuous as an
		// offline baseline: empty reporting windows have no verified events
		// proving continuous airgap lock and must fail closed.
		AirgapLockedBaseline: false,
	}
	if report.IntegrityProof.FirstSeq > 1 {
		evalOpts.WindowAnchorSeq = report.IntegrityProof.FirstSeq
		evalOpts.WindowAnchorPrevHash = report.IntegrityProof.FirstPrevHash
	}
	recomputed, _ := EvaluateCompliance(report.Events, evalOpts)
	if !chainRes.Valid {
		recomputed.ChainVerified = false
		recomputed.FirstInvalidSeq = chainRes.FirstInvalidSeq
		recomputed.VerificationError = chainRes.Detail
		recomputed.Verdict = VerdictChainIntegrityViolation
		recomputed.VerdictReasons = []string{"chain_integrity_violation:" + chainRes.Reason}
	}

	summaryMatches, mismatchReason := compareComplianceSummary(report.Summary, recomputed)

	return ReportVerificationResult{
		Valid:             chainRes.Valid && summaryMatches,
		ChainResult:       chainRes,
		RecomputedSummary: recomputed,
		SummaryMatches:    summaryMatches,
		MismatchReason:    mismatchReason,
	}, nil
}

func compareComplianceSummary(reported, recomputed ComplianceSummary) (bool, string) {
	switch {
	case !slices.Equal(reported.VerdictReasons, recomputed.VerdictReasons):
		return false, "reported verdict_reasons do not match recomputed reasons"
	case reported.VerificationError != recomputed.VerificationError:
		return false, "reported verification_error does not match recomputed error"
	case reported.ChainVerified != recomputed.ChainVerified:
		return false, fmt.Sprintf("reported chain_verified %v does not match recomputed %v", reported.ChainVerified, recomputed.ChainVerified)
	case reported.FirstInvalidSeq != recomputed.FirstInvalidSeq:
		return false, fmt.Sprintf("reported first_invalid_seq %d does not match recomputed %d", reported.FirstInvalidSeq, recomputed.FirstInvalidSeq)
	case reported.Verdict != recomputed.Verdict:
		return false, fmt.Sprintf("reported verdict %q does not match recomputed %q", reported.Verdict, recomputed.Verdict)
	case reported.AirgapLockContinuous != recomputed.AirgapLockContinuous:
		return false, fmt.Sprintf("reported airgap_lock_continuous %v does not match recomputed %v", reported.AirgapLockContinuous, recomputed.AirgapLockContinuous)
	case reported.UnallowlistedInternetEgress != recomputed.UnallowlistedInternetEgress:
		return false, fmt.Sprintf("reported unallowlisted_internet_egress %v does not match recomputed %v", reported.UnallowlistedInternetEgress, recomputed.UnallowlistedInternetEgress)
	case reported.TotalEvents != recomputed.TotalEvents:
		return false, fmt.Sprintf("reported total_events %d does not match recomputed %d", reported.TotalEvents, recomputed.TotalEvents)
	case reported.InternetBytesSent != recomputed.InternetBytesSent:
		return false, fmt.Sprintf("reported internet_bytes_sent %d does not match recomputed %d", reported.InternetBytesSent, recomputed.InternetBytesSent)
	case reported.AllowlistedBytesSent != recomputed.AllowlistedBytesSent:
		return false, fmt.Sprintf("reported allowlisted_bytes_sent %d does not match recomputed %d", reported.AllowlistedBytesSent, recomputed.AllowlistedBytesSent)
	case reported.PrivateLANBytesSent != recomputed.PrivateLANBytesSent:
		return false, fmt.Sprintf("reported private_lan_bytes_sent %d does not match recomputed %d", reported.PrivateLANBytesSent, recomputed.PrivateLANBytesSent)
	case reported.LoopbackBytesSent != recomputed.LoopbackBytesSent:
		return false, fmt.Sprintf("reported loopback_bytes_sent %d does not match recomputed %d", reported.LoopbackBytesSent, recomputed.LoopbackBytesSent)
	case reported.BlockedEgressCount != recomputed.BlockedEgressCount:
		return false, fmt.Sprintf("reported blocked_egress_count %d does not match recomputed %d", reported.BlockedEgressCount, recomputed.BlockedEgressCount)
	case reported.LocalTokens != recomputed.LocalTokens:
		return false, fmt.Sprintf("reported local_tokens %d does not match recomputed %d", reported.LocalTokens, recomputed.LocalTokens)
	case reported.PoolTokens != recomputed.PoolTokens:
		return false, fmt.Sprintf("reported pool_tokens %d does not match recomputed %d", reported.PoolTokens, recomputed.PoolTokens)
	case reported.CloudTokens != recomputed.CloudTokens:
		return false, fmt.Sprintf("reported cloud_tokens %d does not match recomputed %d", reported.CloudTokens, recomputed.CloudTokens)
	case reported.TotalRedacted != recomputed.TotalRedacted:
		return false, fmt.Sprintf("reported total_redacted %d does not match recomputed %d", reported.TotalRedacted, recomputed.TotalRedacted)
	case !equalCategoryCounts(reported.RedactedCategoryCounts, recomputed.RedactedCategoryCounts):
		return false, fmt.Sprintf("reported redacted_category_counts %v does not match recomputed %v", reported.RedactedCategoryCounts, recomputed.RedactedCategoryCounts)
	default:
		return true, ""
	}
}

func equalCategoryCounts(a, b map[string]int) bool {
	if len(a) == 0 && len(b) == 0 {
		return true
	}
	return maps.Equal(a, b)
}

func cloneEvents(events []AuditEvent) []AuditEvent {
	if len(events) == 0 {
		return []AuditEvent{}
	}
	out := make([]AuditEvent, len(events))
	for i, ev := range events {
		cp := ev
		if !cp.OccurredAt.IsZero() {
			cp.OccurredAt = cp.OccurredAt.UTC()
		}
		if len(ev.RedactedCategoryCounts) > 0 {
			cp.RedactedCategoryCounts = make(map[string]int, len(ev.RedactedCategoryCounts))
			for k, v := range ev.RedactedCategoryCounts {
				cp.RedactedCategoryCounts[k] = v
			}
		}
		if len(ev.Attributes) > 0 {
			cp.Attributes = make(map[string]string, len(ev.Attributes))
			for k, v := range ev.Attributes {
				cp.Attributes[k] = v
			}
		}
		out[i] = cp
	}
	return out
}

// formatTimestampUTC formats t in UTC RFC3339Nano, or empty string if zero.
func formatTimestampUTC(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}
