package ux

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

const (
	// ModelCatalogFreshTTL serves cached models directly without revalidation.
	ModelCatalogFreshTTL = 2 * time.Minute
	// ModelCatalogStaleTTL serves cached models immediately while triggering SWR refresh.
	ModelCatalogStaleTTL = 30 * time.Minute
)

// PermissionMode is the unified permission policy for herdr-core agents.
type PermissionMode string

// Unified per-terminal permission modes supported across coding agents.
const (
	PermissionModeAsk    PermissionMode = "ask"
	PermissionModeAuto   PermissionMode = "auto"
	PermissionModeBypass PermissionMode = "bypass"
)

// Valid reports whether m is one of ask, auto, or bypass.
func (m PermissionMode) Valid() bool {
	return m == PermissionModeAsk || m == PermissionModeAuto || m == PermissionModeBypass
}

// ModelOption describes one selectable model and its supported effort levels.
type ModelOption struct {
	ID            string   `json:"id"`
	DisplayName   string   `json:"display_name"`
	Agent         string   `json:"agent"`
	Efforts       []string `json:"efforts"`
	DefaultEffort string   `json:"default_effort,omitempty"`
	Fast          bool     `json:"fast,omitempty"`
}

// ModelCatalogResponse is returned by GET .../herdr-core/models.
type ModelCatalogResponse struct {
	Agent     string        `json:"agent,omitempty"`
	Models    []ModelOption `json:"models"`
	Cached    bool          `json:"cached"`
	Stale     bool          `json:"stale"`
	FetchedAt string        `json:"fetched_at"`
}

type swrCatalogEntry struct {
	models    []ModelOption
	fetchedAt time.Time
}

// ModelCatalog provides an SWR-cached model and effort catalog across coding agents.
type ModelCatalog struct {
	mu      sync.Mutex
	now     func() time.Time
	cache   map[string]swrCatalogEntry
	fetcher func(agent, cwd string) []ModelOption
}

// NewModelCatalog creates an SWR-cached ModelCatalog.
func NewModelCatalog(now func() time.Time, fetcher func(agent, cwd string) []ModelOption) *ModelCatalog {
	if now == nil {
		now = time.Now
	}
	if fetcher == nil {
		fetcher = defaultAgentModels
	}
	return &ModelCatalog{
		now:     now,
		cache:   make(map[string]swrCatalogEntry),
		fetcher: fetcher,
	}
}

// List returns models for agent (or all agents when empty), using SWR caching
// when fast=true or within ModelCatalogStaleTTL.
func (c *ModelCatalog) List(agent, cwd string, fast bool) ModelCatalogResponse {
	if c == nil {
		return ModelCatalogResponse{Models: []ModelOption{}}
	}
	agentKey := strings.ToLower(strings.TrimSpace(agent))
	cacheKey := agentKey + "|" + strings.TrimSpace(cwd)
	now := c.now().UTC()

	c.mu.Lock()
	entry, ok := c.cache[cacheKey]
	c.mu.Unlock()

	if ok {
		age := now.Sub(entry.fetchedAt)
		if age <= ModelCatalogFreshTTL {
			return ModelCatalogResponse{
				Agent:     agentKey,
				Models:    cloneModels(entry.models),
				Cached:    true,
				Stale:     false,
				FetchedAt: entry.fetchedAt.Format(time.RFC3339),
			}
		}
		if fast && age <= ModelCatalogStaleTTL {
			// Return stale immediately and refresh asynchronously in background.
			go c.refresh(cacheKey, agentKey, cwd)
			return ModelCatalogResponse{
				Agent:     agentKey,
				Models:    cloneModels(entry.models),
				Cached:    true,
				Stale:     true,
				FetchedAt: entry.fetchedAt.Format(time.RFC3339),
			}
		}
	}

	models := c.refresh(cacheKey, agentKey, cwd)
	return ModelCatalogResponse{
		Agent:     agentKey,
		Models:    cloneModels(models),
		Cached:    false,
		Stale:     false,
		FetchedAt: now.Format(time.RFC3339),
	}
}

func (c *ModelCatalog) refresh(cacheKey, agent, cwd string) []ModelOption {
	models := c.fetcher(agent, cwd)
	now := c.now().UTC()
	c.mu.Lock()
	c.cache[cacheKey] = swrCatalogEntry{
		models:    cloneModels(models),
		fetchedAt: now,
	}
	c.mu.Unlock()
	return models
}

