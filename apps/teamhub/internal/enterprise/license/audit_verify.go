package license

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// AuditExportSchemaV1 identifies the exported compliance audit JSON format.
	AuditExportSchemaV1 = "lingerx.audit.export/v1"
	// GenesisEventHash is the prev_hash anchor of chain_seq = 1.
	GenesisEventHash = "0000000000000000000000000000000000000000000000000000000000000000"
	// AuditVerifyStatusValid is emitted when offline SHA-256 chain verification succeeds.
	AuditVerifyStatusValid = "CHAIN VALID"
	// AuditVerifyStatusInvalid is emitted when offline SHA-256 chain verification fails.
	AuditVerifyStatusInvalid = "CHAIN INVALID"
)

// Sentinel errors returned by offline compliance audit verification.
var (
	ErrAuditReportMalformed = errors.New("malformed compliance audit export report")
	ErrAuditChainBroken     = errors.New("compliance audit hash chain verification failed")
)

// AuditEventRecord represents one append-only hash-chained enterprise audit event
// as stored in enterprise_audit_events and exported in compliance JSON reports.
type AuditEventRecord struct {
	ID             string          `json:"id"`
	OrgID          string          `json:"org_id"`
	TenantID       string          `json:"tenant_id"`
	ChainSeq       int64           `json:"chain_seq"`
	OccurredAt     time.Time       `json:"occurred_at"`
	Category       string          `json:"category"`
	Action         string          `json:"action"`
	Outcome        string          `json:"outcome"`
	Severity       string          `json:"severity"`
	ActorAccountID string          `json:"actor_account_id,omitempty"`
	ActorActorID   string          `json:"actor_actor_id,omitempty"`
	ActorEmail     string          `json:"actor_email,omitempty"`
	ActorRole      string          `json:"actor_role,omitempty"`
	TargetType     string          `json:"target_type,omitempty"`
	TargetID       string          `json:"target_id,omitempty"`
	RequestID      string          `json:"request_id,omitempty"`
	ClientIP       string          `json:"client_ip,omitempty"`
	UserAgent      string          `json:"user_agent,omitempty"`
	Metadata       json.RawMessage `json:"metadata,omitempty"`
	PrevHash       string          `json:"prev_hash"`
	EventHash      string          `json:"event_hash"`
}

// AuditExportReport is the self-contained JSON compliance audit export verified
// offline by lingerx-license-tool verify-audit.
type AuditExportReport struct {
	Schema        string             `json:"schema"`
	OrgID         string             `json:"org_id"`
	TenantID      string             `json:"tenant_id"`
	ExportedAt    time.Time          `json:"exported_at"`
	FromSeq       int64              `json:"from_seq"`
	ToSeq         int64              `json:"to_seq"`
	EventCount    int                `json:"event_count"`
	StartPrevHash string             `json:"start_prev_hash"`
	HeadEventHash string             `json:"head_event_hash"`
	ReportSHA256  string             `json:"report_sha256,omitempty"`
	Events        []AuditEventRecord `json:"events"`
}

// AuditVerifyOptions optionally pins expected organization or head hash values.
type AuditVerifyOptions struct {
	ExpectedOrgID    string
	ExpectedHeadHash string
}

