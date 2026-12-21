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
