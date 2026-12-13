package audit

import (
	"bytes"
	"encoding/json"
	"fmt"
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
		AirgapLockedBaseline: report.Summary.AirgapLockContinuous,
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
	}

	summaryMatches := true
	mismatchReason := ""
	switch {
	case !chainRes.Valid:
		summaryMatches = report.Summary.Verdict == VerdictChainIntegrityViolation && !report.Summary.ChainVerified
		if !summaryMatches {
			mismatchReason = "reported summary claims valid chain despite integrity failure"
		}
	case report.Summary.Verdict != recomputed.Verdict:
		summaryMatches = false
		mismatchReason = fmt.Sprintf("reported verdict %q does not match recomputed %q", report.Summary.Verdict, recomputed.Verdict)
	case report.Summary.InternetBytesSent != recomputed.InternetBytesSent:
		summaryMatches = false
		mismatchReason = fmt.Sprintf("reported internet_bytes_sent %d does not match recomputed %d", report.Summary.InternetBytesSent, recomputed.InternetBytesSent)
	case report.Summary.CloudTokens != recomputed.CloudTokens:
		summaryMatches = false
		mismatchReason = fmt.Sprintf("reported cloud_tokens %d does not match recomputed %d", report.Summary.CloudTokens, recomputed.CloudTokens)
	case report.Summary.TotalEvents != recomputed.TotalEvents:
		summaryMatches = false
		mismatchReason = fmt.Sprintf("reported total_events %d does not match recomputed %d", report.Summary.TotalEvents, recomputed.TotalEvents)
	case report.Summary.AirgapLockContinuous != recomputed.AirgapLockContinuous:
		summaryMatches = false
		mismatchReason = fmt.Sprintf("reported airgap_lock_continuous %v does not match recomputed %v", report.Summary.AirgapLockContinuous, recomputed.AirgapLockContinuous)
	}

	return ReportVerificationResult{
		Valid:             chainRes.Valid && summaryMatches,
		ChainResult:       chainRes,
		RecomputedSummary: recomputed,
		SummaryMatches:    summaryMatches,
		MismatchReason:    mismatchReason,
	}, nil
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
