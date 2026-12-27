// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
// Clean-room LingerX implementation of multi-environment isolated browser
// containers and zero-permission single-domain manual cookie paste import.

package localtools

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/net/publicsuffix"
)

const (
	// DefaultBrowserEnvironmentID identifies the built-in default isolated
	// browser environment that preserves pre-existing profile sign-ins with
	// zero migration.
	DefaultBrowserEnvironmentID = "default"
	// DefaultBrowserEnvironmentName is the fallback English display label for
	// the built-in default browser environment.
	DefaultBrowserEnvironmentName = "Default"
	// DefaultBrowserEnvironmentColor is the neutral swatch used by the
	// built-in default browser environment.
	DefaultBrowserEnvironmentColor = "neutral"
	// MaxCustomBrowserEnvironments caps the number of user-created isolated
	// browser environments.
	MaxCustomBrowserEnvironments = 16
	maxBrowserEnvNameRunes       = 40
	maxManualCookiePayloadBytes  = 64 * 1024
	maxManualCookiesPerImport    = 200
	maxRejectedDomainsCount      = 10
	maxRejectedDomainsTotalChars = 256
	// expiredCookieUnixTimestamp marks explicit immediate-expiry cookies
	// (RFC 6265 Max-Age<=0 or past Expires) distinctly from session cookies (0).
	expiredCookieUnixTimestamp = 1.0
)

const browserEnvToolNote = " Isolated browser environments: pass optional browser_env (environment ID or name, e.g. 'default' or 'work') to run in that container; omitting it keeps the current environment, and unknown or deleted values fail with BROWSER_ENV_NOT_FOUND."

var browserEnvIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

