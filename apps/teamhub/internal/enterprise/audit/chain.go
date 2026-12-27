package audit

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
)

var sha256HexPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// canonicalHashPayload defines the exact deterministic JSON preimage hashed by
// ComputeEventHash. Every field of AuditEvent except EventHash is included in
// fixed declaration order, with Go's encoding/json sorting map keys
// lexicographically and timestamps normalized to UTC RFC3339Nano.
type canonicalHashPayload struct {
	SchemaVersion          string            `json:"schema_version"`
	Seq                    int64             `json:"seq"`
	TenantID               string            `json:"tenant_id"`
	EventID                string            `json:"event_id"`
	EventType              EventType         `json:"event_type"`
	OccurredAt             string            `json:"occurred_at"`
	ActorID                string            `json:"actor_id"`
	ActorRole              string            `json:"actor_role"`
	ComputerID             string            `json:"computer_id"`
	Action                 string            `json:"action"`
	Outcome                string            `json:"outcome"`
	PolicyVersion          string            `json:"policy_version"`
	NetworkMode            string            `json:"network_mode"`
	DomainClass            DomainClass       `json:"domain_class"`
	TargetHost             string            `json:"target_host"`
	ModelSource            string            `json:"model_source"`
	ModelID                string            `json:"model_id"`
	BytesSent              int64             `json:"bytes_sent"`
	BytesReceived          int64             `json:"bytes_received"`
	LocalTokens            int64             `json:"local_tokens"`
	PoolTokens             int64             `json:"pool_tokens"`
	CloudTokens            int64             `json:"cloud_tokens"`
	RedactedTotal          int               `json:"redacted_total"`
	RedactedCategoryCounts map[string]int    `json:"redacted_category_counts"`
	AirgapLocked           bool              `json:"airgap_locked"`
	Attributes             map[string]string `json:"attributes"`
	PrevHash               string            `json:"prev_hash"`
}

