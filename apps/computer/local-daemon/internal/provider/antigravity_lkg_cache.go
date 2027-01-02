package provider

import (
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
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

	runtimeCatalogLKGSchemaVersion  = 1
	antigravityLKGMaxFileBytes      = 2 << 20
	antigravityLKGMaxRuntimeKeyLen  = 64
	antigravityLKGMaxAccountHashLen = 256
)

var errAntigravityLKGExceedsSizeLimit = errors.New("runtime catalog LKG exceeds maximum persisted size")

// RuntimeCatalogLKGKey strictly scopes a cached model catalog to one runtime,
// canonical executable (and live executable SHA-256 fingerprint when backed by
// a file on disk), CLI version, and local account identity hash.
type RuntimeCatalogLKGKey struct {
	RuntimeType           string `json:"runtime_type"`
	CanonicalExecutable   string `json:"canonical_executable"`
	Version               string `json:"version"`
	AccountKeyHash        string `json:"account_key_hash"`
	ExecutableFingerprint string `json:"executable_fingerprint,omitempty"`
	ExecutableOverride    string `json:"executable_override,omitempty"`
	CustomWrapper         bool   `json:"custom_wrapper,omitempty"`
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
type AntigravityLKGCache struct {
	mu             sync.Mutex
	path           string
	ttl            time.Duration
	now            func() time.Time
	entries        map[string]RuntimeCatalogLKGEntry
	entryRevs      map[string]uint64
	nextRev        uint64
	lastPersistErr error
	diskDirty      bool

	testAfterLookupLockedHook  func(fallback RuntimeDiagnostic, lookupEntry, liveEntry RuntimeCatalogLKGEntry)
	testAfterLookupInspectHook func()
	testRemoveFileHook         func(path string) error
	testAtomicWriteHook        func(path string, data []byte) error
	testOverwriteFileHook      func(path string, data []byte) error
	testInspectExecutableHook  func(canonicalPath, overridePath string) localworkspace.AntigravityExecutableInspection
	testValidateExecutableHook func(entryPath, canonicalPath string) error
	testAfterSaveInspectHook   func()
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
	cache := &AntigravityLKGCache{
		path:      resolveLKGStoragePath(stateDir),
		ttl:       ttl,
		now:       now,
		entries:   make(map[string]RuntimeCatalogLKGEntry),
		entryRevs: make(map[string]uint64),
	}
	cache.loadFromDisk()
	return cache
}

func (c *AntigravityLKGCache) setEntryLocked(rt string, entry RuntimeCatalogLKGEntry) {
	if c.entries == nil {
		c.entries = make(map[string]RuntimeCatalogLKGEntry, 1)
	}
	if c.entryRevs == nil {
		c.entryRevs = make(map[string]uint64, 1)
	}
	c.nextRev++
	c.entries[rt] = entry
	c.entryRevs[rt] = c.nextRev
}

func (c *AntigravityLKGCache) deleteEntryLocked(rt string) {
	delete(c.entries, rt)
	delete(c.entryRevs, rt)
	c.nextRev++
}

func sameLKGEntryIdentity(prev, next RuntimeCatalogLKGKey) bool {
	if prev.RuntimeType != next.RuntimeType ||
		prev.CanonicalExecutable != next.CanonicalExecutable ||
		prev.AccountKeyHash != next.AccountKeyHash ||
		prev.ExecutableFingerprint != next.ExecutableFingerprint ||
		prev.CustomWrapper != next.CustomWrapper {
		return false
	}
	return prev.Version == "" || next.Version == "" || prev.Version == next.Version
}

func resolveLKGStoragePath(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	if strings.ContainsRune(trimmed, 0) {
		slog.Warn("runner.runtime_catalog_lkg.invalid_storage_path")
		return ""
	}
	cleanDir := filepath.Clean(trimmed)
	if cleanDir == "" || cleanDir == "." || cleanDir == ".." {
		slog.Warn("runner.runtime_catalog_lkg.invalid_storage_path")
		return ""
	}
	return filepath.Join(cleanDir, RuntimeCatalogLKGFilename)
}

func isValidLKGRuntimeKey(rt string) bool {
	if rt == "" || len(rt) > antigravityLKGMaxRuntimeKeyLen {
		return false
	}
	for i := 0; i < len(rt); i++ {
		c := rt[i]
		alnum := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if (i == 0 && !alnum) || (!alnum && c != '-' && c != '_') {
			return false
		}
	}
	return true
}

func isValidLKGAccountKeyHash(hash string) bool {
	if hash == "" || len(hash) > antigravityLKGMaxAccountHashLen {
		return false
	}
	for i := 0; i < len(hash); i++ {
		if hash[i] <= ' ' || hash[i] > '~' {
			return false
		}
	}
	return true
}

func isValidLKGExecutablePath(exe string) bool {
	if exe == "" || strings.ContainsRune(exe, 0) {
		return false
	}
	base := filepath.Base(filepath.Clean(exe))
	return base != "" && base != "." && base != ".." && base != string(filepath.Separator)
}

func hasAmbiguousOrKnownAccountSignals(diag RuntimeDiagnostic) bool {
	return diag.AccountIdentityKnown || diag.AccountIdentityInconclusive ||
		diag.AntigravityLoginSource != "" || strings.TrimSpace(diag.AccountEmail) != "" ||
		strings.TrimSpace(diag.AntigravityFileLogin.AccountKeyHash) != ""
}

// Path returns the disk persistence path, or "" when running in-memory only.
func (c *AntigravityLKGCache) Path() string {
	if c == nil {
		return ""
	}
	return c.path
}

// SaveFromDiagnostic persists a fresh, non-degraded, non-cached ready
// diagnostic with at least one model and a valid account identity. EntryPath
// validation and single-handle SHA-256 executable inspection run before
// acquiring c.mu and are re-verified under c.mu to prevent save-time TOCTOU.
func (c *AntigravityLKGCache) SaveFromDiagnostic(diag RuntimeDiagnostic) bool {
	if c == nil || diag.Status != "ready" || diag.authProbeDegraded ||
		diag.AccountObservationCached || diag.AccountIdentityInconclusive || len(diag.Models) == 0 {
		return false
	}
	if diag.Error != nil && diag.Error.Code == RuntimeErrorCodeCatalogStale {
		return false
	}
	rt, rawExe, acct := strings.TrimSpace(diag.Type), strings.TrimSpace(diag.ExecutablePath), strings.TrimSpace(diag.AccountKeyHash)
	if !isValidLKGRuntimeKey(rt) || !isValidLKGExecutablePath(rawExe) || !isValidLKGAccountKeyHash(acct) {
		return false
	}
	exe, ver, override, entryPath := filepath.Clean(rawExe), strings.TrimSpace(diag.Version), strings.TrimSpace(diag.ExecutableOverride), strings.TrimSpace(diag.EntryPath)
	if entryPath != "" && strings.ContainsRune(entryPath, 0) {
		return false
	}
	models := cloneRuntimeModels(diag.Models)

	c.mu.Lock()
	validateHook, inspectHook, afterInspectHook := c.testValidateExecutableHook, c.testInspectExecutableHook, c.testAfterSaveInspectHook
	c.mu.Unlock()

	if entryPath != "" && callValidateExecutable(validateHook, entryPath, exe) != nil {
		return false
	}
	inspected := callInspectExecutable(inspectHook, exe, override)
	if !antigravityInspectionMatchesProbeInfo(inspected, diag.executable, diag.AntigravityFileLogin.Script) ||
		(!inspected.RegularFile && !inspected.NotExist) ||
		(inspected.RegularFile && strings.TrimSpace(inspected.Fingerprint) == "") ||
		(inspected.CustomWrapper && !inspected.RegularFile) {
		return false
	}
	if afterInspectHook != nil {
		afterInspectHook()
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if entryPath != "" && callValidateExecutable(c.testValidateExecutableHook, entryPath, exe) != nil {
		return false
	}
	// Close save-time TOCTOU between outside-lock hashing and commit under c.mu.
	if inspectHook == nil && !verifyExecutableUnchangedSinceInspection(exe, inspected) {
		return false
	}

	now := c.now().UTC()
	nextEntry := RuntimeCatalogLKGEntry{
		Key: RuntimeCatalogLKGKey{
			RuntimeType:           rt,
			CanonicalExecutable:   exe,
			Version:               ver,
			AccountKeyHash:        acct,
			ExecutableFingerprint: inspected.Fingerprint,
			ExecutableOverride:    override,
			CustomWrapper:         inspected.CustomWrapper,
		},
		Models:     models,
		ObservedAt: now,
		ExpiresAt:  now.Add(c.ttl),
	}
	prev, existed := c.entries[rt]
	prevDiskDirty := c.diskDirty
	candidate := maps.Clone(c.entries)
	if candidate == nil {
		candidate = make(map[string]RuntimeCatalogLKGEntry, 1)
	}
	candidate[rt] = nextEntry
	encoded, err := encodeAntigravityLKGPayload(runtimeCatalogLKGFile{
		SchemaVersion: runtimeCatalogLKGSchemaVersion,
		Entries:       candidate,
	})
	if err != nil {
		c.lastPersistErr = err
		slog.Warn("runner.runtime_catalog_lkg.persist_rejected", "error", err)
		return false
	}
	if c.path != "" && !c.writeEncodedLocked(encoded, false) {
		writeErr := c.lastPersistErr
		if !existed || sameLKGEntryIdentity(prev.Key, nextEntry.Key) {
			// AtomicOverwriteFile failed atomically without touching the
			// existing disk file; preserve pre-call in-memory state and prior
			// diskDirty so subsequent lookups do not overwrite disk with a hole.
			c.diskDirty = prevDiskDirty
			c.lastPersistErr = writeErr
			return false
		}
		// Cross-account or cross-executable replacement failed to persist:
		// evict the stale prior entry fail-closed and purge disk (or retain
		// diskDirty=true for self-healing on recovery).
		c.deleteEntryLocked(rt)
		c.persistLocked()
		if c.lastPersistErr == nil {
			c.lastPersistErr = writeErr
		}
		return false
	}
	c.setEntryLocked(rt, nextEntry)
	c.lastPersistErr = nil
	c.diskDirty = false
	return true
}

func verifyExecutableUnchangedSinceInspection(exe string, inspected localworkspace.AntigravityExecutableInspection) bool {
	if inspected.RegularFile {
		if inspected.Info == nil {
			return false
		}
		curInfo, err := os.Lstat(exe)
		return err == nil && curInfo.Mode().IsRegular() && !fileInfoChanged(curInfo, inspected.Info)
	}
	if inspected.NotExist {
		_, err := os.Lstat(exe)
		return errors.Is(err, os.ErrNotExist)
	}
	return false
}

// Lookup returns a deep copy of the unexpired LKG entry matching runtimeType,
// canonicalExecutable, live executable SHA-256 fingerprint, version (when both
// non-empty), and accountKeyHash. Conflicts or expiry immediately purge memory
// and disk to prevent cross-account or cross-binary leakage. Executable
// SHA-256 streaming executes outside c.mu after fast O(1) key and TTL checks.
func (c *AntigravityLKGCache) Lookup(runtimeType, canonicalExecutable, version, accountKeyHash string) (RuntimeCatalogLKGEntry, bool) {
	if c == nil {
		return RuntimeCatalogLKGEntry{}, false
	}
	return c.lookupOrApplyFallback(runtimeType, canonicalExecutable, version, accountKeyHash, "", "", nil, nil, nil)
}

// lookupOrApplyFallback executes a 3-phase lookup so full-file SHA-256
// executable hashing never runs while holding c.mu and TTL expiry is checked
// before any binary I/O:
//
//  1. Phase 1 (under c.mu, O(1)): validate key/account/TTL and snapshot the
//     candidate key and revision, failing fast and purging on mismatch/expiry.
//  2. Phase 2 (unlocked): validate EntryPath (when set) and run single-handle
//     streaming SHA-256 inspection via InspectAntigravityExecutable.
//  3. Phase 3 (under c.mu, O(1)): re-verify revision/key, EntryPath, fast
//     Lstat identity consistency since Phase 2, and fresh TTL, then run
//     onHitLocked (building and deep-copying fallback diagnostics) under c.mu.
func (c *AntigravityLKGCache) lookupOrApplyFallback(
	runtimeType, canonicalExecutable, version, accountKeyHash, overridePath, entryPath string,
	probeExec, probeScript os.FileInfo,
	onHitLocked func(entry RuntimeCatalogLKGEntry),
) (RuntimeCatalogLKGEntry, bool) {
	rt := strings.TrimSpace(runtimeType)
	trimmedEntryPath := strings.TrimSpace(entryPath)
	if trimmedEntryPath != "" && strings.ContainsRune(trimmedEntryPath, 0) {
		c.Invalidate(rt)
		return RuntimeCatalogLKGEntry{}, false
	}
	rawExe, ver, acct := strings.TrimSpace(canonicalExecutable), strings.TrimSpace(version), strings.TrimSpace(accountKeyHash)
	exe := ""
	if isValidLKGExecutablePath(rawExe) {
		exe = filepath.Clean(rawExe)
	}

	// Phase 1 (under c.mu, fast O(1)): check key, account, and TTL BEFORE hashing.
	c.mu.Lock()
	if !isValidLKGRuntimeKey(rt) {
		if c.diskDirty {
			c.persistLocked()
		}
		c.mu.Unlock()
		return RuntimeCatalogLKGEntry{}, false
	}
	entry, ok := c.entries[rt]
	if !ok || len(entry.Models) == 0 {
		if c.diskDirty {
			c.persistLocked()
		}
		c.mu.Unlock()
		return RuntimeCatalogLKGEntry{}, false
	}
	nowPhase1 := c.now().UTC()
	if exe == "" || entry.Key.CanonicalExecutable != exe ||
		(ver != "" && entry.Key.Version != "" && entry.Key.Version != ver) ||
		!isValidLKGAccountKeyHash(acct) || !isValidLKGAccountKeyHash(entry.Key.AccountKeyHash) ||
		entry.Key.AccountKeyHash != acct ||
		entry.ExpiresAt.IsZero() || nowPhase1.After(entry.ExpiresAt) {
		c.deleteEntryLocked(rt)
		c.persistLocked()
		c.mu.Unlock()
		return RuntimeCatalogLKGEntry{}, false
	}
	snapRev := c.entryRevs[rt]
	snapKey := entry.Key
	effectiveOverride := effectiveAntigravityLKGOverride(overridePath, snapKey)
	validateHook := c.testValidateExecutableHook
	inspectHook := c.testInspectExecutableHook
	afterInspectHook := c.testAfterLookupInspectHook
	c.mu.Unlock()

	// Phase 2 (unlocked): EntryPath validation and full-file SHA-256 inspection.
	entryPathValid := true
	if trimmedEntryPath != "" && callValidateExecutable(validateHook, trimmedEntryPath, exe) != nil {
		entryPathValid = false
	}
	var inspected localworkspace.AntigravityExecutableInspection
	inspectionOK := false
	if entryPathValid {
		inspected = callInspectExecutable(inspectHook, exe, effectiveOverride)
		inspectionOK = antigravityInspectionMatchesProbeInfo(inspected, probeExec, probeScript) &&
			antigravityLKGInspectionMatchesKey(inspected, snapKey)
	}
	if afterInspectHook != nil {
		afterInspectHook()
	}

	// Phase 3 (under c.mu, fast O(1)): re-verify state, identity, and TTL, then
	// run onHitLocked inside the single linearization critical section.
	c.mu.Lock()
	defer c.mu.Unlock()
	cur, ok := c.entries[rt]
	if !ok || len(cur.Models) == 0 {
		if c.diskDirty {
			c.persistLocked()
		}
		return RuntimeCatalogLKGEntry{}, false
	}
	if c.entryRevs[rt] != snapRev || cur.Key != snapKey {
		// Entry was invalidated or replaced during Phase 2; fail closed
		// without clobbering a newer entry.
		return RuntimeCatalogLKGEntry{}, false
	}
	if !entryPathValid || !inspectionOK {
		c.deleteEntryLocked(rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	if trimmedEntryPath != "" && callValidateExecutable(c.testValidateExecutableHook, trimmedEntryPath, exe) != nil {
		c.deleteEntryLocked(rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	if inspectHook == nil && !verifyExecutableUnchangedSinceInspection(exe, inspected) {
		c.deleteEntryLocked(rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	nowPhase3 := c.now().UTC()
	if cur.ExpiresAt.IsZero() || nowPhase3.After(cur.ExpiresAt) {
		c.deleteEntryLocked(rt)
		c.persistLocked()
		return RuntimeCatalogLKGEntry{}, false
	}
	if c.diskDirty {
		c.persistLocked()
	}
	cloned := cloneRuntimeCatalogLKGEntry(cur)
	if onHitLocked != nil {
		onHitLocked(cloned)
	}
	return cloned, true
}

func (c *AntigravityLKGCache) setTestAfterLookupLockedHook(hook func(fallback RuntimeDiagnostic, lookupEntry, liveEntry RuntimeCatalogLKGEntry)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.testAfterLookupLockedHook = hook
	c.mu.Unlock()
}

func callValidateExecutable(hook func(entryPath, canonicalPath string) error, entryPath, canonicalPath string) error {
	if hook != nil {
		return hook(entryPath, canonicalPath)
	}
	return ValidateRuntimeExecutable(entryPath, canonicalPath)
}

func callInspectExecutable(hook func(canonicalPath, overridePath string) localworkspace.AntigravityExecutableInspection, canonicalPath, overridePath string) localworkspace.AntigravityExecutableInspection {
	if hook != nil {
		return hook(canonicalPath, overridePath)
	}
	return localworkspace.InspectAntigravityExecutable(canonicalPath, overridePath)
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
	if !isValidLKGRuntimeKey(rt) {
		if c.diskDirty {
			c.persistLocked()
		}
		return
	}
	if _, existed := c.entries[rt]; !existed && !c.diskDirty && c.path == "" {
		return
	}
	c.deleteEntryLocked(rt)
	c.persistLocked()
}

// InvalidateIfAccountNot removes the cached LKG entry for runtimeType from
// both memory and disk unless the currently cached entry already belongs to
// the validated non-empty keepAccountKeyHash. Empty or malformed values fail
// closed by invalidating unconditionally.
func (c *AntigravityLKGCache) InvalidateIfAccountNot(runtimeType, keepAccountKeyHash string) {
	if c == nil {
		return
	}
	keepHash := strings.TrimSpace(keepAccountKeyHash)
	if !isValidLKGAccountKeyHash(keepHash) {
		c.Invalidate(runtimeType)
		return
	}
	rt := strings.TrimSpace(runtimeType)
	c.mu.Lock()
	defer c.mu.Unlock()
	if !isValidLKGRuntimeKey(rt) {
		if c.diskDirty {
			c.persistLocked()
		}
		return
	}
	if entry, ok := c.entries[rt]; ok && strings.TrimSpace(entry.Key.AccountKeyHash) == keepHash {
		if c.diskDirty {
			c.persistLocked()
		}
		return
	}
	if _, existed := c.entries[rt]; !existed && !c.diskDirty && c.path == "" {
		return
	}
	c.deleteEntryLocked(rt)
	c.persistLocked()
}

// Snapshot returns a copy of the cached entry for runtimeType without
// mutating or invalidating it (intended for inspection and testing).
func (c *AntigravityLKGCache) Snapshot(runtimeType string) (RuntimeCatalogLKGEntry, bool) {
	if c == nil {
		return RuntimeCatalogLKGEntry{}, false
	}
	rt := strings.TrimSpace(runtimeType)
	if !isValidLKGRuntimeKey(rt) {
		return RuntimeCatalogLKGEntry{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[rt]
	if !ok {
		return RuntimeCatalogLKGEntry{}, false
	}
	return cloneRuntimeCatalogLKGEntry(entry), true
}

// ApplyFallback updates a transient-failure diagnostic to serve valid LKG
// models with status="ready" and RUNTIME_CATALOG_STALE metadata. Full-file
// executable SHA-256 inspection executes unlocked in Phase 2, while Phase 3
// re-verifies revision/identity/TTL and runs deep-copied fallback diagnostic
// construction atomically under a single c.mu critical section. Explicit
// authentication_required, not_installed, incompatible, inconclusive, and
// mismatched-account statuses fail closed.
func (c *AntigravityLKGCache) ApplyFallback(diag RuntimeDiagnostic, accountKeyHash string) (RuntimeDiagnostic, bool) {
	if c == nil || diag.Type != "antigravity" || diag.AccountObservationCached {
		return diag, false
	}
	switch diag.Status {
	case "authentication_required":
		c.Invalidate(diag.Type)
		return diag, false
	case "not_installed", "incompatible":
		return diag, false
	}
	if diag.AccountIdentityInconclusive {
		if diag.Status != "ready" || len(diag.Models) == 0 {
			c.Invalidate(diag.Type)
		}
		return diag, false
	}
	diagHash, reqHash := strings.TrimSpace(diag.AccountKeyHash), strings.TrimSpace(accountKeyHash)
	if diagHash != "" {
		if !isValidLKGAccountKeyHash(diagHash) {
			c.Invalidate(diag.Type)
			return diag, false
		}
		if diagHash != reqHash {
			if !diag.AccountObservationCached {
				c.InvalidateIfAccountNot(diag.Type, diagHash)
			}
			return diag, false
		}
	} else if hasAmbiguousOrKnownAccountSignals(diag) {
		if diag.Status != "ready" || len(diag.Models) == 0 {
			c.Invalidate(diag.Type)
		}
		return diag, false
	}
	if !isTransientAntigravityCatalogFailure(diag) {
		return diag, false
	}

	var fallback RuntimeDiagnostic
	_, ok := c.lookupOrApplyFallback(
		diag.Type,
		diag.ExecutablePath,
		diag.Version,
		reqHash,
		diag.ExecutableOverride,
		diag.EntryPath,
		diag.executable,
		diag.AntigravityFileLogin.Script,
		func(entry RuntimeCatalogLKGEntry) {
			fallback = buildAntigravityLKGFallbackDiagnostic(diag, entry)
			if c.testAfterLookupLockedHook != nil {
				liveEntry := c.entries[strings.TrimSpace(diag.Type)]
				c.testAfterLookupLockedHook(fallback, entry, cloneRuntimeCatalogLKGEntry(liveEntry))
			}
		},
	)
	if !ok {
		return diag, false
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
// diag represents a transient failure, applies LKG fallback only when diag
// carries a valid non-conflicting AccountKeyHash or the caller explicitly
// supplies a well-formed fallbackAccountKeyHash while diag has no conflicting,
// revoked/logged-out, or inconclusive identity signals. It never borrows host
// OAuth identity from env or guesses an account from cache state.
func (c *AntigravityLKGCache) ReconcileAntigravityDiagnostic(diag RuntimeDiagnostic, _ map[string]string, fallbackAccountKeyHash string) (RuntimeDiagnostic, bool) {
	if c == nil || diag.Type != "antigravity" || diag.AccountObservationCached {
		return diag, false
	}
	switch diag.Status {
	case "authentication_required", "not_installed", "incompatible":
		c.Invalidate(diag.Type)
		return diag, false
	}
	if diag.Status == "ready" && len(diag.Models) > 0 {
		if diag.authProbeDegraded || diag.AccountObservationCached || diag.AccountIdentityInconclusive {
			return diag, false
		}
		diagHash := strings.TrimSpace(diag.AccountKeyHash)
		if !isValidLKGAccountKeyHash(diagHash) {
			if diagHash != "" || hasAmbiguousOrKnownAccountSignals(diag) {
				c.Invalidate(diag.Type)
			}
			return diag, false
		}
		c.SaveFromDiagnostic(diag)
		return diag, false
	}
	if diag.AccountIdentityInconclusive {
		c.Invalidate(diag.Type)
		return diag, false
	}
	diagHash, fallbackHash := strings.TrimSpace(diag.AccountKeyHash), strings.TrimSpace(fallbackAccountKeyHash)
	if diagHash != "" {
		if !isValidLKGAccountKeyHash(diagHash) {
			c.Invalidate(diag.Type)
			return diag, false
		}
		if fallbackHash != "" && fallbackHash != diagHash {
			if !diag.AccountObservationCached {
				c.InvalidateIfAccountNot(diag.Type, diagHash)
			}
			return diag, false
		}
		return c.ApplyFallback(diag, diagHash)
	}
	if hasAmbiguousOrKnownAccountSignals(diag) {
		c.Invalidate(diag.Type)
		return diag, false
	}
	if !isTransientAntigravityCatalogFailure(diag) {
		return diag, false
	}
	if !isValidLKGAccountKeyHash(fallbackHash) {
		if fallbackHash != "" {
			c.Invalidate(diag.Type)
		}
		return diag, false
	}
	return c.ApplyFallback(diag, fallbackHash)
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
	if diag.authProbeTimedOut || diag.authProbeFailed {
		return true
	}
	return diag.Error != nil && isRuntimeDiagnosticErrorCode(diag.Error.Code)
}

func (c *AntigravityLKGCache) loadFromDisk() {
	if c.path == "" {
		return
	}
	raw, err := privatefs.ReadFileInValidatedParent(c.path, antigravityLKGMaxFileBytes)
	if err != nil {
		if !os.IsNotExist(err) {
			slog.Warn("runner.runtime_catalog_lkg.load_failed", "error", err)
			c.lastPersistErr = err
			c.diskDirty = true
			c.purgeStaleDiskLocked()
			if c.lastPersistErr == nil {
				c.lastPersistErr = err
			}
		}
		return
	}
	var payload runtimeCatalogLKGFile
	if err := json.Unmarshal(raw, &payload); err != nil {
		slog.Warn("runner.runtime_catalog_lkg.load_failed", "error", err)
		c.lastPersistErr = err
		c.diskDirty = true
		c.persistLocked()
		return
	}
	if payload.SchemaVersion != runtimeCatalogLKGSchemaVersion {
		slog.Warn("runner.runtime_catalog_lkg.unsupported_schema_version", "schema_version", payload.SchemaVersion)
		c.diskDirty = true
		c.persistLocked()
		return
	}
	now := c.now().UTC()
	shouldPurgeDisk := false
	for key, entry := range payload.Entries {
		rt := strings.TrimSpace(entry.Key.RuntimeType)
		rawExe, acct := strings.TrimSpace(entry.Key.CanonicalExecutable), strings.TrimSpace(entry.Key.AccountKeyHash)
		if key != strings.TrimSpace(key) || !isValidLKGRuntimeKey(key) || !isValidLKGRuntimeKey(rt) || key != rt ||
			!isValidLKGExecutablePath(rawExe) || !isValidLKGAccountKeyHash(acct) ||
			len(entry.Models) == 0 || entry.ExpiresAt.IsZero() {
			shouldPurgeDisk = true
			continue
		}
		// Preserve well-formed expired entries untouched on disk until the next
		// SaveFromDiagnostic, Lookup expiry/conflict purge, or Invalidate.
		if now.After(entry.ExpiresAt) {
			continue
		}
		entry.Key.RuntimeType = rt
		entry.Key.CanonicalExecutable = filepath.Clean(rawExe)
		entry.Key.Version = strings.TrimSpace(entry.Key.Version)
		entry.Key.AccountKeyHash = acct
		entry.Key.ExecutableFingerprint = strings.TrimSpace(entry.Key.ExecutableFingerprint)
		entry.Key.ExecutableOverride = strings.TrimSpace(entry.Key.ExecutableOverride)
		inspected := callInspectExecutable(c.testInspectExecutableHook, entry.Key.CanonicalExecutable, effectiveAntigravityLKGOverride("", entry.Key))
		if !antigravityLKGInspectionMatchesKey(inspected, entry.Key) {
			shouldPurgeDisk = true
			continue
		}
		c.setEntryLocked(rt, cloneRuntimeCatalogLKGEntry(entry))
	}
	if shouldPurgeDisk {
		c.diskDirty = true
		c.persistLocked()
	}
}

func effectiveAntigravityLKGOverride(overridePath string, key RuntimeCatalogLKGKey) string {
	if trimmed := strings.TrimSpace(overridePath); trimmed != "" {
		return trimmed
	}
	if trimmed := strings.TrimSpace(key.ExecutableOverride); trimmed != "" {
		return trimmed
	}
	if key.CustomWrapper {
		return strings.TrimSpace(key.CanonicalExecutable)
	}
	return ""
}

func antigravityInspectionMatchesProbeInfo(inspected localworkspace.AntigravityExecutableInspection, probeExec, probeScript os.FileInfo) bool {
	if probeExec != nil && (!inspected.RegularFile || inspected.Info == nil || fileInfoChanged(inspected.Info, probeExec)) {
		return false
	}
	if probeScript != nil && (!inspected.RegularFile || inspected.Info == nil || fileInfoChanged(inspected.Info, probeScript)) {
		return false
	}
	return true
}

func antigravityLKGInspectionMatchesKey(inspected localworkspace.AntigravityExecutableInspection, key RuntimeCatalogLKGKey) bool {
	savedFP := strings.TrimSpace(key.ExecutableFingerprint)
	if !inspected.RegularFile {
		return inspected.NotExist && savedFP == "" && !key.CustomWrapper && !inspected.CustomWrapper
	}
	if (key.CustomWrapper && !inspected.CustomWrapper) || savedFP == "" {
		return false
	}
	return inspected.Fingerprint != "" && inspected.Fingerprint == savedFP
}

func encodeAntigravityLKGPayload(payload runtimeCatalogLKGFile) ([]byte, error) {
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return nil, err
	}
	encoded = append(encoded, '\n')
	if int64(len(encoded)) > antigravityLKGMaxFileBytes {
		return nil, errAntigravityLKGExceedsSizeLimit
	}
	return encoded, nil
}

func (c *AntigravityLKGCache) purgeStaleDiskLocked() bool {
	if c.path == "" {
		c.lastPersistErr = nil
		c.diskDirty = false
		return true
	}
	removeFn := privatefs.RemoveFile
	if c.testRemoveFileHook != nil {
		removeFn = c.testRemoveFileHook
	}
	if err := removeFn(c.path); err != nil && !os.IsNotExist(err) {
		slog.Warn("runner.runtime_catalog_lkg.remove_failed", "error", err)
		return c.writePayloadLocked(runtimeCatalogLKGFile{
			SchemaVersion: runtimeCatalogLKGSchemaVersion,
			Entries:       map[string]RuntimeCatalogLKGEntry{},
		}, true)
	}
	c.lastPersistErr = nil
	c.diskDirty = false
	return true
}

func (c *AntigravityLKGCache) persistLocked() {
	if c.path == "" {
		c.lastPersistErr = nil
		c.diskDirty = false
		return
	}
	if len(c.entries) == 0 {
		c.purgeStaleDiskLocked()
		return
	}
	if c.writePayloadLocked(runtimeCatalogLKGFile{
		SchemaVersion: runtimeCatalogLKGSchemaVersion,
		Entries:       c.entries,
	}, false) {
		return
	}
	writeErr := c.lastPersistErr
	c.purgeStaleDiskLocked()
	c.diskDirty = true
	if c.lastPersistErr == nil {
		c.lastPersistErr = writeErr
	}
}

func (c *AntigravityLKGCache) writePayloadLocked(payload runtimeCatalogLKGFile, allowDirectFallback bool) bool {
	encoded, err := encodeAntigravityLKGPayload(payload)
	if err != nil {
		c.lastPersistErr = err
		c.diskDirty = true
		slog.Warn("runner.runtime_catalog_lkg.marshal_failed", "error", err)
		return false
	}
	return c.writeEncodedLocked(encoded, allowDirectFallback)
}

func (c *AntigravityLKGCache) writeEncodedLocked(encoded []byte, allowDirectFallback bool) bool {
	if int64(len(encoded)) > antigravityLKGMaxFileBytes {
		c.lastPersistErr = errAntigravityLKGExceedsSizeLimit
		c.diskDirty = true
		slog.Warn("runner.runtime_catalog_lkg.persist_rejected", "error", errAntigravityLKGExceedsSizeLimit)
		return false
	}
	atomicWriteFn := privatefs.AtomicOverwriteFile
	if c.testAtomicWriteHook != nil {
		atomicWriteFn = c.testAtomicWriteHook
	}
	if err := atomicWriteFn(c.path, encoded); err != nil {
		if allowDirectFallback {
			overwriteFn := privatefs.OverwriteExistingFile
			if c.testOverwriteFileHook != nil {
				overwriteFn = c.testOverwriteFileHook
			}
			directErr := overwriteFn(c.path, encoded)
			if directErr == nil {
				c.lastPersistErr = nil
				c.diskDirty = false
				return true
			}
			c.lastPersistErr = directErr
			c.diskDirty = true
			slog.Warn("runner.runtime_catalog_lkg.fallback_overwrite_failed", "error", directErr)
			return false
		}
		c.lastPersistErr = err
		c.diskDirty = true
		slog.Warn("runner.runtime_catalog_lkg.persist_failed", "error", err)
		return false
	}
	c.lastPersistErr = nil
	c.diskDirty = false
	return true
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
