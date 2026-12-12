// Package privacy implements the local Privacy Airlock: hybrid sensitive-data
// detection, 3-tier policy enforcement, volatile session-scoped reversible
// pseudonymization, chunk-boundary-safe SSE/stream re-hydration, and HTTP
// reverse-proxy middleware for OpenAI and Anthropic inference payloads.
package privacy

import (
	"strings"
	"sync"
	"time"
)

// EntityCategory identifies the class of sensitive data matched by a detector.
type EntityCategory string

const (
	// CategoryAPIKey matches provider API keys and access tokens.
	CategoryAPIKey EntityCategory = "API_KEY"
	// CategoryPrivateKey matches PEM-encoded private keys.
	CategoryPrivateKey EntityCategory = "PRIVATE_KEY"
	// CategoryJWT matches JSON Web Tokens.
	CategoryJWT EntityCategory = "JWT"
	// CategoryBearerToken matches Bearer and Basic authentication tokens.
	CategoryBearerToken EntityCategory = "BEARER_TOKEN"
	// CategoryInternalIP matches RFC1918 and CGNAT/Tailscale private IPv4 addresses.
	CategoryInternalIP EntityCategory = "INTERNAL_IP"
	// CategoryEmail matches email addresses.
	CategoryEmail EntityCategory = "EMAIL"
	// CategoryPhone matches telephone numbers.
	CategoryPhone EntityCategory = "PHONE"
	// CategoryCreditCard matches Luhn-valid payment card numbers.
	CategoryCreditCard EntityCategory = "CREDIT_CARD"
	// CategorySSN matches US Social Security Numbers.
	CategorySSN EntityCategory = "SSN"
	// CategorySecret matches high-entropy secrets and named credential assignments.
	CategorySecret EntityCategory = "SECRET"
	// CategoryPerson matches personal names detected by the local classifier or glossary.
	CategoryPerson EntityCategory = "PERSON"
	// CategoryCompany matches company or organization names detected by the classifier or glossary.
	CategoryCompany EntityCategory = "COMPANY"
	// CategoryCustomTerm matches user-defined glossary codenames or confidential terms.
	CategoryCustomTerm EntityCategory = "CUSTOM_TERM"
	// CategorySourceCode matches proprietary source blocks flagged as high risk.
	CategorySourceCode EntityCategory = "SOURCE_CODE"
	// CategoryContract matches confidential contract excerpts flagged as high risk.
	CategoryContract EntityCategory = "CONTRACT"
)

// PlaceholderPrefix returns the canonical placeholder prefix for a category.
func (c EntityCategory) PlaceholderPrefix() string {
	switch c {
	case CategoryPerson:
		return "PERSON"
	case CategoryCompany:
		return "COMPANY"
	case CategoryInternalIP:
		return "INTERNAL_IP"
	case CategoryEmail:
		return "EMAIL"
	case CategoryPhone:
		return "PHONE"
	case CategoryCreditCard:
		return "CREDIT_CARD"
	case CategorySSN:
		return "SSN"
	case CategoryPrivateKey:
		return "PRIVATE_KEY"
	case CategoryJWT:
		return "JWT"
	case CategoryAPIKey, CategoryBearerToken, CategorySecret:
		return "SECRET"
	case CategoryCustomTerm:
		return "CUSTOM_TERM"
	case CategorySourceCode:
		return "SOURCE_CODE"
	case CategoryContract:
		return "CONTRACT"
	default:
		return "SECRET"
	}
}

// RiskLevel classifies the severity of a detected finding.
type RiskLevel string

const (
	// RiskLow marks benign or low-impact matches.
	RiskLow RiskLevel = "low"
	// RiskMedium marks personal or internal infrastructure identifiers.
	RiskMedium RiskLevel = "medium"
	// RiskHigh marks credentials, tokens, financial numbers, or sensitive secrets.
	RiskHigh RiskLevel = "high"
	// RiskCritical marks private keys, critical secrets, or restricted contracts/source.
	RiskCritical RiskLevel = "critical"
)

func riskRank(level RiskLevel) int {
	switch level {
	case RiskCritical:
		return 4
	case RiskHigh:
		return 3
	case RiskMedium:
		return 2
	case RiskLow:
		return 1
	default:
		return 0
	}
}

// DetectionSource names which stage of the hybrid detector produced a finding.
type DetectionSource string

const (
	// SourceDeterministic marks regex and algorithmic deterministic matches.
	SourceDeterministic DetectionSource = "deterministic"
	// SourceGlossary marks user-configured glossary matches.
	SourceGlossary DetectionSource = "glossary"
	// SourceLocalClassifier marks entities returned by the loopback small LLM.
	SourceLocalClassifier DetectionSource = "local_classifier"
)

