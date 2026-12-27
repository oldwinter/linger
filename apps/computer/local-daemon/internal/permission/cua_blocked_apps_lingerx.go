package permission

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// CodeCuaAppBlockedByUser is the structured hard-deny error code emitted when a
// Computer Use request targets a system-protected app, a user-blocked app, or
// executes while the local blocked-apps store is in fail-closed error state.
const CodeCuaAppBlockedByUser = "CUA_APP_BLOCKED_BY_USER"

const (
	// CuaBlockedAppsFileName is the owner-only JSON store inside StateDir.
	CuaBlockedAppsFileName = "cua-blocked-apps.json"
	// CuaBlockedAppsSchemaVersion is the current on-disk schema version.
	CuaBlockedAppsSchemaVersion = 1
	// MaxCuaBlockedAppEntries caps the user-configured blocked app list size.
	MaxCuaBlockedAppEntries = 200
	// MaxCuaBlockedAppPatternLen bounds any normalized or raw app pattern.
	MaxCuaBlockedAppPatternLen = 200
	// MaxCuaBlockedAppLabelLen bounds display labels stored for UI rendering.
	MaxCuaBlockedAppLabelLen = 120
	// MaxCuaBlockedAppIDLen bounds stable entry IDs.
	MaxCuaBlockedAppIDLen = 128

	maxCuaBlockedAppsFileBytes = 256 * 1024
)

// Valid match kinds for user-blocked Computer Use app rules.
const (
	CuaMatchKindBundleID    = "bundle_id"
	CuaMatchKindProcessName = "process_name"
	CuaMatchKindAUMID       = "aumid"
	CuaMatchKindWMClass     = "wm_class"
)

// Valid entry origins for blocked Computer Use app rules.
const (
	CuaBlockedSourcePreset                = "preset"
	CuaBlockedSourcePicker                = "picker"
	CuaBlockedSourceCustom                = "custom"
	CuaBlockedSourceImportedPrivacyShield = "imported_privacy_shield"
	CuaBlockedSourceSystem                = "system"
)

// CuaBlockedAppEntry is one persisted or system-protected Computer Use privacy
// blocklist rule.
type CuaBlockedAppEntry struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	MatchKind string `json:"match_kind"`
	Pattern   string `json:"pattern"`
	Source    string `json:"source"`
}

// RunningCuaApp describes one visible running application surfaced to the
// owner's one-click picker. Window titles are intentionally excluded.
type RunningCuaApp struct {
	Label     string `json:"label"`
	MatchKind string `json:"match_kind"`
	Pattern   string `json:"pattern"`
}

// CuaBlockedAppsFile is the owner-only JSON schema persisted at
// <StateDir>/cua-blocked-apps.json.
type CuaBlockedAppsFile struct {
	Version   int                  `json:"version"`
	UpdatedAt string               `json:"updated_at"`
	Entries   []CuaBlockedAppEntry `json:"entries"`
}

// CuaBlockedAppsSnapshot is returned to local_ai_control callers with immutable
// system baseline apps alongside user-configured entries and store health.
type CuaBlockedAppsSnapshot struct {
	Version          int                  `json:"version"`
	UpdatedAt        string               `json:"updated_at,omitempty"`
	FailClosed       bool                 `json:"fail_closed"`
	FailClosedReason string               `json:"fail_closed_reason,omitempty"`
	SystemEntries    []CuaBlockedAppEntry `json:"system_entries"`
	Entries          []CuaBlockedAppEntry `json:"entries"`
}

// CuaAppIdentity collects cross-OS desktop application identifiers resolved for
// a target window, process, or foreground app.
type CuaAppIdentity struct {
	AppName       string
	BundleID      string
	ProcessName   string
	ExeBase       string
	AUMID         string
	HostedExeBase string
	HostedAUMID   string
	WMClass       string
}

// CuaBlockedAppsError carries a structured wire code for local_ai_control.
type CuaBlockedAppsError struct {
	Code    string
	Message string
}

