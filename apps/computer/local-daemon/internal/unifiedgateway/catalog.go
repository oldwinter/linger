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

func isValidCatalogModel(m ModelInfo) bool {
	if !m.Installed {
		return false
	}
	if m.ID == "" || m.ID != strings.TrimSpace(m.ID) || len(m.ID) > maxModelIDBytes {
		return false
	}
	return true
}

// MatchModelID reports whether candidate matches an exposed model by canonical
// ID, served upstream ID, or Pi model selector (case-insensitive).
func MatchModelID(model ModelInfo, requestedID string) bool {
	if !isValidCatalogModel(model) {
		return false
	}
	req := strings.TrimSpace(requestedID)
	if req == "" || len(req) > maxModelIDBytes {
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

// FindCanonicalModel looks up an installed model strictly by its case-sensitive
// canonical ID with NO alias fallback (PiModel/ServedModel are never consulted),
// failing closed with ambiguous=true if more than one installed catalog row
// shares that exact canonical ID.
func FindCanonicalModel(models []ModelInfo, canonicalID string) (model ModelInfo, found bool, ambiguous bool) {
	req := strings.TrimSpace(canonicalID)
	if req == "" || len(req) > maxModelIDBytes {
		return ModelInfo{}, false, false
	}
	var matched ModelInfo
	count := 0
	for _, m := range models {
		if !isValidCatalogModel(m) {
			continue
		}
		if strings.TrimSpace(m.ID) == req {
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

// ResolveUniqueModel matches requestedID across valid installed models
// (excluding rows whose canonical ID exceeds maxModelIDBytes) with strict
// two-tier precedence:
//  1. Case-sensitive exact canonical ID match.
//  2. Combined deduplicated alias match across case-insensitive ID, PiModel,
//     and ServedModel, failing closed (ambiguous=true) whenever more than one
//     installed row matches any alias field.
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
		if !isValidCatalogModel(m) {
			continue
		}
		idFoldMatch := strings.EqualFold(strings.TrimSpace(m.ID), req)
		piMatch := m.PiModel != "" && strings.EqualFold(strings.TrimSpace(m.PiModel), req)
		servedMatch := m.ServedModel != "" && strings.EqualFold(strings.TrimSpace(m.ServedModel), req)
		if idFoldMatch || piMatch || servedMatch {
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
