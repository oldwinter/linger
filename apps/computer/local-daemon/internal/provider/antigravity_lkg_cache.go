package provider

import (
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	// RuntimeCatalogLKGFilename is the private per-daemon disk cache storing
	// last-known-good Runtime model catalogs across transient probe failures
	// and daemon restarts.
	RuntimeCatalogLKGFilename = "runtime-catalog-lkg.json"
	// DefaultRuntimeCatalogLKGTTL bounds how long a persisted LKG catalog entry
	// remains eligible for transient-failure fallback.
	DefaultRuntimeCatalogLKGTTL = 24 * time.Hour
	// RuntimeCatalogLKGMaxBackoff caps background probe retry backoff while an
	// LKG catalog keeps a Runtime usable across transient outages.
	RuntimeCatalogLKGMaxBackoff = 5 * time.Minute
)

// RuntimeCatalogLKGKey strictly scopes a cached model catalog to one runtime,
// canonical executable, CLI version, and local account identity hash.
type RuntimeCatalogLKGKey struct {
	RuntimeType         string `json:"runtime_type"`
	CanonicalExecutable string `json:"canonical_executable"`
	Version             string `json:"version"`
	AccountKeyHash      string `json:"account_key_hash"`
}

// RuntimeCatalogLKGEntry holds one last-known-good model catalog snapshot.
type RuntimeCatalogLKGEntry struct {
	Key        RuntimeCatalogLKGKey `json:"key"`
	Models     []RuntimeModel       `json:"models"`
	ObservedAt time.Time            `json:"observed_at"`
	ExpiresAt  time.Time            `json:"expires_at"`
}

type runtimeCatalogLKGFile struct {
	SchemaVersion int                               `json:"schema_version"`
	Entries       map[string]RuntimeCatalogLKGEntry `json:"entries"`
}

// AntigravityLKGCache manages thread-safe in-memory and atomically persisted
// disk Last-Known-Good (LKG) model catalogs.
//
// Invariants:
//  1. Empty or failed probe observations never overwrite or clear LKG.
//  2. Transient failures serve valid unexpired LKG matching executable, version,
//     and account identity while keeping status="ready" with stale metadata.
//  3. Explicit authentication_required, account switches, or executable changes
//     immediately invalidate and purge both memory and disk LKG.
type AntigravityLKGCache struct {
	mu                        sync.Mutex
	path                      string
	ttl                       time.Duration
	now                       func() time.Time
	entries                   map[string]RuntimeCatalogLKGEntry
	testAfterLookupLockedHook func(fallback RuntimeDiagnostic, lookupEntry, liveEntry RuntimeCatalogLKGEntry)
}

// NewAntigravityLKGCache constructs an LKG cache backed by
// <stateDir>/runtime-catalog-lkg.json (or in-memory only when stateDir is empty)
// and reloads any valid persisted entries from disk.
func NewAntigravityLKGCache(stateDir string) *AntigravityLKGCache {
	return NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, time.Now)
}

// NewAntigravityLKGCacheWithClock constructs an LKG cache with an explicit TTL
// and clock (for deterministic testing).
func NewAntigravityLKGCacheWithClock(stateDir string, ttl time.Duration, now func() time.Time) *AntigravityLKGCache {
	if ttl <= 0 {
		ttl = DefaultRuntimeCatalogLKGTTL
	}
	if now == nil {
		now = time.Now
	}
	filePath := ""
	if trimmed := strings.TrimSpace(stateDir); trimmed != "" {
		filePath = filepath.Join(filepath.Clean(trimmed), RuntimeCatalogLKGFilename)
	}
	cache := &AntigravityLKGCache{
		path:    filePath,
		ttl:     ttl,
		now:     now,
		entries: make(map[string]RuntimeCatalogLKGEntry),
	}
	cache.loadFromDisk()
	return cache
}

// Path returns the disk persistence path, or "" when running in-memory only.
func (c *AntigravityLKGCache) Path() string {
	if c == nil {
		return ""
	}
	return c.path
}