func (e *CuaBlockedAppsError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

var immutableSystemProtectedCuaApps = []CuaBlockedAppEntry{
	{
		ID:        "system-macos-system-settings",
		Label:     "System Settings",
		MatchKind: CuaMatchKindBundleID,
		Pattern:   "com.apple.systempreferences",
		Source:    CuaBlockedSourceSystem,
	},
	{
		ID:        "system-macos-keychain-access",
		Label:     "Keychain Access",
		MatchKind: CuaMatchKindBundleID,
		Pattern:   "com.apple.keychainaccess",
		Source:    CuaBlockedSourceSystem,
	},
	{
		ID:        "system-macos-security-agent",
		Label:     "SecurityAgent",
		MatchKind: CuaMatchKindBundleID,
		Pattern:   "com.apple.SecurityAgent",
		Source:    CuaBlockedSourceSystem,
	},
	{
		ID:        "system-macos-notification-center",
		Label:     "Notification Center",
		MatchKind: CuaMatchKindBundleID,
		Pattern:   "com.apple.UserNotificationCenter",
		Source:    CuaBlockedSourceSystem,
	},
}

// SystemProtectedCuaApps returns a fresh copy of the immutable read-only macOS
// system privacy baseline entries.
func SystemProtectedCuaApps() []CuaBlockedAppEntry {
	out := make([]CuaBlockedAppEntry, len(immutableSystemProtectedCuaApps))
	copy(out, immutableSystemProtectedCuaApps)
	return out
}

// FormatCuaAppBlockedMessage returns the plain-language English denial string
// carrying the structured CUA_APP_BLOCKED_BY_USER prefix.
func FormatCuaAppBlockedMessage(appName string, failClosed bool) string {
	if failClosed {
		return CodeCuaAppBlockedByUser + `: Your blocked-apps privacy list could not be read, so assistant desktop access was automatically intercepted to keep your apps protected. Open Settings > Tools > Computer Use to review and save your list.`
	}
	name := strings.TrimSpace(appName)
	if name == "" {
		name = "this app"
	}
	return fmt.Sprintf(`%s: You blocked "%s" from assistant access; this view/action was automatically intercepted.`, CodeCuaAppBlockedByUser, name)
}

func containsControlChars(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func containsWhitespace(s string) bool {
	for _, r := range s {
		if unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

func hasSubstantiveTokenChar(s string) bool {
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}

func stripAppSuffix(lower string) string {
	s := trimWin32TrailingDotsAndSpace(strings.ToLower(trimCuaWrappingQuotesAndSpace(lower)))
	for {
		switch {
		case strings.HasSuffix(s, ".exe"):
			s = trimWin32TrailingDotsAndSpace(strings.TrimSuffix(s, ".exe"))
		case strings.HasSuffix(s, ".app"):
			s = trimWin32TrailingDotsAndSpace(strings.TrimSuffix(s, ".app"))
		case strings.HasSuffix(s, ".desktop"):
			s = trimWin32TrailingDotsAndSpace(strings.TrimSuffix(s, ".desktop"))
		default:
			return strings.TrimSpace(s)
		}
	}
}

func normalizeCuaBlockedPattern(matchKind, rawPattern string) (string, error) {
	if containsControlChars(rawPattern) {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Blocked app pattern contains invalid control characters.",
		}
	}
	trimmed := strings.TrimSpace(rawPattern)
	if trimmed == "" {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Blocked app pattern cannot be empty.",
		}
	}
	if utf8.RuneCountInString(trimmed) > MaxCuaBlockedAppPatternLen {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: fmt.Sprintf("Blocked app pattern exceeds %d characters.", MaxCuaBlockedAppPatternLen),
		}
	}
	if strings.ContainsAny(trimmed, "*?/\\") || strings.Contains(trimmed, "..") {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Blocked app pattern must name a specific app without wildcards or path segments.",
		}
	}
	normalized := strings.ToLower(trimmed)
	switch matchKind {
	case CuaMatchKindBundleID:
		if containsWhitespace(normalized) || strings.HasPrefix(normalized, ".") || strings.HasSuffix(normalized, ".") || !hasSubstantiveTokenChar(normalized) {
			return "", &CuaBlockedAppsError{
				Code:    "INVALID_REQUEST",
				Message: "Bundle ID pattern must be a valid reverse-DNS identifier without spaces.",
			}
		}
	case CuaMatchKindAUMID:
		normalized = strings.TrimSpace(trimWin32TrailingDotsAndSpace(normalized))
		if containsWhitespace(normalized) || !hasSubstantiveTokenChar(normalized) {
			return "", &CuaBlockedAppsError{
				Code:    "INVALID_REQUEST",
				Message: "AUMID pattern must be a non-empty identifier without spaces.",
			}
		}
	case CuaMatchKindProcessName:
		normalized = strings.TrimSpace(trimWin32TrailingDotsAndSpace(normalized))
		stem := stripAppSuffix(normalized)
		if stem == "" || !hasSubstantiveTokenChar(stem) {
			return "", &CuaBlockedAppsError{
				Code:    "INVALID_REQUEST",
				Message: "Process or app name pattern cannot be empty or punctuation-only.",
			}
		}
	case CuaMatchKindWMClass:
		stem := stripAppSuffix(normalized)
		if stem == "" || !hasSubstantiveTokenChar(stem) {
			return "", &CuaBlockedAppsError{
				Code:    "INVALID_REQUEST",
				Message: "Window class pattern cannot be empty or punctuation-only.",
			}
		}
	default:
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Unsupported match_kind; expected bundle_id, process_name, aumid, or wm_class.",
		}
	}
	return normalized, nil
}