// ClassifierEngine selects whether the local Hot LLM semantic classifier runs alongside L1 rules.
type ClassifierEngine string

const (
	// ClassifierEngineL1Only runs deterministic rules, high-entropy checks, and glossary only.
	ClassifierEngineL1Only ClassifierEngine = "l1_only"
	// ClassifierEngineHotLLM adds an already-loaded loopback local LLM (oMLX / llama.cpp).
	ClassifierEngineHotLLM ClassifierEngine = "hot_llm"
)

// ValidClassifierEngine reports whether raw is a currently supported ClassifierEngine value.
func ValidClassifierEngine(raw string) bool {
	switch ClassifierEngine(raw) {
	case ClassifierEngineL1Only, ClassifierEngineHotLLM:
		return true
	default:
		return false
	}
}

// ParseClassifierEngine validates and normalizes a client-supplied or persisted
// ClassifierEngine string. Legacy persisted values ("dedicated_ner", "cascade")
// upgrade cleanly to ClassifierEngineHotLLM; unrecognized strings return false.
func ParseClassifierEngine(raw string) (ClassifierEngine, bool) {
	switch strings.TrimSpace(raw) {
	case string(ClassifierEngineL1Only):
		return ClassifierEngineL1Only, true
	case string(ClassifierEngineHotLLM), "dedicated_ner", "cascade":
		return ClassifierEngineHotLLM, true
	default:
		return "", false
	}
}

// NormalizeClassifierEngine resolves a ClassifierEngine while preserving backward
// compatibility with legacy values ("dedicated_ner", "cascade") and the legacy
// local_classifier_enabled boolean.
func NormalizeClassifierEngine(raw string, legacyEnabled bool) ClassifierEngine {
	if engine, ok := ParseClassifierEngine(raw); ok {
		return engine
	}
	if legacyEnabled {
		return ClassifierEngineHotLLM
	}
	return ClassifierEngineL1Only
}

// Finding describes a single sensitive span inside an inspected text string.
// Value is kept strictly in memory for pseudonymization and must never be written
// to logs, audit records, or disk.
type Finding struct {
	Start      int             `json:"start"`
	End        int             `json:"end"`
	Category   EntityCategory  `json:"category"`
	Label      string          `json:"label"`
	Value      string          `json:"-"`
	Risk       RiskLevel       `json:"risk"`
	Confidence float64         `json:"confidence"`
	Source     DetectionSource `json:"source"`
}

// GlossaryEntry defines a user-supplied secret, company, person, or project codename.
type GlossaryEntry struct {
	Term          string         `json:"term"`
	Category      EntityCategory `json:"category"`
	CaseSensitive bool           `json:"case_sensitive,omitempty"`
	WholeWord     bool           `json:"whole_word,omitempty"`
	Risk          RiskLevel      `json:"risk,omitempty"`
}

// PolicyAction is the top-level verdict produced by the 3-tier policy engine.
type PolicyAction string

const (
	// ActionAllow forwards the payload untouched because no protected entities matched.
	ActionAllow PolicyAction = "allow"
	// ActionPseudonymize replaces sensitive spans with session-scoped reversible placeholders.
	ActionPseudonymize PolicyAction = "pseudonymize"
	// ActionBlock halts forwarding until the owner selects a Decision Card option.
	ActionBlock PolicyAction = "block"
)

// DecisionChoice represents the owner's explicit choice on a blocked Decision Card.
type DecisionChoice string

const (
	// DecisionPseudonymizeAndSend masks even blocked entities and forwards to cloud.
	DecisionPseudonymizeAndSend DecisionChoice = "pseudonymize_and_send"
	// DecisionFallbackLocal diverts the request to a local model instead of cloud.
	DecisionFallbackLocal DecisionChoice = "fallback_local"
	// DecisionAbort cancels the request without sending anything upstream.
	DecisionAbort DecisionChoice = "abort"
)

// WireProtocol identifies the upstream LLM wire format intercepted by the proxy.
type WireProtocol string

const (
	// ProtocolUnknown marks unrecognized payloads.
	ProtocolUnknown WireProtocol = "unknown"
	// ProtocolOpenAIChat identifies OpenAI /chat/completions payloads.
	ProtocolOpenAIChat WireProtocol = "openai-chat"
	// ProtocolOpenAIResponses identifies OpenAI /responses payloads.
	ProtocolOpenAIResponses WireProtocol = "openai-responses"
	// ProtocolAnthropicMessages identifies Anthropic /messages payloads.
	ProtocolAnthropicMessages WireProtocol = "anthropic-messages"
)

