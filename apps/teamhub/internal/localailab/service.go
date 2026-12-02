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
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ConfigStore is the narrow sqlc query surface required by Service.
type ConfigStore interface {
	GetLocalPrivacyRouterConfig(ctx context.Context, arg store.GetLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error)
	UpsertLocalPrivacyRouterConfig(ctx context.Context, arg store.UpsertLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error)
	GetLocalComputeMeshConfig(ctx context.Context, computerID string) (store.LocalComputeMeshConfig, error)
	UpsertLocalComputeMeshConfig(ctx context.Context, arg store.UpsertLocalComputeMeshConfigParams) (store.LocalComputeMeshConfig, error)
}

// PrivacyPolicyState holds non-secret Privacy Airlock sensitivity settings.
type PrivacyPolicyState struct {
	Mode                   string   `json:"mode"`
	BlockCategories        []string `json:"block_categories"`
	MaxHighRiskBeforeBlock int      `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool     `json:"local_classifier_enabled"`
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

// Service manages durable persistence of Local AI Lab settings with an
// in-memory fallback when constructed without a PostgreSQL store in unit tests.
type Service struct {
	queries ConfigStore

	mu         sync.RWMutex
	memPrivacy map[string]PrivacyRouterConfig
	memMesh    map[string]ComputeMeshConfig
}

// NewService creates a Service backed by queries (or in-memory storage if nil).
func NewService(queries ConfigStore) *Service {
	return &Service{
		queries:    queries,
		memPrivacy: make(map[string]PrivacyRouterConfig),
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
			LocalClassifierEnabled: true,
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
	defaults := DefaultPrivacyRouterConfig(tenantID, computerID)
	if s.queries == nil {
		s.mu.RLock()
		saved, ok := s.memPrivacy[tenantID+"::"+computerID]
		s.mu.RUnlock()
		if !ok {
			return defaults, nil
		}
		return mergePrivacyConfig(defaults, saved), nil
	}
	row, err := s.queries.GetLocalPrivacyRouterConfig(ctx, store.GetLocalPrivacyRouterConfigParams{
		TenantID:   tenantID,
		ComputerID: computerID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return defaults, nil
		}
		return PrivacyRouterConfig{}, fmt.Errorf("get local privacy router config: %w", err)
	}
	return decodePrivacyRow(defaults, row), nil
}

// SavePrivacyRouterConfig persists the full non-secret Privacy Router configuration.
func (s *Service) SavePrivacyRouterConfig(ctx context.Context, cfg PrivacyRouterConfig) (PrivacyRouterConfig, error) {
	defaults := DefaultPrivacyRouterConfig(cfg.TenantID, cfg.ComputerID)
	normalized := mergePrivacyConfig(defaults, cfg)
	if s.queries == nil {
		s.mu.Lock()
		s.memPrivacy[cfg.TenantID+"::"+cfg.ComputerID] = normalized
		s.mu.Unlock()
		return normalized, nil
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
	def := ComputeMeshConfig{ComputerID: computerID, GameModeEnabled: true}
	if s.queries == nil {
		s.mu.RLock()
		saved, ok := s.memMesh[computerID]
		s.mu.RUnlock()
		if !ok {
			return def, nil
		}
		return saved, nil
	}
	row, err := s.queries.GetLocalComputeMeshConfig(ctx, computerID)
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
	cfg := ComputeMeshConfig{ComputerID: computerID, GameModeEnabled: enabled}
	if s.queries == nil {
		s.mu.Lock()
		s.memMesh[computerID] = cfg
		s.mu.Unlock()
		return cfg, nil
	}
	row, err := s.queries.UpsertLocalComputeMeshConfig(ctx, store.UpsertLocalComputeMeshConfigParams{
		ComputerID:      computerID,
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

func decodePrivacyRow(defaults PrivacyRouterConfig, row store.LocalPrivacyRouterConfig) PrivacyRouterConfig {
	out := defaults
	if len(row.PolicyJson) > 0 {
		var policy PrivacyPolicyState
		if err := json.Unmarshal(row.PolicyJson, &policy); err == nil {
			if strings.TrimSpace(policy.Mode) != "" {
				out.Policy = policy
			}
		}
	}
	if len(row.GlossaryJson) > 0 {
		var glossary []GlossaryEntry
		if err := json.Unmarshal(row.GlossaryJson, &glossary); err == nil && glossary != nil {
			out.Glossary = glossary
		}
	}
	if len(row.RoutingPoliciesJson) > 0 {
		var policies map[string]TaskRoutingPolicy
		if err := json.Unmarshal(row.RoutingPoliciesJson, &policies); err == nil {
			for k, v := range policies {
				v.TaskKind = k
				out.RoutingPolicies[k] = v
			}
		}
	}
	if strings.TrimSpace(row.ReferenceModelID) != "" {
		out.ReferenceModelID = row.ReferenceModelID
	}
	return out
}

func mergePrivacyConfig(defaults, incoming PrivacyRouterConfig) PrivacyRouterConfig {
	out := defaults
	if strings.TrimSpace(incoming.Policy.Mode) != "" {
		out.Policy = incoming.Policy
	}
	if out.Policy.BlockCategories == nil {
		out.Policy.BlockCategories = []string{}
	}
	if incoming.Glossary != nil {
		out.Glossary = append([]GlossaryEntry(nil), incoming.Glossary...)
	}
	for k, v := range incoming.RoutingPolicies {
		v.TaskKind = k
		out.RoutingPolicies[k] = v
	}
	if strings.TrimSpace(incoming.ReferenceModelID) != "" {
		out.ReferenceModelID = incoming.ReferenceModelID
	}
	return out
}
