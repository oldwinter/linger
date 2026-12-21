package unifiedgateway

import (
	"context"
	"strings"
)

// ModelInfo describes one locally installed model surfaced by the Daemon's
// localmodels library or pluggable backend (such as oMLX).
type ModelInfo struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	PiModel         string   `json:"pi_model"`
	State           string   `json:"state"` // loaded, idle, loading, downloading, failed, absent
	Engine          string   `json:"engine,omitempty"`
	BaseURL         string   `json:"-"`
	ServedModel     string   `json:"-"`
	APIKey          string   `json:"-"`
	ContextTokens   uint64   `json:"context_tokens,omitempty"`
	Vision          bool     `json:"vision"`
	Reasoning       bool     `json:"reasoning"`
	Efforts         []string `json:"efforts,omitempty"`
	DefaultEffort   string   `json:"default_effort,omitempty"`
	ThinkingControl string   `json:"-"`
	MaxConcurrency  int      `json:"max_concurrency"`
	Installed       bool     `json:"installed"`
}

// EffectiveMaxConcurrency guarantees every model has a safe positive bound.
func (m ModelInfo) EffectiveMaxConcurrency() int {
	if m.MaxConcurrency <= 0 {
		return 1
	}
	if m.MaxConcurrency > 32 {
		return 32
	}
	return m.MaxConcurrency
}

// ModelCatalog is the narrow consumer-side interface Unified Gateway uses to
// inspect, lazily wake, and lease local models without coupling to localmodels
// internals.
type ModelCatalog interface {
	ListModels(ctx context.Context) []ModelInfo
	ResolveModel(ctx context.Context, requestedID string) (ModelInfo, bool)
	EnsureLoaded(ctx context.Context, modelID string) error
	AcquireLease(piModel string) (release func(), ok bool)
}

// MatchModelID reports whether candidate matches an exposed model by canonical
// ID, served upstream ID, or Pi model selector (case-insensitive).
func MatchModelID(model ModelInfo, requestedID string) bool {
	req := strings.TrimSpace(requestedID)
	if req == "" {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(model.ID), req) {
		return true
	}
	if model.ServedModel != "" && strings.EqualFold(strings.TrimSpace(model.ServedModel), req) {
		return true
	}
	if model.PiModel != "" && strings.EqualFold(strings.TrimSpace(model.PiModel), req) {
		return true
	}
	return false
}

// FindCanonicalModel looks up an installed model strictly by its canonical ID
// with NO alias fallback (PiModel/ServedModel are never consulted), failing
// closed with ambiguous=true if more than one installed catalog row shares
// that canonical ID.
func FindCanonicalModel(models []ModelInfo, canonicalID string) (model ModelInfo, found bool, ambiguous bool) {
	req := strings.TrimSpace(canonicalID)
	if req == "" || len(req) > maxModelIDBytes {
		return ModelInfo{}, false, false
	}
	var matched ModelInfo
	count := 0
	for _, m := range models {
		if !m.Installed {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(m.ID), req) {
			matched = m
			count++
		}
	}
	if count == 1 {
		return matched, true, false
	}
	if count > 1 {
		return ModelInfo{}, false, true
	}
	return ModelInfo{}, false, false
}

// ResolveUniqueModel matches requestedID across installed models with strict
// two-tier precedence:
//  1. Canonical ID match (exact, unique).
//  2. Combined deduplicated alias match across PiModel and ServedModel, failing
//     closed (ambiguous=true) whenever more than one installed row matches
//     either alias field so cross-tier alias collisions never misroute.
func ResolveUniqueModel(models []ModelInfo, requestedID string) (model ModelInfo, found bool, ambiguous bool) {
	req := strings.TrimSpace(requestedID)
	if req == "" || len(req) > maxModelIDBytes {
		return ModelInfo{}, false, false
	}
	if m, ok, amb := FindCanonicalModel(models, req); ok || amb {
		return m, ok, amb
	}
	var matched ModelInfo
	count := 0
	for _, m := range models {
		if !m.Installed {
			continue
		}
		piMatch := m.PiModel != "" && strings.EqualFold(strings.TrimSpace(m.PiModel), req)
		servedMatch := m.ServedModel != "" && strings.EqualFold(strings.TrimSpace(m.ServedModel), req)
		if piMatch || servedMatch {
			matched = m
			count++
		}
	}
	if count == 1 {
		return matched, true, false
	}
	if count > 1 {
		return ModelInfo{}, false, true
	}
	return ModelInfo{}, false, false
}