func validateCuaBlockedSource(raw string) (string, error) {
	source := strings.ToLower(strings.TrimSpace(raw))
	if source == "" {
		return CuaBlockedSourceCustom, nil
	}
	switch source {
	case CuaBlockedSourcePreset,
		CuaBlockedSourcePicker,
		CuaBlockedSourceCustom,
		CuaBlockedSourceImportedPrivacyShield:
		return source, nil
	default:
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Unsupported blocked app source.",
		}
	}
}

func sanitizeCuaBlockedLabel(rawLabel, fallbackPattern string) (string, error) {
	if containsControlChars(rawLabel) {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Blocked app label contains invalid control characters.",
		}
	}
	label := strings.TrimSpace(rawLabel)
	if label == "" {
		label = strings.TrimSpace(fallbackPattern)
	}
	if utf8.RuneCountInString(label) > MaxCuaBlockedAppLabelLen {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: fmt.Sprintf("Blocked app label exceeds %d characters.", MaxCuaBlockedAppLabelLen),
		}
	}
	return label, nil
}

func synthesizeCuaBlockedEntryID(matchKind, normalizedPattern string) string {
	sum := sha256.Sum256([]byte(matchKind + "\x00" + normalizedPattern))
	return "blocked-" + hex.EncodeToString(sum[:8])
}

func sanitizeCuaBlockedID(rawID, matchKind, normalizedPattern string) (string, error) {
	if containsControlChars(rawID) {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Blocked app entry id contains invalid control characters.",
		}
	}
	id := strings.TrimSpace(rawID)
	if id == "" {
		return synthesizeCuaBlockedEntryID(matchKind, normalizedPattern), nil
	}
	if utf8.RuneCountInString(id) > MaxCuaBlockedAppIDLen {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: fmt.Sprintf("Blocked app entry id exceeds %d characters.", MaxCuaBlockedAppIDLen),
		}
	}
	if strings.ContainsAny(id, "/\\") || strings.Contains(id, "..") {
		return "", &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Blocked app entry id contains unsupported path characters.",
		}
	}
	return id, nil
}