// BrowserEnvironment describes one isolated local browser container managed by
// LingerX (either the built-in default or a color-tagged named environment).
type BrowserEnvironment struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Color     string `json:"color"`
	IsDefault bool   `json:"is_default"`
	CreatedAt string `json:"created_at,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

// BrowserEnvironmentsSnapshot is the wire payload listing all isolated browser
// environments with the built-in default always first.
type BrowserEnvironmentsSnapshot struct {
	DefaultEnvID string               `json:"default_env_id"`
	Environments []BrowserEnvironment `json:"environments"`
}

// BrowserEnvCookieImportPreview summarizes the dry-run validation of a pasted
// single-domain cookie payload without ever returning raw cookie values.
type BrowserEnvCookieImportPreview struct {
	EnvID           string   `json:"env_id"`
	Domain          string   `json:"domain"`
	Format          string   `json:"format"`
	ValidCount      int      `json:"valid_count"`
	RejectedCount   int      `json:"rejected_count"`
	RejectedDomains []string `json:"rejected_domains,omitempty"`
	CookieNames     []string `json:"cookie_names,omitempty"`
	CanImport       bool     `json:"can_import"`
	ErrorCode       string   `json:"error_code,omitempty"`
	ErrorMessage    string   `json:"error_message,omitempty"`
}

// BrowserEnvCookieImportResult reports a completed single-domain cookie import
// into an isolated browser environment without echoing cookie values.
type BrowserEnvCookieImportResult struct {
	EnvID         string                          `json:"env_id"`
	Domain        string                          `json:"domain"`
	Format        string                          `json:"format"`
	ImportedCount int                             `json:"imported_count"`
	AppliedLive   bool                            `json:"applied_live"`
	ProfileSites  OpenKitchenProfileSitesSnapshot `json:"profile_sites"`
}

type persistedBrowserEnvironments struct {
	Version      int                  `json:"version"`
	Environments []BrowserEnvironment `json:"environments"`
}

type parsedBrowserCookie struct {
	Name     string  `json:"name"`
	Value    string  `json:"value"`
	Domain   string  `json:"domain"`
	HostOnly bool    `json:"host_only,omitempty"`
	Path     string  `json:"path"`
	Secure   bool    `json:"secure"`
	HTTPOnly bool    `json:"http_only"`
	SameSite string  `json:"same_site,omitempty"`
	Expires  float64 `json:"expires,omitempty"`
}

type persistedBrowserEnvCookieJar struct {
	Version int                              `json:"version"`
	EnvID   string                           `json:"env_id"`
	Domains map[string][]parsedBrowserCookie `json:"domains"`
}

func isForbiddenBrowserEnvKey(lower string) bool {
	switch lower {
	case "__proto__", "constructor", "prototype", "tostring", "valueof", "hasownproperty":
		return true
	default:
		return false
	}
}

func isReservedBrowserEnvName(lower string) bool {
	switch lower {
	case "default", "default environment", "\u9ed8\u8ba4", "\u9ed8\u8ba4\u73af\u5883":
		return true
	default:
		return false
	}
}

// normalizeBrowserEnvColor validates a custom environment color strictly
// against the 8-color whitelist using an explicit switch statement.
func normalizeBrowserEnvColor(raw string) (string, error) {
	color := strings.ToLower(strings.TrimSpace(raw))
	if isForbiddenBrowserEnvKey(color) {
		return "", codedError("INVALID_ENV_COLOR", "invalid browser environment color")
	}
	switch color {
	case "blue", "green", "orange", "red", "purple", "pink", "teal", "yellow":
		return color, nil
	default:
		return "", codedError("INVALID_ENV_COLOR", "color must be one of blue, green, orange, red, purple, pink, teal, yellow")
	}
}

func normalizeBrowserEnvID(raw string, allowDefault bool) (string, error) {
	id := strings.ToLower(strings.TrimSpace(raw))
	if id == "" {
		if allowDefault {
			return DefaultBrowserEnvironmentID, nil
		}
		return "", codedError("INVALID_ENV_ID", "browser environment ID is required")
	}
	if isForbiddenBrowserEnvKey(id) {
		return "", codedError("INVALID_ENV_ID", "invalid browser environment ID")
	}
	if id == DefaultBrowserEnvironmentID {
		if allowDefault {
			return DefaultBrowserEnvironmentID, nil
		}
		return "", codedError("DEFAULT_ENV_PROTECTED", "the default browser environment cannot be created or modified")
	}
	if !browserEnvIDPattern.MatchString(id) {
		return "", codedError("INVALID_ENV_ID", "browser environment ID must match ^[a-z0-9][a-z0-9-]{0,39}$")
	}
	return id, nil
}

func normalizeBrowserEnvName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", codedError("INVALID_ENV_NAME", "browser environment name is required")
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return "", codedError("INVALID_ENV_NAME", "browser environment name cannot contain control characters")
		}
	}
	if utf8.RuneCountInString(name) > maxBrowserEnvNameRunes {
		return "", codedErrorf("INVALID_ENV_NAME", "browser environment name must be %d characters or fewer", maxBrowserEnvNameRunes)
	}
	lower := strings.ToLower(name)
	if isForbiddenBrowserEnvKey(lower) || isReservedBrowserEnvName(lower) {
		return "", codedError("RESERVED_ENV_NAME", "that browser environment name is reserved")
	}
	return name, nil
}

func defaultBrowserEnvironment() BrowserEnvironment {
	return BrowserEnvironment{
		ID:        DefaultBrowserEnvironmentID,
		Name:      DefaultBrowserEnvironmentName,
		Color:     DefaultBrowserEnvironmentColor,
		IsDefault: true,
	}
}

func browserInstanceMapKey(agentID, envID string) string {
	normalized := strings.ToLower(strings.TrimSpace(envID))
	if normalized == "" || normalized == DefaultBrowserEnvironmentID {
		return agentID
	}
	return agentID + "\x00env:" + normalized
}

func browserLaneForEnv(agentID, envID string) string {
	normalized := strings.ToLower(strings.TrimSpace(envID))
	if normalized == "" || normalized == DefaultBrowserEnvironmentID {
		return browserLane(agentID)
	}
	return "browser:" + agentID + ":env:" + normalized
}

func nativeBrowserProfileDir(root, agentID, envID string) string {
	sum := sha256.Sum256([]byte(agentID))
	hashed := hex.EncodeToString(sum[:])
	normalized := strings.ToLower(strings.TrimSpace(envID))
	if normalized == "" || normalized == DefaultBrowserEnvironmentID {
		return filepath.Join(root, hashed)
	}
	return filepath.Join(root, "envs", normalized, hashed)
}

func (m *Manager) browserEnvironmentsPath() string {
	if m == nil || m.options.StateDirectory == "" {
		return ""
	}
	return filepath.Join(m.options.StateDirectory, "computer-tools", "browser-environments.json")
}

func (m *Manager) browserEnvCookieJarPath(envID string) string {
	if m == nil || m.options.StateDirectory == "" {
		return ""
	}
	id, err := normalizeBrowserEnvID(envID, true)
	if err != nil {
		return ""
	}
	return filepath.Join(m.options.StateDirectory, "computer-tools", "browser-env-cookies", id+".json")
}

func (m *Manager) loadCustomBrowserEnvironmentsLocked() []BrowserEnvironment {
	path := m.browserEnvironmentsPath()
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var doc persistedBrowserEnvironments
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	seenID := map[string]bool{DefaultBrowserEnvironmentID: true}
	seenName := map[string]bool{}
	out := make([]BrowserEnvironment, 0, len(doc.Environments))
	for _, entry := range doc.Environments {
		id, idErr := normalizeBrowserEnvID(entry.ID, false)
		name, nameErr := normalizeBrowserEnvName(entry.Name)
		color, colorErr := normalizeBrowserEnvColor(entry.Color)
		if idErr != nil || nameErr != nil || colorErr != nil {
			continue
		}
		lowerName := strings.ToLower(name)
		if seenID[id] || seenName[lowerName] {
			continue
		}
		seenID[id] = true
		seenName[lowerName] = true
		out = append(out, BrowserEnvironment{
			ID:        id,
			Name:      name,
			Color:     color,
			IsDefault: false,
			CreatedAt: entry.CreatedAt,
			UpdatedAt: entry.UpdatedAt,
		})
		if len(out) >= MaxCustomBrowserEnvironments {
			break
		}
	}
	return out
}

func (m *Manager) saveCustomBrowserEnvironmentsLocked(envs []BrowserEnvironment) error {
	path := m.browserEnvironmentsPath()
	if path == "" {
		return nil
	}
	encoded, err := json.MarshalIndent(persistedBrowserEnvironments{
		Version:      1,
		Environments: envs,
	}, "", "  ")
	if err != nil {
		return err
	}
	return writePrivateLocalToolsFile(path, encoded)
}

func buildBrowserEnvironmentsSnapshot(custom []BrowserEnvironment) BrowserEnvironmentsSnapshot {
	envs := make([]BrowserEnvironment, 0, 1+len(custom))
	envs = append(envs, defaultBrowserEnvironment())
	envs = append(envs, custom...)
	return BrowserEnvironmentsSnapshot{
		DefaultEnvID: DefaultBrowserEnvironmentID,
		Environments: envs,
	}
}

// browserEnvLifecycleLock returns the per-environment RWMutex that serializes
// deletion (write lock) against concurrent browser launches, cookie imports,
// and visited-site writes (read lock).
func (m *Manager) browserEnvLifecycleLock(rawEnvID string) *sync.RWMutex {
	envID := strings.ToLower(strings.TrimSpace(rawEnvID))
	if envID == "" {
		envID = DefaultBrowserEnvironmentID
	}
	m.browserEnvLockMu.Lock()
	defer m.browserEnvLockMu.Unlock()
	if m.browserEnvLocks == nil {
		m.browserEnvLocks = map[string]*sync.RWMutex{}
	}
	lock := m.browserEnvLocks[envID]
	if lock == nil {
		lock = &sync.RWMutex{}
		m.browserEnvLocks[envID] = lock
	}
	return lock
}

// browserEnvCookieImportLock returns the per-environment mutex that serializes
// cookie import transactions within one environment. Must always be acquired
// AFTER browserEnvLifecycleLock(envID).RLock().
func (m *Manager) browserEnvCookieImportLock(rawEnvID string) *sync.Mutex {
	envID := strings.ToLower(strings.TrimSpace(rawEnvID))
	if envID == "" {
		envID = DefaultBrowserEnvironmentID
	}
	m.browserEnvLockMu.Lock()
	defer m.browserEnvLockMu.Unlock()
	if m.browserEnvCookieImportLocks == nil {
		m.browserEnvCookieImportLocks = map[string]*sync.Mutex{}
	}
	lock := m.browserEnvCookieImportLocks[envID]
	if lock == nil {
		lock = &sync.Mutex{}
		m.browserEnvCookieImportLocks[envID] = lock
	}
	return lock
}

type browserEnvJarToken struct {
	global uint64
	env    uint64
}

func browserEnvJarGenKey(envID, domain string) string {
	return envID + "\x00" + strings.ToLower(strings.TrimSpace(domain))
}

func (m *Manager) bumpBrowserEnvJarGenLocked(envID, domain string) browserEnvJarToken {
	if m.browserEnvJarGen == nil {
		m.browserEnvJarGen = map[string]uint64{}
	}
	key := browserEnvJarGenKey(envID, domain)
	m.browserEnvJarGen[key]++
	return browserEnvJarToken{
		global: m.browserEnvGlobalJarGen,
		env:    m.browserEnvJarGen[key],
	}
}

func (m *Manager) matchesBrowserEnvJarGenLocked(envID, domain string, token browserEnvJarToken) bool {
	if m.browserEnvGlobalJarGen != token.global {
		return false
	}
	return m.browserEnvJarGen[browserEnvJarGenKey(envID, domain)] == token.env
}

func (m *Manager) invalidateBrowserEnvJarGensLocked(envID string) {
	if len(m.browserEnvJarGen) == 0 {
		return
	}
	prefix := envID + "\x00"
	for key := range m.browserEnvJarGen {
		if strings.HasPrefix(key, prefix) {
			m.browserEnvJarGen[key]++
		}
	}
}

func (m *Manager) invalidateAllBrowserEnvJarGensLocked() {
	m.browserEnvGlobalJarGen++
	for key := range m.browserEnvJarGen {
		m.browserEnvJarGen[key]++
	}
}

func (m *Manager) registerLaunchingBrowser(b *nativeBrowser, envID string) {
	if m == nil || b == nil {
		return
	}
	m.mu.Lock()
	if m.launchingBrowsers == nil {
		m.launchingBrowsers = map[*nativeBrowser]string{}
	}
	m.launchingBrowsers[b] = envID
	m.mu.Unlock()
}

func (m *Manager) unregisterLaunchingBrowser(b *nativeBrowser) {
	if m == nil || b == nil {
		return
	}
	m.mu.Lock()
	delete(m.launchingBrowsers, b)
	m.mu.Unlock()
}

func (m *Manager) isBrowserEnvDeletingLocked(envID string) bool {
	return m != nil && m.deletingBrowserEnvs != nil && m.deletingBrowserEnvs[envID]
}

func (m *Manager) isBrowserEnvActive(rawEnvID string) bool {
	if m == nil {
		return false
	}
	envID, err := normalizeBrowserEnvID(rawEnvID, true)
	if err != nil {
		return false
	}
	if envID == DefaultBrowserEnvironmentID {
		return true
	}
	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	if m.isBrowserEnvDeletingLocked(envID) {
		return false
	}
	for _, env := range m.loadCustomBrowserEnvironmentsLocked() {
		if env.ID == envID {
			return true
		}
	}
	return false
}

func (m *Manager) visibleCustomBrowserEnvironmentsLocked(rawCustom []BrowserEnvironment) []BrowserEnvironment {
	custom := make([]BrowserEnvironment, 0, len(rawCustom))
	for _, env := range rawCustom {
		if !m.isBrowserEnvDeletingLocked(env.ID) {
			custom = append(custom, env)
		}
	}
	return custom
}

// ListBrowserEnvironments returns the built-in default environment followed by
// all persisted custom color-tagged browser environments (excluding any
// environment currently undergoing deletion).
func (m *Manager) ListBrowserEnvironments() BrowserEnvironmentsSnapshot {
	if m == nil {
		return buildBrowserEnvironmentsSnapshot(nil)
	}
	m.browserEnvMu.Lock()
	custom := m.visibleCustomBrowserEnvironmentsLocked(m.loadCustomBrowserEnvironmentsLocked())
	m.browserEnvMu.Unlock()
	return buildBrowserEnvironmentsSnapshot(custom)
}

// ResolveBrowserEnvironment resolves an optional environment reference (by ID
// or case-insensitive name). Empty input resolves to the built-in default; any
// unknown non-empty value fails with an explicit list of available environments
// so tools never silently fall back to another account.
func (m *Manager) ResolveBrowserEnvironment(rawRef string) (BrowserEnvironment, error) {
	trimmed := strings.TrimSpace(rawRef)
	if trimmed == "" || strings.EqualFold(trimmed, DefaultBrowserEnvironmentID) {
		return defaultBrowserEnvironment(), nil
	}
	lower := strings.ToLower(trimmed)
	if isForbiddenBrowserEnvKey(lower) {
		return BrowserEnvironment{}, codedError("INVALID_ENV_ID", "invalid browser environment reference")
	}
	snap := m.ListBrowserEnvironments()
	for _, env := range snap.Environments {
		if strings.EqualFold(env.ID, trimmed) {
			return env, nil
		}
	}
	// A mutable display name must never shadow another environment's stable ID.
	for _, env := range snap.Environments {
		if strings.EqualFold(env.Name, trimmed) {
			return env, nil
		}
	}
	available := make([]string, 0, len(snap.Environments))
	for _, env := range snap.Environments {
		if env.IsDefault {
			available = append(available, env.ID)
		} else {
			available = append(available, fmt.Sprintf("%s (%s)", env.Name, env.ID))
		}
	}
	return BrowserEnvironment{}, codedErrorf(
		"BROWSER_ENV_NOT_FOUND",
		"unknown browser environment %q; available environments: %s",
		trimmed,
		strings.Join(available, ", "),
	)
}

func slugifyBrowserEnvID(name string, existing map[string]bool) string {
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(name) {
		isASCIIAlphaNum := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')
		if isASCIIAlphaNum {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
		if b.Len() >= 32 {
			break
		}
	}
	base := strings.Trim(b.String(), "-")
	if base == "" || base == DefaultBrowserEnvironmentID || isForbiddenBrowserEnvKey(base) || !browserEnvIDPattern.MatchString(base) {
		var buf [4]byte
		_, _ = rand.Read(buf[:])
		base = "env-" + hex.EncodeToString(buf[:])
	}
	if !existing[base] {
		return base
	}
	for suffix := 2; suffix < 1000; suffix++ {
		tail := fmt.Sprintf("-%d", suffix)
		prefix := base
		if len(prefix)+len(tail) > 40 {
			prefix = strings.TrimRight(prefix[:40-len(tail)], "-")
		}
		candidate := prefix + tail
		if !existing[candidate] && browserEnvIDPattern.MatchString(candidate) {
			return candidate
		}
	}
	var buf [6]byte
	_, _ = rand.Read(buf[:])
	return "env-" + hex.EncodeToString(buf[:])
}

// CreateBrowserEnvironment creates a new isolated color-tagged browser
// environment and persists it atomically.
func (m *Manager) CreateBrowserEnvironment(rawName, rawColor string) (BrowserEnvironment, BrowserEnvironmentsSnapshot, error) {
	if m == nil {
		return BrowserEnvironment{}, buildBrowserEnvironmentsSnapshot(nil), errors.New("manager unavailable")
	}
	name, err := normalizeBrowserEnvName(rawName)
	if err != nil {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, err
	}
	color, err := normalizeBrowserEnvColor(rawColor)
	if err != nil {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, err
	}

	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	custom := m.loadCustomBrowserEnvironmentsLocked()
	if len(custom) >= MaxCustomBrowserEnvironments {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, codedErrorf(
			"ENV_LIMIT_REACHED",
			"maximum of %d custom browser environments reached",
			MaxCustomBrowserEnvironments,
		)
	}
	existingIDs := map[string]bool{DefaultBrowserEnvironmentID: true}
	for id, deleting := range m.deletingBrowserEnvs {
		if deleting {
			existingIDs[id] = true
		}
	}
	for _, env := range custom {
		existingIDs[env.ID] = true
		if strings.EqualFold(env.Name, name) {
			return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, codedErrorf(
				"ENV_NAME_EXISTS",
				"a browser environment named %q already exists",
				env.Name,
			)
		}
	}
	now := time.Now().UTC().Format(time.RFC3339)
	created := BrowserEnvironment{
		ID:        slugifyBrowserEnvID(name, existingIDs),
		Name:      name,
		Color:     color,
		IsDefault: false,
		CreatedAt: now,
		UpdatedAt: now,
	}
	custom = append(custom, created)
	if err := m.saveCustomBrowserEnvironmentsLocked(custom); err != nil {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, err
	}
	return created, buildBrowserEnvironmentsSnapshot(m.visibleCustomBrowserEnvironmentsLocked(custom)), nil
}

// UpdateBrowserEnvironment renames or recolors an existing custom browser
// environment. The built-in default environment is protected.
func (m *Manager) UpdateBrowserEnvironment(rawID, rawName, rawColor string) (BrowserEnvironment, BrowserEnvironmentsSnapshot, error) {
	if m == nil {
		return BrowserEnvironment{}, buildBrowserEnvironmentsSnapshot(nil), errors.New("manager unavailable")
	}
	id, err := normalizeBrowserEnvID(rawID, false)
	if err != nil {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, err
	}
	name, err := normalizeBrowserEnvName(rawName)
	if err != nil {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, err
	}
	color, err := normalizeBrowserEnvColor(rawColor)
	if err != nil {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, err
	}

	envLock := m.browserEnvLifecycleLock(id)
	envLock.RLock()
	defer envLock.RUnlock()

	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	if m.isBrowserEnvDeletingLocked(id) {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, codedErrorf(
			"BROWSER_ENV_NOT_FOUND",
			"browser environment %q not found",
			id,
		)
	}
	custom := m.loadCustomBrowserEnvironmentsLocked()
	targetIdx := -1
	for i, env := range custom {
		if env.ID == id {
			targetIdx = i
			continue
		}
		if strings.EqualFold(env.Name, name) {
			return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, codedErrorf(
				"ENV_NAME_EXISTS",
				"a browser environment named %q already exists",
				env.Name,
			)
		}
	}
	if targetIdx < 0 {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, codedErrorf(
			"BROWSER_ENV_NOT_FOUND",
			"browser environment %q not found",
			id,
		)
	}
	custom[targetIdx].Name = name
	custom[targetIdx].Color = color
	custom[targetIdx].UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	if err := m.saveCustomBrowserEnvironmentsLocked(custom); err != nil {
		return BrowserEnvironment{}, BrowserEnvironmentsSnapshot{}, err
	}
	return custom[targetIdx], buildBrowserEnvironmentsSnapshot(m.visibleCustomBrowserEnvironmentsLocked(custom)), nil
}

// DeleteBrowserEnvironment permanently removes a custom browser environment:
// it stops every running browser process in that environment, deletes its
// isolated profile directories, cookie jar, and saved site metadata, and
// removes it from the registry. If stopping any active process or session
// fails, deletion aborts immediately without removing disk data or registry
// metadata. Deleting "default" is hard-rejected.
func (m *Manager) DeleteBrowserEnvironment(ctx context.Context, rawID string) (BrowserEnvironmentsSnapshot, error) {
	if m == nil {
		return buildBrowserEnvironmentsSnapshot(nil), errors.New("manager unavailable")
	}
	id, err := normalizeBrowserEnvID(rawID, false)
	if err != nil {
		return BrowserEnvironmentsSnapshot{}, err
	}

	m.browserEnvMu.Lock()
	custom := m.loadCustomBrowserEnvironmentsLocked()
	idx := -1
	for i, env := range custom {
		if env.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 || m.isBrowserEnvDeletingLocked(id) {
		m.browserEnvMu.Unlock()
		return BrowserEnvironmentsSnapshot{}, codedErrorf(
			"BROWSER_ENV_NOT_FOUND",
			"browser environment %q not found",
			id,
		)
	}
	if m.deletingBrowserEnvs == nil {
		m.deletingBrowserEnvs = map[string]bool{}
	}
	m.deletingBrowserEnvs[id] = true
	m.browserEnvMu.Unlock()

	defer func() {
		m.browserEnvMu.Lock()
		delete(m.deletingBrowserEnvs, id)
		m.browserEnvMu.Unlock()
	}()

	// Cancel active Open Kitchen sessions first so any in-flight browser
	// launch waiting on op.ctx unwinds promptly before taking the write lock.
	var initialStopErr error
	if m.openKitchen != nil {
		initialStopErr = m.openKitchen.StopSessionsForEnv(ctx, id)
	}

	envLock := m.browserEnvLifecycleLock(id)
	envLock.Lock()
	defer envLock.Unlock()

	if err := m.clearAllOpenKitchenBrowserSessionsForEnvLocked(ctx, id, initialStopErr); err != nil {
		return BrowserEnvironmentsSnapshot{}, err
	}

	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	custom = m.loadCustomBrowserEnvironmentsLocked()
	filtered := make([]BrowserEnvironment, 0, len(custom))
	for _, env := range custom {
		if env.ID != id {
			filtered = append(filtered, env)
		}
	}
	if err := m.saveCustomBrowserEnvironmentsLocked(filtered); err != nil {
		return BrowserEnvironmentsSnapshot{}, err
	}
	return buildBrowserEnvironmentsSnapshot(m.visibleCustomBrowserEnvironmentsLocked(filtered)), nil
}

func (m *Manager) loadBrowserEnvCookieJarLocked(envID string) persistedBrowserEnvCookieJar {
	jar := persistedBrowserEnvCookieJar{
		Version: 1,
		EnvID:   envID,
		Domains: map[string][]parsedBrowserCookie{},
	}
	path := m.browserEnvCookieJarPath(envID)
	if path == "" {
		return jar
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return jar
	}
	var loaded persistedBrowserEnvCookieJar
	if json.Unmarshal(raw, &loaded) != nil || loaded.Domains == nil {
		return jar
	}
	loaded.EnvID = envID
	return loaded
}

func (m *Manager) saveBrowserEnvCookieJarLocked(jar persistedBrowserEnvCookieJar) error {
	path := m.browserEnvCookieJarPath(jar.EnvID)
	if path == "" {
		return nil
	}
	if len(jar.Domains) == 0 {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	encoded, err := json.MarshalIndent(jar, "", "  ")
	if err != nil {
		return err
	}
	return writePrivateLocalToolsFile(path, encoded)
}

func (m *Manager) importedCookieCountsForEnv(envID string) map[string]int {
	if m == nil {
		return nil
	}
	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	jar := m.loadBrowserEnvCookieJarLocked(envID)
	if len(jar.Domains) == 0 {
		return nil
	}
	counts := make(map[string]int, len(jar.Domains))
	for domain, cookies := range jar.Domains {
		if len(cookies) > 0 {
			counts[domain] = len(cookies)
		}
	}
	return counts
}

func (m *Manager) deleteImportedCookiesDomain(envID, domain string) error {
	if m == nil {
		return nil
	}
	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	if envID != DefaultBrowserEnvironmentID && m.isBrowserEnvDeletingLocked(envID) {
		return codedErrorf("BROWSER_ENV_NOT_FOUND", "browser environment %q not found", envID)
	}
	jar := m.loadBrowserEnvCookieJarLocked(envID)
	changed := false
	for key := range jar.Domains {
		if hostMatchesManagedDomain(key, domain) {
			delete(jar.Domains, key)
			m.bumpBrowserEnvJarGenLocked(envID, key)
			changed = true
		}
	}
	if !changed {
		m.bumpBrowserEnvJarGenLocked(envID, domain)
		return nil
	}
	return m.saveBrowserEnvCookieJarLocked(jar)
}

func (m *Manager) deleteImportedCookieJar(envID string) error {
	if m == nil {
		return nil
	}
	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	m.invalidateBrowserEnvJarGensLocked(envID)
	path := m.browserEnvCookieJarPath(envID)
	if path == "" {
		return nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// deleteAllBrowserEnvCookieJars atomically invalidates cookie-jar commit
// generations across all environments and removes the on-disk jar directory
// under browserEnvMu so concurrent late-failing import rollbacks can never
// resurrect cleared cookies.
func (m *Manager) deleteAllBrowserEnvCookieJars() error {
	if m == nil {
		return nil
	}
	m.browserEnvMu.Lock()
	defer m.browserEnvMu.Unlock()
	m.invalidateAllBrowserEnvJarGensLocked()
	if m.options.StateDirectory == "" {
		return nil
	}
	jarRoot := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-env-cookies")
	if err := os.RemoveAll(jarRoot); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (m *Manager) applyImportedCookiesToBrowser(ctx context.Context, envID, browserEndpoint string) error {
	if m == nil || browserEndpoint == "" {
		return nil
	}
	normalizedEnv, err := normalizeBrowserEnvID(envID, true)
	if err != nil {
		return err
	}
	m.browserEnvMu.Lock()
	jar := m.loadBrowserEnvCookieJarLocked(normalizedEnv)
	m.browserEnvMu.Unlock()
	if len(jar.Domains) == 0 {
		return nil
	}
	var all []parsedBrowserCookie
	for _, cookies := range jar.Domains {
		for _, c := range cookies {
			// Legacy on-disk jars created before HostOnly tracking omitted
			// host_only; preserve valid __Host- cookies without leading dots
			// as host-only while dropping any prefix-violating records.
			if hasHostCookiePrefix(c.Name) && !strings.HasPrefix(strings.TrimSpace(c.Domain), ".") {
				c.HostOnly = true
			}
			if !isValidCookiePrefixSemantics(c.Name, c.Domain, c.Path, c.Secure, c.HostOnly) {
				continue
			}
			all = append(all, c)
		}
	}
	if len(all) == 0 {
		return nil
	}
	return setOpenKitchenCookiesViaCDP(ctx, browserEndpoint, all)
}

func hasCookieControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c == 0x7f {
			return true
		}
	}
	return false
}

func normalizeCookieSameSite(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "strict":
		return "Strict"
	case "lax":
		return "Lax"
	case "none", "no_restriction":
		return "None"
	default:
		return ""
	}
}

func isRegistrableOrSubdomain(host string) bool {
	if !isValidRFC1123Domain(host) {
		return false
	}
	_, err := publicsuffix.EffectiveTLDPlusOne(host)
	return err == nil
}

func hasHostCookiePrefix(name string) bool {
	return strings.HasPrefix(strings.ToLower(name), "__host-")
}

func hasSecureCookiePrefix(name string) bool {
	return strings.HasPrefix(strings.ToLower(name), "__secure-")
}

func hasSecureRequiredCookiePrefix(name string) bool {
	return hasHostCookiePrefix(name) || hasSecureCookiePrefix(name)
}

func isValidCookiePrefixSemantics(name, cookieDomain, rawPath string, secure, hostOnly bool) bool {
	if hasSecureCookiePrefix(name) {
		return secure
	}
	if hasHostCookiePrefix(name) {
		if !secure || !hostOnly {
			return false
		}
		if strings.HasPrefix(strings.TrimSpace(cookieDomain), ".") {
			return false
		}
		return rawPath == "/"
	}
	return true
}

func sanitizeRejectedCookieDomainLabel(raw string) string {
	if hasCookieControlChars(raw) {
		return "(invalid)"
	}
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" || strings.Contains(trimmed, "*") || strings.Contains(trimmed, "://") || strings.ContainsAny(trimmed, "/ \t\r\n") {
		return "(invalid)"
	}
	stripped := strings.TrimPrefix(trimmed, ".")
	if !isValidRFC1123Domain(stripped) {
		return "(invalid)"
	}
	return stripped
}

func boundedRejectedDomainsList(rejectedSet map[string]bool) []string {
	if len(rejectedSet) == 0 {
		return nil
	}
	sorted := make([]string, 0, len(rejectedSet))
	for label := range rejectedSet {
		sorted = append(sorted, label)
	}
	slices.Sort(sorted)
	out := make([]string, 0, min(len(sorted), maxRejectedDomainsCount))
	totalChars := 0
	for _, label := range sorted {
		if len(out) >= maxRejectedDomainsCount {
			break
		}
		extra := len(label)
		if len(out) > 0 {
			extra += 2 // ", "
		}
		if len(out) > 0 && totalChars+extra > maxRejectedDomainsTotalChars {
			break
		}
		out = append(out, label)
		totalChars += extra
	}
	return out
}

func validateSingleDomainCookieHost(rawHost, targetDomain string) (string, bool) {
	if hasCookieControlChars(rawHost) {
		return "(invalid)", false
	}
	trimmed := strings.ToLower(strings.TrimSpace(rawHost))
	if trimmed == "" {
		return targetDomain, true
	}
	if strings.Contains(trimmed, "*") || strings.Contains(trimmed, "://") || strings.ContainsAny(trimmed, "/ \t\r\n") {
		return "(invalid)", false
	}
	stripped := strings.TrimPrefix(trimmed, ".")
	if !isValidRFC1123Domain(stripped) {
		return "(invalid)", false
	}
	if !isRegistrableOrSubdomain(stripped) {
		return stripped, false
	}
	if !hostMatchesManagedDomain(stripped, targetDomain) {
		return stripped, false
	}
	return trimmed, true
}

type rawCookieEditorEntry struct {
	Name                string   `json:"name"`
	Value               string   `json:"value"`
	Domain              string   `json:"domain"`
	HostOnly            *bool    `json:"hostOnly,omitempty"`
	Path                string   `json:"path"`
	Secure              bool     `json:"secure"`
	HTTPOnly            bool     `json:"httpOnly"`
	SameSite            string   `json:"sameSite"`
	ExpirationDate      float64  `json:"expirationDate"`
	Expires             float64  `json:"expires"`
	ExtraDomains        []string `json:"-"`
	DomainExplicitEmpty bool     `json:"-"`
	DuplicateDomainAttr bool     `json:"-"`
	FromSetCookie       bool     `json:"-"`
	HasPathAttr         bool     `json:"-"`
}

func normalizeManualCookieTargetDomain(raw string) (string, error) {
	if hasCookieControlChars(raw) {
		return "", errors.New("invalid site domain")
	}
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	trimmed = strings.TrimPrefix(trimmed, ".")
	if !isRegistrableOrSubdomain(trimmed) {
		return "", errors.New("invalid site domain")
	}
	return trimmed, nil
}

func isSetCookieAttrSegment(segment string) bool {
	part := strings.TrimSpace(segment)
	if part == "" {
		return false
	}
	eqIdx := strings.IndexByte(part, '=')
	if eqIdx < 0 {
		switch strings.ToLower(part) {
		case "secure", "httponly", "partitioned":
			return true
		default:
			return false
		}
	}
	attrName := strings.ToLower(strings.TrimSpace(part[:eqIdx]))
	switch attrName {
	case "path", "domain", "expires", "max-age", "samesite", "priority", "secure", "httponly", "partitioned":
		return true
	default:
		return false
	}
}

var (
	httpDateRFC1123Pattern = regexp.MustCompile(`^(?:(?:mon|tue|wed|thu|fri|sat|sun), +)?([0-9]{1,2}) +(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec) +([0-9]{4}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +(gmt|utc|[+-][0-9]{4})$`)
	httpDateHyphen4Pattern = regexp.MustCompile(`^(?:(?:mon|tue|wed|thu|fri|sat|sun), +)?([0-9]{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-([0-9]{4}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +(gmt|utc|[+-][0-9]{4})$`)
	httpDateRFC850Pattern  = regexp.MustCompile(`^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday), +([0-9]{2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-([0-9]{2}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +(gmt|utc|[+-][0-9]{4})$`)
	httpDateANSICPattern   = regexp.MustCompile(`^(?:mon|tue|wed|thu|fri|sat|sun) +(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec) {1,2}([0-9]{1,2}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +([0-9]{4})$`)
)

var httpDateMonthNumber = map[string]int{
	"jan": 1, "feb": 2, "mar": 3, "apr": 4,
	"may": 5, "jun": 6, "jul": 7, "aug": 8,
	"sep": 9, "oct": 10, "nov": 11, "dec": 12,
}

func isValidCalendarDate(year, month, day int) bool {
	if month < 1 || month > 12 || day < 1 {
		return false
	}
	var maxDay int
	switch month {
	case 1, 3, 5, 7, 8, 10, 12:
		maxDay = 31
	case 4, 6, 9, 11:
		maxDay = 30
	case 2:
		if (year%4 == 0 && year%100 != 0) || year%400 == 0 {
			maxDay = 29
		} else {
			maxDay = 28
		}
	default:
		return false
	}
	return day <= maxDay
}

func parseHTTPDateTimezoneOffset(tz string) (int64, bool) {
	if tz == "gmt" || tz == "utc" {
		return 0, true
	}
	if len(tz) != 5 || (tz[0] != '+' && tz[0] != '-') {
		return 0, false
	}
	tzH, errH := strconv.Atoi(tz[1:3])
	tzM, errM := strconv.Atoi(tz[3:5])
	if errH != nil || errM != nil || tzH > 23 || tzM > 59 {
		return 0, false
	}
	if tzH == 0 && tzM == 0 {
		return 0, true
	}
	offset := int64(tzH*3600 + tzM*60)
	if tz[0] == '-' {
		offset = -offset
	}
	return offset, true
}

func parseSetCookieDate(raw string, nowUnix int64) (float64, bool) {
	val := strings.Trim(raw, " \t")
	if val == "" {
		return 0, false
	}
	var b strings.Builder
	b.Grow(len(val))
	for i := 0; i < len(val); i++ {
		ch := val[i]
		if ch < 0x20 || ch > 0x7e {
			return 0, false
		}
		if ch >= 'A' && ch <= 'Z' {
			ch += 'a' - 'A'
		}
		b.WriteByte(ch)
	}
	lower := b.String()

	var (
		year, month, day     int
		hour, minute, second int
		tzOffsetSec          int64
		matched              bool
	)
	if m := httpDateRFC1123Pattern.FindStringSubmatch(lower); m != nil {
		day, _ = strconv.Atoi(m[1])
		month = httpDateMonthNumber[m[2]]
		year, _ = strconv.Atoi(m[3])
		hour, _ = strconv.Atoi(m[4])
		minute, _ = strconv.Atoi(m[5])
		second, _ = strconv.Atoi(m[6])
		var tzOK bool
		tzOffsetSec, tzOK = parseHTTPDateTimezoneOffset(m[7])
		matched = tzOK
	} else if m := httpDateHyphen4Pattern.FindStringSubmatch(lower); m != nil {
		day, _ = strconv.Atoi(m[1])
		month = httpDateMonthNumber[m[2]]
		year, _ = strconv.Atoi(m[3])
		hour, _ = strconv.Atoi(m[4])
		minute, _ = strconv.Atoi(m[5])
		second, _ = strconv.Atoi(m[6])
		var tzOK bool
		tzOffsetSec, tzOK = parseHTTPDateTimezoneOffset(m[7])
		matched = tzOK
	} else if m := httpDateRFC850Pattern.FindStringSubmatch(lower); m != nil {
		day, _ = strconv.Atoi(m[1])
		month = httpDateMonthNumber[m[2]]
		yr2, _ := strconv.Atoi(m[3])
		if yr2 >= 69 {
			year = 1900 + yr2
		} else {
			year = 2000 + yr2
		}
		hour, _ = strconv.Atoi(m[4])
		minute, _ = strconv.Atoi(m[5])
		second, _ = strconv.Atoi(m[6])
		var tzOK bool
		tzOffsetSec, tzOK = parseHTTPDateTimezoneOffset(m[7])
		matched = tzOK
	} else if m := httpDateANSICPattern.FindStringSubmatch(lower); m != nil {
		month = httpDateMonthNumber[m[1]]
		day, _ = strconv.Atoi(m[2])
		hour, _ = strconv.Atoi(m[3])
		minute, _ = strconv.Atoi(m[4])
		second, _ = strconv.Atoi(m[5])
		year, _ = strconv.Atoi(m[6])
		matched = true
	}
	if !matched {
		return 0, false
	}
	if !isValidCalendarDate(year, month, day) || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59 {
		return 0, false
	}
	secs := time.Date(year, time.Month(month), day, hour, minute, second, 0, time.UTC).Unix() - tzOffsetSec
	if secs > nowUnix {
		return float64(secs), true
	}
	return expiredCookieUnixTimestamp, true
}

func parseSetCookieBoolAttr(hasEq bool, rawVal string) bool {
	if !hasEq {
		return true
	}
	v := strings.TrimSpace(rawVal)
	if v == "" || strings.EqualFold(v, "true") {
		return true
	}
	if strings.EqualFold(v, "false") {
		return false
	}
	return true
}

func parseSetCookieLine(line, targetDomain string, nowUnix int64) (rawCookieEditorEntry, bool) {
	segments := strings.Split(line, ";")
	if len(segments) == 0 {
		return rawCookieEditorEntry{}, false
	}
	pairRaw := segments[0]
	var name, val string
	if rawEq := strings.IndexByte(pairRaw, '='); rawEq > 0 {
		name = strings.Trim(pairRaw[:rawEq], " ")
		val = strings.Trim(pairRaw[rawEq+1:], " ")
	}

	var (
		domainAttrCount     int
		domainExplicitEmpty bool
		cookieDomain        string
		extraDomains        []string
		hasPathAttr         bool
		cookiePath          string
		secure              bool
		httpOnly            bool
		sameSite            string
		hasMaxAge           bool
		maxAgeExpires       float64
		expiresVal          float64
	)

	for _, seg := range segments[1:] {
		part := strings.Trim(seg, " ")
		if part == "" {
			continue
		}
		eqIdx := strings.IndexByte(part, '=')
		var attrName, attrVal string
		hasEq := eqIdx >= 0
		if hasEq {
			attrName = strings.ToLower(strings.Trim(part[:eqIdx], " "))
			attrVal = strings.Trim(part[eqIdx+1:], " ")
		} else {
			attrName = strings.ToLower(part)
		}
		switch attrName {
		case "domain":
			if domainAttrCount > 0 {
				if cookieDomain == "" {
					domainExplicitEmpty = true
				} else {
					extraDomains = append(extraDomains, cookieDomain)
				}
			}
			domainAttrCount++
			if !hasEq || strings.TrimSpace(attrVal) == "" {
				domainExplicitEmpty = true
				cookieDomain = ""
			} else {
				cookieDomain = attrVal
			}
		case "path":
			hasPathAttr = true
			if hasEq {
				cookiePath = attrVal
			} else {
				cookiePath = ""
			}
		case "secure":
			secure = parseSetCookieBoolAttr(hasEq, attrVal)
		case "httponly":
			httpOnly = parseSetCookieBoolAttr(hasEq, attrVal)
		case "samesite":
			if hasEq {
				sameSite = attrVal
			}
		case "max-age":
			if hasEq {
				if secs, err := strconv.ParseInt(strings.TrimSpace(attrVal), 10, 64); err == nil {
					hasMaxAge = true
					if secs > 0 {
						maxAgeExpires = float64(nowUnix) + float64(secs)
					} else {
						maxAgeExpires = expiredCookieUnixTimestamp
					}
				}
			}
		case "expires":
			if hasEq {
				if exp, ok := parseSetCookieDate(attrVal, nowUnix); ok {
					expiresVal = exp
				}
			}
		}
	}

	hasDomainAttr := domainAttrCount > 0
	if name == "" && !hasDomainAttr {
		return rawCookieEditorEntry{}, false
	}
	if !hasDomainAttr {
		cookieDomain = targetDomain
	}
	hostOnly := !hasDomainAttr
	finalExpires := expiresVal
	if hasMaxAge {
		finalExpires = maxAgeExpires
	}
	return rawCookieEditorEntry{
		Name:                name,
		Value:               val,
		Domain:              cookieDomain,
		HostOnly:            &hostOnly,
		Path:                cookiePath,
		Secure:              secure,
		HTTPOnly:            httpOnly,
		SameSite:            sameSite,
		ExpirationDate:      finalExpires,
		ExtraDomains:        extraDomains,
		DomainExplicitEmpty: domainExplicitEmpty,
		DuplicateDomainAttr: domainAttrCount > 1,
		FromSetCookie:       true,
		HasPathAttr:         hasPathAttr,
	}, true
}

func parseHeaderCookiesForDomain(rawText, targetDomain string, nowUnix int64) []rawCookieEditorEntry {
	var items []rawCookieEditorEntry
	for _, rawLine := range strings.Split(rawText, "\n") {
		line := strings.TrimSuffix(rawLine, "\r")
		trimmedLine := strings.Trim(line, " ")
		if trimmedLine == "" {
			continue
		}
		explicitSetCookie := false
		if len(trimmedLine) >= 11 && strings.EqualFold(trimmedLine[:11], "set-cookie:") {
			explicitSetCookie = true
			trimmedLine = strings.Trim(trimmedLine[11:], " ")
		} else if len(trimmedLine) >= 7 && strings.EqualFold(trimmedLine[:7], "cookie:") {
			trimmedLine = strings.Trim(trimmedLine[7:], " ")
		}
		if trimmedLine == "" {
			continue
		}
		segments := strings.Split(trimmedLine, ";")
		hasSetCookieAttrs := explicitSetCookie
		if !hasSetCookieAttrs {
			for _, seg := range segments[1:] {
				if isSetCookieAttrSegment(seg) {
					hasSetCookieAttrs = true
					break
				}
			}
		}
		if hasSetCookieAttrs {
			if entry, ok := parseSetCookieLine(trimmedLine, targetDomain, nowUnix); ok {
				items = append(items, entry)
			}
			continue
		}
		for _, segment := range segments {
			part := strings.Trim(segment, " ")
			if part == "" {
				continue
			}
			eqIdx := strings.IndexByte(part, '=')
			if eqIdx <= 0 {
				continue
			}
			name := strings.Trim(part[:eqIdx], " ")
			val := strings.Trim(part[eqIdx+1:], " ")
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "path", "domain", "expires", "max-age", "samesite", "secure", "httponly", "priority", "partitioned":
				continue
			}
			hostOnly := true
			items = append(items, rawCookieEditorEntry{
				Name:     name,
				Value:    val,
				Domain:   targetDomain,
				HostOnly: &hostOnly,
				Path:     "/",
				Secure:   true,
			})
		}
	}
	return items
}

// ParseManualCookiesForDomain parses pasted Cookie-Editor JSON, Netscape
// cookies.txt, or HTTP Cookie / Set-Cookie header text and strictly enforces
// single-domain matching and RFC 6265bis prefix rules against targetDomain.
// Cross-domain, wildcard, public-suffix, or prefix-violating cookies are
// rejected fail-closed so callers never inject unsafe cookies.
func ParseManualCookiesForDomain(rawTargetDomain, rawText string) (BrowserEnvCookieImportPreview, []parsedBrowserCookie, error) {
	return parseManualCookiesForDomainAt(rawTargetDomain, rawText, time.Now().Unix())
}

func parseManualCookiesForDomainAt(rawTargetDomain, rawText string, nowUnix int64) (BrowserEnvCookieImportPreview, []parsedBrowserCookie, error) {
	domain, err := normalizeManualCookieTargetDomain(rawTargetDomain)
	if err != nil {
		return BrowserEnvCookieImportPreview{
			Domain:       strings.TrimSpace(rawTargetDomain),
			CanImport:    false,
			ErrorCode:    "INVALID_DOMAIN",
			ErrorMessage: "Enter a valid single website domain (for example, github.com).",
		}, nil, codedError("INVALID_DOMAIN", "Enter a valid single website domain (for example, github.com).")
	}
	if len(rawText) > maxManualCookiePayloadBytes {
		msg := "Pasted cookie text is too large (maximum 64 KB)."
		return BrowserEnvCookieImportPreview{
			Domain:       domain,
			CanImport:    false,
			ErrorCode:    "PAYLOAD_TOO_LARGE",
			ErrorMessage: msg,
		}, nil, codedError("PAYLOAD_TOO_LARGE", msg)
	}
	trimmed := strings.TrimSpace(rawText)
	if trimmed == "" {
		msg := "Paste cookie text in Cookie-Editor JSON, Netscape cookies.txt, or name=value; format."
		return BrowserEnvCookieImportPreview{
			Domain:       domain,
			CanImport:    false,
			ErrorCode:    "EMPTY_COOKIE_TEXT",
			ErrorMessage: msg,
		}, nil, codedError("EMPTY_COOKIE_TEXT", msg)
	}

	var (
		format   string
		rawItems []rawCookieEditorEntry
	)
	switch {
	case strings.HasPrefix(trimmed, "[") || strings.HasPrefix(trimmed, "{"):
		format = "json"
		var parsed []rawCookieEditorEntry
		if strings.HasPrefix(trimmed, "[") {
			if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
				msg := "Malformed Cookie-Editor JSON array."
				return BrowserEnvCookieImportPreview{
					Domain:       domain,
					Format:       format,
					CanImport:    false,
					ErrorCode:    "INVALID_COOKIE_FORMAT",
					ErrorMessage: msg,
				}, nil, codedError("INVALID_COOKIE_FORMAT", msg)
			}
		} else {
			var wrapper struct {
				Cookies []rawCookieEditorEntry `json:"cookies"`
			}
			if err := json.Unmarshal([]byte(trimmed), &wrapper); err != nil || wrapper.Cookies == nil {
				msg := "JSON object must contain a cookies array."
				return BrowserEnvCookieImportPreview{
					Domain:       domain,
					Format:       format,
					CanImport:    false,
					ErrorCode:    "INVALID_COOKIE_FORMAT",
					ErrorMessage: msg,
				}, nil, codedError("INVALID_COOKIE_FORMAT", msg)
			}
			parsed = wrapper.Cookies
		}
		rawItems = parsed

	case looksLikeNetscapeCookieFile(trimmed):
		format = "netscape"
		for _, line := range strings.Split(trimmed, "\n") {
			line = strings.TrimSuffix(line, "\r")
			lineTrim := strings.TrimSpace(line)
			if lineTrim == "" {
				continue
			}
			httpOnly := false
			if strings.HasPrefix(lineTrim, "#HttpOnly_") {
				httpOnly = true
				line = strings.TrimPrefix(lineTrim, "#HttpOnly_")
			} else if strings.HasPrefix(lineTrim, "#") {
				continue
			}
			parts := strings.Split(line, "\t")
			if len(parts) < 7 {
				continue
			}
			rawDom := strings.Trim(parts[0], " ")
			includeSubdomains := !strings.EqualFold(strings.TrimSpace(parts[1]), "FALSE")
			hostOnly := !strings.HasPrefix(rawDom, ".") && !includeSubdomains
			exp, _ := strconv.ParseFloat(strings.TrimSpace(parts[4]), 64)
			rawItems = append(rawItems, rawCookieEditorEntry{
				Domain:         rawDom,
				HostOnly:       &hostOnly,
				Path:           strings.Trim(parts[2], " "),
				Secure:         strings.EqualFold(strings.TrimSpace(parts[3]), "TRUE"),
				HTTPOnly:       httpOnly,
				ExpirationDate: exp,
				Name:           strings.Trim(parts[5], " "),
				Value:          strings.Join(parts[6:], "\t"),
			})
		}

	default:
		format = "header"
		rawItems = parseHeaderCookiesForDomain(rawText, domain, nowUnix)
	}

	if len(rawItems) == 0 {
		msg := "No valid cookies were found in the pasted text."
		return BrowserEnvCookieImportPreview{
			Domain:       domain,
			Format:       format,
			CanImport:    false,
			ErrorCode:    "NO_COOKIES_FOUND",
			ErrorMessage: msg,
		}, nil, codedError("NO_COOKIES_FOUND", msg)
	}
	if len(rawItems) > maxManualCookiesPerImport {
		msg := fmt.Sprintf("Too many cookies in one paste (maximum %d).", maxManualCookiesPerImport)
		return BrowserEnvCookieImportPreview{
			Domain:       domain,
			Format:       format,
			CanImport:    false,
			ErrorCode:    "TOO_MANY_COOKIES",
			ErrorMessage: msg,
		}, nil, codedError("TOO_MANY_COOKIES", msg)
	}

	valid := make([]parsedBrowserCookie, 0, len(rawItems))
	cookieNames := make([]string, 0, len(rawItems))
	rejectedDomainsSet := map[string]bool{}
	rejectedCount := 0
	prefixViolationCount := 0

	for _, item := range rawItems {
		// Enforce domain consistency BEFORE name/value/path/prefix validation
		// so malformed cookies carrying foreign domains always fail-closed.
		domainValid := true
		cookieDomain := ""
		if item.DomainExplicitEmpty {
			domainValid = false
			rejectedDomainsSet["(invalid)"] = true
		} else {
			var ok bool
			cookieDomain, ok = validateSingleDomainCookieHost(item.Domain, domain)
			if !ok {
				domainValid = false
				rejectedDomainsSet[sanitizeRejectedCookieDomainLabel(item.Domain)] = true
			}
		}
		for _, extraDom := range item.ExtraDomains {
			if strings.TrimSpace(extraDom) == "" {
				domainValid = false
				rejectedDomainsSet["(invalid)"] = true
				continue
			}
			if _, ok := validateSingleDomainCookieHost(extraDom, domain); !ok {
				domainValid = false
				rejectedDomainsSet[sanitizeRejectedCookieDomainLabel(extraDom)] = true
			}
		}
		if item.DuplicateDomainAttr {
			if domainValid {
				rejectedDomainsSet["(invalid)"] = true
			}
			domainValid = false
		}
		if !domainValid {
			rejectedCount++
			continue
		}

		if hasCookieControlChars(item.Name) || hasCookieControlChars(item.Value) || hasCookieControlChars(item.Path) {
			rejectedCount++
			continue
		}
		name := strings.TrimSpace(item.Name)
		if name == "" || strings.ContainsAny(name, ";= \t\r\n") {
			rejectedCount++
			continue
		}

		rawPath := strings.TrimSpace(item.Path)
		hostOnly := !strings.HasPrefix(cookieDomain, ".")
		if item.HostOnly != nil {
			hostOnly = hostOnly && *item.HostOnly
		}

		if hasHostCookiePrefix(name) {
			if item.FromSetCookie && !item.HasPathAttr {
				rejectedCount++
				prefixViolationCount++
				continue
			}
			if !isValidCookiePrefixSemantics(name, cookieDomain, rawPath, item.Secure, hostOnly) {
				rejectedCount++
				prefixViolationCount++
				continue
			}
		} else if hasSecureCookiePrefix(name) {
			if !isValidCookiePrefixSemantics(name, cookieDomain, rawPath, item.Secure, hostOnly) {
				rejectedCount++
				prefixViolationCount++
				continue
			}
		}

		cookiePath := rawPath
		if cookiePath == "" || !strings.HasPrefix(cookiePath, "/") {
			cookiePath = "/"
		}
		expires := item.ExpirationDate
		if expires == 0 && item.Expires != 0 {
			expires = item.Expires
		}
		if math.IsNaN(expires) || math.IsInf(expires, 0) || expires < 0 {
			expires = 0
		}
		valid = append(valid, parsedBrowserCookie{
			Name:     name,
			Value:    item.Value,
			Domain:   cookieDomain,
			HostOnly: hostOnly,
			Path:     cookiePath,
			Secure:   item.Secure,
			HTTPOnly: item.HTTPOnly,
			SameSite: normalizeCookieSameSite(item.SameSite),
			Expires:  expires,
		})
		cookieNames = append(cookieNames, name)
	}

	rejectedDomains := boundedRejectedDomainsList(rejectedDomainsSet)

	preview := BrowserEnvCookieImportPreview{
		Domain:          domain,
		Format:          format,
		ValidCount:      len(valid),
		RejectedCount:   rejectedCount,
		RejectedDomains: rejectedDomains,
		CookieNames:     cookieNames,
	}

	if len(rejectedDomains) > 0 {
		preview.CanImport = false
		preview.ErrorCode = "COOKIE_DOMAIN_MISMATCH"
		preview.ErrorMessage = fmt.Sprintf(
			"Blocked: pasted cookies contain domains outside %s (%s). Only single-domain cookies matching %s can be imported.",
			domain,
			strings.Join(rejectedDomains, ", "),
			domain,
		)
		return preview, nil, codedError("COOKIE_DOMAIN_MISMATCH", preview.ErrorMessage)
	}
	if prefixViolationCount > 0 {
		preview.CanImport = false
		preview.ValidCount = 0
		preview.CookieNames = nil
		preview.ErrorCode = "INVALID_COOKIE_PREFIX"
		preview.ErrorMessage = "Blocked: pasted cookies violate RFC 6265bis __Host- or __Secure- prefix requirements (__Secure- requires Secure; __Host- requires Secure, Path=/, and host-only without a Domain attribute)."
		return preview, nil, codedError("INVALID_COOKIE_PREFIX", preview.ErrorMessage)
	}
	if len(valid) == 0 {
		preview.CanImport = false
		preview.ErrorCode = "NO_VALID_COOKIES"
		preview.ErrorMessage = "No valid cookies matched the target domain."
		return preview, nil, codedError("NO_VALID_COOKIES", preview.ErrorMessage)
	}

	preview.CanImport = true
	return preview, valid, nil
}

func looksLikeNetscapeCookieFile(raw string) bool {
	if strings.Contains(raw, "# Netscape HTTP Cookie File") || strings.Contains(raw, "#HttpOnly_") {
		return true
	}
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if len(strings.Split(line, "\t")) >= 7 {
			return true
		}
	}
	return false
}

// PreviewImportBrowserEnvCookies validates a single-domain manual cookie paste
// against the target isolated environment without modifying any browser state.
func (m *Manager) PreviewImportBrowserEnvCookies(rawEnvID, targetDomain, rawText string) (BrowserEnvCookieImportPreview, error) {
	if m == nil {
		return BrowserEnvCookieImportPreview{}, errors.New("manager unavailable")
	}
	env, err := m.ResolveBrowserEnvironment(rawEnvID)
	if err != nil {
		return BrowserEnvCookieImportPreview{}, err
	}
	preview, _, parseErr := ParseManualCookiesForDomain(targetDomain, rawText)
	preview.EnvID = env.ID
	return preview, parseErr
}

// ImportBrowserEnvCookies validates and writes single-domain manual cookies
// strictly into the selected isolated environment (persisting an owner-only
// 0600 jar for future launches and applying live via CDP if a browser in that
// environment is currently running).
func (m *Manager) ImportBrowserEnvCookies(ctx context.Context, rawEnvID, targetDomain, rawText string) (BrowserEnvCookieImportResult, error) {
	if m == nil {
		return BrowserEnvCookieImportResult{}, errors.New("manager unavailable")
	}
	preview, cookies, parseErr := ParseManualCookiesForDomain(targetDomain, rawText)
	if parseErr != nil || !preview.CanImport {
		if parseErr != nil {
			return BrowserEnvCookieImportResult{}, parseErr
		}
		return BrowserEnvCookieImportResult{}, codedError("INVALID_COOKIE_IMPORT", "cookie import validation failed")
	}
	env, err := m.ResolveBrowserEnvironment(rawEnvID)
	if err != nil {
		return BrowserEnvCookieImportResult{}, err
	}

	envLock := m.browserEnvLifecycleLock(env.ID)
	envLock.RLock()
	importLock := m.browserEnvCookieImportLock(env.ID)
	importLock.Lock()
	unlockImport := func() {
		importLock.Unlock()
		envLock.RUnlock()
	}

	if !m.isBrowserEnvActive(env.ID) {
		unlockImport()
		return BrowserEnvCookieImportResult{}, codedErrorf(
			"BROWSER_ENV_NOT_FOUND",
			"browser environment %q not found",
			env.ID,
		)
	}

	snapshotRunning := func() []*nativeBrowser {
		m.mu.Lock()
		defer m.mu.Unlock()
		running := make([]*nativeBrowser, 0, len(m.browsers))
		for _, b := range m.browsers {
			if b == nil || b.effectiveEnvID() != env.ID {
				continue
			}
			select {
			case <-b.done:
				continue
			default:
				if b.endpoint != "" {
					running = append(running, b)
				}
			}
		}
		slices.SortFunc(running, func(a, b *nativeBrowser) int {
			if c := strings.Compare(a.agentID, b.agentID); c != 0 {
				return c
			}
			return strings.Compare(a.endpoint, b.endpoint)
		})
		return running
	}

	type appliedCDPTarget struct {
		browser  *nativeBrowser
		snapshot *cdpCookieRollbackSnapshot
	}
	compensateAppliedTargets := func(applied []appliedCDPTarget) error {
		var rbErrs []error
		for i := len(applied) - 1; i >= 0; i-- {
			target := applied[i]
			if rbErr := rollbackOpenKitchenCookiesViaCDP(ctx, target.browser.endpoint, target.snapshot); rbErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("cdp rollback (%s): %w", target.browser.endpoint, rbErr))
			}
		}
		return errors.Join(rbErrs...)
	}

	// Phase 1: Snapshot all currently running managed browsers BEFORE mutating
	// any target so a snapshot error fails closed with zero side effects.
	running := snapshotRunning()
	runningSnapshots := make([]*cdpCookieRollbackSnapshot, len(running))
	for i, b := range running {
		snap, snapErr := snapshotOpenKitchenCookiesViaCDP(ctx, b.endpoint, cookies)
		if snapErr != nil {
			unlockImport()
			return BrowserEnvCookieImportResult{}, snapErr
		}
		runningSnapshots[i] = snap
	}

	// Phase 2: Inject into all running managed browsers BEFORE persisting to
	// the on-disk jar; compensate acknowledged targets if a later target fails.
	injected := make(map[*nativeBrowser]bool, len(running))
	appliedTargets := make([]appliedCDPTarget, 0, len(running))
	appliedLive := false
	for i, b := range running {
		if cErr := setOpenKitchenCookiesViaCDP(ctx, b.endpoint, cookies); cErr != nil {
			rbErr := compensateAppliedTargets(appliedTargets)
			unlockImport()
			return BrowserEnvCookieImportResult{}, errors.Join(cErr, rbErr)
		}
		injected[b] = true
		appliedTargets = append(appliedTargets, appliedCDPTarget{browser: b, snapshot: runningSnapshots[i]})
		appliedLive = true
	}

	// Phase 3: Persist to disk jar with a monotonic commit generation token so
	// a rollback can never ABA-clobber a newer generation.
	m.browserEnvMu.Lock()
	if env.ID != DefaultBrowserEnvironmentID && m.isBrowserEnvDeletingLocked(env.ID) {
		m.browserEnvMu.Unlock()
		rbErr := compensateAppliedTargets(appliedTargets)
		unlockImport()
		return BrowserEnvCookieImportResult{}, errors.Join(codedErrorf(
			"BROWSER_ENV_NOT_FOUND",
			"browser environment %q not found",
			env.ID,
		), rbErr)
	}
	jar := m.loadBrowserEnvCookieJarLocked(env.ID)
	if jar.Domains == nil {
		jar.Domains = map[string][]parsedBrowserCookie{}
	}
	priorCookies, hadPrior := jar.Domains[preview.Domain]
	priorCopy := append([]parsedBrowserCookie(nil), priorCookies...)
	jar.Domains[preview.Domain] = cookies
	myGen := m.bumpBrowserEnvJarGenLocked(env.ID, preview.Domain)
	saveErr := m.saveBrowserEnvCookieJarLocked(jar)
	m.browserEnvMu.Unlock()
	if saveErr != nil {
		rbErr := compensateAppliedTargets(appliedTargets)
		unlockImport()
		return BrowserEnvCookieImportResult{}, errors.Join(saveErr, rbErr)
	}
	if m.afterBrowserEnvJarSavedHook != nil {
		m.afterBrowserEnvJarSavedHook(env.ID, preview.Domain)
	}

	// Phase 4: Inject into any managed browser published between Phase 1 and
	// Phase 3; snapshot before mutating and roll back both disk jar (gated on
	// monotonic generation token) and all acknowledged CDP targets on failure.
	rollbackJar := func() error {
		m.browserEnvMu.Lock()
		defer m.browserEnvMu.Unlock()
		if env.ID != DefaultBrowserEnvironmentID && m.isBrowserEnvDeletingLocked(env.ID) {
			return nil
		}
		if !m.matchesBrowserEnvJarGenLocked(env.ID, preview.Domain, myGen) {
			return nil
		}
		current := m.loadBrowserEnvCookieJarLocked(env.ID)
		if current.Domains == nil {
			current.Domains = map[string][]parsedBrowserCookie{}
		}
		if hadPrior {
			current.Domains[preview.Domain] = priorCopy
		} else {
			delete(current.Domains, preview.Domain)
		}
		if rbSaveErr := m.saveBrowserEnvCookieJarLocked(current); rbSaveErr != nil {
			return fmt.Errorf("cookie jar rollback: %w", rbSaveErr)
		}
		m.bumpBrowserEnvJarGenLocked(env.ID, preview.Domain)
		return nil
	}
	lateRunning := make([]*nativeBrowser, 0)
	for _, b := range snapshotRunning() {
		if !injected[b] {
			lateRunning = append(lateRunning, b)
		}
	}
	if len(lateRunning) > 0 {
		lateSnapshots := make([]*cdpCookieRollbackSnapshot, len(lateRunning))
		for i, b := range lateRunning {
			snap, snapErr := snapshotOpenKitchenCookiesViaCDP(ctx, b.endpoint, cookies)
			if snapErr != nil {
				rbJarErr := rollbackJar()
				rbCDPErr := compensateAppliedTargets(appliedTargets)
				unlockImport()
				return BrowserEnvCookieImportResult{}, errors.Join(snapErr, rbJarErr, rbCDPErr)
			}
			lateSnapshots[i] = snap
		}
		for i, b := range lateRunning {
			if cErr := setOpenKitchenCookiesViaCDP(ctx, b.endpoint, cookies); cErr != nil {
				rbJarErr := rollbackJar()
				rbCDPErr := compensateAppliedTargets(appliedTargets)
				unlockImport()
				return BrowserEnvCookieImportResult{}, errors.Join(cErr, rbJarErr, rbCDPErr)
			}
			injected[b] = true
			appliedTargets = append(appliedTargets, appliedCDPTarget{browser: b, snapshot: lateSnapshots[i]})
			appliedLive = true
		}
	}

	m.recordOpenKitchenVisitedSiteForEnvHeld(env.ID, "https://"+preview.Domain)
	unlockImport()

	sites, _ := m.ListOpenKitchenProfileSitesForEnv(ctx, env.ID)
	return BrowserEnvCookieImportResult{
		EnvID:         env.ID,
		Domain:        preview.Domain,
		Format:        preview.Format,
		ImportedCount: len(cookies),
		AppliedLive:   appliedLive,
		ProfileSites:  sites,
	}, nil
}

// attachBrowserEnvToToolSchemas adds the optional "browser_env" string property
// to local browser tool schemas that declare a JSON object "properties" map,
// exposing isolated environment selection without changing public OpenAPI
// contracts or mutating Playwright MCP's own schema definitions.
func attachBrowserEnvToToolSchemas(tools []tool) []tool {
	envProp := map[string]any{
		"type":        "string",
		"description": "Optional isolated browser environment ID or name (for example, 'default' or 'work'). Omitting it keeps the current environment; unknown or deleted values fail with BROWSER_ENV_NOT_FOUND.",
	}
	for i := range tools {
		if len(tools[i].InputSchema) == 0 {
			continue
		}
		var schemaDoc map[string]any
		if json.Unmarshal(tools[i].InputSchema, &schemaDoc) != nil {
			continue
		}
		if schemaDoc["type"] != "object" {
			continue
		}
		props, ok := schemaDoc["properties"].(map[string]any)
		if !ok || props == nil {
			props = map[string]any{}
			schemaDoc["properties"] = props
		}
		if _, exists := props["browser_env"]; exists {
			continue
		}
		props["browser_env"] = envProp
		if encoded, err := json.Marshal(schemaDoc); err == nil {
			tools[i].InputSchema = encoded
		}
	}
	return tools
}

func decodeJSONObject(raw json.RawMessage) (map[string]json.RawMessage, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed[0] != '{' {
		return nil, false
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(raw, &obj) != nil {
		return nil, false
	}
	return obj, true
}

// extractBrowserEnvFromArgs pulls and strips an optional "browser_env" string
// property from a JSON tool argument object so Playwright MCP does not see an
// unexpected parameter while the daemon resolves the target isolated container.
func extractBrowserEnvFromArgs(args json.RawMessage) (string, json.RawMessage, error) {
	obj, ok := decodeJSONObject(args)
	if !ok {
		return "", args, nil
	}
	rawVal, present := obj["browser_env"]
	if !present {
		return "", args, nil
	}
	var envRef string
	if err := json.Unmarshal(rawVal, &envRef); err != nil {
		return "", nil, codedError("INVALID_ENV_ID", "browser_env must be a string")
	}
	delete(obj, "browser_env")
	cleaned, err := json.Marshal(obj)
	if err != nil {
		return "", nil, err
	}
	return strings.TrimSpace(envRef), cleaned, nil
}

func (op *operation) getBrowserEnvID() string {
	if op == nil {
		return DefaultBrowserEnvironmentID
	}
	op.mu.Lock()
	id := op.browserEnvID
	op.mu.Unlock()
	if id == "" {
		return DefaultBrowserEnvironmentID
	}
	return id
}

func (op *operation) setBrowserEnvID(envID string) {
	if op == nil {
		return
	}
	normalized := strings.ToLower(strings.TrimSpace(envID))
	if normalized == "" {
		normalized = DefaultBrowserEnvironmentID
	}
	op.mu.Lock()
	op.browserEnvID = normalized
	op.mu.Unlock()
}

func (op *operation) resetBrowserEnvID() {
	if op == nil {
		return
	}
	op.mu.Lock()
	op.browserEnvID = ""
	op.mu.Unlock()
}

func (op *operation) hasExplicitBrowserEnvID() bool {
	if op == nil {
		return false
	}
	op.mu.Lock()
	explicit := op.browserEnvID != ""
	op.mu.Unlock()
	return explicit
}

func (op *operation) clearLastBrowserURL() {
	if op == nil {
		return
	}
	op.mu.Lock()
	op.lastBrowserURL = ""
	op.mu.Unlock()
}

// cookieSetURL derives a valid https/http URL for CDP cookie insertion.
func cookieSetURL(c parsedBrowserCookie) string {
	host := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(c.Domain)), ".")
	scheme := "https"
	if !c.Secure && !hasSecureRequiredCookiePrefix(c.Name) {
		scheme = "http"
	}
	p := c.Path
	if p == "" || !strings.HasPrefix(p, "/") {
		p = "/"
	}
	u := url.URL{Scheme: scheme, Host: host, Path: p}
	return u.String()
}