// AuditVerifyResult summarizes an offline hash-chain verification run.
type AuditVerifyResult struct {
	Valid         bool   `json:"valid"`
	Status        string `json:"status,omitempty"`
	Schema        string `json:"schema"`
	OrgID         string `json:"org_id"`
	TenantID      string `json:"tenant_id"`
	EventCount    int    `json:"event_count"`
	FromSeq       int64  `json:"from_seq"`
	ToSeq         int64  `json:"to_seq"`
	HeadEventHash string `json:"head_event_hash"`
	ReportSHA256  string `json:"report_sha256,omitempty"`
	FailedSeq     int64  `json:"failed_seq,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

type canonicalAuditEventPayload struct {
	ID             string          `json:"id"`
	OrgID          string          `json:"org_id"`
	TenantID       string          `json:"tenant_id"`
	ChainSeq       int64           `json:"chain_seq"`
	OccurredAt     string          `json:"occurred_at"`
	Category       string          `json:"category"`
	Action         string          `json:"action"`
	Outcome        string          `json:"outcome"`
	Severity       string          `json:"severity"`
	ActorAccountID string          `json:"actor_account_id"`
	ActorActorID   string          `json:"actor_actor_id"`
	ActorEmail     string          `json:"actor_email"`
	ActorRole      string          `json:"actor_role"`
	TargetType     string          `json:"target_type"`
	TargetID       string          `json:"target_id"`
	RequestID      string          `json:"request_id"`
	ClientIP       string          `json:"client_ip"`
	UserAgent      string          `json:"user_agent"`
	Metadata       json.RawMessage `json:"metadata"`
	PrevHash       string          `json:"prev_hash"`
}

// ComputeAuditEventHash computes the canonical lowercase hex SHA-256 hash of a
// single audit event record chained to rec.PrevHash.
func ComputeAuditEventHash(rec AuditEventRecord) (string, error) {
	if strings.TrimSpace(rec.ID) == "" || strings.TrimSpace(rec.OrgID) == "" || rec.ChainSeq < 1 {
		return "", fmt.Errorf("%w: audit event requires id, org_id, and positive chain_seq", ErrAuditReportMalformed)
	}
	if rec.OccurredAt.IsZero() {
		return "", fmt.Errorf("%w: audit event %d missing occurred_at", ErrAuditReportMalformed, rec.ChainSeq)
	}
	canonicalMeta, err := canonicalizeJSONObject(rec.Metadata)
	if err != nil {
		return "", fmt.Errorf("%w: audit event %d metadata: %w", ErrAuditReportMalformed, rec.ChainSeq, err)
	}
	payload := canonicalAuditEventPayload{
		ID:             rec.ID,
		OrgID:          rec.OrgID,
		TenantID:       rec.TenantID,
		ChainSeq:       rec.ChainSeq,
		OccurredAt:     rec.OccurredAt.UTC().Format(time.RFC3339Nano),
		Category:       rec.Category,
		Action:         rec.Action,
		Outcome:        rec.Outcome,
		Severity:       rec.Severity,
		ActorAccountID: rec.ActorAccountID,
		ActorActorID:   rec.ActorActorID,
		ActorEmail:     rec.ActorEmail,
		ActorRole:      rec.ActorRole,
		TargetType:     rec.TargetType,
		TargetID:       rec.TargetID,
		RequestID:      rec.RequestID,
		ClientIP:       rec.ClientIP,
		UserAgent:      rec.UserAgent,
		Metadata:       canonicalMeta,
		PrevHash:       strings.ToLower(rec.PrevHash),
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("marshal canonical audit event: %w", err)
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:]), nil
}

type canonicalAuditReportEnvelope struct {
	Schema        string   `json:"schema"`
	OrgID         string   `json:"org_id"`
	TenantID      string   `json:"tenant_id"`
	ExportedAt    string   `json:"exported_at"`
	FromSeq       int64    `json:"from_seq"`
	ToSeq         int64    `json:"to_seq"`
	EventCount    int      `json:"event_count"`
	StartPrevHash string   `json:"start_prev_hash"`
	HeadEventHash string   `json:"head_event_hash"`
	EventHashes   []string `json:"event_hashes"`
}

// ComputeAuditReportSHA256 computes the canonical SHA-256 digest of a compliance
// audit export envelope and its ordered event hashes.
func ComputeAuditReportSHA256(report AuditExportReport) (string, error) {
	hashes := make([]string, len(report.Events))
	for i, ev := range report.Events {
		hashes[i] = strings.ToLower(ev.EventHash)
	}
	env := canonicalAuditReportEnvelope{
		Schema:        report.Schema,
		OrgID:         report.OrgID,
		TenantID:      report.TenantID,
		ExportedAt:    report.ExportedAt.UTC().Format(time.RFC3339Nano),
		FromSeq:       report.FromSeq,
		ToSeq:         report.ToSeq,
		EventCount:    report.EventCount,
		StartPrevHash: strings.ToLower(report.StartPrevHash),
		HeadEventHash: strings.ToLower(report.HeadEventHash),
		EventHashes:   hashes,
	}
	encoded, err := json.Marshal(env)
	if err != nil {
		return "", fmt.Errorf("marshal canonical audit report digest input: %w", err)
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:]), nil
}

// VerifyAuditExportJSON decodes and offline-verifies a compliance audit export JSON document.
func VerifyAuditExportJSON(raw []byte, opts AuditVerifyOptions) (AuditVerifyResult, error) {
	var report AuditExportReport
	if err := decodeStrictJSON(raw, &report); err != nil {
		return AuditVerifyResult{
			Valid:  false,
			Status: AuditVerifyStatusInvalid,
			Reason: err.Error(),
		}, fmt.Errorf("%w: %w", ErrAuditReportMalformed, err)
	}
	return VerifyAuditExportReport(report, opts)
}

// VerifyAuditExportReport offline-verifies every hash link, sequence number,
// organization binding, and overall digest of an exported compliance audit report.
func VerifyAuditExportReport(report AuditExportReport, opts AuditVerifyOptions) (AuditVerifyResult, error) {
	result := AuditVerifyResult{
		Schema:        report.Schema,
		OrgID:         report.OrgID,
		TenantID:      report.TenantID,
		EventCount:    len(report.Events),
		FromSeq:       report.FromSeq,
		ToSeq:         report.ToSeq,
		HeadEventHash: report.HeadEventHash,
	}
	fail := func(seq int64, reason string) (AuditVerifyResult, error) {
		result.Valid = false
		result.Status = AuditVerifyStatusInvalid
		result.FailedSeq = seq
		result.Reason = reason
		return result, fmt.Errorf("%w: %s", ErrAuditChainBroken, reason)
	}

	if report.Schema != AuditExportSchemaV1 {
		return fail(0, fmt.Sprintf("unsupported audit export schema %q", report.Schema))
	}
	if strings.TrimSpace(report.OrgID) == "" {
		return fail(0, "missing org_id")
	}
	if expected := strings.TrimSpace(opts.ExpectedOrgID); expected != "" && report.OrgID != expected {
		return fail(0, fmt.Sprintf("org_id %q does not match expected %q", report.OrgID, expected))
	}
	if report.EventCount != len(report.Events) {
		return fail(0, fmt.Sprintf("event_count header %d disagrees with %d events", report.EventCount, len(report.Events)))
	}

	if len(report.Events) == 0 {
		if report.FromSeq != 0 || report.ToSeq != 0 {
			return fail(0, "empty export must have from_seq=0 and to_seq=0")
		}
		if expectedHead := strings.TrimSpace(opts.ExpectedHeadHash); expectedHead != "" && !equalHashHex(report.HeadEventHash, expectedHead) {
			return fail(0, fmt.Sprintf("head_event_hash %q does not match expected %q", report.HeadEventHash, expectedHead))
		}
	} else {
		if report.Events[0].ChainSeq != report.FromSeq {
			return fail(report.Events[0].ChainSeq, fmt.Sprintf("first event chain_seq %d disagrees with from_seq %d", report.Events[0].ChainSeq, report.FromSeq))
		}
		lastEvent := report.Events[len(report.Events)-1]
		if lastEvent.ChainSeq != report.ToSeq {
			return fail(lastEvent.ChainSeq, fmt.Sprintf("last event chain_seq %d disagrees with to_seq %d", lastEvent.ChainSeq, report.ToSeq))
		}
		expectedPrev := strings.ToLower(report.StartPrevHash)
		if !isHexSHA256(expectedPrev) {
			return fail(report.Events[0].ChainSeq, "invalid start_prev_hash")
		}
		if report.FromSeq == 1 && !equalHashHex(expectedPrev, GenesisEventHash) {
			return fail(1, "chain_seq 1 must anchor to genesis prev_hash")
		}
		for i, ev := range report.Events {
			expectedSeq := report.FromSeq + int64(i)
			if ev.ChainSeq != expectedSeq {
				return fail(ev.ChainSeq, fmt.Sprintf("sequence gap at index %d: got %d, want %d", i, ev.ChainSeq, expectedSeq))
			}
			if ev.OrgID != report.OrgID {
				return fail(ev.ChainSeq, fmt.Sprintf("event org_id %q does not match report org_id %q", ev.OrgID, report.OrgID))
			}
			if report.TenantID != "" && ev.TenantID != report.TenantID {
				return fail(ev.ChainSeq, fmt.Sprintf("event tenant_id %q does not match report tenant_id %q", ev.TenantID, report.TenantID))
			}
			if !isHexSHA256(ev.PrevHash) || !equalHashHex(ev.PrevHash, expectedPrev) {
				return fail(ev.ChainSeq, fmt.Sprintf("prev_hash mismatch at chain_seq %d", ev.ChainSeq))
			}
			computed, err := ComputeAuditEventHash(ev)
			if err != nil {
				return fail(ev.ChainSeq, err.Error())
			}
			if !isHexSHA256(ev.EventHash) || !equalHashHex(ev.EventHash, computed) {
				return fail(ev.ChainSeq, fmt.Sprintf("event_hash mismatch at chain_seq %d (tampered content)", ev.ChainSeq))
			}
			expectedPrev = computed
		}
		if !equalHashHex(report.HeadEventHash, expectedPrev) {
			return fail(lastEvent.ChainSeq, "head_event_hash does not match final event_hash")
		}
		if expectedHead := strings.TrimSpace(opts.ExpectedHeadHash); expectedHead != "" && !equalHashHex(expectedPrev, expectedHead) {
			return fail(lastEvent.ChainSeq, fmt.Sprintf("head_event_hash %q does not match expected %q", expectedPrev, expectedHead))
		}
	}

	reportDigest, err := ComputeAuditReportSHA256(report)
	if err != nil {
		return fail(0, err.Error())
	}
	if report.ReportSHA256 != "" && !equalHashHex(report.ReportSHA256, reportDigest) {
		return fail(0, "report_sha256 digest mismatch (tampered report metadata)")
	}
	result.ReportSHA256 = reportDigest
	result.Valid = true
	result.Status = AuditVerifyStatusValid
	return result, nil
}

func canonicalizeJSONObject(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage(`{}`), nil
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		return json.RawMessage(`{}`), nil
	}
	canonical, err := json.Marshal(obj)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(canonical), nil
}

func isHexSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func equalHashHex(a, b string) bool {
	la := strings.ToLower(strings.TrimSpace(a))
	lb := strings.ToLower(strings.TrimSpace(b))
	if len(la) != len(lb) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(la), []byte(lb)) == 1
}
