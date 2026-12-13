// Package audit implements LingerX's tamper-evident SHA-256 hash-chained
// enterprise compliance ledger, zero-plaintext sanitizer, zero-exfiltration
// verdict engine, and JSON/CSV/zero-external-HTML compliance report exporters.
package audit

import (
	"errors"
	"strings"
	"time"
)

const (
	// CanonicalSchemaVersion versions the canonical SHA-256 hash preimage so
	// offline verifiers (such as lingerx-license-tool verify-audit) can verify
	// exported chains deterministically.
	CanonicalSchemaVersion = "audit.v1"

	// ReportSchemaVersion versions the exported ComplianceReport JSON envelope.
	ReportSchemaVersion = "lingerx.audit_report.v1"

	// HashAlgorithmSHA256 names the cryptographic digest used by the ledger.
	HashAlgorithmSHA256 = "SHA-256"

	// DefaultVerifierCommand is embedded in JSON and HTML compliance reports
	// for offline verification with lingerx-license-tool.
	DefaultVerifierCommand = "lingerx-license-tool verify-audit --file <report.json>"

	// MaxAttributeValueBytes caps individual structured metadata values to
	// prevent raw prompt or response bodies from entering the audit ledger.
	MaxAttributeValueBytes = 256
	// MaxAttributesPerEvent caps the number of structured metadata entries.
	MaxAttributesPerEvent = 32
	// MaxShortFieldBytes caps short structured string fields such as action or model ID.
	MaxShortFieldBytes = 128
	// MaxHostBytes caps TargetHost length per RFC 1035.
	MaxHostBytes = 253
)

// GenesisPrevHash is the required prev_hash for sequence 1 (64 ASCII zeros).
var GenesisPrevHash = strings.Repeat("0", 64)

var (
	// ErrSensitivePlaintextRejected reports an audit event or attribute that
	// attempted to store raw prompts, credentials, tokens, secrets, or raw
	// matched entity values.
	ErrSensitivePlaintextRejected = errors.New("audit event rejected: sensitive plaintext or secret material is forbidden")
	// ErrInvalidAuditEvent reports a structurally invalid audit event.
	ErrInvalidAuditEvent = errors.New("invalid audit event")
	// ErrChainIntegrityViolation reports a broken SHA-256 audit hash chain.
	ErrChainIntegrityViolation = errors.New("audit hash chain integrity violation")
)

// DomainClass classifies the destination network tier of an auditable event.
type DomainClass string

const (
	// DomainClassNone denotes an internal control-plane or non-network event.
	DomainClassNone DomainClass = "none"
	// DomainClassLoopback denotes localhost / 127.0.0.0/8 / ::1 traffic.
	DomainClassLoopback DomainClass = "loopback"
	// DomainClassPrivateLAN denotes traffic to an authorized private LAN node.
	DomainClassPrivateLAN DomainClass = "private_lan"
	// DomainClassAllowlisted denotes traffic to an explicitly allowlisted external domain.
	DomainClassAllowlisted DomainClass = "allowlisted_domain"
	// DomainClassInternet denotes traffic targeting the public internet.
	DomainClassInternet DomainClass = "internet"
	// DomainClassMetadataBlocked denotes a blocked cloud IMDS or link-local probe.
	DomainClassMetadataBlocked DomainClass = "metadata_blocked"
)

// IsValid reports whether d is a recognized DomainClass.
func (d DomainClass) IsValid() bool {
	switch d {
	case DomainClassNone,
		DomainClassLoopback,
		DomainClassPrivateLAN,
		DomainClassAllowlisted,
		DomainClassInternet,
		DomainClassMetadataBlocked:
		return true
	default:
		return false
	}
}

// EventType identifies the auditable enterprise action category.
type EventType string

