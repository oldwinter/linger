package audit

import (
	"math"
	"strings"
)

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
	first, prev := int64(1), GenesisPrevHash
	if opts.WindowAnchorSeq > 0 {
		first, prev = opts.WindowAnchorSeq, opts.WindowAnchorPrevHash
	}
	summary := ComplianceSummary{
		TotalEvents:          len(events),
		AirgapLockContinuous: len(events) > 0 || opts.AirgapLockedBaseline,
	}
	verify := verifyAndAggregate(events, first, prev, &summary)
	summary.ChainVerified = verify.Valid
	if !verify.Valid {
		summary.FirstInvalidSeq = verify.FirstInvalidSeq
		summary.VerificationError = verify.Detail
		summary.Verdict = VerdictChainIntegrityViolation
		summary.VerdictReasons = []string{"chain_integrity_violation:" + verify.Reason}
		return summary, verify
	}

	var reasons []string
	if summary.InternetBytesSent != 0 {
		reasons = append(reasons, "internet_bytes_sent_nonzero")
	}
	if summary.AllowlistedBytesSent != 0 {
		reasons = append(reasons, "allowlisted_egress_bytes_nonzero")
	}
	if summary.CloudTokens != 0 {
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

func addCounter[T int | int64](total *T, delta, limit T) bool {
	if delta < 0 || delta > limit-*total {
		return false
	}
	*total += delta
	return true
}

// addEvent only receives structurally valid events with nonnegative counters.
func (s *ComplianceSummary) addEvent(ev AuditEvent) bool {
	if !ev.AirgapLocked || (ev.EventType == EventTypeAirgapStateChange &&
		(strings.EqualFold(ev.Action, "airgap.disable") || strings.EqualFold(ev.Action, "airgap.unlock"))) {
		s.AirgapLockContinuous = false
	}
	var sent *int64
	switch ev.DomainClass {
	case DomainClassInternet, DomainClassMetadataBlocked:
		sent = &s.InternetBytesSent
		if ev.DomainClass == DomainClassInternet && ev.BytesSent > 0 {
			s.UnallowlistedInternetEgress = true
		}
	case DomainClassAllowlisted:
		sent = &s.AllowlistedBytesSent
	case DomainClassPrivateLAN:
		sent = &s.PrivateLANBytesSent
	case DomainClassLoopback:
		sent = &s.LoopbackBytesSent
	}
	if sent != nil {
		if !addCounter(sent, ev.BytesSent, math.MaxInt64) {
			return false
		}
		if ev.DomainClass != DomainClassLoopback && isBlockedOutcome(ev.Outcome) && !addCounter(&s.BlockedEgressCount, 1, math.MaxInt) {
			return false
		}
	}
	for cat, count := range ev.RedactedCategoryCounts {
		total := s.RedactedCategoryCounts[cat]
		if !addCounter(&total, count, math.MaxInt) {
			return false
		}
		s.RedactedCategoryCounts[cat] = total
	}
	return addCounter(&s.LocalTokens, ev.LocalTokens, math.MaxInt64) &&
		addCounter(&s.PoolTokens, ev.PoolTokens, math.MaxInt64) &&
		addCounter(&s.CloudTokens, ev.CloudTokens, math.MaxInt64) &&
		addCounter(&s.TotalRedacted, ev.RedactedTotal, math.MaxInt)
}

func isBlockedOutcome(outcome string) bool {
	switch strings.ToLower(strings.TrimSpace(outcome)) {
	case "blocked", "denied", "rejected":
		return true
	default:
		return false
	}
}
