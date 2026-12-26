package audit

import "strings"

// EvaluateOptions configures compliance verdict evaluation for a ledger window.
type EvaluateOptions struct {
	// WindowAnchorSeq, when > 0, anchors verification at a non-genesis slice
	// starting at WindowAnchorSeq with WindowAnchorPrevHash (e.g. a date-range
	// report starting at seq 51). When 0, full genesis verification (seq=1,
	// prev_hash=64*'0') is enforced.
	WindowAnchorSeq      int64
	WindowAnchorPrevHash string

	// AirgapLockedBaseline specifies whether the organization airgap lock was
	// active across an empty reporting window (len(events) == 0). Ignored when
	// events are present because airgap continuity is derived directly from
	// every event's AirgapLocked flag.
	AirgapLockedBaseline bool
}

// EvaluateCompliance computes the SHA-256 verification status, aggregate byte
// and token counters, redaction category breakdown, airgap continuity, and
// formal ComplianceVerdict over events.
//
// Verdict rules:
//   - CHAIN_INTEGRITY_VIOLATION whenever the SHA-256 hash chain fails verification.
//   - ZERO_EXFILTRATION_VERIFIED when chain_verified && internet_bytes_sent == 0
//     && allowlisted_bytes_sent == 0 && cloud_tokens == 0 && airgap_lock_continuous.
//   - CONTROLLED_EGRESS_COMPLIANT otherwise (valid chain with controlled egress,
//     cloud token consumption, or interrupted airgap lock).
func EvaluateCompliance(events []AuditEvent, opts EvaluateOptions) (ComplianceSummary, ChainVerificationResult) {
	var verify ChainVerificationResult
	if opts.WindowAnchorSeq > 0 {
		verify = VerifyChainFrom(events, opts.WindowAnchorSeq, opts.WindowAnchorPrevHash)
	} else {
		verify = VerifyChain(events)
	}

	summary := ComplianceSummary{
		ChainVerified:          verify.Valid,
		FirstInvalidSeq:        verify.FirstInvalidSeq,
		TotalEvents:            len(events),
		RedactedCategoryCounts: make(map[string]int),
	}
	if !verify.Valid {
		summary.VerificationError = verify.Detail
	}

	airgapContinuous := opts.AirgapLockedBaseline
	if len(events) > 0 {
		airgapContinuous = true
	}

	hasNegativeCounter := false
	hasUnknownDomainClass := false
	hasInternetEgress := false
	hasAllowlistedEgress := false
	hasCloudTokens := false

	for _, ev := range events {
		if !ev.AirgapLocked {
			airgapContinuous = false
		}
		if ev.EventType == EventTypeAirgapStateChange &&
			(strings.EqualFold(ev.Action, "airgap.disable") || strings.EqualFold(ev.Action, "airgap.unlock")) {
			airgapContinuous = false
		}
		if ev.BytesSent < 0 || ev.BytesReceived < 0 ||
			ev.LocalTokens < 0 || ev.PoolTokens < 0 || ev.CloudTokens < 0 ||
			ev.RedactedTotal < 0 {
			hasNegativeCounter = true
		}

		switch ev.DomainClass {
		case DomainClassNone:
		case DomainClassInternet:
			summary.InternetBytesSent += ev.BytesSent
			if ev.BytesSent > 0 {
				summary.UnallowlistedInternetEgress = true
				hasInternetEgress = true
			}
			if isBlockedOutcome(ev.Outcome) {
				summary.BlockedEgressCount++
			}
		case DomainClassMetadataBlocked:
			summary.InternetBytesSent += ev.BytesSent
			if ev.BytesSent > 0 {
				hasInternetEgress = true
			}
			if isBlockedOutcome(ev.Outcome) {
				summary.BlockedEgressCount++
			}
		case DomainClassAllowlisted:
			summary.AllowlistedBytesSent += ev.BytesSent
			if ev.BytesSent > 0 {
				hasAllowlistedEgress = true
			}
			if isBlockedOutcome(ev.Outcome) {
				summary.BlockedEgressCount++
			}
		case DomainClassPrivateLAN:
			summary.PrivateLANBytesSent += ev.BytesSent
			if isBlockedOutcome(ev.Outcome) {
				summary.BlockedEgressCount++
			}
		case DomainClassLoopback:
			summary.LoopbackBytesSent += ev.BytesSent
		default:
			hasUnknownDomainClass = true
			if ev.BytesSent != 0 {
				summary.InternetBytesSent += ev.BytesSent
				summary.UnallowlistedInternetEgress = true
				hasInternetEgress = true
			}
		}

		summary.LocalTokens += ev.LocalTokens
		summary.PoolTokens += ev.PoolTokens
		summary.CloudTokens += ev.CloudTokens
		if ev.CloudTokens > 0 {
			hasCloudTokens = true
		}
		summary.TotalRedacted += ev.RedactedTotal
		for cat, count := range ev.RedactedCategoryCounts {
			if count < 0 {
				hasNegativeCounter = true
			}
			summary.RedactedCategoryCounts[cat] += count
		}
	}

	summary.AirgapLockContinuous = airgapContinuous

	if !verify.Valid {
		summary.Verdict = VerdictChainIntegrityViolation
		summary.VerdictReasons = []string{"chain_integrity_violation:" + verify.Reason}
		return summary, verify
	}

	var reasons []string
	if summary.InternetBytesSent != 0 || summary.UnallowlistedInternetEgress || hasInternetEgress {
		reasons = append(reasons, "internet_bytes_sent_nonzero")
	}
	if hasUnknownDomainClass {
		reasons = append(reasons, "unknown_domain_class")
	}
	if hasNegativeCounter {
		reasons = append(reasons, "negative_counter_detected")
	}
	if summary.AllowlistedBytesSent != 0 || hasAllowlistedEgress {
		reasons = append(reasons, "allowlisted_egress_bytes_nonzero")
	}
	if summary.CloudTokens != 0 || hasCloudTokens {
		reasons = append(reasons, "cloud_tokens_nonzero")
	}
	if !summary.AirgapLockContinuous {
		reasons = append(reasons, "airgap_lock_not_continuous")
	}

	if len(reasons) == 0 {
		summary.Verdict = VerdictZeroExfiltrationVerified
		summary.VerdictReasons = []string{"zero_internet_egress_zero_cloud_tokens_continuous_airgap_verified_chain"}
	} else {
		summary.Verdict = VerdictControlledEgressCompliant
		summary.VerdictReasons = reasons
	}
	return summary, verify
}

func isBlockedOutcome(outcome string) bool {
	switch strings.ToLower(strings.TrimSpace(outcome)) {
	case "blocked", "denied", "rejected":
		return true
	default:
		return false
	}
}