// AuditRecord captures safe, secret-free telemetry for one intercepted request.
// It records entity categories, counts, and actions taken, never raw secret values.
type AuditRecord struct {
	ID                 string                 `json:"id"`
	Timestamp          time.Time              `json:"timestamp"`
	SessionID          string                 `json:"session_id"`
	Protocol           WireProtocol           `json:"protocol"`
	Endpoint           string                 `json:"endpoint"`
	Action             PolicyAction           `json:"action"`
	DecisionChoice     DecisionChoice         `json:"decision_choice,omitempty"`
	EntityCounts       map[EntityCategory]int `json:"entity_counts"`
	TotalEntities      int                    `json:"total_entities"`
	ClassifierUsed     bool                   `json:"classifier_used"`
	ClassifierDegraded bool                   `json:"classifier_degraded"`
	RehydratedCount    int                    `json:"rehydrated_count"`
	BlockedReason      string                 `json:"blocked_reason,omitempty"`
}

// SessionAuditSummary aggregates masked-entity telemetry for the UI Privacy Shield popover.
type SessionAuditSummary struct {
	SessionID          string                 `json:"session_id"`
	TotalRequests      int                    `json:"total_requests"`
	PseudonymizedCount int                    `json:"pseudonymized_count"`
	BlockedCount       int                    `json:"blocked_count"`
	AllowedCount       int                    `json:"allowed_count"`
	TotalMasked        int                    `json:"total_masked"`
	TotalRehydrated    int                    `json:"total_rehydrated"`
	EntityCounts       map[EntityCategory]int `json:"entity_counts"`
	LastActivity       time.Time              `json:"last_activity"`
}

// AuditSink receives structured privacy audit records.
type AuditSink interface {
	Record(record AuditRecord)
}

// AuditStore is a thread-safe, bounded in-memory AuditSink backing the Privacy Shield popover.
type AuditStore struct {
	mu       sync.RWMutex
	maxItems int
	records  []AuditRecord
}

// NewAuditStore creates an in-memory AuditStore retaining up to maxItems recent records.
func NewAuditStore(maxItems int) *AuditStore {
	if maxItems <= 0 {
		maxItems = 500
	}
	return &AuditStore{
		maxItems: maxItems,
		records:  make([]AuditRecord, 0, min(maxItems, 64)),
	}
}

// Record stores a defensive copy of record without retaining external map references.
func (s *AuditStore) Record(record AuditRecord) {
	if s == nil {
		return
	}
	copied := record
	if record.EntityCounts != nil {
		copied.EntityCounts = make(map[EntityCategory]int, len(record.EntityCounts))
		for k, v := range record.EntityCounts {
			copied.EntityCounts[k] = v
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.records) >= s.maxItems {
		copy(s.records, s.records[1:])
		s.records[len(s.records)-1] = copied
		return
	}
	s.records = append(s.records, copied)
}

// Recent returns up to limit most recent audit records in reverse chronological order.
func (s *AuditStore) Recent(limit int) []AuditRecord {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	n := len(s.records)
	if limit > 0 && limit < n {
		n = limit
	}
	out := make([]AuditRecord, 0, n)
	for i := len(s.records) - 1; i >= len(s.records)-n; i-- {
		rec := s.records[i]
		counts := make(map[EntityCategory]int, len(rec.EntityCounts))
		for k, v := range rec.EntityCounts {
			counts[k] = v
		}
		rec.EntityCounts = counts
		out = append(out, rec)
	}
	return out
}

// SessionSummary computes aggregated secret-free metrics for sessionID.
func (s *AuditStore) SessionSummary(sessionID string) SessionAuditSummary {
	summary := SessionAuditSummary{
		SessionID:    sessionID,
		EntityCounts: make(map[EntityCategory]int),
	}
	if s == nil {
		return summary
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, rec := range s.records {
		if rec.SessionID != sessionID {
			continue
		}
		summary.TotalRequests++
		switch rec.Action {
		case ActionAllow:
			summary.AllowedCount++
		case ActionPseudonymize:
			summary.PseudonymizedCount++
		case ActionBlock:
			summary.BlockedCount++
		}
		summary.TotalMasked += rec.TotalEntities
		summary.TotalRehydrated += rec.RehydratedCount
		for cat, count := range rec.EntityCounts {
			summary.EntityCounts[cat] += count
		}
		if rec.Timestamp.After(summary.LastActivity) {
			summary.LastActivity = rec.Timestamp
		}
	}
	return summary
}

// PurgeSession deletes all stored audit records belonging to sessionID.
func (s *AuditStore) PurgeSession(sessionID string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.records[:0]
	for _, rec := range s.records {
		if rec.SessionID != sessionID {
			kept = append(kept, rec)
		}
	}
	s.records = kept
}