// ValidateAndNormalizeCuaBlockedAppEntries validates, case-normalizes, and
// deduplicates user-supplied blocked app entries.
func ValidateAndNormalizeCuaBlockedAppEntries(entries []CuaBlockedAppEntry) ([]CuaBlockedAppEntry, error) {
	if len(entries) > MaxCuaBlockedAppEntries {
		return nil, &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: fmt.Sprintf("Too many blocked apps (maximum %d).", MaxCuaBlockedAppEntries),
		}
	}
	out := make([]CuaBlockedAppEntry, 0, len(entries))
	seenPattern := make(map[string]struct{}, len(entries))
	seenID := make(map[string]struct{}, len(entries))
	for _, entry := range entries {
		matchKind := strings.ToLower(strings.TrimSpace(entry.MatchKind))
		pattern, err := normalizeCuaBlockedPattern(matchKind, entry.Pattern)
		if err != nil {
			return nil, err
		}
		source, err := validateCuaBlockedSource(entry.Source)
		if err != nil {
			return nil, err
		}
		label, err := sanitizeCuaBlockedLabel(entry.Label, strings.TrimSpace(entry.Pattern))
		if err != nil {
			return nil, err
		}
		id, err := sanitizeCuaBlockedID(entry.ID, matchKind, pattern)
		if err != nil {
			return nil, err
		}
		dedupKey := matchKind + "\x00" + pattern
		if _, dup := seenPattern[dedupKey]; dup {
			continue
		}
		seenPattern[dedupKey] = struct{}{}
		if _, dupID := seenID[id]; dupID {
			id = synthesizeCuaBlockedEntryID(matchKind, pattern)
		}
		seenID[id] = struct{}{}
		out = append(out, CuaBlockedAppEntry{
			ID:        id,
			Label:     label,
			MatchKind: matchKind,
			Pattern:   pattern,
			Source:    source,
		})
	}
	return out, nil
}

// CuaBlockedAppsStore owns persisted and hot-reloaded user-blocked Computer Use
// app rules with fail-closed protection on corrupt or unreadable files.
//
// Lock ordering invariant: saveMu (outer, serializing disk persistence and
// reload/stateDir transitions) -> mu (inner, protecting in-memory state).
// Read-only hot paths only acquire mu.RLock and never block on disk I/O.
type CuaBlockedAppsStore struct {
	saveMu           sync.Mutex
	mu               sync.RWMutex
	stateDir         string
	updatedAt        string
	entries          []CuaBlockedAppEntry
	failClosed       bool
	failClosedReason string
	now              func() time.Time
	onChange         func()
	readFile         func(path string, maximum int64) ([]byte, error)
	writeFile        func(path string, data []byte, exclusive bool) error
}

// NewCuaBlockedAppsStore initializes a store backed by <stateDir>/cua-blocked-apps.json.
func NewCuaBlockedAppsStore(stateDir string) *CuaBlockedAppsStore {
	s := &CuaBlockedAppsStore{
		stateDir: strings.TrimSpace(stateDir),
		entries:  []CuaBlockedAppEntry{},
		now:      time.Now,
	}
	if s.stateDir != "" {
		s.Load()
	}
	return s
}

// SetNow overrides the store clock for deterministic testing. The clock
// callback is invoked during Save while saveMu is held (without mu) and must
// be pure and non-reentrant into store methods that acquire saveMu (Save,
// Load, SetStateDir).
func (s *CuaBlockedAppsStore) SetNow(fn func() time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if fn == nil {
		s.now = time.Now
	} else {
		s.now = fn
	}
	s.mu.Unlock()
}

// SetOnChange registers a callback invoked (outside the store lock) after a
// valid save hot-updates the active matcher.
func (s *CuaBlockedAppsStore) SetOnChange(fn func()) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.onChange = fn
	s.mu.Unlock()
}