// SaveFromDiagnostic persists a fresh, non-degraded ready diagnostic with at
// least one model. Empty or failed diagnostics are ignored so LKG is never
// overwritten or cleared by transient failures.
func (c *AntigravityLKGCache) SaveFromDiagnostic(diag RuntimeDiagnostic) bool {
	if c == nil {
		return false
	}
	if diag.Status != "ready" || diag.authProbeDegraded || diag.AccountIdentityInconclusive ||
		len(diag.Models) == 0 || strings.TrimSpace(diag.Type) == "" || strings.TrimSpace(diag.ExecutablePath) == "" {
		return false
	}
	if diag.Error != nil && diag.Error.Code == RuntimeErrorCodeCatalogStale {
		return false
	}
	now := c.now().UTC()
	entry := RuntimeCatalogLKGEntry{
		Key: RuntimeCatalogLKGKey{
			RuntimeType:         strings.TrimSpace(diag.Type),
			CanonicalExecutable: filepath.Clean(strings.TrimSpace(diag.ExecutablePath)),
			Version:             strings.TrimSpace(diag.Version),
			AccountKeyHash:      strings.TrimSpace(diag.AccountKeyHash),
		},
		Models:     cloneRuntimeModels(diag.Models),
		ObservedAt: now,
		ExpiresAt:  now.Add(c.ttl),
	}
	c.mu.Lock()
	c.entries[entry.Key.RuntimeType] = entry
	c.persistLocked()
	c.mu.Unlock()
	return true
}

