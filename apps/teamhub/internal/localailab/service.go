// Package localailab owns durable PostgreSQL persistence for non-secret
// Local AI Lab configuration (Privacy Airlock policy, custom glossary,
// per-task hybrid routing policies, savings reference model, and Compute Mesh
// game-mode preference). Raw session pseudonym vaults remain volatile in-memory
// on the Local Computer Daemon and are never stored in TeamHub.
package localailab

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxGlossaryEntries bounds the number of custom Privacy Airlock glossary
	// entries accepted per Computer.
	MaxGlossaryEntries = 500

	maxIdentifierLen       = 128
	maxBlockCategories     = 64
	maxCategoryLen         = 64
	maxHighRiskThreshold   = 1000
	maxGlossaryEntries     = MaxGlossaryEntries
	maxGlossaryTermLen     = 256
	maxLatencyBudgetMs     = 3_600_000
	maxRetryOrErrorLimit   = 100
	maxReferenceModelIDLen = 128
	maxStoredJSONBytes     = 1 << 20 // 1 MiB cap per JSON column
	maxInMemoryConfigCount = 10_000
)

// ErrInvalidInput is returned when a Local AI Lab configuration or subject
// identifier fails validation.
var ErrInvalidInput = errors.New("invalid local AI lab input")

// ErrMemoryCapacityExceeded is returned when the in-memory fallback store
// reaches its maximum entry cap.
var ErrMemoryCapacityExceeded = errors.New("local AI lab in-memory store capacity exceeded")

var (
	validPolicyModes = map[string]struct{}{
		"standard":   {},
		"strict":     {},
		"permissive": {},
		"off":        {},
	}
	validClassifierEngines = map[string]struct{}{
		"l1_only":       {},
		"hot_llm":       {},
		"dedicated_ner": {},
		"cascade":       {},
	}
	validTaskKinds = map[string]struct{}{
		"background_memory": {},
		"wiki_refresh":      {},
		"proactive_shadow":  {},
		"meeting_notes":     {},
		"title_generation":  {},
		"tool_review":       {},
		"interactive_chat":  {},
		"deep_coding":       {},
		"task_delegation":   {},
	}
	validRoutingTiers = map[string]struct{}{
		"local_only":           {},
		"local_first_escalate": {},
		"cloud_with_airlock":   {},
		"cloud_direct":         {},
	}
)

// ConfigStore is the narrow sqlc query surface required by Service.
type ConfigStore interface {
	GetLocalPrivacyRouterConfig(ctx context.Context, arg store.GetLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error)
	UpsertLocalPrivacyRouterConfig(ctx context.Context, arg store.UpsertLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error)
	GetLocalComputeMeshConfig(ctx context.Context, computerID string) (store.LocalComputeMeshConfig, error)
	UpsertLocalComputeMeshConfig(ctx context.Context, arg store.UpsertLocalComputeMeshConfigParams) (store.LocalComputeMeshConfig, error)
}

// HybridEscalationPolicy controls Mode A local-first smart hybrid escalation.
type HybridEscalationPolicy struct {
	Enabled             bool   `json:"enabled"`
	CloudPartnerRuntime string `json:"cloud_partner_runtime,omitempty"`
	CloudPartnerModel   string `json:"cloud_partner_model,omitempty"`
	AutoEscalateComplex bool   `json:"auto_escalate_complex"`
	SilentLevel1        bool   `json:"silent_level1"`
}