func cloneModels(in []ModelOption) []ModelOption {
	if len(in) == 0 {
		return []ModelOption{}
	}
	out := make([]ModelOption, len(in))
	copy(out, in)
	return out
}

func defaultAgentModels(agent, _ string) []ModelOption {
	all := []ModelOption{
		{ID: "claude-opus-4-6", DisplayName: "Claude Opus 4.6", Agent: "claude", Efforts: []string{"low", "medium", "high", "max"}, DefaultEffort: "high"},
		{ID: "claude-sonnet-4-6", DisplayName: "Claude Sonnet 4.6", Agent: "claude", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium", Fast: true},
		{ID: "gpt-5.4", DisplayName: "GPT-5.4", Agent: "codex", Efforts: []string{"low", "medium", "high", "xhigh"}, DefaultEffort: "high"},
		{ID: "gpt-5.4-mini", DisplayName: "GPT-5.4 Mini", Agent: "codex", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium", Fast: true},
		{ID: "pi-default", DisplayName: "Pi Default", Agent: "pi", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium"},
		{ID: "omp-default", DisplayName: "OMP Default", Agent: "omp", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium"},
		{ID: "gemini-3.1-pro", DisplayName: "Gemini 3.1 Pro", Agent: "agy", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "high"},
		{ID: "opencode-default", DisplayName: "OpenCode Default", Agent: "opencode", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium"},
		{ID: "grok-code", DisplayName: "Grok Code", Agent: "grok", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium"},
	}
	if agent == "" {
		return all
	}
	var filtered []ModelOption
	for _, m := range all {
		if m.Agent == agent {
			filtered = append(filtered, m)
		}
	}
	if filtered == nil {
		return []ModelOption{}
	}
	return filtered
}

// PermissionModeRecord stores the unified permission mode for one terminal.
type PermissionModeRecord struct {
	Address   string         `json:"address"`
	Mode      PermissionMode `json:"mode"`
	UpdatedAt string         `json:"updated_at"`
}

// PermissionModeStore persists unified per-terminal permission modes (ask / auto / bypass)
// atomically (0600) under $XDG_STATE_HOME/linger/herdr-core/permission-modes.json.
type PermissionModeStore struct {
	mu       sync.RWMutex
	filePath string
	now      func() time.Time
	modes    map[string]PermissionModeRecord
}

// NewPermissionModeStore creates a PermissionModeStore and loads persisted state.
func NewPermissionModeStore(stateDir string, now func() time.Time) *PermissionModeStore {
	if now == nil {
		now = time.Now
	}
	filePath := ""
	if strings.TrimSpace(stateDir) != "" {
		filePath = filepath.Join(stateDir, "permission-modes.json")
	}
	s := &PermissionModeStore{
		filePath: filePath,
		now:      now,
		modes:    make(map[string]PermissionModeRecord),
	}
	s.loadLocked()
	return s
}

func (s *PermissionModeStore) loadLocked() {
	if s.filePath == "" {
		return
	}
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		return
	}
	var loaded map[string]PermissionModeRecord
	if json.Unmarshal(raw, &loaded) == nil && loaded != nil {
		for k, v := range loaded {
			if v.Mode.Valid() {
				s.modes[k] = v
			}
		}
	}
}

func (s *PermissionModeStore) saveLocked() error {
	if s.filePath == "" {
		return nil
	}
	encoded, err := json.MarshalIndent(s.modes, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(s.filePath, append(encoded, '\n'))
}

// Set updates the unified permission mode for address and persists atomically.
func (s *PermissionModeStore) Set(address string, mode PermissionMode) (PermissionModeRecord, error) {
	if s == nil {
		return PermissionModeRecord{}, errors.New("permission mode store is nil")
	}
	addr := strings.TrimSpace(address)
	if addr == "" {
		return PermissionModeRecord{}, errors.New("address is required")
	}
	if !mode.Valid() {
		return PermissionModeRecord{}, errors.New("mode must be one of ask, auto, or bypass")
	}
	rec := PermissionModeRecord{
		Address:   addr,
		Mode:      mode,
		UpdatedAt: s.now().UTC().Format(time.RFC3339),
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.modes[addr] = rec
	if err := s.saveLocked(); err != nil {
		return PermissionModeRecord{}, err
	}
	return rec, nil
}

// Get returns the persisted permission mode for address, if set.
func (s *PermissionModeStore) Get(address string) (PermissionMode, bool) {
	if s == nil {
		return "", false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	rec, ok := s.modes[strings.TrimSpace(address)]
	if !ok {
		return "", false
	}
	return rec.Mode, true
}