// SetStateDir binds a private state directory and atomically publishes any
// persisted file or fail-closed state for that directory.
func (s *CuaBlockedAppsStore) SetStateDir(stateDir string) {
	if s == nil {
		return
	}
	trimmed := strings.TrimSpace(stateDir)
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	if trimmed == "" {
		s.mu.Lock()
		s.stateDir = ""
		s.mu.Unlock()
		return
	}
	s.mu.RLock()
	readFn := s.readFile
	s.mu.RUnlock()
	loaded := readCuaBlockedAppsState(trimmed, readFn)
	s.mu.Lock()
	s.stateDir = trimmed
	s.entries = loaded.entries
	s.updatedAt = loaded.updatedAt
	s.failClosed = loaded.failClosed
	s.failClosedReason = loaded.failClosedReason
	s.mu.Unlock()
}

// FilePath returns the resolved <StateDir>/cua-blocked-apps.json path, or "".
func (s *CuaBlockedAppsStore) FilePath() string {
	if s == nil {
		return ""
	}
	s.mu.RLock()
	dir := s.stateDir
	s.mu.RUnlock()
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, CuaBlockedAppsFileName)
}

// Load reads <StateDir>/cua-blocked-apps.json via privatefs. A missing file
// starts cleanly empty; any unreadable, oversized, symlinked, or corrupted file
// enters fail-closed protection state so blocked apps are never silently open.
func (s *CuaBlockedAppsStore) Load() {
	if s == nil {
		return
	}
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	s.mu.RLock()
	dir := s.stateDir
	readFn := s.readFile
	s.mu.RUnlock()
	if dir == "" {
		return
	}
	loaded := readCuaBlockedAppsState(dir, readFn)
	s.mu.Lock()
	s.entries = loaded.entries
	s.updatedAt = loaded.updatedAt
	s.failClosed = loaded.failClosed
	s.failClosedReason = loaded.failClosedReason
	s.mu.Unlock()
}

type cuaBlockedAppsLoadedState struct {
	entries          []CuaBlockedAppEntry
	updatedAt        string
	failClosed       bool
	failClosedReason string
}

func readCuaBlockedAppsState(stateDir string, readFn func(path string, maximum int64) ([]byte, error)) cuaBlockedAppsLoadedState {
	if readFn == nil {
		readFn = privatefs.ReadFile
	}
	path := filepath.Join(stateDir, CuaBlockedAppsFileName)
	raw, err := readFn(path, maxCuaBlockedAppsFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return cuaBlockedAppsLoadedState{
				entries: []CuaBlockedAppEntry{},
			}
		}
		slog.Warn("cua_blocked_apps.load_failed", "reason", "unreadable_file")
		return cuaBlockedAppsLoadedState{
			entries:          []CuaBlockedAppEntry{},
			failClosed:       true,
			failClosedReason: "store_unreadable",
		}
	}
	var parsed CuaBlockedAppsFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		slog.Warn("cua_blocked_apps.load_failed", "reason", "corrupt_json")
		return cuaBlockedAppsLoadedState{
			entries:          []CuaBlockedAppEntry{},
			failClosed:       true,
			failClosedReason: "store_corrupted",
		}
	}
	if parsed.Version != CuaBlockedAppsSchemaVersion {
		slog.Warn("cua_blocked_apps.load_failed", "reason", "unsupported_version", "version", parsed.Version)
		return cuaBlockedAppsLoadedState{
			entries:          []CuaBlockedAppEntry{},
			failClosed:       true,
			failClosedReason: "store_unsupported_version",
		}
	}
	normalized, err := ValidateAndNormalizeCuaBlockedAppEntries(parsed.Entries)
	if err != nil {
		slog.Warn("cua_blocked_apps.load_failed", "reason", "invalid_entries")
		return cuaBlockedAppsLoadedState{
			entries:          []CuaBlockedAppEntry{},
			failClosed:       true,
			failClosedReason: "store_invalid_entries",
		}
	}
	return cuaBlockedAppsLoadedState{
		entries:   normalized,
		updatedAt: strings.TrimSpace(parsed.UpdatedAt),
	}
}