// PrivacyPolicyState holds non-secret Privacy Airlock sensitivity settings.
type PrivacyPolicyState struct {
	Mode                   string                  `json:"mode"`
	BlockCategories        []string                `json:"block_categories"`
	MaxHighRiskBeforeBlock int                     `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool                    `json:"local_classifier_enabled"`
	ClassifierEngine       string                  `json:"classifier_engine,omitempty"`
	NEREndpoint            string                  `json:"ner_endpoint,omitempty"`
	HybridEscalation       *HybridEscalationPolicy `json:"hybrid_escalation,omitempty"`
}

func sanitizeHybridEscalation(raw *HybridEscalationPolicy) (*HybridEscalationPolicy, error) {
	if raw == nil {
		return nil, nil
	}
	runtime := strings.TrimSpace(raw.CloudPartnerRuntime)
	if len(runtime) > 64 || hasControlChars(runtime) {
		return nil, fmt.Errorf("%w: invalid cloud_partner_runtime", ErrInvalidInput)
	}
	model := strings.TrimSpace(raw.CloudPartnerModel)
	if len(model) > 128 || hasControlChars(model) {
		return nil, fmt.Errorf("%w: invalid cloud_partner_model", ErrInvalidInput)
	}
	return &HybridEscalationPolicy{
		Enabled:             raw.Enabled,
		CloudPartnerRuntime: runtime,
		CloudPartnerModel:   model,
		AutoEscalateComplex: raw.AutoEscalateComplex,
		SilentLevel1:        raw.SilentLevel1,
	}, nil
}

// NormalizeClassifierEngine resolves a valid classifier engine with backward
// compatibility for configs that only persisted LocalClassifierEnabled.
func NormalizeClassifierEngine(raw string, legacyEnabled bool) string {
	trimmed := strings.TrimSpace(raw)
	if _, ok := validClassifierEngines[trimmed]; ok {
		return trimmed
	}
	if legacyEnabled {
		return "hot_llm"
	}
	return "l1_only"
}

func isLoopbackNEREndpoint(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 256 || hasControlChars(trimmed) {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return false
	}
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(parsed.Hostname())), ".")
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// GlossaryEntry defines one user-protected term masked before cloud escalation.
type GlossaryEntry struct {
	Term          string `json:"term"`
	Category      string `json:"category"`
	CaseSensitive bool   `json:"case_sensitive,omitempty"`
	WholeWord     bool   `json:"whole_word,omitempty"`
}

// TaskRoutingPolicy configures hybrid local/cloud routing for one workload kind.
type TaskRoutingPolicy struct {
	TaskKind                     string  `json:"taskKind"`
	Tier                         string  `json:"tier"`
	LatencyBudgetMs              int     `json:"latencyBudgetMs"`
	MinConfidence                float64 `json:"minConfidence"`
	MaxConsecutiveToolErrors     int     `json:"maxConsecutiveToolErrors"`
	MaxSchemaRetries             int     `json:"maxSchemaRetries"`
	RequirePrivacyAirlockOnCloud bool    `json:"requirePrivacyAirlockOnCloud"`
}

// PrivacyRouterConfig aggregates all persisted Privacy Router settings for one Computer.
type PrivacyRouterConfig struct {
	TenantID         string                       `json:"tenant_id"`
	ComputerID       string                       `json:"computer_id"`
	Policy           PrivacyPolicyState           `json:"policy"`
	Glossary         []GlossaryEntry              `json:"glossary"`
	RoutingPolicies  map[string]TaskRoutingPolicy `json:"routing_policies"`
	ReferenceModelID string                       `json:"reference_model_id"`
}

// ComputeMeshConfig holds persisted Compute Mesh preferences for one Computer.
type ComputeMeshConfig struct {
	ComputerID      string `json:"computer_id"`
	GameModeEnabled bool   `json:"game_mode_enabled"`
}

// privacyConfigKey uses a composite struct instead of string concatenation so
// tenant/computer IDs containing "::" can never collide across tenants.
type privacyConfigKey struct {
	tenantID   string
	computerID string
}

// Service manages durable persistence of Local AI Lab settings with an
// in-memory fallback when constructed without a PostgreSQL store in unit tests.
type Service struct {
	queries ConfigStore

	mu         sync.RWMutex
	memPrivacy map[privacyConfigKey]PrivacyRouterConfig
	memMesh    map[string]ComputeMeshConfig
}

// NewService creates a Service backed by queries (or in-memory storage if nil).
func NewService(queries ConfigStore) *Service {
	return &Service{
		queries:    queries,
		memPrivacy: make(map[privacyConfigKey]PrivacyRouterConfig),
		memMesh:    make(map[string]ComputeMeshConfig),
	}
}

// DefaultPrivacyRouterConfig returns safe default Airlock & Hybrid Router settings.
func DefaultPrivacyRouterConfig(tenantID, computerID string) PrivacyRouterConfig {
	mk := func(kind, tier string, budget int) TaskRoutingPolicy {
		return TaskRoutingPolicy{
			TaskKind:                     kind,
			Tier:                         tier,
			LatencyBudgetMs:              budget,
			MinConfidence:                0.78,
			MaxConsecutiveToolErrors:     2,
			MaxSchemaRetries:             2,
			RequirePrivacyAirlockOnCloud: true,
		}
	}
	return PrivacyRouterConfig{
		TenantID:   tenantID,
		ComputerID: computerID,
		Policy: PrivacyPolicyState{
			Mode:                   "standard",
			BlockCategories:        []string{"PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"},
			MaxHighRiskBeforeBlock: 0,
			// Match Daemon's 24 GB Mac anti-OOM default: L1 deterministic +
			// glossary only until the owner explicitly opts into L2.
			LocalClassifierEnabled: false,
			ClassifierEngine:       "l1_only",
		},
		Glossary: []GlossaryEntry{},
		RoutingPolicies: map[string]TaskRoutingPolicy{
			"background_memory": mk("background_memory", "local_only", 30000),
			"wiki_refresh":      mk("wiki_refresh", "local_only", 60000),
			"proactive_shadow":  mk("proactive_shadow", "local_only", 15000),
			"meeting_notes":     mk("meeting_notes", "local_first_escalate", 20000),
			"title_generation":  mk("title_generation", "local_only", 8000),
			"tool_review":       mk("tool_review", "local_first_escalate", 12000),
			"interactive_chat":  mk("interactive_chat", "cloud_with_airlock", 25000),
			"deep_coding":       mk("deep_coding", "cloud_with_airlock", 90000),
			"task_delegation":   mk("task_delegation", "cloud_with_airlock", 120000),
		},
		ReferenceModelID: "claude-sonnet-4-5",
	}
}

// GetPrivacyRouterConfig loads the saved configuration or returns safe defaults.
func (s *Service) GetPrivacyRouterConfig(ctx context.Context, tenantID, computerID string) (PrivacyRouterConfig, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return PrivacyRouterConfig{}, err
		}
	}
	safeTenantID, err := validateSubjectID(tenantID, "tenant_id")
	if err != nil {
		return PrivacyRouterConfig{}, err
	}
	safeComputerID, err := validateSubjectID(computerID, "computer_id")
	if err != nil {
		return PrivacyRouterConfig{}, err
	}

	defaults := DefaultPrivacyRouterConfig(safeTenantID, safeComputerID)
	if s.queries == nil {
		key := privacyConfigKey{tenantID: safeTenantID, computerID: safeComputerID}
		s.mu.RLock()
		saved, ok := s.memPrivacy[key]
		if ok {
			saved = clonePrivacyRouterConfig(saved)
		}
		s.mu.RUnlock()
		if !ok {
			return defaults, nil
		}
		return saved, nil
	}
	row, err := s.queries.GetLocalPrivacyRouterConfig(ctx, store.GetLocalPrivacyRouterConfigParams{
		TenantID:   safeTenantID,
		ComputerID: safeComputerID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return defaults, nil
		}
		return PrivacyRouterConfig{}, fmt.Errorf("get local privacy router config: %w", err)
	}
	return decodePrivacyRow(defaults, row), nil
}

// SavePrivacyRouterConfig validates and persists the full non-secret Privacy Router configuration.
func (s *Service) SavePrivacyRouterConfig(ctx context.Context, cfg PrivacyRouterConfig) (PrivacyRouterConfig, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return PrivacyRouterConfig{}, err
		}
	}
	safeTenantID, err := validateSubjectID(cfg.TenantID, "tenant_id")
	if err != nil {
		return PrivacyRouterConfig{}, err
	}
	safeComputerID, err := validateSubjectID(cfg.ComputerID, "computer_id")
	if err != nil {
		return PrivacyRouterConfig{}, err
	}

	defaults := DefaultPrivacyRouterConfig(safeTenantID, safeComputerID)
	normalized, err := mergePrivacyConfig(defaults, cfg)
	if err != nil {
		return PrivacyRouterConfig{}, err
	}
	if s.queries == nil {
		key := privacyConfigKey{tenantID: safeTenantID, computerID: safeComputerID}
		s.mu.Lock()
		if _, exists := s.memPrivacy[key]; !exists && len(s.memPrivacy) >= maxInMemoryConfigCount {
			s.mu.Unlock()
			return PrivacyRouterConfig{}, ErrMemoryCapacityExceeded
		}
		s.memPrivacy[key] = clonePrivacyRouterConfig(normalized)
		s.mu.Unlock()
		return clonePrivacyRouterConfig(normalized), nil
	}
	policyBytes, err := json.Marshal(normalized.Policy)
	if err != nil {
		return PrivacyRouterConfig{}, fmt.Errorf("marshal privacy policy: %w", err)
	}
	glossaryBytes, err := json.Marshal(normalized.Glossary)
	if err != nil {
		return PrivacyRouterConfig{}, fmt.Errorf("marshal privacy glossary: %w", err)
	}
	routingBytes, err := json.Marshal(normalized.RoutingPolicies)
	if err != nil {
		return PrivacyRouterConfig{}, fmt.Errorf("marshal routing policies: %w", err)
	}
	row, err := s.queries.UpsertLocalPrivacyRouterConfig(ctx, store.UpsertLocalPrivacyRouterConfigParams{
		TenantID:            normalized.TenantID,
		ComputerID:          normalized.ComputerID,
		PolicyJson:          policyBytes,
		GlossaryJson:        glossaryBytes,
		RoutingPoliciesJson: routingBytes,
		ReferenceModelID:    normalized.ReferenceModelID,
	})
	if err != nil {
		return PrivacyRouterConfig{}, fmt.Errorf("upsert local privacy router config: %w", err)
	}
	return decodePrivacyRow(defaults, row), nil
}

// GetComputeMeshConfig loads Compute Mesh preferences or returns defaults.
func (s *Service) GetComputeMeshConfig(ctx context.Context, computerID string) (ComputeMeshConfig, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return ComputeMeshConfig{}, err
		}
	}
	safeComputerID, err := validateSubjectID(computerID, "computer_id")
	if err != nil {
		return ComputeMeshConfig{}, err
	}
	def := ComputeMeshConfig{ComputerID: safeComputerID, GameModeEnabled: true}
	if s.queries == nil {
		s.mu.RLock()
		saved, ok := s.memMesh[safeComputerID]
		s.mu.RUnlock()
		if !ok {
			return def, nil
		}
		return saved, nil
	}
	row, err := s.queries.GetLocalComputeMeshConfig(ctx, safeComputerID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return def, nil
		}
		return ComputeMeshConfig{}, fmt.Errorf("get local compute mesh config: %w", err)
	}
	return ComputeMeshConfig{
		ComputerID:      row.ComputerID,
		GameModeEnabled: row.GameModeEnabled,
	}, nil
}

// SetComputeMeshGameMode updates and persists the Game Mode Auto-Yield switch.
func (s *Service) SetComputeMeshGameMode(ctx context.Context, computerID string, enabled bool) (ComputeMeshConfig, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return ComputeMeshConfig{}, err
		}
	}
	safeComputerID, err := validateSubjectID(computerID, "computer_id")
	if err != nil {
		return ComputeMeshConfig{}, err
	}
	cfg := ComputeMeshConfig{ComputerID: safeComputerID, GameModeEnabled: enabled}
	if s.queries == nil {
		s.mu.Lock()
		if _, exists := s.memMesh[safeComputerID]; !exists && len(s.memMesh) >= maxInMemoryConfigCount {
			s.mu.Unlock()
			return ComputeMeshConfig{}, ErrMemoryCapacityExceeded
		}
		s.memMesh[safeComputerID] = cfg
		s.mu.Unlock()
		return cfg, nil
	}
	row, err := s.queries.UpsertLocalComputeMeshConfig(ctx, store.UpsertLocalComputeMeshConfigParams{
		ComputerID:      safeComputerID,
		GameModeEnabled: enabled,
	})
	if err != nil {
		return ComputeMeshConfig{}, fmt.Errorf("upsert local compute mesh config: %w", err)
	}
	return ComputeMeshConfig{
		ComputerID:      row.ComputerID,
		GameModeEnabled: row.GameModeEnabled,
	}, nil
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func validateSubjectID(raw, label string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxIdentifierLen {
		return "", fmt.Errorf("%w: %s must be between 1 and %d characters", ErrInvalidInput, label, maxIdentifierLen)
	}
	if hasControlChars(trimmed) ||
		strings.ContainsAny(trimmed, "/\\ \t\r\n?#") ||
		trimmed == "." ||
		trimmed == ".." ||
		strings.Contains(trimmed, "..") {
		return "", fmt.Errorf("%w: %s contains disallowed characters", ErrInvalidInput, label)
	}
	return trimmed, nil
}

func isSafeCategoryToken(raw string) bool {
	if raw == "" || len(raw) > maxCategoryLen {
		return false
	}
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		isAlphaNum := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
		if !isAlphaNum && ch != '_' && ch != '-' && ch != ':' {
			return false
		}
	}
	return true
}

func isSafeModelID(raw string) bool {
	if raw == "" || len(raw) > maxReferenceModelIDLen || raw[0] == '-' {
		return false
	}
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		isAlphaNum := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
		if !isAlphaNum && ch != '.' && ch != '_' && ch != '-' && ch != ':' && ch != '/' && ch != '@' {
			return false
		}
	}
	return !strings.Contains(raw, "..")
}

func clonePrivacyRouterConfig(cfg PrivacyRouterConfig) PrivacyRouterConfig {
	out := cfg
	if cfg.Policy.BlockCategories != nil {
		out.Policy.BlockCategories = append([]string(nil), cfg.Policy.BlockCategories...)
	} else {
		out.Policy.BlockCategories = []string{}
	}
	if cfg.Policy.HybridEscalation != nil {
		copied := *cfg.Policy.HybridEscalation
		out.Policy.HybridEscalation = &copied
	}
	if cfg.Glossary != nil {
		out.Glossary = append([]GlossaryEntry(nil), cfg.Glossary...)
	} else {
		out.Glossary = []GlossaryEntry{}
	}
	out.RoutingPolicies = make(map[string]TaskRoutingPolicy, len(cfg.RoutingPolicies))
	for k, v := range cfg.RoutingPolicies {
		out.RoutingPolicies[k] = v
	}
	return out
}

// decodePrivacyRow fails closed when reading stored JSON columns: corrupted,
// oversized, or out-of-range fields revert to safe defaults rather than
// weakening airlock invariants or crashing reads.
func decodePrivacyRow(defaults PrivacyRouterConfig, row store.LocalPrivacyRouterConfig) PrivacyRouterConfig {
	out := clonePrivacyRouterConfig(defaults)
	if len(row.PolicyJson) > 0 && len(row.PolicyJson) <= maxStoredJSONBytes {
		var policy PrivacyPolicyState
		if err := json.Unmarshal(row.PolicyJson, &policy); err == nil {
			mode := strings.TrimSpace(policy.Mode)
			if _, ok := validPolicyModes[mode]; ok {
				out.Policy.Mode = mode
			}
			if policy.MaxHighRiskBeforeBlock >= 0 && policy.MaxHighRiskBeforeBlock <= maxHighRiskThreshold {
				out.Policy.MaxHighRiskBeforeBlock = policy.MaxHighRiskBeforeBlock
			}
			engine := NormalizeClassifierEngine(policy.ClassifierEngine, policy.LocalClassifierEnabled)
			out.Policy.ClassifierEngine = engine
			out.Policy.LocalClassifierEnabled = engine != "l1_only"
			if trimmedNER := strings.TrimSpace(policy.NEREndpoint); trimmedNER != "" && isLoopbackNEREndpoint(trimmedNER) {
				out.Policy.NEREndpoint = trimmedNER
			}
			if cleanedHybrid, err := sanitizeHybridEscalation(policy.HybridEscalation); err == nil && cleanedHybrid != nil {
				out.Policy.HybridEscalation = cleanedHybrid
			}
			if policy.BlockCategories != nil {
				cleaned := make([]string, 0, min(len(policy.BlockCategories), maxBlockCategories))
				seen := make(map[string]struct{}, len(policy.BlockCategories))
				for _, cat := range policy.BlockCategories {
					if len(cleaned) >= maxBlockCategories {
						break
					}
					trimmed := strings.TrimSpace(cat)
					if !isSafeCategoryToken(trimmed) {
						continue
					}
					if _, dup := seen[trimmed]; dup {
						continue
					}
					seen[trimmed] = struct{}{}
					cleaned = append(cleaned, trimmed)
				}
				out.Policy.BlockCategories = cleaned
			}
		}
	}
	if len(row.GlossaryJson) > 0 && len(row.GlossaryJson) <= maxStoredJSONBytes {
		var glossary []GlossaryEntry
		if err := json.Unmarshal(row.GlossaryJson, &glossary); err == nil && glossary != nil {
			cleaned := make([]GlossaryEntry, 0, min(len(glossary), maxGlossaryEntries))
			for _, entry := range glossary {
				if len(cleaned) >= maxGlossaryEntries {
					break
				}
				term := strings.TrimSpace(entry.Term)
				cat := strings.TrimSpace(entry.Category)
				if term == "" || len(term) > maxGlossaryTermLen || hasControlChars(term) || !isSafeCategoryToken(cat) {
					continue
				}
				cleaned = append(cleaned, GlossaryEntry{
					Term:          term,
					Category:      cat,
					CaseSensitive: entry.CaseSensitive,
					WholeWord:     entry.WholeWord,
				})
			}
			out.Glossary = cleaned
		}
	}
	if len(row.RoutingPoliciesJson) > 0 && len(row.RoutingPoliciesJson) <= maxStoredJSONBytes {
		var policies map[string]TaskRoutingPolicy
		if err := json.Unmarshal(row.RoutingPoliciesJson, &policies); err == nil {
			for k, v := range policies {
				if _, ok := validTaskKinds[k]; !ok {
					continue
				}
				base := out.RoutingPolicies[k]
				v.TaskKind = k
				tier := strings.TrimSpace(v.Tier)
				if _, ok := validRoutingTiers[tier]; !ok {
					v.Tier = base.Tier
				} else {
					v.Tier = tier
				}
				if v.LatencyBudgetMs <= 0 || v.LatencyBudgetMs > maxLatencyBudgetMs {
					v.LatencyBudgetMs = base.LatencyBudgetMs
				}
				if math.IsNaN(v.MinConfidence) || math.IsInf(v.MinConfidence, 0) || v.MinConfidence < 0 || v.MinConfidence > 1 {
					v.MinConfidence = base.MinConfidence
				}
				if v.MaxConsecutiveToolErrors < 0 || v.MaxConsecutiveToolErrors > maxRetryOrErrorLimit {
					v.MaxConsecutiveToolErrors = base.MaxConsecutiveToolErrors
				}
				if v.MaxSchemaRetries < 0 || v.MaxSchemaRetries > maxRetryOrErrorLimit {
					v.MaxSchemaRetries = base.MaxSchemaRetries
				}
				if v.Tier == "cloud_with_airlock" {
					v.RequirePrivacyAirlockOnCloud = true
				}
				out.RoutingPolicies[k] = v
			}
		}
	}
	if ref := strings.TrimSpace(row.ReferenceModelID); ref != "" && isSafeModelID(ref) {
		out.ReferenceModelID = ref
	}
	return out
}

func mergePrivacyConfig(defaults, incoming PrivacyRouterConfig) (PrivacyRouterConfig, error) {
	out := clonePrivacyRouterConfig(defaults)

	if mode := strings.TrimSpace(incoming.Policy.Mode); mode != "" {
		if _, ok := validPolicyModes[mode]; !ok {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: unsupported privacy policy mode", ErrInvalidInput)
		}
		out.Policy.Mode = mode
		trimmedEngine := strings.TrimSpace(incoming.Policy.ClassifierEngine)
		if trimmedEngine != "" {
			if _, ok := validClassifierEngines[trimmedEngine]; !ok {
				return PrivacyRouterConfig{}, fmt.Errorf("%w: unsupported privacy classifier engine", ErrInvalidInput)
			}
			out.Policy.ClassifierEngine = trimmedEngine
			out.Policy.LocalClassifierEnabled = trimmedEngine != "l1_only"
		} else {
			out.Policy.LocalClassifierEnabled = incoming.Policy.LocalClassifierEnabled
			out.Policy.ClassifierEngine = NormalizeClassifierEngine("", incoming.Policy.LocalClassifierEnabled)
		}
		if trimmedNER := strings.TrimSpace(incoming.Policy.NEREndpoint); trimmedNER != "" {
			if !isLoopbackNEREndpoint(trimmedNER) {
				return PrivacyRouterConfig{}, fmt.Errorf("%w: ner_endpoint must be a loopback HTTP/HTTPS URL", ErrInvalidInput)
			}
			out.Policy.NEREndpoint = trimmedNER
		} else {
			out.Policy.NEREndpoint = ""
		}
		cleanedHybrid, err := sanitizeHybridEscalation(incoming.Policy.HybridEscalation)
		if err != nil {
			return PrivacyRouterConfig{}, err
		}
		out.Policy.HybridEscalation = cleanedHybrid
		if incoming.Policy.MaxHighRiskBeforeBlock < 0 || incoming.Policy.MaxHighRiskBeforeBlock > maxHighRiskThreshold {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: max_high_risk_before_block out of range", ErrInvalidInput)
		}
		out.Policy.MaxHighRiskBeforeBlock = incoming.Policy.MaxHighRiskBeforeBlock
		if incoming.Policy.BlockCategories != nil {
			if len(incoming.Policy.BlockCategories) > maxBlockCategories {
				return PrivacyRouterConfig{}, fmt.Errorf("%w: block_categories exceeds maximum of %d", ErrInvalidInput, maxBlockCategories)
			}
			cleaned := make([]string, 0, len(incoming.Policy.BlockCategories))
			seen := make(map[string]struct{}, len(incoming.Policy.BlockCategories))
			for _, cat := range incoming.Policy.BlockCategories {
				trimmed := strings.TrimSpace(cat)
				if !isSafeCategoryToken(trimmed) {
					return PrivacyRouterConfig{}, fmt.Errorf("%w: invalid block category", ErrInvalidInput)
				}
				if _, dup := seen[trimmed]; dup {
					continue
				}
				seen[trimmed] = struct{}{}
				cleaned = append(cleaned, trimmed)
			}
			out.Policy.BlockCategories = cleaned
		}
	}
	if out.Policy.BlockCategories == nil {
		out.Policy.BlockCategories = []string{}
	}

	if incoming.Glossary != nil {
		if len(incoming.Glossary) > maxGlossaryEntries {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: glossary exceeds maximum of %d entries", ErrInvalidInput, maxGlossaryEntries)
		}
		cleaned := make([]GlossaryEntry, 0, len(incoming.Glossary))
		for _, entry := range incoming.Glossary {
			term := strings.TrimSpace(entry.Term)
			cat := strings.TrimSpace(entry.Category)
			if term == "" || len(term) > maxGlossaryTermLen || hasControlChars(term) {
				return PrivacyRouterConfig{}, fmt.Errorf("%w: invalid glossary term", ErrInvalidInput)
			}
			if !isSafeCategoryToken(cat) {
				return PrivacyRouterConfig{}, fmt.Errorf("%w: invalid glossary category", ErrInvalidInput)
			}
			cleaned = append(cleaned, GlossaryEntry{
				Term:          term,
				Category:      cat,
				CaseSensitive: entry.CaseSensitive,
				WholeWord:     entry.WholeWord,
			})
		}
		out.Glossary = cleaned
	}

	for k, v := range incoming.RoutingPolicies {
		if _, ok := validTaskKinds[k]; !ok {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: unsupported routing taskKind", ErrInvalidInput)
		}
		base := out.RoutingPolicies[k]
		tier := strings.TrimSpace(v.Tier)
		if tier == "" {
			tier = base.Tier
		}
		if _, ok := validRoutingTiers[tier]; !ok {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: unsupported routing tier", ErrInvalidInput)
		}
		if v.LatencyBudgetMs < 0 || v.LatencyBudgetMs > maxLatencyBudgetMs {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: latencyBudgetMs out of range", ErrInvalidInput)
		}
		if v.LatencyBudgetMs == 0 {
			v.LatencyBudgetMs = base.LatencyBudgetMs
		}
		if math.IsNaN(v.MinConfidence) || math.IsInf(v.MinConfidence, 0) || v.MinConfidence < 0 || v.MinConfidence > 1 {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: minConfidence must be in [0, 1]", ErrInvalidInput)
		}
		if v.MaxConsecutiveToolErrors < 0 || v.MaxConsecutiveToolErrors > maxRetryOrErrorLimit {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: maxConsecutiveToolErrors out of range", ErrInvalidInput)
		}
		if v.MaxSchemaRetries < 0 || v.MaxSchemaRetries > maxRetryOrErrorLimit {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: maxSchemaRetries out of range", ErrInvalidInput)
		}
		v.TaskKind = k
		v.Tier = tier
		if v.Tier == "cloud_with_airlock" {
			// Fail closed: cloud_with_airlock must always keep the Privacy Airlock engaged.
			v.RequirePrivacyAirlockOnCloud = true
		}
		out.RoutingPolicies[k] = v
	}

	if ref := strings.TrimSpace(incoming.ReferenceModelID); ref != "" {
		if !isSafeModelID(ref) {
			return PrivacyRouterConfig{}, fmt.Errorf("%w: invalid reference_model_id", ErrInvalidInput)
		}
		out.ReferenceModelID = ref
	}

	return out, nil
}