// ComputeEventHash computes the canonical lowercase hex SHA-256 digest of ev
// covering every field except EventHash itself.
func ComputeEventHash(ev AuditEvent) (string, error) {
	cats := ev.RedactedCategoryCounts
	if cats == nil {
		cats = map[string]int{}
	}
	attrs := ev.Attributes
	if attrs == nil {
		attrs = map[string]string{}
	}
	payload := canonicalHashPayload{
		SchemaVersion:          CanonicalSchemaVersion,
		Seq:                    ev.Seq,
		TenantID:               ev.TenantID,
		EventID:                ev.EventID,
		EventType:              ev.EventType,
		OccurredAt:             ev.OccurredAt.UTC().Format(time.RFC3339Nano),
		ActorID:                ev.ActorID,
		ActorRole:              ev.ActorRole,
		ComputerID:             ev.ComputerID,
		Action:                 ev.Action,
		Outcome:                ev.Outcome,
		PolicyVersion:          ev.PolicyVersion,
		NetworkMode:            ev.NetworkMode,
		DomainClass:            ev.DomainClass,
		TargetHost:             ev.TargetHost,
		ModelSource:            ev.ModelSource,
		ModelID:                ev.ModelID,
		BytesSent:              ev.BytesSent,
		BytesReceived:          ev.BytesReceived,
		LocalTokens:            ev.LocalTokens,
		PoolTokens:             ev.PoolTokens,
		CloudTokens:            ev.CloudTokens,
		RedactedTotal:          ev.RedactedTotal,
		RedactedCategoryCounts: cats,
		AirgapLocked:           ev.AirgapLocked,
		Attributes:             attrs,
		PrevHash:               ev.PrevHash,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("marshal canonical audit payload: %w", err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

// ChainBuilder constructs sequential, tamper-evident SHA-256 hash-chained
// AuditEvent records starting from genesis (seq=1, prev_hash=64*'0') or from
// a persisted chain cursor.
type ChainBuilder struct {
	lastSeq  int64
	headHash string
}

// NewChainBuilder initializes a ChainBuilder at genesis (seq=0, head=64*'0').
// The first event appended receives seq=1 and prev_hash=GenesisPrevHash.
func NewChainBuilder() *ChainBuilder {
	return &ChainBuilder{
		lastSeq:  0,
		headHash: GenesisPrevHash,
	}
}

// ResumeChainBuilder initializes a ChainBuilder from a persisted chain tip.
func ResumeChainBuilder(lastSeq int64, headHash string) (*ChainBuilder, error) {
	if lastSeq < 0 {
		return nil, fmt.Errorf("%w: lastSeq must be non-negative", ErrInvalidAuditEvent)
	}
	if lastSeq == 0 {
		if headHash == "" {
			headHash = GenesisPrevHash
		}
		if headHash != GenesisPrevHash {
			return nil, fmt.Errorf("%w: genesis headHash must equal 64 zero characters", ErrInvalidAuditEvent)
		}
		return NewChainBuilder(), nil
	}
	if !sha256HexPattern.MatchString(headHash) {
		return nil, fmt.Errorf("%w: headHash must be 64 lowercase hex characters", ErrInvalidAuditEvent)
	}
	return &ChainBuilder{
		lastSeq:  lastSeq,
		headHash: headHash,
	}, nil
}

// LastSeq returns the sequence number of the most recently appended event (0 at genesis).
func (b *ChainBuilder) LastSeq() int64 {
	return b.lastSeq
}

// HeadHash returns the current head SHA-256 digest (GenesisPrevHash at genesis).
func (b *ChainBuilder) HeadHash() string {
	return b.headHash
}

// Append validates in against the zero-plaintext sanitizer, assigns the next
// contiguous sequence number and prev_hash, computes its canonical SHA-256
// EventHash, and advances the chain head.
func (b *ChainBuilder) Append(in EventInput) (AuditEvent, error) {
	if b.lastSeq == math.MaxInt64 {
		return AuditEvent{}, fmt.Errorf("%w: sequence overflow", ErrInvalidAuditEvent)
	}
	if err := ValidateEventInput(in); err != nil {
		return AuditEvent{}, err
	}
	norm := normalizeEventInput(in)
	ev := AuditEvent{
		Seq:                    b.lastSeq + 1,
		TenantID:               norm.TenantID,
		EventID:                norm.EventID,
		EventType:              norm.EventType,
		OccurredAt:             norm.OccurredAt,
		ActorID:                norm.ActorID,
		ActorRole:              norm.ActorRole,
		ComputerID:             norm.ComputerID,
		Action:                 norm.Action,
		Outcome:                norm.Outcome,
		PolicyVersion:          norm.PolicyVersion,
		NetworkMode:            norm.NetworkMode,
		DomainClass:            norm.DomainClass,
		TargetHost:             norm.TargetHost,
		ModelSource:            norm.ModelSource,
		ModelID:                norm.ModelID,
		BytesSent:              norm.BytesSent,
		BytesReceived:          norm.BytesReceived,
		LocalTokens:            norm.LocalTokens,
		PoolTokens:             norm.PoolTokens,
		CloudTokens:            norm.CloudTokens,
		RedactedTotal:          norm.RedactedTotal,
		RedactedCategoryCounts: norm.RedactedCategoryCounts,
		AirgapLocked:           norm.AirgapLocked,
		Attributes:             norm.Attributes,
		PrevHash:               b.headHash,
	}
	digest, err := ComputeEventHash(ev)
	if err != nil {
		return AuditEvent{}, err
	}
	ev.EventHash = digest
	b.lastSeq = ev.Seq
	b.headHash = ev.EventHash
	return ev, nil
}

// ChainVerificationResult reports the outcome of verifying a SHA-256 audit chain.
type ChainVerificationResult struct {
	Valid           bool   `json:"valid"`
	CheckedEvents   int    `json:"checked_events"`
	FirstSeq        int64  `json:"first_seq"`
	LastSeq         int64  `json:"last_seq"`
	FirstPrevHash   string `json:"first_prev_hash"`
	HeadHash        string `json:"head_hash"`
	FirstInvalidSeq int64  `json:"first_invalid_seq,omitempty"`
	ObservedSeq     int64  `json:"observed_seq,omitempty"`
	FailureIndex    int    `json:"failure_index,omitempty"`
	Reason          string `json:"reason,omitempty"`
	Detail          string `json:"detail,omitempty"`
}

// VerifyChain verifies a full SHA-256 audit ledger starting from genesis
// (seq=1, prev_hash=64*'0'). Any single-byte tampering, row deletion, row
// insertion, or reordering is detected with FirstInvalidSeq identifying the
// first anomalous sequence position.
func VerifyChain(events []AuditEvent) ChainVerificationResult {
	if len(events) == 0 {
		return ChainVerificationResult{
			Valid:         true,
			CheckedEvents: 0,
			FirstSeq:      0,
			LastSeq:       0,
			FirstPrevHash: GenesisPrevHash,
			HeadHash:      GenesisPrevHash,
		}
	}
	return VerifyChainFrom(events, 1, GenesisPrevHash)
}

// VerifyChainFrom verifies a contiguous slice of AuditEvents anchored at
// expectedFirstSeq and expectedFirstPrevHash.
func VerifyChainFrom(events []AuditEvent, expectedFirstSeq int64, expectedFirstPrevHash string) ChainVerificationResult {
	return verifyAndAggregate(events, expectedFirstSeq, expectedFirstPrevHash, &ComplianceSummary{})
}

func verifyAndAggregate(events []AuditEvent, expectedFirstSeq int64, expectedFirstPrevHash string, summary *ComplianceSummary) ChainVerificationResult {
	summary.RedactedCategoryCounts = make(map[string]int)
	if len(events) == 0 {
		return ChainVerificationResult{
			Valid:         true,
			CheckedEvents: 0,
			FirstSeq:      0,
			LastSeq:       0,
			FirstPrevHash: expectedFirstPrevHash,
			HeadHash:      expectedFirstPrevHash,
		}
	}
	if expectedFirstSeq < 1 {
		return ChainVerificationResult{
			Valid:           false,
			FirstInvalidSeq: 1,
			ObservedSeq:     events[0].Seq,
			FailureIndex:    0,
			Reason:          "invalid_anchor_seq",
			Detail:          fmt.Sprintf("expectedFirstSeq must be >= 1, got %d", expectedFirstSeq),
		}
	}
	if expectedFirstSeq == 1 && expectedFirstPrevHash != GenesisPrevHash {
		return ChainVerificationResult{
			Valid:           false,
			FirstInvalidSeq: 1,
			ObservedSeq:     events[0].Seq,
			FailureIndex:    0,
			Reason:          "invalid_genesis_prev_hash",
			Detail:          "seq=1 must anchor to 64 zero characters",
		}
	}
	if !sha256HexPattern.MatchString(expectedFirstPrevHash) {
		return ChainVerificationResult{
			Valid:           false,
			FirstInvalidSeq: expectedFirstSeq,
			ObservedSeq:     events[0].Seq,
			FailureIndex:    0,
			Reason:          "invalid_anchor_prev_hash",
			Detail:          "expectedFirstPrevHash must be 64 lowercase hex characters",
		}
	}

	wantSeq := expectedFirstSeq
	wantPrev := expectedFirstPrevHash
	for i, ev := range events {
		if ev.Seq != wantSeq {
			return ChainVerificationResult{
				Valid:           false,
				CheckedEvents:   i,
				FirstSeq:        events[0].Seq,
				LastSeq:         lastValidSeq(events, i),
				FirstPrevHash:   events[0].PrevHash,
				HeadHash:        wantPrev,
				FirstInvalidSeq: wantSeq,
				ObservedSeq:     ev.Seq,
				FailureIndex:    i,
				Reason:          "sequence_mismatch",
				Detail:          fmt.Sprintf("at index %d: expected seq %d, got seq %d", i, wantSeq, ev.Seq),
			}
		}
		if ev.PrevHash != wantPrev {
			return ChainVerificationResult{
				Valid:           false,
				CheckedEvents:   i,
				FirstSeq:        events[0].Seq,
				LastSeq:         lastValidSeq(events, i),
				FirstPrevHash:   events[0].PrevHash,
				HeadHash:        wantPrev,
				FirstInvalidSeq: ev.Seq,
				ObservedSeq:     ev.Seq,
				FailureIndex:    i,
				Reason:          "prev_hash_mismatch",
				Detail:          fmt.Sprintf("seq %d prev_hash mismatch", ev.Seq),
			}
		}
		if !sha256HexPattern.MatchString(ev.EventHash) {
			return ChainVerificationResult{
				Valid:           false,
				CheckedEvents:   i,
				FirstSeq:        events[0].Seq,
				LastSeq:         lastValidSeq(events, i),
				FirstPrevHash:   events[0].PrevHash,
				HeadHash:        wantPrev,
				FirstInvalidSeq: ev.Seq,
				ObservedSeq:     ev.Seq,
				FailureIndex:    i,
				Reason:          "malformed_event_hash",
				Detail:          fmt.Sprintf("seq %d event_hash is not 64 lowercase hex characters", ev.Seq),
			}
		}
		computed, err := ComputeEventHash(ev)
		if err != nil {
			return ChainVerificationResult{
				Valid:           false,
				CheckedEvents:   i,
				FirstSeq:        events[0].Seq,
				LastSeq:         lastValidSeq(events, i),
				FirstPrevHash:   events[0].PrevHash,
				HeadHash:        wantPrev,
				FirstInvalidSeq: ev.Seq,
				ObservedSeq:     ev.Seq,
				FailureIndex:    i,
				Reason:          "hash_computation_failed",
				Detail:          err.Error(),
			}
		}
		if !strings.EqualFold(computed, ev.EventHash) || computed != ev.EventHash {
			return ChainVerificationResult{
				Valid:           false,
				CheckedEvents:   i,
				FirstSeq:        events[0].Seq,
				LastSeq:         lastValidSeq(events, i),
				FirstPrevHash:   events[0].PrevHash,
				HeadHash:        wantPrev,
				FirstInvalidSeq: ev.Seq,
				ObservedSeq:     ev.Seq,
				FailureIndex:    i,
				Reason:          "event_hash_mismatch",
				Detail:          fmt.Sprintf("seq %d canonical SHA-256 digest mismatch", ev.Seq),
			}
		}
		if err := ValidateEventNoSensitivePlaintext(ev); err != nil {
			reason := "invalid_audit_event"
			if errors.Is(err, ErrSensitivePlaintextRejected) {
				reason = "sensitive_plaintext_violation"
			}
			return ChainVerificationResult{
				Valid:           false,
				CheckedEvents:   i,
				FirstSeq:        events[0].Seq,
				LastSeq:         lastValidSeq(events, i),
				FirstPrevHash:   events[0].PrevHash,
				HeadHash:        wantPrev,
				FirstInvalidSeq: ev.Seq,
				ObservedSeq:     ev.Seq,
				FailureIndex:    i,
				Reason:          reason,
				Detail:          fmt.Sprintf("seq %d failed event validation: %v", ev.Seq, err),
			}
		}
		if !summary.addEvent(ev) || (i+1 < len(events) && wantSeq == math.MaxInt64) {
			return ChainVerificationResult{
				CheckedEvents: i, FirstSeq: events[0].Seq, LastSeq: lastValidSeq(events, i),
				FirstPrevHash: events[0].PrevHash, HeadHash: wantPrev, FirstInvalidSeq: ev.Seq,
				ObservedSeq: ev.Seq, FailureIndex: i, Reason: "counter_overflow",
				Detail: fmt.Sprintf("seq %d: audit counter overflow", ev.Seq),
			}
		}
		if i+1 < len(events) {
			wantSeq++
		}
		wantPrev = ev.EventHash
	}

	return ChainVerificationResult{
		Valid:         true,
		CheckedEvents: len(events),
		FirstSeq:      events[0].Seq,
		LastSeq:       events[len(events)-1].Seq,
		FirstPrevHash: events[0].PrevHash,
		HeadHash:      events[len(events)-1].EventHash,
	}
}

// VerifyChainWithProof verifies events against an IntegrityProof envelope,
// catching head/tail truncation and anchor tampering in addition to interior
// chain corruption.
func VerifyChainWithProof(events []AuditEvent, proof IntegrityProof) ChainVerificationResult {
	if proof.HashAlgorithm != "" && proof.HashAlgorithm != HashAlgorithmSHA256 {
		return ChainVerificationResult{
			Valid:           false,
			FirstInvalidSeq: maxInt64(proof.FirstSeq, 1),
			Reason:          "unsupported_hash_algorithm",
			Detail:          fmt.Sprintf("unsupported hash algorithm %q", proof.HashAlgorithm),
		}
	}
	if len(events) == 0 {
		if proof.EventCount != 0 || proof.FirstSeq != 0 || proof.LastSeq != 0 {
			return ChainVerificationResult{
				Valid:           false,
				FirstInvalidSeq: maxInt64(proof.FirstSeq, 1),
				Reason:          "truncated_chain",
				Detail:          fmt.Sprintf("proof claims %d events (seq %d..%d) but 0 events present", proof.EventCount, proof.FirstSeq, proof.LastSeq),
			}
		}
		expectedPrev := proof.FirstPrevHash
		if expectedPrev == "" {
			expectedPrev = GenesisPrevHash
		}
		expectedHead := proof.HeadHash
		if expectedHead == "" {
			expectedHead = expectedPrev
		}
		if expectedHead != expectedPrev {
			return ChainVerificationResult{
				Valid:           false,
				FirstInvalidSeq: 1,
				Reason:          "head_hash_mismatch",
				Detail:          "empty chain proof has mismatched first_prev_hash and head_hash",
			}
		}
		return ChainVerificationResult{
			Valid:         true,
			CheckedEvents: 0,
			FirstSeq:      0,
			LastSeq:       0,
			FirstPrevHash: expectedPrev,
			HeadHash:      expectedHead,
		}
	}

	res := VerifyChainFrom(events, proof.FirstSeq, proof.FirstPrevHash)
	if !res.Valid {
		return res
	}
	if proof.EventCount != 0 && proof.EventCount != len(events) {
		return ChainVerificationResult{
			Valid:           false,
			CheckedEvents:   len(events),
			FirstSeq:        res.FirstSeq,
			LastSeq:         res.LastSeq,
			FirstPrevHash:   res.FirstPrevHash,
			HeadHash:        res.HeadHash,
			FirstInvalidSeq: res.LastSeq + 1,
			Reason:          "event_count_mismatch",
			Detail:          fmt.Sprintf("proof event_count=%d, got %d events", proof.EventCount, len(events)),
		}
	}
	if res.LastSeq != proof.LastSeq {
		firstBad := res.LastSeq + 1
		if proof.LastSeq < res.LastSeq {
			firstBad = proof.LastSeq + 1
		}
		return ChainVerificationResult{
			Valid:           false,
			CheckedEvents:   len(events),
			FirstSeq:        res.FirstSeq,
			LastSeq:         res.LastSeq,
			FirstPrevHash:   res.FirstPrevHash,
			HeadHash:        res.HeadHash,
			FirstInvalidSeq: firstBad,
			Reason:          "last_seq_mismatch",
			Detail:          fmt.Sprintf("proof last_seq=%d, got %d", proof.LastSeq, res.LastSeq),
		}
	}
	if res.HeadHash != proof.HeadHash {
		return ChainVerificationResult{
			Valid:           false,
			CheckedEvents:   len(events),
			FirstSeq:        res.FirstSeq,
			LastSeq:         res.LastSeq,
			FirstPrevHash:   res.FirstPrevHash,
			HeadHash:        res.HeadHash,
			FirstInvalidSeq: res.LastSeq,
			Reason:          "head_hash_mismatch",
			Detail:          "proof head_hash does not match final event_hash",
		}
	}
	return res
}

// BuildIntegrityProof derives an IntegrityProof from a slice of AuditEvents.
func BuildIntegrityProof(events []AuditEvent) IntegrityProof {
	if len(events) == 0 {
		return IntegrityProof{
			HashAlgorithm: HashAlgorithmSHA256,
			EventCount:    0,
			FirstSeq:      0,
			LastSeq:       0,
			FirstPrevHash: GenesisPrevHash,
			HeadHash:      GenesisPrevHash,
		}
	}
	return IntegrityProof{
		HashAlgorithm: HashAlgorithmSHA256,
		EventCount:    len(events),
		FirstSeq:      events[0].Seq,
		LastSeq:       events[len(events)-1].Seq,
		FirstPrevHash: events[0].PrevHash,
		HeadHash:      events[len(events)-1].EventHash,
	}
}

func lastValidSeq(events []AuditEvent, idx int) int64 {
	if idx <= 0 || idx > len(events) {
		return 0
	}
	return events[idx-1].Seq
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