// Save validates, normalizes, atomically persists (0600 owner-only via
// privatefs), and hot-reloads the active in-memory matcher immediately.
func (s *CuaBlockedAppsStore) Save(entries []CuaBlockedAppEntry) (CuaBlockedAppsSnapshot, error) {
	if s == nil {
		return CuaBlockedAppsSnapshot{}, &CuaBlockedAppsError{
			Code:    "INTERNAL_ERROR",
			Message: "Blocked apps store is not initialized.",
		}
	}
	normalized, err := ValidateAndNormalizeCuaBlockedAppEntries(entries)
	if err != nil {
		return CuaBlockedAppsSnapshot{}, err
	}
	snap, onChange, err := s.saveSerialized(normalized)
	if err != nil {
		return CuaBlockedAppsSnapshot{}, err
	}
	if onChange != nil {
		onChange()
	}
	return snap, nil
}

func (s *CuaBlockedAppsStore) saveSerialized(normalized []CuaBlockedAppEntry) (CuaBlockedAppsSnapshot, func(), error) {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()

	s.mu.RLock()
	stateDir := s.stateDir
	nowFn := s.now
	writeFn := s.writeFile
	s.mu.RUnlock()
	if nowFn == nil {
		nowFn = time.Now
	}
	if writeFn == nil {
		writeFn = privatefs.WriteFile
	}
	updatedAt := nowFn().UTC().Format(time.RFC3339)
	payload := CuaBlockedAppsFile{
		Version:   CuaBlockedAppsSchemaVersion,
		UpdatedAt: updatedAt,
		Entries:   normalized,
	}
	encoded, marshalErr := json.MarshalIndent(payload, "", "  ")
	if marshalErr != nil {
		return CuaBlockedAppsSnapshot{}, nil, marshalErr
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxCuaBlockedAppsFileBytes {
		return CuaBlockedAppsSnapshot{}, nil, &CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: fmt.Sprintf("Blocked apps list exceeds maximum persisted size of %d bytes.", maxCuaBlockedAppsFileBytes),
		}
	}
	if stateDir != "" {
		if writeErr := writeFn(filepath.Join(stateDir, CuaBlockedAppsFileName), encoded, false); writeErr != nil {
			slog.Warn("cua_blocked_apps.persist_failed", "reason", "write_error")
			return CuaBlockedAppsSnapshot{}, nil, writeErr
		}
	}
	s.mu.Lock()
	s.entries = normalized
	s.updatedAt = updatedAt
	s.failClosed = false
	s.failClosedReason = ""
	onChange := s.onChange
	snap := s.snapshotLocked()
	s.mu.Unlock()
	return snap, onChange, nil
}

// Snapshot returns a read-only view of immutable system baseline entries,
// user entries, and store fail-closed status.
func (s *CuaBlockedAppsStore) Snapshot() CuaBlockedAppsSnapshot {
	if s == nil {
		return CuaBlockedAppsSnapshot{
			Version:       CuaBlockedAppsSchemaVersion,
			SystemEntries: SystemProtectedCuaApps(),
			Entries:       []CuaBlockedAppEntry{},
		}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.snapshotLocked()
}

func (s *CuaBlockedAppsStore) snapshotLocked() CuaBlockedAppsSnapshot {
	entries := make([]CuaBlockedAppEntry, len(s.entries))
	copy(entries, s.entries)
	return CuaBlockedAppsSnapshot{
		Version:          CuaBlockedAppsSchemaVersion,
		UpdatedAt:        s.updatedAt,
		FailClosed:       s.failClosed,
		FailClosedReason: s.failClosedReason,
		SystemEntries:    SystemProtectedCuaApps(),
		Entries:          entries,
	}
}

// IsFailClosed reports whether the store failed to load a persisted blocklist
// and is currently enforcing fail-closed protection.
func (s *CuaBlockedAppsStore) IsFailClosed() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.failClosed
}

// HasRulesOrFailClosed reports whether user rules or fail-closed mode are
// active so hot paths can skip OS foreground probes when no user rule exists.
func (s *CuaBlockedAppsStore) HasRulesOrFailClosed() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.failClosed || len(s.entries) > 0
}