const (
	// EventTypeInferenceRequest records an AI inference dispatch with token counts only.
	EventTypeInferenceRequest EventType = "inference.request"
	// EventTypeAirlockDecision records a Privacy Airlock redaction/block decision (counts only).
	EventTypeAirlockDecision EventType = "airlock.decision"
	// EventTypeEgressAttempt records an outbound egress allow/block evaluation.
	EventTypeEgressAttempt EventType = "egress.attempt"
	// EventTypePolicyUpdated records an organization security policy version change.
	EventTypePolicyUpdated EventType = "policy.updated"
	// EventTypePolicyViolation records a blocked member attempt to violate Org Policy Lock.
	EventTypePolicyViolation EventType = "policy.violation"
	// EventTypeAirgapStateChange records an airgap lock activation or deactivation.
	EventTypeAirgapStateChange EventType = "airgap.state_change"
	// EventTypeMCPInvocation records an MCP server allow/block decision.
	EventTypeMCPInvocation EventType = "mcp.invocation"
	// EventTypeAuthEvent records an SSO/OIDC or administrative authentication event.
	EventTypeAuthEvent EventType = "auth.event"
	// EventTypeAuditExport records generation of a compliance report export.
	EventTypeAuditExport EventType = "audit.export"
)

// ComplianceVerdict is the formal compliance attestation computed over an
// audit ledger window.
type ComplianceVerdict string

const (
	// VerdictZeroExfiltrationVerified proves zero public internet bytes sent,
	// zero cloud tokens consumed, continuous airgap lock, and an unbroken
	// SHA-256 hash chain across the entire reporting window.
	VerdictZeroExfiltrationVerified ComplianceVerdict = "ZERO_EXFILTRATION_VERIFIED"
	// VerdictControlledEgressCompliant indicates an unbroken SHA-256 hash chain
	// where controlled egress, cloud usage, or non-continuous airgap occurred.
	VerdictControlledEgressCompliant ComplianceVerdict = "CONTROLLED_EGRESS_COMPLIANT"
	// VerdictChainIntegrityViolation indicates tampering, deletion, insertion,
	// reordering, or truncation in the SHA-256 hash chain.
	VerdictChainIntegrityViolation ComplianceVerdict = "CHAIN_INTEGRITY_VIOLATION"
)

// EventInput holds caller-supplied fields for appending one audit event before
// sequence numbering and SHA-256 hash chaining are applied.
type EventInput struct {
	TenantID               string            `json:"tenant_id"`
	EventID                string            `json:"event_id"`
	EventType              EventType         `json:"event_type"`
	OccurredAt             time.Time         `json:"occurred_at"`
	ActorID                string            `json:"actor_id"`
	ActorRole              string            `json:"actor_role,omitempty"`
	ComputerID             string            `json:"computer_id,omitempty"`
	Action                 string            `json:"action"`
	Outcome                string            `json:"outcome"`
	PolicyVersion          string            `json:"policy_version,omitempty"`
	NetworkMode            string            `json:"network_mode,omitempty"`
	DomainClass            DomainClass       `json:"domain_class"`
	TargetHost             string            `json:"target_host,omitempty"`
	ModelSource            string            `json:"model_source,omitempty"`
	ModelID                string            `json:"model_id,omitempty"`
	BytesSent              int64             `json:"bytes_sent"`
	BytesReceived          int64             `json:"bytes_received"`
	LocalTokens            int64             `json:"local_tokens"`
	PoolTokens             int64             `json:"pool_tokens"`
	CloudTokens            int64             `json:"cloud_tokens"`
	RedactedTotal          int               `json:"redacted_total"`
	RedactedCategoryCounts map[string]int    `json:"redacted_category_counts,omitempty"`
	AirgapLocked           bool              `json:"airgap_locked"`
	Attributes             map[string]string `json:"attributes,omitempty"`
}