// Lookup returns a deep copy of the unexpired LKG entry matching runtimeType,
// canonicalExecutable, version (when both non-empty), and accountKeyHash.
// If accountKeyHash or canonicalExecutable conflicts with the cached entry,
// the conflicting LKG entry is immediately invalidated and purged from memory
// and disk to guarantee zero cross-account or cross-binary leakage.
func (c *AntigravityLKGCache) Lookup(runtimeType, canonicalExecutable, version, accountKeyHash string) (RuntimeCatalogLKGEntry, bool) {
	if c == nil {
		return RuntimeCatalogLKGEntry{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lookupLocked(runtimeType, canonicalExecutable, version, accountKeyHash)
}

func (c *AntigravityLKGCache) lookupLocked(runtimeType, canonicalExecutable, version, accountKeyHash string) (RuntimeCatalogLKGEntry, bool) {
	rt := strings.TrimSpace(runtimeType)
	exe := strings.TrimSpace(canonicalExecutable)
	if exe != "" {
		exe = filepath.Clean(exe)
	}
	ver := strings.TrimSpace(version)
	acct := strings.TrimSpace(accountKeyHash)

	entry, ok := c.entries[rt]
	if !ok || len(entry.Models) == 0 {
		return RuntimeCatalogLKGEntry{}, false
	}
	if exe == "" || entry.Key.CanonicalExecutable != exe {
		delete(c.entries, rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	if ver != "" && entry.Key.Version != "" && entry.Key.Version != ver {
		delete(c.entries, rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	if entry.Key.AccountKeyHash != acct {
		delete(c.entries, rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	now := c.now().UTC()
	if !entry.ExpiresAt.IsZero() && now.After(entry.ExpiresAt) {
		delete(c.entries, rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	return cloneRuntimeCatalogLKGEntry(entry), true
}

func (c *AntigravityLKGCache) setTestAfterLookupLockedHook(hook func(fallback RuntimeDiagnostic, lookupEntry, liveEntry RuntimeCatalogLKGEntry)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.testAfterLookupLockedHook = hook
	c.mu.Unlock()
}

// Invalidate immediately removes the cached LKG entry for runtimeType from
// both memory and disk.
func (c *AntigravityLKGCache) Invalidate(runtimeType string) {
	if c == nil {
		return
	}
	rt := strings.TrimSpace(runtimeType)
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, existed := c.entries[rt]; !existed && c.path == "" {
		return
	}
	delete(c.entries, rt)
	c.persistLocked()
}

// Snapshot returns a copy of the cached entry for runtimeType without
// mutating or invalidating it (intended for inspection and testing).
func (c *AntigravityLKGCache) Snapshot(runtimeType string) (RuntimeCatalogLKGEntry, bool) {
	if c == nil {
		return RuntimeCatalogLKGEntry{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[strings.TrimSpace(runtimeType)]
	if !ok {
		return RuntimeCatalogLKGEntry{}, false
	}
	return cloneRuntimeCatalogLKGEntry(entry), true
}

// ApplyFallback updates a transient-failure diagnostic to serve valid LKG
// models with status="ready" and RUNTIME_CATALOG_STALE metadata so users keep
// using selectable models while background retries continue. Explicit
// authentication_required, not_installed, and incompatible statuses never fall
// back to LKG (and authentication_required immediately purges LKG).
//
// Lookup and fallback diagnostic construction execute atomically under a
// single c.mu critical section so concurrent Invalidate, authentication_required,
// or SaveFromDiagnostic calls cannot interleave between lookup and fallback
// construction. Cached Models (including AllowedReasoningEffort slices),
// Health (including SandboxPassport slices), AvailableCommands, Error, and
// candidate slices are deep-copied so mutating the returned diagnostic never
// aliases cached or caller state.
func (c *AntigravityLKGCache) ApplyFallback(diag RuntimeDiagnostic, accountKeyHash string) (RuntimeDiagnostic, bool) {
	if c == nil || diag.Type != "antigravity" {
		return diag, false
	}
	switch diag.Status {
	case "authentication_required":
		c.Invalidate(diag.Type)
		return diag, false
	case "not_installed", "incompatible":
		return diag, false
	}
	if !isTransientAntigravityCatalogFailure(diag) {
		return diag, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.lookupLocked(diag.Type, diag.ExecutablePath, diag.Version, accountKeyHash)
	if !ok {
		return diag, false
	}
	fallback := buildAntigravityLKGFallbackDiagnostic(diag, entry)
	if c.testAfterLookupLockedHook != nil {
		liveEntry := c.entries[strings.TrimSpace(diag.Type)]
		c.testAfterLookupLockedHook(fallback, entry, cloneRuntimeCatalogLKGEntry(liveEntry))
	}
	return fallback, true
}

func buildAntigravityLKGFallbackDiagnostic(diag RuntimeDiagnostic, entry RuntimeCatalogLKGEntry) RuntimeDiagnostic {
	fallback := diag
	fallback.Status = "ready"
	fallback.Models = cloneRuntimeModels(entry.Models)
	fallback.Health = cloneRuntimeHealth(diag.Health)
	fallback.AvailableCommands = native.CloneRuntimeCommands(diag.AvailableCommands)
	fallback.candidatePaths = slices.Clone(diag.candidatePaths)
	fallback.candidateInfos = slices.Clone(diag.candidateInfos)
	fallback.ModelCatalogError = ""
	fallback.AccountKeyHash = entry.Key.AccountKeyHash
	fallback.AccountObservationCached = true
	fallback.authProbeDegraded = true
	staleMsg := "Using cached Antigravity models while refreshing in the background"
	if diag.Error != nil && strings.TrimSpace(diag.Error.Message) != "" {
		staleMsg = truncateRunes(strings.TrimSpace(diag.Error.Message), 240)
	}
	fallback.Error = &DiagnosticError{
		Code:    RuntimeErrorCodeCatalogStale,
		Message: staleMsg,
	}
	return fallback
}

// ReconcileAntigravityDiagnostic updates the LKG cache from diag and, when
// diag represents a transient failure, applies LKG fallback if a matching
// unexpired entry exists.
func (c *AntigravityLKGCache) ReconcileAntigravityDiagnostic(diag RuntimeDiagnostic, env map[string]string, fallbackAccountKeyHash string) (RuntimeDiagnostic, bool) {
	if c == nil || diag.Type != "antigravity" {
		return diag, false
	}
	if diag.Status == "authentication_required" {
		c.Invalidate(diag.Type)
		return diag, false
	}
	if diag.Status == "ready" && !diag.authProbeDegraded && !diag.AccountIdentityInconclusive && len(diag.Models) > 0 {
		c.SaveFromDiagnostic(diag)
		return diag, false
	}
	accountHash := strings.TrimSpace(diag.AccountKeyHash)
	if accountHash == "" {
		accountHash = strings.TrimSpace(fallbackAccountKeyHash)
	}
	if accountHash == "" && len(env) > 0 {
		if activeID, state, _ := localworkspace.ReadAntigravityHostActivePublicIdentityState(env); state == localworkspace.AntigravityIdentityKnown {
			accountHash = strings.TrimSpace(activeID.AccountKeyHash)
		} else if localID, ok := localworkspace.ReadAntigravityLocalPublicIdentity(env); ok {
			accountHash = strings.TrimSpace(localID.AccountKeyHash)
		}
	}
	return c.ApplyFallback(diag, accountHash)
}

func isTransientAntigravityCatalogFailure(diag RuntimeDiagnostic) bool {
	if diag.Type != "antigravity" {
		return false
	}
	if diag.Status == "ready" && len(diag.Models) == 0 {
		return true
	}
	if diag.Status != "error" {
		return false
	}
	if diag.authProbeTimedOut || diag.authProbeFailed || diag.AccountIdentityInconclusive {
		return true
	}
	if diag.Error != nil {
		return isRuntimeDiagnosticErrorCode(diag.Error.Code)
	}
	return false
}

func (c *AntigravityLKGCache) loadFromDisk() {
	if c.path == "" {
		return
	}
	raw, err := os.ReadFile(c.path)
	if err != nil {
		return
	}
	var payload runtimeCatalogLKGFile
	if err := json.Unmarshal(raw, &payload); err != nil {
		slog.Warn("runner.runtime_catalog_lkg.load_failed", "error", err)
		return
	}
	now := c.now().UTC()
	for key, entry := range payload.Entries {
		rt := strings.TrimSpace(entry.Key.RuntimeType)
		if rt == "" {
			rt = strings.TrimSpace(key)
		}
		if rt == "" || entry.Key.CanonicalExecutable == "" || len(entry.Models) == 0 {
			continue
		}
		if !entry.ExpiresAt.IsZero() && now.After(entry.ExpiresAt) {
			continue
		}
		entry.Key.RuntimeType = rt
		entry.Key.CanonicalExecutable = filepath.Clean(entry.Key.CanonicalExecutable)
		c.entries[rt] = cloneRuntimeCatalogLKGEntry(entry)
	}
}

func (c *AntigravityLKGCache) persistLocked() {
	if c.path == "" {
		return
	}
	if len(c.entries) == 0 {
		if err := os.Remove(c.path); err != nil && !os.IsNotExist(err) {
			slog.Warn("runner.runtime_catalog_lkg.remove_failed", "error", err)
		}
		return
	}
	dir := filepath.Dir(c.path)
	if err := privatefs.EnsureDir(dir); err != nil {
		slog.Warn("runner.runtime_catalog_lkg.persist_dir_failed", "error", err)
		return
	}
	payload := runtimeCatalogLKGFile{
		SchemaVersion: 1,
		Entries:       c.entries,
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		slog.Warn("runner.runtime_catalog_lkg.marshal_failed", "error", err)
		return
	}
	encoded = append(encoded, '\n')
	tmpFile, err := os.CreateTemp(dir, ".runtime-catalog-lkg-*.tmp")
	if err != nil {
		slog.Warn("runner.runtime_catalog_lkg.temp_failed", "error", err)
		return
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() { _ = os.Remove(tmpPath) }
	if _, err := tmpFile.Write(encoded); err != nil {
		_ = tmpFile.Close()
		cleanupTmp()
		slog.Warn("runner.runtime_catalog_lkg.write_failed", "error", err)
		return
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		cleanupTmp()
		slog.Warn("runner.runtime_catalog_lkg.chmod_failed", "error", err)
		return
	}
	if err := tmpFile.Close(); err != nil {
		cleanupTmp()
		slog.Warn("runner.runtime_catalog_lkg.close_failed", "error", err)
		return
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		cleanupTmp()
		slog.Warn("runner.runtime_catalog_lkg.chmod_failed", "error", err)
		return
	}
	if err := os.Rename(tmpPath, c.path); err != nil {
		cleanupTmp()
		slog.Warn("runner.runtime_catalog_lkg.rename_failed", "error", err)
	}
}

func cloneRuntimeHealth(health *RuntimeHealth) *RuntimeHealth {
	if health == nil {
		return nil
	}
	copied := *health
	if health.SandboxPassport != nil {
		passport := *health.SandboxPassport
		passport.WritableScopeLabels = slices.Clone(passport.WritableScopeLabels)
		passport.DeniedCategories = slices.Clone(passport.DeniedCategories)
		passport.GitGatewayRepos = slices.Clone(passport.GitGatewayRepos)
		copied.SandboxPassport = &passport
	}
	return &copied
}

func cloneRuntimeCatalogLKGEntry(entry RuntimeCatalogLKGEntry) RuntimeCatalogLKGEntry {
	copied := entry
	copied.Models = cloneRuntimeModels(entry.Models)
	return copied
}

func cloneRuntimeModels(models []RuntimeModel) []RuntimeModel {
	if len(models) == 0 {
		return nil
	}
	copied := make([]RuntimeModel, len(models))
	for i, model := range models {
		copied[i] = model
		if model.AllowedReasoningEffort != nil {
			copied[i].AllowedReasoningEffort = slices.Clone(model.AllowedReasoningEffort)
		} else {
			copied[i].AllowedReasoningEffort = []string{}
		}
	}
	return copied
}