// MatchDesktop evaluates a permission.Desktop target against system-protected
// apps, user-blocked apps, and store fail-closed state.
func (s *CuaBlockedAppsStore) MatchDesktop(target *Desktop) (matched bool, label string, failClosed bool, systemProtected bool) {
	if target == nil {
		if s != nil && s.IsFailClosed() {
			return true, "", true, false
		}
		return false, "", false, false
	}
	return s.MatchIdentity(CuaAppIdentity{
		AppName:       target.App,
		BundleID:      target.BundleID,
		ProcessName:   target.ProcessName,
		ExeBase:       target.ExeBase,
		AUMID:         target.AUMID,
		HostedExeBase: target.HostedExeBase,
		HostedAUMID:   target.HostedAUMID,
		WMClass:       target.WMClass,
	})
}

// MatchIdentity evaluates cross-OS application identity fields against system
// baseline rules, fail-closed store state, and user-blocked rules.
func (s *CuaBlockedAppsStore) MatchIdentity(id CuaAppIdentity) (matched bool, label string, failClosed bool, systemProtected bool) {
	if IsProtectedMacApp(trimCuaWrappingQuotesAndSpace(id.BundleID)) {
		return true, firstNonEmpty(id.AppName, id.BundleID), false, true
	}
	if s == nil {
		return false, "", false, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.failClosed {
		return true, firstNonEmpty(id.AppName, id.BundleID, id.HostedExeBase, id.ExeBase, id.ProcessName, id.WMClass), true, false
	}
	for _, entry := range s.entries {
		if cuaEntryMatchesIdentity(entry, id) {
			return true, firstNonEmpty(entry.Label, id.AppName, id.BundleID, id.HostedExeBase, id.ExeBase, id.ProcessName, id.WMClass, entry.Pattern), false, false
		}
	}
	return false, "", false, false
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func cuaEntryMatchesIdentity(entry CuaBlockedAppEntry, id CuaAppIdentity) bool {
	pattern := strings.ToLower(strings.TrimSpace(entry.Pattern))
	if pattern == "" {
		return false
	}
	switch entry.MatchKind {
	case CuaMatchKindBundleID:
		return strings.EqualFold(trimCuaWrappingQuotesAndSpace(id.BundleID), pattern)
	case CuaMatchKindAUMID:
		normPat := normalizeAUMIDCandidate(pattern)
		if normPat == "" {
			return false
		}
		for _, cand := range []string{id.AUMID, id.HostedAUMID} {
			if cNorm := normalizeAUMIDCandidate(cand); cNorm != "" && cNorm == normPat {
				return true
			}
		}
		return false
	case CuaMatchKindWMClass:
		return matchesLinuxClassToken(pattern, id.WMClass) ||
			matchesLinuxClassToken(pattern, id.AppName) ||
			matchesLinuxClassToken(pattern, id.ProcessName)
	case CuaMatchKindProcessName:
		patNorm := strings.TrimSpace(trimWin32TrailingDotsAndSpace(pattern))
		patStem := stripAppSuffix(patNorm)
		if patStem == "" {
			return false
		}
		for _, cand := range []string{
			id.ProcessName,
			id.ExeBase,
			id.HostedExeBase,
			id.AppName,
		} {
			cTrim := strings.ToLower(strings.TrimSpace(trimWin32TrailingDotsAndSpace(trimCuaWrappingQuotesAndSpace(cand))))
			if cTrim != "" && (cTrim == patNorm || stripAppSuffix(cTrim) == patStem) {
				return true
			}
			if base := strings.ToLower(NormalizeWindowsAppPathBase(cand)); base != "" && base != cTrim {
				if base == patNorm || stripAppSuffix(base) == patStem {
					return true
				}
			}
		}
		if strings.TrimSpace(id.WMClass) != "" {
			return matchesLinuxClassToken(pattern, id.WMClass)
		}
		return false
	default:
		return false
	}
}

var genericLinuxClassSegments = map[string]bool{
	"org":         true,
	"com":         true,
	"net":         true,
	"io":          true,
	"app":         true,
	"dev":         true,
	"me":          true,
	"co":          true,
	"gov":         true,
	"edu":         true,
	"freedesktop": true,
	"gnome":       true,
	"kde":         true,
	"gtk":         true,
	"x11":         true,
	"navigator":   true,
	"main":        true,
	"window":      true,
}

func splitLinuxClassSegments(value string) []string {
	raw := strings.Split(strings.ToLower(strings.TrimSpace(value)), ".")
	out := make([]string, 0, len(raw))
	for _, seg := range raw {
		seg = strings.TrimSpace(seg)
		if seg != "" {
			out = append(out, seg)
		}
	}
	return out
}

func isReverseDNSLinuxClass(segs []string) bool {
	if len(segs) < 3 {
		return false
	}
	switch segs[0] {
	case "org", "com", "net", "io", "app", "dev", "me", "co", "gov", "edu":
		return true
	default:
		return false
	}
}

func matchesDottedLinuxClassToToken(dottedSegs []string, singleToken string) bool {
	tokenStem := stripAppSuffix(singleToken)
	if tokenStem == "" || genericLinuxClassSegments[tokenStem] {
		return false
	}
	if len(dottedSegs) == 0 {
		return false
	}
	// The trailing segment is the canonical X11 WM_CLASS class name or
	// reverse-DNS desktop application identifier (e.g. "firefox" in
	// "Navigator.firefox" or "keepassxc" in "org.keepassxc.KeePassXC").
	if stripAppSuffix(dottedSegs[len(dottedSegs)-1]) == tokenStem {
		return true
	}
	// For two-part "instance.Class" pairs (e.g. "keepassxc.KeePassXC"), also
	// accept an exact match against a non-generic instance segment.
	if len(dottedSegs) == 2 {
		instStem := stripAppSuffix(dottedSegs[0])
		if instStem != "" && !genericLinuxClassSegments[instStem] && instStem == tokenStem {
			return true
		}
	}
	return false
}

func matchesLinuxClassToken(patternLower, candidate string) bool {
	cand := strings.ToLower(strings.TrimSpace(candidate))
	if cand == "" || patternLower == "" {
		return false
	}
	if cand == patternLower || stripAppSuffix(cand) == stripAppSuffix(patternLower) {
		return true
	}
	// X11 WM_CLASS values often appear as "instance.Class" (Navigator.firefox)
	// or reverse-DNS desktop IDs (org.keepassxc.KeePassXC), while AT-SPI emits
	// short app names (Firefox, KeePassXC). Match dot-delimited segments
	// symmetrically without over-matching generic prefixes like "org" / "com".
	patDotted := strings.Contains(patternLower, ".")
	candDotted := strings.Contains(cand, ".")
	patSegs := splitLinuxClassSegments(patternLower)
	candSegs := splitLinuxClassSegments(cand)
	switch {
	case !patDotted && candDotted:
		return matchesDottedLinuxClassToToken(candSegs, patternLower)
	case patDotted && !candDotted:
		return matchesDottedLinuxClassToToken(patSegs, cand)
	case patDotted && candDotted:
		if len(patSegs) == 0 || len(candSegs) == 0 {
			return false
		}
		// Never equate two distinct reverse-DNS IDs (e.g. org.keepassxc.KeePassXC
		// vs org.gnome.Terminal or com.other.KeePassXC).
		if isReverseDNSLinuxClass(patSegs) && isReverseDNSLinuxClass(candSegs) {
			return false
		}
		// Allow matching a reverse-DNS desktop ID (org.keepassxc.KeePassXC)
		// against a 2-segment X11 WM_CLASS (keepassxc.KeePassXC) or two
		// instance.Class pairs sharing the same non-generic trailing class token.
		patLast := stripAppSuffix(patSegs[len(patSegs)-1])
		candLast := stripAppSuffix(candSegs[len(candSegs)-1])
		return patLast != "" && !genericLinuxClassSegments[patLast] && patLast == candLast
	default:
		return false
	}
}