// AuditEvent is one immutable, hash-chained, zero-plaintext compliance record.
type AuditEvent struct {
	Seq                    int64             `json:"seq"`
	TenantID               string            `json:"tenant_id"`
	EventID                string            `json:"event_id"`
	EventType              EventType         `json:"event_type"`
	OccurredAt             time.Time         `json:"occurred_at"`
	ActorID                string            `json:"actor_id"`
	ActorRole              string            `json:"actor_role,omitempty"`
	ComputerID             string            `json:"computer_id,omitempty"`
	Action                 string            `json:"action"`
	Outcome                string            `json:"outcome"`
	PolicyVersion          string            `json:"policy_version,omitempty"`
	NetworkMode            string            `json:"network_mode,omitempty"`
	DomainClass            DomainClass       `json:"domain_class"`
	TargetHost             string            `json:"target_host,omitempty"`
	ModelSource            string            `json:"model_source,omitempty"`
	ModelID                string            `json:"model_id,omitempty"`
	BytesSent              int64             `json:"bytes_sent"`
	BytesReceived          int64             `json:"bytes_received"`
	LocalTokens            int64             `json:"local_tokens"`
	PoolTokens             int64             `json:"pool_tokens"`
	CloudTokens            int64             `json:"cloud_tokens"`
	RedactedTotal          int               `json:"redacted_total"`
	RedactedCategoryCounts map[string]int    `json:"redacted_category_counts,omitempty"`
	AirgapLocked           bool              `json:"airgap_locked"`
	Attributes             map[string]string `json:"attributes,omitempty"`
	PrevHash               string            `json:"prev_hash"`
	EventHash              string            `json:"event_hash"`
}

// IntegrityProof anchors a contiguous slice of AuditEvents for offline
// cryptographic verification by lingerx-license-tool verify-audit.
type IntegrityProof struct {
	HashAlgorithm string `json:"hash_algorithm"`
	EventCount    int    `json:"event_count"`
	FirstSeq      int64  `json:"first_seq"`
	LastSeq       int64  `json:"last_seq"`
	FirstPrevHash string `json:"first_prev_hash"`
	HeadHash      string `json:"head_hash"`
}

// ReportMeta describes the reporting window and provenance of an exported
// compliance report.
type ReportMeta struct {
	SchemaVersion    string    `json:"schema_version"`
	ReportID         string    `json:"report_id"`
	TenantID         string    `json:"tenant_id"`
	OrganizationName string    `json:"organization_name,omitempty"`
	GeneratedAt      time.Time `json:"generated_at"`
	WindowStart      time.Time `json:"window_start"`
	WindowEnd        time.Time `json:"window_end"`
	PolicyVersion    string    `json:"policy_version,omitempty"`
	VerifierCLI      string    `json:"verifier_cli"`
}

// ComplianceSummary aggregates tamper-verification status, airgap continuity,
// egress volume, token origin breakdown, and sensitive-data redaction counts.
type ComplianceSummary struct {
	Verdict                     ComplianceVerdict `json:"verdict"`
	VerdictReasons              []string          `json:"verdict_reasons,omitempty"`
	ChainVerified               bool              `json:"chain_verified"`
	FirstInvalidSeq             int64             `json:"first_invalid_seq,omitempty"`
	VerificationError           string            `json:"verification_error,omitempty"`
	AirgapLockContinuous        bool              `json:"airgap_lock_continuous"`
	UnallowlistedInternetEgress bool              `json:"unallowlisted_internet_egress"`
	TotalEvents                 int               `json:"total_events"`
	InternetBytesSent           int64             `json:"internet_bytes_sent"`
	AllowlistedBytesSent        int64             `json:"allowlisted_bytes_sent"`
	PrivateLANBytesSent         int64             `json:"private_lan_bytes_sent"`
	LoopbackBytesSent           int64             `json:"loopback_bytes_sent"`
	BlockedEgressCount          int               `json:"blocked_egress_count"`
	LocalTokens                 int64             `json:"local_tokens"`
	PoolTokens                  int64             `json:"pool_tokens"`
	CloudTokens                 int64             `json:"cloud_tokens"`
	TotalRedacted               int               `json:"total_redacted"`
	RedactedCategoryCounts      map[string]int    `json:"redacted_category_counts"`
}

// ComplianceReport is the canonical JSON compliance export envelope compatible
// with lingerx-license-tool verify-audit.
type ComplianceReport struct {
	ReportMeta     ReportMeta        `json:"report_meta"`
	Summary        ComplianceSummary `json:"summary"`
	Events         []AuditEvent      `json:"events"`
	IntegrityProof IntegrityProof    `json:"integrity_proof"`
}
