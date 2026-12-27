// Package storagemanager implements os.Root-confined Local Daemon disk
// accounting, allowlisted cleanup, and visible assistant workspace management.
package storagemanager

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	assistantWorkspacesStateFile         = "assistant-workspaces.json"
	assistantWorkspacesCommitJournalFile = "assistant-workspaces.commit.json"
	assistantWorkspacesLockFile          = "assistant-workspaces.lock"
	assistantWorkspacesInstancesDir      = "assistant-workspaces-instances"
	maxAssistantStateBytes               = 2 * 1024 * 1024
	maxAssistantCommitJournalBytes       = 6 * 1024 * 1024
	defaultAssistantsDirParent           = "LingerX"
	defaultAssistantsDirChild            = "Assistants"
	maxWorkspacePathLen                  = 4096
	maxFolderNameRunes                   = 48
	maxFolderNameUTF8Bytes               = 120
	defaultMaxFolderCollisionProbes      = 1024
	maxMigrationDepth                    = 16
	maxMigrationFiles                    = 50_000
	defaultMaxMigrationBytes             = int64(2 * 1024 * 1024 * 1024)
	migrationCopyChunkBytes              = 256 * 1024
)

var (
	// ErrInvalidAgentID indicates an assistant identifier failed opaque ID checks.
	ErrInvalidAgentID = errors.New("invalid assistant id")
	// ErrUnsafeWorkspacePath indicates a requested assistant workspace path violates safety rules.
	ErrUnsafeWorkspacePath = errors.New("unsafe assistant workspace path")
	// ErrAssistantActive indicates an assistant has an active running task and cannot migrate now.
	ErrAssistantActive = errors.New("assistant has an active running task")
	// ErrConfigConflict indicates configuration revision or frozen target path drifted concurrently.
	ErrConfigConflict = errors.New("assistant workspace configuration conflict")
	// ErrFolderAllocationExhausted indicates every bounded folder-name candidate is already claimed.
	ErrFolderAllocationExhausted = errors.New("could not allocate a non-colliding assistant folder name")
	// ErrMigrationLimitExceeded indicates a migration hit the configured total byte budget.
	ErrMigrationLimitExceeded = errors.New("migration byte limit exceeded")
	// ErrHardlinkUnsupported indicates the destination filesystem does not support atomic no-overwrite hardlink publish.
	ErrHardlinkUnsupported = errors.New("filesystem does not support atomic no-overwrite publish")
)

// AssistantMigrationStatus classifies the exact outcome of a legacy output migration.
type AssistantMigrationStatus string

// Migration outcome statuses returned by POST /v1/storage/assistant-workspaces/migrate.
const (
	MigrationStatusEmpty     AssistantMigrationStatus = "empty"
	MigrationStatusCompleted AssistantMigrationStatus = "completed"
	MigrationStatusPartial   AssistantMigrationStatus = "partial"
	MigrationStatusFailed    AssistantMigrationStatus = "failed"
)

// Structured migration error codes returned to clients for safe i18n mapping.
const (
	MigrationErrReadFailed         = "READ_ERROR"
	MigrationErrPermission         = "PERMISSION_DENIED"
	MigrationErrCopyFailed         = "COPY_FAILED"
	MigrationErrUnsafeLink         = "UNSAFE_LINK"
	MigrationErrLimitExceeded      = "MIGRATION_LIMIT_EXCEEDED"
	MigrationErrLinkUnsupported    = "ATOMIC_PUBLISH_UNSUPPORTED"
	MigrationErrMetadataSaveFailed = "METADATA_SAVE_FAILED"
	MigrationErrCancelled          = "CANCELLED"
	MigrationErrAssistantActive    = "ASSISTANT_ACTIVE"
)

// AgentContextSnapshot summarizes one retained Context View from ViewStore for
// legacy output discovery without coupling storagemanager directly to SQLite.
type AgentContextSnapshot struct {
	ExecutionContextKey  string
	AgentID              string
	WorkspacePath        string
	VisibleWorkspacePath string
}

// AssistantWorkspaceLegacyInfo describes legacy playground files found under
// <StateDirectory>/context-views/*/workspace/playground for one assistant.
type AssistantWorkspaceLegacyInfo struct {
	HasLegacyOutputs bool   `json:"has_legacy_outputs"`
	Bytes            int64  `json:"bytes"`
	FileCount        int    `json:"file_count"`
	Incomplete       bool   `json:"incomplete"`
	LegacyPath       string `json:"legacy_path,omitempty"`
	LastMigratedAtMs int64  `json:"last_migrated_at_ms,omitempty"`
	LastMigratedTo   string `json:"last_migrated_to,omitempty"`
}

// AssistantWorkspaceItem describes one assistant's visible workspace state.
type AssistantWorkspaceItem struct {
	AgentID          string                       `json:"agent_id"`
	DisplayName      string                       `json:"display_name,omitempty"`
	FolderName       string                       `json:"folder_name"`
	Registered       bool                         `json:"registered"`
	EffectivePath    string                       `json:"effective_path"`
	IsCustomOverride bool                         `json:"is_custom_override"`
	CustomPath       string                       `json:"custom_path,omitempty"`
	Exists           bool                         `json:"exists"`
	Bytes            int64                        `json:"bytes"`
	EntryCount       int                          `json:"entry_count"`
	Incomplete       bool                         `json:"incomplete"`
	LastActiveAtMs   int64                        `json:"last_active_at_ms,omitempty"`
	ActiveTask       bool                         `json:"active_task"`
	Legacy           AssistantWorkspaceLegacyInfo `json:"legacy"`
}

// AssistantWorkspacesSummary is returned by GET /v1/storage/assistant-workspaces.
type AssistantWorkspacesSummary struct {
	ScannedAtMs          int64                    `json:"scanned_at_ms"`
	InstanceID           string                   `json:"instance_id,omitempty"`
	ConfigRevision       int64                    `json:"config_revision"`
	DefaultRoot          string                   `json:"default_root"`
	EffectiveDefaultRoot string                   `json:"effective_default_root"`
	IsCustomDefaultRoot  bool                     `json:"is_custom_default_root"`
	Incomplete           bool                     `json:"incomplete"`
	Assistants           []AssistantWorkspaceItem `json:"assistants"`
}

// AssistantWorkspaceConfigUpdateRequest is accepted by PUT /v1/storage/assistant-workspaces/config.
// Resetting to defaults uses explicit boolean flags (reset_default_root /
// clear_custom_path) rather than ambiguous empty strings.
type AssistantWorkspaceConfigUpdateRequest struct {
	ExpectedRevision    *int64  `json:"expected_revision,omitempty"`
	SetDefaultRoot      *string `json:"set_default_root,omitempty"`
	ResetDefaultRoot    bool    `json:"reset_default_root,omitempty"`
	AgentID             string  `json:"agent_id,omitempty"`
	DisplayName         string  `json:"display_name,omitempty"`
	PreferredFolderName string  `json:"preferred_folder_name,omitempty"`
	SetCustomPath       *string `json:"set_custom_path,omitempty"`
	ClearCustomPath     bool    `json:"clear_custom_path,omitempty"`
	EnsureAgent         bool    `json:"ensure_agent,omitempty"`
}

// AssistantWorkspaceMigrateRequest is accepted by POST /v1/storage/assistant-workspaces/migrate.
// Arbitrary destination overrides are never accepted; optional
// expected_config_revision and expected_target_path only freeze what the user
// confirmed so concurrent drift fails closed with 409 CONFIG_CONFLICT.
type AssistantWorkspaceMigrateRequest struct {
	AgentID                string `json:"agent_id"`
	DisplayName            string `json:"display_name,omitempty"`
	ExpectedConfigRevision *int64 `json:"expected_config_revision,omitempty"`
	ExpectedTargetPath     string `json:"expected_target_path,omitempty"`
}

// AssistantWorkspaceMigrateResult is returned by POST /v1/storage/assistant-workspaces/migrate.
type AssistantWorkspaceMigrateResult struct {
	InstanceID      string                   `json:"instance_id,omitempty"`
	AgentID         string                   `json:"agent_id"`
	Status          AssistantMigrationStatus `json:"status"`
	DestinationPath string                   `json:"destination_path"`
	CopiedFiles     int                      `json:"copied_files"`
	CopiedBytes     int64                    `json:"copied_bytes"`
	SkippedItems    int                      `json:"skipped_items"`
	ErrorCodes      []string                 `json:"error_codes"`
	Errors          []string                 `json:"errors"`
}

// WorkspacePathValidationOptions controls cross-platform path validation.
type WorkspacePathValidationOptions struct {
	Platform             string
	HomeDir              string
	ProtectedPaths       []string
	Env                  map[string]string
	SkipFilesystemChecks bool
}

type persistedAssistantEntry struct {
	CustomPath       string `json:"custom_path,omitempty"`
	FolderName       string `json:"folder_name,omitempty"`
	DisplayName      string `json:"display_name,omitempty"`
	LastMigratedAtMs int64  `json:"last_migrated_at_ms,omitempty"`
	LastMigratedTo   string `json:"last_migrated_to,omitempty"`
}

type persistedAssistantWorkspaces struct {
	Version            int                                `json:"version"`
	Revision           int64                              `json:"revision"`
	SyncedConfigDigest string                             `json:"synced_config_digest,omitempty"`
	DefaultRoot        string                             `json:"default_root,omitempty"`
	Assistants         map[string]persistedAssistantEntry `json:"assistants,omitempty"`
}

type assistantWorkspaceCommitJournal struct {
	Version             int                                                  `json:"version"`
	PrevState           persistedAssistantWorkspaces                         `json:"prev_state"`
	NextState           persistedAssistantWorkspaces                         `json:"next_state"`
	PrevConfigDigest    string                                               `json:"prev_config_digest"`
	NextConfigDigest    string                                               `json:"next_config_digest"`
	PrevMirrorExisted   bool                                                 `json:"prev_mirror_existed"`
	PrevMirrorRoot      string                                               `json:"prev_mirror_root,omitempty"`
	PrevMirrorOverrides map[string]computerconfig.AssistantWorkspaceOverride `json:"prev_mirror_overrides,omitempty"`
	PrevMirrorDigest    string                                               `json:"prev_mirror_digest,omitempty"`
}

var posixBlockedSystemRoots = []string{
	"/etc",
	"/private/etc",
	"/System",
	"/Library",
	"/usr",
	"/bin",
	"/sbin",
	"/boot",
	"/dev",
	"/proc",
	"/sys",
	"/root",
	"/Applications",
	"/var/db",
	"/private/var/db",
	"/var/lib",
	"/private/var/lib",
	"/var/log",
	"/private/var/log",
	"/var/run",
	"/private/var/run",
	"/var/root",
	"/private/var/root",
}

var homeSensitiveSubpaths = []string{
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".docker",
	".azure",
	".config/gcloud",
	".config/gh",
	".linger",
	".lingerx",
	".orca",
	".simplexai",
	"Library/Keychains",
	"Library/Application Support/Linger",
	"Library/Application Support/LingerX",
	"Library/Application Support/SimplexAI",
	".config/Linger",
	".config/LingerX",
	".config/SimplexAI",
	".local/share/Linger",
	".local/share/LingerX",
	".local/share/SimplexAI",
	"AppData/Roaming/Linger",
	"AppData/Roaming/LingerX",
	"AppData/Roaming/SimplexAI",
	"AppData/Local/Linger",
	"AppData/Local/LingerX",
	"AppData/Local/SimplexAI",
}

var homeExactProtectedContainers = []string{
	"Library",
	"Library/Application Support",
	"AppData",
	"AppData/Roaming",
	"AppData/Local",
}

var windowsReservedDeviceNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {},
	"COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {},
	"LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

var migrationSkippedNames = map[string]struct{}{
	".teamhub":                     {},
	".agents":                      {},
	".claude":                      {},
	".linger":                      {},
	".git":                         {},
	".venv":                        {},
	"node_modules":                 {},
	"context-views.sqlite":         {},
	"context-views.sqlite-wal":     {},
	"context-views.sqlite-shm":     {},
	"context-views.sqlite-journal": {},
	"runtime-homes":                {},
	"worktrees":                    {},
}

// DefaultAssistantWorkspacesRoot returns the built-in visible root directory
// (~/LingerX/Assistants on macOS/Linux, %USERPROFILE%\LingerX\Assistants on Windows).
func DefaultAssistantWorkspacesRoot(homeDir string) string {
	trimmed := strings.TrimSpace(homeDir)
	if trimmed == "" {
		if h, err := os.UserHomeDir(); err == nil {
			trimmed = h
		}
	}
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), defaultAssistantsDirParent, defaultAssistantsDirChild)
}

// SanitizeAssistantFolderName produces a cross-platform safe directory name
// from an assistant display name, removing path separators, control chars,
// Windows forbidden characters, Windows reserved device names, trailing dots
// and spaces, and enforcing a bounded length.
func SanitizeAssistantFolderName(displayName string) string {
	var b strings.Builder
	prevSpace := false
	for _, r := range displayName {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) {
			continue
		}
		switch r {
		case '/', '\\', ':', '*', '?', '"', '<', '>', '|':
			if !prevSpace && b.Len() > 0 {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		if unicode.IsSpace(r) {
			if !prevSpace && b.Len() > 0 {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	cleaned := strings.Trim(b.String(), ". ")
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		cleaned = "Assistant"
	}
	cleaned = truncateFolderName(cleaned, maxFolderNameRunes, maxFolderNameUTF8Bytes)
	cleaned = strings.Trim(cleaned, ". ")
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		cleaned = "Assistant"
	}
	if isWindowsReservedName(cleaned) {
		const reservedSuffix = "_1"
		stem, rest, hasDot := strings.Cut(cleaned, ".")
		stem = strings.TrimRight(stem, " ")
		if stem == "" {
			stem = "Assistant"
		}
		if hasDot {
			maxRestRunes := maxFolderNameRunes - utf8.RuneCountInString(stem) - len(reservedSuffix) - 1
			maxRestBytes := maxFolderNameUTF8Bytes - len(stem) - len(reservedSuffix) - 1
			if maxRestRunes <= 0 || maxRestBytes <= 0 {
				trimmedStem := truncateFolderName(stem, maxFolderNameRunes-len(reservedSuffix), maxFolderNameUTF8Bytes-len(reservedSuffix))
				trimmedStem = strings.TrimRight(trimmedStem, ". ")
				if trimmedStem == "" {
					trimmedStem = "Assistant"
				}
				cleaned = trimmedStem + reservedSuffix
			} else {
				trimmedRest := truncateFolderName(rest, maxRestRunes, maxRestBytes)
				trimmedRest = strings.TrimRight(trimmedRest, ". ")
				if trimmedRest == "" {
					cleaned = stem + reservedSuffix
				} else {
					cleaned = stem + reservedSuffix + "." + trimmedRest
				}
			}
		} else {
			trimmedStem := truncateFolderName(stem, maxFolderNameRunes-len(reservedSuffix), maxFolderNameUTF8Bytes-len(reservedSuffix))
			trimmedStem = strings.TrimRight(trimmedStem, ". ")
			if trimmedStem == "" {
				trimmedStem = "Assistant"
			}
			cleaned = trimmedStem + reservedSuffix
		}
	}
	return cleaned
}

func isWindowsReservedName(name string) bool {
	stem := name
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	stem = strings.TrimRight(stem, " ")
	_, reserved := windowsReservedDeviceNames[strings.ToUpper(stem)]
	return reserved
}

func truncateFolderName(name string, maxRunes, maxBytes int) string {
	if maxRunes <= 0 || maxBytes <= 0 {
		return ""
	}
	var out strings.Builder
	runeCount := 0
	for _, r := range name {
		rLen := utf8.RuneLen(r)
		if rLen < 0 {
			continue
		}
		if runeCount+1 > maxRunes || out.Len()+rLen > maxBytes {
			break
		}
		out.WriteRune(r)
		runeCount++
	}
	return out.String()
}

func stableShortAgentHash(agentID string, hexLen int) string {
	sum := sha256.Sum256([]byte(agentID))
	full := hex.EncodeToString(sum[:])
	if hexLen <= 0 || hexLen > len(full) {
		hexLen = 6
	}
	return full[:hexLen]
}

// ValidateAssistantWorkspacePath enforces cross-platform path safety rules:
// rejects roots, home root and its ancestors, OS system dirs, Linger/LingerX
// internal state dirs, sensitive credential dirs, Windows device namespaces,
// and any symlink/junction/reparse-point ancestor escape.
func ValidateAssistantWorkspacePath(candidate string, opts WorkspacePathValidationOptions) error {
	platform := opts.Platform
	if platform == "" {
		platform = runtime.GOOS
	}
	if err := validateWorkspacePathPolicy(candidate, platform, opts.HomeDir, opts.ProtectedPaths, opts.Env); err != nil {
		return err
	}
	if opts.SkipFilesystemChecks {
		return nil
	}
	clean := filepath.Clean(candidate)
	if err := verifyNoSymlinkAncestors(clean, platform); err != nil {
		return err
	}
	resolved, err := resolveDeepestExistingPath(clean)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrUnsafeWorkspacePath, err)
	}
	canonicalProtected := make([]string, 0, len(opts.ProtectedPaths)*2)
	for _, p := range opts.ProtectedPaths {
		if strings.TrimSpace(p) == "" {
			continue
		}
		canonicalProtected = append(canonicalProtected, p)
		if resolvedP, pErr := resolveDeepestExistingPath(filepath.Clean(p)); pErr == nil && resolvedP != "" && resolvedP != filepath.Clean(p) {
			canonicalProtected = append(canonicalProtected, resolvedP)
		}
	}
	if err := validateWorkspacePathPolicy(resolved, platform, opts.HomeDir, canonicalProtected, opts.Env); err != nil {
		return err
	}
	// Also validate against canonicalized HomeDir when HomeDir itself is under a
	// platform symlink (e.g. /var -> /private/var on macOS).
	if opts.HomeDir != "" {
		if realHome, homeErr := filepath.EvalSymlinks(opts.HomeDir); homeErr == nil && realHome != "" && realHome != opts.HomeDir {
			if err := validateWorkspacePathPolicy(resolved, platform, realHome, canonicalProtected, opts.Env); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateWorkspacePathPolicy(
	rawPath string,
	platform string,
	homeDir string,
	protectedPaths []string,
	env map[string]string,
) error {
	if rawPath == "" || len(rawPath) > maxWorkspacePathLen || strings.TrimSpace(rawPath) == "" {
		return fmt.Errorf("%w: path is empty or too long", ErrUnsafeWorkspacePath)
	}
	for i := range len(rawPath) {
		c := rawPath[i]
		if c < 0x20 || c == 0x7f {
			return fmt.Errorf("%w: path contains control characters", ErrUnsafeWorkspacePath)
		}
	}
	isWin := platform == "windows"
	if isWin && isWindowsDeviceNamespace(rawPath) {
		return fmt.Errorf("%w: Windows device namespace path is forbidden", ErrUnsafeWorkspacePath)
	}
	if !isAbsForPlatform(rawPath, isWin) {
		return fmt.Errorf("%w: path must be absolute", ErrUnsafeWorkspacePath)
	}

	normalized := normalizePathForPlatform(rawPath, isWin)
	if isFilesystemRootForPlatform(normalized, isWin) {
		return fmt.Errorf("%w: filesystem root is forbidden", ErrUnsafeWorkspacePath)
	}
	if isWin && isDisallowedWindowsRoot(rawPath) {
		return fmt.Errorf("%w: Windows system or root directory is forbidden", ErrUnsafeWorkspacePath)
	}

	normHome := ""
	if homeDir != "" && isAbsForPlatform(homeDir, isWin) {
		normHome = normalizePathForPlatform(homeDir, isWin)
		if samePathForPlatform(normalized, normHome, platform) ||
			isPathWithinOrEqual(normalized, normHome, platform) {
			return fmt.Errorf("%w: home directory root or its ancestor is forbidden", ErrUnsafeWorkspacePath)
		}
	}

	var blocked []string
	if isWin {
		sysRoot := lookupEnvMapOrOS(env, "SystemRoot")
		if sysRoot == "" {
			sysRoot = lookupEnvMapOrOS(env, "WINDIR")
		}
		if sysRoot == "" {
			sysRoot = `C:\Windows`
		}
		sysDrive := lookupEnvMapOrOS(env, "SystemDrive")
		if sysDrive == "" {
			sysDrive = "C:"
		}
		blocked = append(blocked,
			sysRoot,
			sysDrive+`\Program Files`,
			sysDrive+`\Program Files (x86)`,
			sysDrive+`\ProgramData`,
			sysDrive+`\System Volume Information`,
		)
		for _, envKey := range []string{"APPDATA", "LOCALAPPDATA"} {
			val := lookupEnvMapOrOS(env, envKey)
			if val != "" && isAbsForPlatform(val, true) {
				if samePathForPlatform(normalized, normalizePathForPlatform(val, true), platform) {
					return fmt.Errorf("%w: application data root is forbidden", ErrUnsafeWorkspacePath)
				}
				blocked = append(blocked,
					joinPlatformPath(val, "Linger", true),
					joinPlatformPath(val, "LingerX", true),
					joinPlatformPath(val, "SimplexAI", true),
				)
			}
		}
	} else {
		blocked = append(blocked, posixBlockedSystemRoots...)
	}

	if normHome != "" {
		for _, container := range homeExactProtectedContainers {
			cand := normalizePathForPlatform(joinPlatformPath(normHome, container, isWin), isWin)
			if samePathForPlatform(normalized, cand, platform) {
				return fmt.Errorf("%w: protected user container is forbidden", ErrUnsafeWorkspacePath)
			}
		}
		for _, sub := range homeSensitiveSubpaths {
			blocked = append(blocked, joinPlatformPath(normHome, sub, isWin))
		}
	}

	if lingerHome := lookupEnvMapOrOS(env, "LINGER_HOME"); lingerHome != "" && isAbsForPlatform(lingerHome, isWin) {
		blocked = append(blocked, lingerHome)
	}
	for _, extra := range protectedPaths {
		if extra != "" && isAbsForPlatform(extra, isWin) {
			blocked = append(blocked, extra)
		}
	}

	for _, b := range blocked {
		if !isAbsForPlatform(b, isWin) {
			continue
		}
		normBlocked := normalizePathForPlatform(b, isWin)
		if isPathWithinOrEqual(normBlocked, normalized, platform) {
			return fmt.Errorf("%w: path lies inside a protected system, app, or credential directory", ErrUnsafeWorkspacePath)
		}
		if isPathWithinOrEqual(normalized, normBlocked, platform) {
			return fmt.Errorf("%w: path encloses a protected system, app, or credential directory", ErrUnsafeWorkspacePath)
		}
	}
	return nil
}

func lookupEnvMapOrOS(env map[string]string, key string) string {
	if env != nil {
		if v, ok := env[key]; ok {
			return strings.TrimSpace(v)
		}
		for k, v := range env {
			if strings.EqualFold(k, key) {
				return strings.TrimSpace(v)
			}
		}
		return ""
	}
	return strings.TrimSpace(os.Getenv(key))
}

func isWindowsDeviceNamespace(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, `\\.\`) || strings.HasPrefix(trimmed, `\??\`) || strings.HasPrefix(trimmed, `//./`) {
		return true
	}
	if strings.HasPrefix(trimmed, `\\?\`) || strings.HasPrefix(trimmed, `//?/`) {
		rest := trimmed[4:]
		if strings.HasPrefix(strings.ToUpper(rest), `UNC\`) || strings.HasPrefix(strings.ToUpper(rest), `UNC/`) {
			return false
		}
		if len(rest) >= 2 && isASCIILetter(rest[0]) && rest[1] == ':' {
			return false
		}
		return true
	}
	return false
}

func stripWindowsExtendedPrefix(raw string) string {
	if len(raw) >= 4 && (strings.HasPrefix(raw, `\\?\`) || strings.HasPrefix(raw, `//?/`)) {
		rest := raw[4:]
		if len(rest) >= 4 && (strings.EqualFold(rest[:4], `UNC\`) || strings.EqualFold(rest[:4], `UNC/`)) {
			return `\\` + rest[4:]
		}
		return rest
	}
	return raw
}

func isASCIILetter(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func isAbsForPlatform(raw string, isWin bool) bool {
	if isWin {
		stripped := stripWindowsExtendedPrefix(raw)
		if len(stripped) >= 3 && isASCIILetter(stripped[0]) && stripped[1] == ':' && (stripped[2] == '\\' || stripped[2] == '/') {
			return true
		}
		if strings.HasPrefix(stripped, `\\`) || strings.HasPrefix(stripped, `//`) {
			return true
		}
		return false
	}
	return strings.HasPrefix(raw, "/")
}

func normalizePathForPlatform(raw string, isWin bool) string {
	if isWin {
		stripped := stripWindowsExtendedPrefix(raw)
		slashed := strings.ReplaceAll(stripped, `\`, `/`)
		isUNC := strings.HasPrefix(slashed, "//")
		if isUNC {
			trimmed := strings.TrimLeft(slashed, "/")
			parts := cleanPosixSegments(strings.Split(trimmed, "/"))
			if len(parts) == 0 {
				return `\\`
			}
			return `\\` + strings.Join(parts, `\`)
		}
		if len(slashed) >= 2 && isASCIILetter(slashed[0]) && slashed[1] == ':' {
			drive := strings.ToUpper(slashed[:2])
			rest := slashed[2:]
			parts := cleanPosixSegments(strings.Split(rest, "/"))
			if len(parts) == 0 {
				return drive + `\`
			}
			return drive + `\` + strings.Join(parts, `\`)
		}
		return strings.ReplaceAll(filepath.Clean(raw), `/`, `\`)
	}
	parts := cleanPosixSegments(strings.Split(raw, "/"))
	if len(parts) == 0 {
		return "/"
	}
	return "/" + strings.Join(parts, "/")
}

func cleanPosixSegments(parts []string) []string {
	out := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
			continue
		}
		out = append(out, seg)
	}
	return out
}

func joinPlatformPath(base, sub string, isWin bool) string {
	if isWin {
		subWin := strings.ReplaceAll(sub, "/", `\`)
		return strings.TrimRight(base, `\`) + `\` + strings.TrimLeft(subWin, `\`)
	}
	return strings.TrimRight(base, "/") + "/" + strings.TrimLeft(sub, "/")
}

func isFilesystemRootForPlatform(normalized string, isWin bool) bool {
	if isWin {
		if normalized == `\` || normalized == `\\` {
			return true
		}
		if len(normalized) == 3 && isASCIILetter(normalized[0]) && normalized[1] == ':' && normalized[2] == '\\' {
			return true
		}
		if strings.HasPrefix(normalized, `\\`) {
			rest := strings.Trim(normalized[2:], `\`)
			parts := strings.Split(rest, `\`)
			// Bare \\server or \\server\share is a root.
			return len(parts) <= 2
		}
		return false
	}
	return normalized == "/"
}

func isDisallowedWindowsRoot(raw string) bool {
	if isWindowsDeviceNamespace(raw) {
		return true
	}
	norm := normalizePathForPlatform(raw, true)
	if isFilesystemRootForPlatform(norm, true) {
		return true
	}
	lower := strings.ToLower(strings.ReplaceAll(norm, `\`, `/`))
	if len(lower) >= 2 && isASCIILetter(lower[0]) && lower[1] == ':' {
		rest := lower[2:]
		if rest == "" || rest == "/" || rest == "/users" {
			return true
		}
		for _, bad := range []string{
			"/windows",
			"/program files",
			"/program files (x86)",
			"/programdata",
			"/system volume information",
		} {
			if rest == bad || strings.HasPrefix(rest, bad+"/") {
				return true
			}
		}
	}
	return false
}

func samePathForPlatform(left, right, platform string) bool {
	if platform == "windows" || platform == "darwin" {
		return strings.EqualFold(left, right)
	}
	return left == right
}

func isPathWithinOrEqual(root, target, platform string) bool {
	isWin := platform == "windows"
	sep := "/"
	if isWin {
		sep = `\`
	}
	cmpRoot := root
	cmpTarget := target
	if isWin || platform == "darwin" {
		cmpRoot = strings.ToLower(cmpRoot)
		cmpTarget = strings.ToLower(cmpTarget)
	}
	if cmpRoot == cmpTarget {
		return true
	}
	if strings.HasSuffix(cmpRoot, sep) {
		return strings.HasPrefix(cmpTarget, cmpRoot)
	}
	return strings.HasPrefix(cmpTarget, cmpRoot+sep)
}

func isMacOSSystemAlias(prefix string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	if prefix != "/var" && prefix != "/tmp" {
		return false
	}
	target, err := os.Readlink(prefix)
	if err != nil {
		return false
	}
	if prefix == "/var" {
		return target == "private/var" || target == "/private/var"
	}
	return target == "private/tmp" || target == "/private/tmp"
}

// verifyNoSymlinkAncestors walks every existing path component from the
// volume/root down to cleanPath and rejects any symlink, Windows junction,
// reparse point, or non-directory component.
func verifyNoSymlinkAncestors(cleanPath, platform string) error {
	vol := filepath.VolumeName(cleanPath)
	rest := strings.TrimPrefix(cleanPath, vol)
	rest = strings.TrimLeft(rest, string(filepath.Separator))
	var current string
	if vol != "" {
		current = vol + string(filepath.Separator)
	} else {
		current = string(filepath.Separator)
	}
	if rest == "" {
		return nil
	}
	parts := strings.Split(rest, string(filepath.Separator))
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if errors.Is(err, fs.ErrNotExist) {
			// Remaining tail segments do not exist yet.
			return nil
		}
		if err != nil {
			return fmt.Errorf("%w: %w", ErrUnsafeWorkspacePath, err)
		}
		if isSymlinkOrReparse(info) {
			if platform == "darwin" && isMacOSSystemAlias(current) {
				continue
			}
			return fmt.Errorf("%w: symlink or reparse point ancestor %q is forbidden", ErrUnsafeWorkspacePath, current)
		}
		if !info.IsDir() {
			return fmt.Errorf("%w: path component %q is not a directory", ErrUnsafeWorkspacePath, current)
		}
	}
	return nil
}

// resolveDeepestExistingPath resolves symlinks for the deepest existing
// ancestor of cleanPath and re-appends any non-existent trailing segments.
func resolveDeepestExistingPath(cleanPath string) (string, error) {
	current := cleanPath
	var tail []string
	for {
		_, err := os.Lstat(current)
		if err == nil {
			resolved, evalErr := filepath.EvalSymlinks(current)
			if evalErr != nil {
				return "", evalErr
			}
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved), nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(current)
		if parent == current {
			return cleanPath, nil
		}
		tail = append(tail, filepath.Base(current))
		current = parent
	}
}

// ensureRealDirectorySafe validates targetPath, pins the deepest existing
// ancestor with os.OpenRoot + Lstat + SameFile, and creates any missing
// segments strictly step-by-step without following symlinks or junctions.
func ensureRealDirectorySafe(targetPath string, opts WorkspacePathValidationOptions) (string, error) {
	clean := filepath.Clean(targetPath)
	if err := ValidateAssistantWorkspacePath(clean, opts); err != nil {
		return "", err
	}
	current := clean
	var missing []string
	for {
		info, err := os.Lstat(current)
		if err == nil {
			if isSymlinkOrReparse(info) || !info.IsDir() {
				return "", fmt.Errorf("%w: target ancestor is not a real directory", ErrUnsafeWorkspacePath)
			}
			break
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(current)
		if parent == current {
			return "", fmt.Errorf("%w: no existing ancestor directory", ErrUnsafeWorkspacePath)
		}
		missing = append(missing, filepath.Base(current))
		current = parent
	}

	root, err := openStateRoot(current)
	if err != nil {
		return "", fmt.Errorf("%w: %w", ErrUnsafeWorkspacePath, err)
	}
	defer func() {
		if root != nil {
			_ = root.Close()
		}
	}()

	for i := len(missing) - 1; i >= 0; i-- {
		seg := missing[i]
		if !isSinglePathSegment(seg) {
			return "", fmt.Errorf("%w: invalid directory segment %q", ErrUnsafeWorkspacePath, seg)
		}
		if mkErr := root.Mkdir(seg, 0o755); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
			return "", mkErr
		}
		nextRoot, exists, unsafeLink, openErr := openRealSubroot(root, seg)
		if unsafeLink {
			return "", fmt.Errorf("%w: symlink or reparse point encountered while creating directory", ErrUnsafeWorkspacePath)
		}
		if openErr != nil {
			return "", openErr
		}
		if !exists || nextRoot == nil {
			return "", fmt.Errorf("%w: created entry is not a directory", ErrUnsafeWorkspacePath)
		}
		_ = root.Close()
		root = nextRoot
	}
	return clean, nil
}

func (s *Service) workspaceValidationOptions() WorkspacePathValidationOptions {
	home := strings.TrimSpace(s.deps.HomeDirectory)
	if home == "" {
		if h, err := os.UserHomeDir(); err == nil {
			home = h
		}
	}
	protected := make([]string, 0, len(s.deps.ProtectedPaths)+1)
	if stateDir := strings.TrimSpace(s.deps.StateDirectory); stateDir != "" {
		protected = append(protected, filepath.Clean(stateDir))
	}
	for _, p := range s.deps.ProtectedPaths {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			protected = append(protected, filepath.Clean(trimmed))
		}
	}
	return WorkspacePathValidationOptions{
		Platform:       runtime.GOOS,
		HomeDir:        home,
		ProtectedPaths: protected,
	}
}

func (s *Service) builtInDefaultAssistantRoot() string {
	return DefaultAssistantWorkspacesRoot(s.deps.HomeDirectory)
}

func (s *Service) folderCollisionMaxProbes() int {
	if s != nil && s.maxFolderCollisionProbes > 0 {
		return s.maxFolderCollisionProbes
	}
	return defaultMaxFolderCollisionProbes
}

// assistantStateDir returns the directory storing assistant-workspaces.json,
// its commit journal, and its advisory lock. When AssistantWorkspacesInstanceID
// is configured, each active home instance gets an isolated subdirectory under
// <StateDirectory>/assistant-workspaces-instances/<instanceId> so switching
// active homes on a shared StateDirectory never leaks registered assistants or
// migration records across instances (F5).
func (s *Service) assistantStateDir(cleanStateDir string) (string, error) {
	inst := strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID)
	if inst == "" {
		return cleanStateDir, nil
	}
	if !computerconfig.IsValidOpaqueAssistantID(inst) {
		return "", fmt.Errorf("invalid assistant workspaces instance id: %q", inst)
	}
	return filepath.Join(cleanStateDir, assistantWorkspacesInstancesDir, inst), nil
}

// withAssistantStateLock serializes reads and writes of the authoritative
// assistant-workspaces.json across goroutines and processes.
func (s *Service) withAssistantStateLock(fn func() error) error {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return ErrStateDirectoryMissing
	}
	s.awMu.Lock()
	defer s.awMu.Unlock()
	stateDataDir, err := s.assistantStateDir(filepath.Clean(stateDir))
	if err != nil {
		return err
	}
	if err := privatefs.EnsureDir(stateDataDir); err != nil {
		return err
	}
	lockPath := filepath.Join(stateDataDir, assistantWorkspacesLockFile)
	var fileLock *os.File
	deadline := time.Now().Add(5 * time.Second)
	for {
		var acquired bool
		var err error
		fileLock, acquired, err = privatefs.AcquireLock(lockPath)
		if err != nil {
			return err
		}
		if acquired {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("assistant workspace configuration is currently locked")
		}
		time.Sleep(25 * time.Millisecond)
	}
	defer privatefs.ReleaseLock(fileLock)
	return fn()
}

// decodeStrictJSONObject rejects empty, whitespace-only, JSON null, non-object,
// and trailing-token payloads so corrupted 0-byte or null transaction/state/
// config files are never misclassified as absent or empty defaults.
func decodeStrictJSONObject(raw []byte, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("JSON file is empty")
	}
	if trimmed[0] != '{' {
		return errors.New("JSON payload must be an object")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing JSON data")
	}
	return nil
}

type diskAssistantConfigTuple struct {
	defaultRoot       string
	overrides         map[string]computerconfig.AssistantWorkspaceOverride
	instanceID        string
	revision          *int64
	mirrorPlaceholder bool
	exists            bool
}

func isEmptyPlaceholderMirror(meta diskAssistantConfigTuple) bool {
	return meta.mirrorPlaceholder && meta.defaultRoot == "" && len(meta.overrides) == 0
}

// readAssistantConfigTupleMetaFromDisk strictly distinguishes file absence
// (exists=false, err=nil) from I/O read errors, empty/null files, and JSON
// decode errors (err!=nil), so recovery NEVER discards a commit journal on a
// transient or corruption error.
func (s *Service) readAssistantConfigTupleMetaFromDisk(configPath string) (diskAssistantConfigTuple, error) {
	trimmed := strings.TrimSpace(configPath)
	if trimmed == "" {
		return diskAssistantConfigTuple{}, nil
	}
	if s != nil && s.injectConfigReadError != nil {
		if hookErr := s.injectConfigReadError(); hookErr != nil {
			return diskAssistantConfigTuple{}, fmt.Errorf("read assistant workspaces config: %w", hookErr)
		}
	}
	raw, readErr := privatefs.ReadFile(trimmed, computerconfig.MaxConfigBytes)
	if readErr != nil {
		if errors.Is(readErr, fs.ErrNotExist) {
			return diskAssistantConfigTuple{}, nil
		}
		return diskAssistantConfigTuple{}, fmt.Errorf("read assistant workspaces config: %w", readErr)
	}
	var decoded struct {
		DefaultAssistantWorkspaceRoot        string                                               `json:"default_assistant_workspace_root"`
		AssistantWorkspaceOverrides          map[string]computerconfig.AssistantWorkspaceOverride `json:"assistant_workspace_overrides"`
		AssistantWorkspacesInstanceID        string                                               `json:"assistant_workspaces_instance_id"`
		AssistantWorkspacesConfigRevision    *int64                                               `json:"assistant_workspaces_config_revision"`
		AssistantWorkspacesMirrorPlaceholder bool                                                 `json:"assistant_workspaces_mirror_placeholder"`
	}
	if unmarshalErr := decodeStrictJSONObject(raw, &decoded); unmarshalErr != nil {
		return diskAssistantConfigTuple{exists: true}, fmt.Errorf("decode assistant workspaces config: %w", unmarshalErr)
	}
	out := make(map[string]computerconfig.AssistantWorkspaceOverride, len(decoded.AssistantWorkspaceOverrides))
	for agentID, ov := range decoded.AssistantWorkspaceOverrides {
		if !computerconfig.IsValidOpaqueAssistantID(agentID) {
			continue
		}
		var clean computerconfig.AssistantWorkspaceOverride
		if trimmedCustom := strings.TrimSpace(ov.CustomPath); trimmedCustom != "" {
			clean.CustomPath = filepath.Clean(trimmedCustom)
		}
		if trimmedFolder := strings.TrimSpace(ov.FolderName); trimmedFolder != "" && isSinglePathSegment(trimmedFolder) {
			clean.FolderName = trimmedFolder
		}
		if clean.CustomPath != "" || clean.FolderName != "" {
			out[agentID] = clean
		}
	}
	cleanRoot := ""
	if r := strings.TrimSpace(decoded.DefaultAssistantWorkspaceRoot); r != "" {
		cleanRoot = filepath.Clean(r)
	}
	cleanInstanceID := strings.TrimSpace(decoded.AssistantWorkspacesInstanceID)
	var revCopy *int64
	if decoded.AssistantWorkspacesConfigRevision != nil && *decoded.AssistantWorkspacesConfigRevision >= 0 {
		v := *decoded.AssistantWorkspacesConfigRevision
		revCopy = &v
	}
	return diskAssistantConfigTuple{
		defaultRoot:       cleanRoot,
		overrides:         out,
		instanceID:        cleanInstanceID,
		revision:          revCopy,
		mirrorPlaceholder: decoded.AssistantWorkspacesMirrorPlaceholder,
		exists:            true,
	}, nil
}

func (s *Service) readAssistantConfigTupleFromDisk(configPath string) (defaultRoot string, overrides map[string]computerconfig.AssistantWorkspaceOverride, exists bool, err error) {
	meta, readErr := s.readAssistantConfigTupleMetaFromDisk(configPath)
	return meta.defaultRoot, meta.overrides, meta.exists, readErr
}

func hashAssistantConfigTuple(defaultRoot string, overrides map[string]computerconfig.AssistantWorkspaceOverride) string {
	type canonicalOverride struct {
		AgentID    string `json:"agent_id"`
		CustomPath string `json:"custom_path,omitempty"`
		FolderName string `json:"folder_name,omitempty"`
	}
	keys := make([]string, 0, len(overrides))
	for id := range overrides {
		keys = append(keys, id)
	}
	slices.Sort(keys)
	list := make([]canonicalOverride, 0, len(keys))
	for _, id := range keys {
		ov := overrides[id]
		list = append(list, canonicalOverride{
			AgentID:    id,
			CustomPath: strings.TrimSpace(ov.CustomPath),
			FolderName: strings.TrimSpace(ov.FolderName),
		})
	}
	payload, _ := json.Marshal(struct {
		DefaultRoot string              `json:"default_root"`
		Overrides   []canonicalOverride `json:"overrides"`
	}{
		DefaultRoot: strings.TrimSpace(defaultRoot),
		Overrides:   list,
	})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func overridesFromState(state persistedAssistantWorkspaces) map[string]computerconfig.AssistantWorkspaceOverride {
	overrides := make(map[string]computerconfig.AssistantWorkspaceOverride, len(state.Assistants))
	for agentID, entry := range state.Assistants {
		if entry.CustomPath == "" && entry.FolderName == "" {
			continue
		}
		overrides[agentID] = computerconfig.AssistantWorkspaceOverride{
			CustomPath: entry.CustomPath,
			FolderName: entry.FolderName,
		}
	}
	return overrides
}

// writeAtomicPrivateJSONFile writes payload to a private temp file in dir,
// fsyncs it, and atomically renames it to targetPath.
func writeAtomicPrivateJSONFile(dir, prefix, targetPath string, payload []byte, injectRenameErr func() error) error {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpPath := filepath.Join(dir, "."+prefix+"."+hex.EncodeToString(nonce[:])+".tmp")
	tmpFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, writeErr := tmpFile.Write(payload); writeErr != nil {
		_ = tmpFile.Close()
		return writeErr
	}
	if syncErr := tmpFile.Sync(); syncErr != nil {
		_ = tmpFile.Close()
		return syncErr
	}
	if closeErr := tmpFile.Close(); closeErr != nil {
		return closeErr
	}
	if injectRenameErr != nil {
		if hookErr := injectRenameErr(); hookErr != nil {
			return hookErr
		}
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return err
	}
	committed = true
	return nil
}

func (s *Service) writeStateFileOnlyLocked(cleanStateDir string, state persistedAssistantWorkspaces) error {
	state.Version = 1
	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	stateFile := filepath.Join(cleanStateDir, assistantWorkspacesStateFile)
	return writeAtomicPrivateJSONFile(cleanStateDir, assistantWorkspacesStateFile, stateFile, encoded, nil)
}

func (s *Service) rollbackConfigMirrorTupleLocked(
	configPath string,
	defaultRoot string,
	overrides map[string]computerconfig.AssistantWorkspaceOverride,
) error {
	if s.injectConfigRollbackError != nil {
		if hookErr := s.injectConfigRollbackError(); hookErr != nil {
			return hookErr
		}
	}
	return computerconfig.UpdateAssistantWorkspaces(configPath, defaultRoot, overrides)
}

// recoverPendingCommitLocked resolves any interrupted two-file commit journal
// BEFORE state load and offline-edit detection run, ensuring a mid-commit crash,
// transient I/O read error, or failed rollback can NEVER misclassify a half-
// committed ConfigPath mirror as a user offline edit or clobber offline edits.
func (s *Service) recoverPendingCommitLocked(cleanStateDir string) error {
	journalPath := filepath.Join(cleanStateDir, assistantWorkspacesCommitJournalFile)
	raw, err := privatefs.ReadFile(journalPath, maxAssistantCommitJournalBytes)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read assistant workspaces commit journal: %w", err)
	}
	var journal assistantWorkspaceCommitJournal
	if err := decodeStrictJSONObject(raw, &journal); err != nil {
		return fmt.Errorf("decode assistant workspaces commit journal: %w", err)
	}
	if journal.Version != 1 || journal.NextState.Version != 1 || journal.NextState.Revision <= 0 || strings.TrimSpace(journal.NextConfigDigest) == "" {
		return errors.New("decode assistant workspaces commit journal: missing required transaction fields")
	}

	stateFile := filepath.Join(cleanStateDir, assistantWorkspacesStateFile)
	stateExists := false
	var currentState persistedAssistantWorkspaces
	if stateRaw, stateErr := privatefs.ReadFile(stateFile, maxAssistantStateBytes); stateErr == nil {
		if unmarshalErr := decodeStrictJSONObject(stateRaw, &currentState); unmarshalErr != nil {
			return fmt.Errorf("decode assistant workspaces state during recovery: %w", unmarshalErr)
		}
		if currentState.Version != 1 || currentState.Revision < 0 {
			return errors.New("decode assistant workspaces state during recovery: invalid version or revision")
		}
		stateExists = true
	} else if !errors.Is(stateErr, fs.ErrNotExist) {
		return stateErr
	}

	configPath := strings.TrimSpace(s.deps.ConfigPath)
	cfgMeta, cfgErr := s.readAssistantConfigTupleMetaFromDisk(configPath)
	if cfgErr != nil {
		// Transient I/O or decode failure: MUST retain journal and abort recovery!
		return fmt.Errorf("read config mirror during commit journal recovery: %w", cfgErr)
	}
	cfgRoot, cfgOverrides, cfgInstanceID, cfgExists := cfgMeta.defaultRoot, cfgMeta.overrides, cfgMeta.instanceID, cfgMeta.exists
	if isEmptyPlaceholderMirror(cfgMeta) {
		// An empty cold-start placeholder carries no usable mirror snapshot.
		cfgExists = false
		cfgRoot = ""
		cfgOverrides = nil
	}
	svcInstanceID := strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID)
	mirrorOwnedByInstance := configPath != "" && mirrorBelongsToInstance(svcInstanceID, cfgInstanceID)
	cfgDigest := hashAssistantConfigTuple(cfgRoot, cfgOverrides)

	rollbackRoot := journal.PrevState.DefaultRoot
	rollbackOverrides := overridesFromState(journal.PrevState)
	rollbackDigest := journal.PrevConfigDigest
	if journal.PrevMirrorDigest != "" || journal.PrevMirrorExisted {
		rollbackRoot = journal.PrevMirrorRoot
		rollbackOverrides = journal.PrevMirrorOverrides
		rollbackDigest = journal.PrevMirrorDigest
	}

	if stateExists && currentState.Revision >= journal.NextState.Revision {
		// Authoritative stateFile already committed NextState; finish mirror
		// ONLY when disk still belongs to this instance and matches rollbackDigest
		// (the real pre-write mirror snapshot when recorded, or PrevConfigDigest
		// for legacy journals), never overwriting a newer offline user edit/revert.
		if mirrorOwnedByInstance && (!cfgExists || cfgDigest == rollbackDigest) && cfgDigest != journal.NextConfigDigest {
			if err := computerconfig.UpdateAssistantWorkspaces(configPath, journal.NextState.DefaultRoot, overridesFromState(journal.NextState)); err != nil {
				return fmt.Errorf("complete pending assistant workspaces mirror commit: %w", err)
			}
		}
	} else {
		// stateFile never reached NextState; if ConfigPath still holds the
		// uncommitted NextConfigDigest mirror for this instance, roll it back to
		// the actual pre-write mirror snapshot so neither half-commits nor user
		// offline edits are ever lost or misclassified.
		if mirrorOwnedByInstance && cfgExists && cfgDigest == journal.NextConfigDigest && cfgDigest != rollbackDigest {
			if rollbackErr := s.rollbackConfigMirrorTupleLocked(configPath, rollbackRoot, rollbackOverrides); rollbackErr != nil {
				return fmt.Errorf("rollback half-committed assistant workspaces mirror: %w", rollbackErr)
			}
		}
	}

	if err := os.Remove(journalPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func mirrorBelongsToInstance(svcInstanceID, cfgInstanceID string) bool {
	if svcInstanceID == "" {
		return cfgInstanceID == ""
	}
	return cfgInstanceID == svcInstanceID
}

// loadAssistantStateFromDiskLocked always recovers any pending commit journal,
// reloads authoritative state from disk (never trusting stale in-memory caches),
// persists the initial empty-config baseline on first boot, reconciles any
// offline edits made to ConfigPath (immediately persisting the incremented
// Revision and SyncedConfigDigest), and resolves colliding folder names.
func (s *Service) loadAssistantStateFromDiskLocked() (persistedAssistantWorkspaces, error) {
	state := persistedAssistantWorkspaces{
		Version:    1,
		Assistants: make(map[string]persistedAssistantEntry),
	}
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return state, ErrStateDirectoryMissing
	}
	stateDataDir, dirErr := s.assistantStateDir(filepath.Clean(stateDir))
	if dirErr != nil {
		return state, dirErr
	}
	if err := privatefs.EnsureDir(stateDataDir); err != nil {
		return state, err
	}
	if err := s.recoverPendingCommitLocked(stateDataDir); err != nil {
		return state, err
	}
	stateFile := filepath.Join(stateDataDir, assistantWorkspacesStateFile)
	stateFileExists := false
	raw, readErr := privatefs.ReadFile(stateFile, maxAssistantStateBytes)
	if readErr == nil {
		var decoded persistedAssistantWorkspaces
		if unmarshalErr := decodeStrictJSONObject(raw, &decoded); unmarshalErr != nil {
			return state, fmt.Errorf("decode assistant workspaces state: %w", unmarshalErr)
		}
		if decoded.Version != 1 || decoded.Revision < 0 {
			return state, errors.New("decode assistant workspaces state: invalid version or revision")
		}
		stateFileExists = true
		state.Version = 1
		state.Revision = decoded.Revision
		state.SyncedConfigDigest = strings.TrimSpace(decoded.SyncedConfigDigest)
		state.DefaultRoot = strings.TrimSpace(decoded.DefaultRoot)
		for agentID, entry := range decoded.Assistants {
			if !computerconfig.IsValidOpaqueAssistantID(agentID) {
				continue
			}
			state.Assistants[agentID] = entry
		}
	} else if !errors.Is(readErr, fs.ErrNotExist) {
		return state, readErr
	}

	// Read authoritative startup/offline config tuple from ConfigPath on disk
	// when configured, falling back to startup Initial* dependencies otherwise.
	cfgMeta, cfgErr := s.readAssistantConfigTupleMetaFromDisk(s.deps.ConfigPath)
	if cfgErr != nil {
		return state, cfgErr
	}
	cfgRoot, cfgOverrides, cfgInstanceID, cfgRevision, cfgExists := cfgMeta.defaultRoot, cfgMeta.overrides, cfgMeta.instanceID, cfgMeta.revision, cfgMeta.exists
	svcInstanceID := strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID)
	if !mirrorBelongsToInstance(svcInstanceID, cfgInstanceID) || isEmptyPlaceholderMirror(cfgMeta) {
		// ConfigPath belongs to a different/unowned instance OR is an explicit
		// empty cold-start placeholder emitted when Desktop has no confirmed
		// baseline or matching same-instance mirror: preserve existing isolated
		// Daemon state without importing an empty tuple (F5, P1-02, Round 7 P1).
		cfgExists = false
		cfgRoot = ""
		cfgOverrides = nil
		cfgRevision = nil
	}
	if !cfgExists && !stateFileExists {
		if r := strings.TrimSpace(s.deps.InitialDefaultAssistantWorkspaceRoot); r != "" {
			cfgRoot = filepath.Clean(r)
		}
		if len(s.deps.InitialAssistantWorkspaceOverrides) > 0 {
			cfgOverrides = make(map[string]computerconfig.AssistantWorkspaceOverride, len(s.deps.InitialAssistantWorkspaceOverrides))
			for agentID, ov := range s.deps.InitialAssistantWorkspaceOverrides {
				if !computerconfig.IsValidOpaqueAssistantID(agentID) {
					continue
				}
				cfgOverrides[agentID] = ov
			}
		}
	}
	cfgDigest := hashAssistantConfigTuple(cfgRoot, cfgOverrides)
	builtIn := s.builtInDefaultAssistantRoot()
	maxProbes := s.folderCollisionMaxProbes()

	if !stateFileExists {
		// First boot: seed from disk ConfigPath / Initial* config and ALWAYS
		// persist the baseline (including empty config at Revision 0) so the
		// very first subsequent offline edit reliably bumps Revision 0 -> 1.
		state.DefaultRoot = cfgRoot
		for agentID, ov := range cfgOverrides {
			if !computerconfig.IsValidOpaqueAssistantID(agentID) {
				continue
			}
			entry := state.Assistants[agentID]
			if strings.TrimSpace(ov.CustomPath) != "" {
				entry.CustomPath = filepath.Clean(strings.TrimSpace(ov.CustomPath))
			}
			if strings.TrimSpace(ov.FolderName) != "" && isSinglePathSegment(ov.FolderName) {
				entry.FolderName = strings.TrimSpace(ov.FolderName)
			}
			state.Assistants[agentID] = entry
		}
		if _, err := reconcileFolderNameCollisionsLocked(&state, builtIn, maxProbes); err != nil {
			return state, err
		}
		state.SyncedConfigDigest = cfgDigest
		if err := s.writeStateFileOnlyLocked(stateDataDir, state); err != nil {
			return state, err
		}
		return state, nil
	}

	if cfgExists {
		// Never import a stale Desktop cold-start mirror whose confirmed
		// baseline revision is strictly older than our persisted state (F3).
		staleMirror := cfgRevision != nil && *cfgRevision < state.Revision
		baselineDigest := state.SyncedConfigDigest
		legacyEmptyDigest := baselineDigest == ""
		if legacyEmptyDigest {
			baselineDigest = hashAssistantConfigTuple(state.DefaultRoot, overridesFromState(state))
		}
		if !staleMirror && cfgDigest != baselineDigest {
			// ConfigPath changed offline outside storagemanager (e.g. manual offline edit).
			prevBeforeOffline := clonePersistedAssistantWorkspaces(state)
			state.DefaultRoot = cfgRoot
			for agentID, entry := range state.Assistants {
				if _, stillPresent := cfgOverrides[agentID]; !stillPresent {
					entry.CustomPath = ""
					state.Assistants[agentID] = entry
				}
			}
			for agentID, ov := range cfgOverrides {
				if !computerconfig.IsValidOpaqueAssistantID(agentID) {
					continue
				}
				entry := state.Assistants[agentID]
				if strings.TrimSpace(ov.CustomPath) != "" {
					entry.CustomPath = filepath.Clean(strings.TrimSpace(ov.CustomPath))
				} else {
					entry.CustomPath = ""
				}
				if entry.FolderName == "" && strings.TrimSpace(ov.FolderName) != "" && isSinglePathSegment(ov.FolderName) {
					entry.FolderName = strings.TrimSpace(ov.FolderName)
				}
				state.Assistants[agentID] = entry
			}
			reconciled, recErr := reconcileFolderNameCollisionsLocked(&state, builtIn, maxProbes)
			if recErr != nil {
				return prevBeforeOffline, recErr
			}
			if reconciled || cfgRevision != nil || cfgMeta.mirrorPlaceholder {
				// Either collision resolution altered folder names relative to
				// ConfigPath OR the accepted offline edit still carried a
				// Desktop baseline revision / placeholder tag that must be
				// cleared via atomic mirror sync so subsequent manual offline
				// edits are never ignored (P1-02, P2-02, Round 7 P1). The
				// journal snapshots the real pre-write disk mirror so rollback
				// never clobbers the edit.
				saved, saveErr := s.saveAssistantStateAtomicLocked(prevBeforeOffline, state)
				if saveErr != nil {
					return prevBeforeOffline, saveErr
				}
				return saved, nil
			}
			state.Revision = prevBeforeOffline.Revision + 1
			state.SyncedConfigDigest = cfgDigest
			if err := s.writeStateFileOnlyLocked(stateDataDir, state); err != nil {
				return prevBeforeOffline, err
			}
			return state, nil
		}
		if !staleMirror && legacyEmptyDigest {
			state.SyncedConfigDigest = cfgDigest
			if err := s.writeStateFileOnlyLocked(stateDataDir, state); err != nil {
				return state, err
			}
		}
	}

	if _, err := reconcileFolderNameCollisionsLocked(&state, builtIn, maxProbes); err != nil {
		return state, err
	}
	return state, nil
}

// saveAssistantStateAtomicLocked increments state.Revision and commits
// assistant-workspaces.json + optional ConfigPath mirror via a recoverable
// commit journal that snapshots the actual pre-write disk mirror.
func (s *Service) saveAssistantStateAtomicLocked(prev persistedAssistantWorkspaces, next persistedAssistantWorkspaces) (persistedAssistantWorkspaces, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return prev, ErrStateDirectoryMissing
	}
	stateDataDir, dirErr := s.assistantStateDir(filepath.Clean(stateDir))
	if dirErr != nil {
		return prev, dirErr
	}
	if err := privatefs.EnsureDir(stateDataDir); err != nil {
		return prev, err
	}
	if _, err := reconcileFolderNameCollisionsLocked(&next, s.builtInDefaultAssistantRoot(), s.folderCollisionMaxProbes()); err != nil {
		return prev, err
	}
	next.Version = 1
	next.Revision = prev.Revision + 1
	prevOverrides := overridesFromState(prev)
	nextOverrides := overridesFromState(next)
	prevDigest := hashAssistantConfigTuple(prev.DefaultRoot, prevOverrides)
	nextDigest := hashAssistantConfigTuple(next.DefaultRoot, nextOverrides)
	next.SyncedConfigDigest = nextDigest

	encoded, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return prev, err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxAssistantStateBytes {
		return prev, errors.New("assistant workspaces state exceeds max size")
	}

	configPath := strings.TrimSpace(s.deps.ConfigPath)
	svcInstanceID := strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID)
	syncConfigMirror := configPath != ""
	var preWriteMirrorRoot string
	var preWriteMirrorOverrides map[string]computerconfig.AssistantWorkspaceOverride
	var preWriteMirrorExisted bool
	var preWriteMirrorDigest string
	if syncConfigMirror {
		diskMeta, diskErr := s.readAssistantConfigTupleMetaFromDisk(configPath)
		if diskErr != nil {
			return prev, diskErr
		}
		if !mirrorBelongsToInstance(svcInstanceID, diskMeta.instanceID) {
			syncConfigMirror = false
		} else if isEmptyPlaceholderMirror(diskMeta) {
			// Placeholder carries no mirror values; if state rename fails after
			// writing the new mirror, rolling back to prev's real config tuple
			// preserves existing isolated state instead of writing an unmarked
			// empty config that could wipe state on next load.
			preWriteMirrorRoot = prev.DefaultRoot
			preWriteMirrorOverrides = prevOverrides
			preWriteMirrorExisted = false
			preWriteMirrorDigest = prevDigest
		} else {
			preWriteMirrorRoot = diskMeta.defaultRoot
			preWriteMirrorOverrides = diskMeta.overrides
			preWriteMirrorExisted = diskMeta.exists
			preWriteMirrorDigest = hashAssistantConfigTuple(diskMeta.defaultRoot, diskMeta.overrides)
		}
	}

	stateFile := filepath.Join(stateDataDir, assistantWorkspacesStateFile)
	journalPath := filepath.Join(stateDataDir, assistantWorkspacesCommitJournalFile)

	// Stage authoritative state file to a private temp file with fsync BEFORE
	// recording the commit journal or touching ConfigPath.
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return prev, err
	}
	tmpPath := filepath.Join(stateDataDir, "."+assistantWorkspacesStateFile+"."+hex.EncodeToString(nonce[:])+".tmp")
	tmpFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return prev, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, writeErr := tmpFile.Write(encoded); writeErr != nil {
		_ = tmpFile.Close()
		return prev, writeErr
	}
	if syncErr := tmpFile.Sync(); syncErr != nil {
		_ = tmpFile.Close()
		return prev, syncErr
	}
	if closeErr := tmpFile.Close(); closeErr != nil {
		return prev, closeErr
	}

	journalWritten := false
	if syncConfigMirror {
		journal := assistantWorkspaceCommitJournal{
			Version:             1,
			PrevState:           clonePersistedAssistantWorkspaces(prev),
			NextState:           clonePersistedAssistantWorkspaces(next),
			PrevConfigDigest:    prevDigest,
			NextConfigDigest:    nextDigest,
			PrevMirrorExisted:   preWriteMirrorExisted,
			PrevMirrorRoot:      preWriteMirrorRoot,
			PrevMirrorOverrides: preWriteMirrorOverrides,
			PrevMirrorDigest:    preWriteMirrorDigest,
		}
		journalBytes, jErr := json.MarshalIndent(journal, "", "  ")
		if jErr != nil {
			return prev, jErr
		}
		journalBytes = append(journalBytes, '\n')
		if len(journalBytes) > maxAssistantCommitJournalBytes {
			return prev, errors.New("assistant workspaces commit journal exceeds max size")
		}
		if jErr := writeAtomicPrivateJSONFile(stateDataDir, assistantWorkspacesCommitJournalFile, journalPath, journalBytes, nil); jErr != nil {
			return prev, jErr
		}
		journalWritten = true
	}

	configUpdated := false
	if syncConfigMirror {
		if s.injectConfigSyncError != nil {
			if hookErr := s.injectConfigSyncError(); hookErr != nil {
				if journalWritten {
					_ = os.Remove(journalPath)
				}
				return prev, hookErr
			}
		}
		if err := computerconfig.UpdateAssistantWorkspaces(configPath, next.DefaultRoot, nextOverrides); err != nil {
			if journalWritten {
				// Only delete journal when we can positively verify ConfigPath
				// was NOT updated to nextDigest; on read error keep journal!
				cfgRootNow, cfgOvNow, cfgExistsNow, cfgReadErr := s.readAssistantConfigTupleFromDisk(configPath)
				if cfgReadErr == nil && (!cfgExistsNow || hashAssistantConfigTuple(cfgRootNow, cfgOvNow) != nextDigest) {
					_ = os.Remove(journalPath)
				}
			}
			return prev, err
		}
		configUpdated = true
	}

	if s.injectCrashAfterConfigMirror {
		// Test hook: simulate abrupt crash after ConfigPath mirror wrote but
		// before stateFile rename; commit journal intentionally remains on disk.
		return prev, errors.New("simulated crash after config mirror write")
	}

	var renameErr error
	if s.injectStateRenameError != nil {
		renameErr = s.injectStateRenameError()
	}
	if renameErr == nil {
		renameErr = os.Rename(tmpPath, stateFile)
	}
	if renameErr != nil {
		if configUpdated {
			// Verify ConfigPath still holds nextDigest before rolling back to
			// the actual pre-write disk mirror snapshot.
			cfgRootNow, cfgOvNow, cfgExistsNow, cfgReadErr := s.readAssistantConfigTupleFromDisk(configPath)
			if cfgReadErr != nil {
				return prev, errors.Join(renameErr, fmt.Errorf("verify config mirror before rollback: %w", cfgReadErr))
			}
			if cfgExistsNow && hashAssistantConfigTuple(cfgRootNow, cfgOvNow) == nextDigest && nextDigest != preWriteMirrorDigest {
				if rollbackErr := s.rollbackConfigMirrorTupleLocked(configPath, preWriteMirrorRoot, preWriteMirrorOverrides); rollbackErr != nil {
					// Keep commit journal on disk so next load retries rollback cleanly.
					return prev, errors.Join(renameErr, fmt.Errorf("rollback config mirror: %w", rollbackErr))
				}
			}
		}
		if journalWritten {
			_ = os.Remove(journalPath)
		}
		return prev, renameErr
	}
	committed = true
	if journalWritten {
		_ = os.Remove(journalPath)
	}
	return next, nil
}

func clonePersistedAssistantWorkspaces(src persistedAssistantWorkspaces) persistedAssistantWorkspaces {
	out := persistedAssistantWorkspaces{
		Version:            src.Version,
		Revision:           src.Revision,
		SyncedConfigDigest: src.SyncedConfigDigest,
		DefaultRoot:        src.DefaultRoot,
		Assistants:         make(map[string]persistedAssistantEntry, len(src.Assistants)),
	}
	for k, v := range src.Assistants {
		out.Assistants[k] = v
	}
	return out
}

func effectiveDefaultRootFromState(state persistedAssistantWorkspaces, builtIn string) (effective string, isCustom bool) {
	if trimmed := strings.TrimSpace(state.DefaultRoot); trimmed != "" {
		cleaned := filepath.Clean(trimmed)
		if builtIn == "" || !samePathForPlatform(cleaned, filepath.Clean(builtIn), runtime.GOOS) {
			return cleaned, true
		}
	}
	return filepath.Clean(builtIn), false
}

func pickUnclaimedFolderName(base, agentID string, isClaimed func(string) bool, maxProbes int) (string, error) {
	if maxProbes <= 0 {
		maxProbes = defaultMaxFolderCollisionProbes
	}
	for hashLen := 6; hashLen <= 16; hashLen += 2 {
		suffix := "-" + stableShortAgentHash(agentID, hashLen)
		trimmedBase := truncateFolderName(base, maxFolderNameRunes-len(suffix), maxFolderNameUTF8Bytes-len(suffix))
		trimmedBase = strings.Trim(trimmedBase, ". ")
		if trimmedBase == "" {
			trimmedBase = "Assistant"
		}
		cand := trimmedBase + suffix
		if isSinglePathSegment(cand) && SanitizeAssistantFolderName(cand) == cand && !isClaimed(cand) {
			return cand, nil
		}
	}
	for seq := 2; seq <= maxProbes; seq++ {
		suffix := "-" + strconv.Itoa(seq)
		trimmedBase := truncateFolderName(base, maxFolderNameRunes-len(suffix), maxFolderNameUTF8Bytes-len(suffix))
		trimmedBase = strings.Trim(trimmedBase, ". ")
		if trimmedBase == "" {
			trimmedBase = "Assistant"
		}
		cand := trimmedBase + suffix
		if isSinglePathSegment(cand) && SanitizeAssistantFolderName(cand) == cand && !isClaimed(cand) {
			return cand, nil
		}
	}
	return "", ErrFolderAllocationExhausted
}

// reconcileFolderNameCollisionsLocked guarantees no two distinct agentIDs ever
// hold the same case-folded FolderName or collide with another assistant's
// CustomPath under the effective root (e.g. after importing offline edits).
// Assignment is deterministic by sorted agentID and never returns a claimed name (F12).
func reconcileFolderNameCollisionsLocked(state *persistedAssistantWorkspaces, builtInDefaultRoot string, maxProbes int) (bool, error) {
	if state == nil || len(state.Assistants) == 0 {
		return false, nil
	}
	effectiveRoot := ""
	if builtInDefaultRoot != "" || strings.TrimSpace(state.DefaultRoot) != "" {
		effectiveRoot, _ = effectiveDefaultRootFromState(*state, builtInDefaultRoot)
	}
	ids := make([]string, 0, len(state.Assistants))
	for id := range state.Assistants {
		ids = append(ids, id)
	}
	slices.Sort(ids)

	claimed := make(map[string]string, len(ids))
	collidesWithOtherCustomPath := func(agentID, cand string) bool {
		if effectiveRoot == "" {
			return false
		}
		candPath := filepath.Clean(filepath.Join(effectiveRoot, cand))
		for otherID, other := range state.Assistants {
			if otherID == agentID || strings.TrimSpace(other.CustomPath) == "" {
				continue
			}
			if samePathForPlatform(filepath.Clean(strings.TrimSpace(other.CustomPath)), candPath, runtime.GOOS) {
				return true
			}
		}
		return false
	}

	// Two-phase reconciliation (P1-09):
	// Phase 1 claims EVERY valid non-colliding persisted folder name across all
	// sorted agents so renaming an earlier-sorted colliding agent can NEVER
	// steal a later-sorted agent's existing valid folder (e.g. "Analyst-2").
	var needsRename []string
	for _, agentID := range ids {
		entry := state.Assistants[agentID]
		if entry.FolderName == "" || !isSinglePathSegment(entry.FolderName) {
			continue
		}
		key := strings.ToLower(entry.FolderName)
		owner, dup := claimed[key]
		if (!dup || owner == agentID) && !collidesWithOtherCustomPath(agentID, entry.FolderName) {
			claimed[key] = agentID
			continue
		}
		needsRename = append(needsRename, agentID)
	}

	// Phase 2 allocates non-colliding replacement names ONLY for colliding
	// agents against the complete claimed map + all custom paths.
	changed := false
	for _, agentID := range needsRename {
		entry := state.Assistants[agentID]
		base := SanitizeAssistantFolderName(entry.FolderName)
		isTaken := func(cand string) bool {
			if _, taken := claimed[strings.ToLower(cand)]; taken {
				return true
			}
			return collidesWithOtherCustomPath(agentID, cand)
		}
		chosen, err := pickUnclaimedFolderName(base, agentID, isTaken, maxProbes)
		if err != nil {
			return false, err
		}
		entry.FolderName = chosen
		state.Assistants[agentID] = entry
		claimed[strings.ToLower(chosen)] = agentID
		changed = true
	}
	return changed, nil
}

// allocateFolderNameWithReservationsLocked returns an existing non-colliding
// persisted folder name for agentID or computes a deterministic collision-free
// folder name and records it into state. When preferredFolderName is empty and
// extraReserved holds previewed folders of other unregistered known assistants,
// those previewed names are respected so online ensure_agent never steals an
// earlier-sorted unregistered assistant's preview slot (F11). Exhausted
// candidates return ErrFolderAllocationExhausted instead of a claimed name (F12).
func allocateFolderNameWithReservationsLocked(
	state *persistedAssistantWorkspaces,
	builtInDefaultRoot string,
	agentID, displayName, preferredFolderName string,
	extraReserved map[string]string,
	maxProbes int,
) (folderName string, changed bool, err error) {
	if state.Assistants == nil {
		state.Assistants = make(map[string]persistedAssistantEntry)
	}
	reconciled, recErr := reconcileFolderNameCollisionsLocked(state, builtInDefaultRoot, maxProbes)
	if recErr != nil {
		return "", false, recErr
	}
	if reconciled {
		changed = true
	}
	effectiveRoot := ""
	if builtInDefaultRoot != "" || strings.TrimSpace(state.DefaultRoot) != "" {
		effectiveRoot, _ = effectiveDefaultRootFromState(*state, builtInDefaultRoot)
	}
	entry := state.Assistants[agentID]
	if strings.TrimSpace(displayName) != "" && entry.DisplayName != strings.TrimSpace(displayName) {
		entry.DisplayName = strings.TrimSpace(displayName)
		changed = true
	}
	claimedByPersisted := func(cand string) bool {
		candPath := ""
		if effectiveRoot != "" {
			candPath = filepath.Clean(filepath.Join(effectiveRoot, cand))
		}
		for otherID, other := range state.Assistants {
			if otherID == agentID {
				continue
			}
			if other.FolderName != "" && strings.EqualFold(other.FolderName, cand) {
				return true
			}
			if candPath != "" && strings.TrimSpace(other.CustomPath) != "" &&
				samePathForPlatform(filepath.Clean(strings.TrimSpace(other.CustomPath)), candPath, runtime.GOOS) {
				return true
			}
		}
		return false
	}
	claimedByAny := func(cand string) bool {
		if claimedByPersisted(cand) {
			return true
		}
		for otherID, reservedFolder := range extraReserved {
			if otherID == agentID || reservedFolder == "" {
				continue
			}
			if strings.EqualFold(reservedFolder, cand) {
				return true
			}
		}
		return false
	}
	if entry.FolderName != "" && isSinglePathSegment(entry.FolderName) && !claimedByPersisted(entry.FolderName) {
		if changed {
			state.Assistants[agentID] = entry
		}
		return entry.FolderName, changed, nil
	}
	// Validated offline preferred_folder_name takes precedence over online
	// unregistered previews while still honoring all persisted claims.
	if pref := strings.TrimSpace(preferredFolderName); pref != "" &&
		isSinglePathSegment(pref) &&
		SanitizeAssistantFolderName(pref) == pref &&
		!claimedByPersisted(pref) {
		entry.FolderName = pref
		state.Assistants[agentID] = entry
		return pref, true, nil
	}
	baseSource := displayName
	if strings.TrimSpace(baseSource) == "" {
		baseSource = entry.DisplayName
	}
	if strings.TrimSpace(baseSource) == "" {
		baseSource = agentID
	}
	base := SanitizeAssistantFolderName(baseSource)
	chosen := base
	if claimedByAny(chosen) {
		nextChosen, pickErr := pickUnclaimedFolderName(base, agentID, claimedByAny, maxProbes)
		if pickErr != nil {
			return "", false, pickErr
		}
		chosen = nextChosen
	}
	entry.FolderName = chosen
	state.Assistants[agentID] = entry
	return chosen, true, nil
}

func allocateFolderNameLocked(state *persistedAssistantWorkspaces, agentID, displayName string) (folderName string, changed bool) {
	name, didChange, _ := allocateFolderNameWithRootLocked(state, "", agentID, displayName, defaultMaxFolderCollisionProbes)
	return name, didChange
}

func allocateFolderNameWithRootLocked(
	state *persistedAssistantWorkspaces,
	builtInDefaultRoot string,
	agentID, displayName string,
	maxProbes int,
) (folderName string, changed bool, err error) {
	return allocateFolderNameWithReservationsLocked(state, builtInDefaultRoot, agentID, displayName, "", nil, maxProbes)
}

// previewAllAgentFolders allocates deterministic collision-free preview folder
// names across ALL known agent IDs (persisted + extraAgentIDs) in sorted order
// so AssistantWorkspacesSummary, UpdateAssistantWorkspaceConfig, and
// MigrateAssistantLegacyOutputs always agree even when unregistered IDs share
// the same 48-char prefix.
func previewAllAgentFolders(
	state persistedAssistantWorkspaces,
	builtInDefaultRoot string,
	extraAgentIDs []string,
	maxProbes int,
) (persistedAssistantWorkspaces, error) {
	preview := clonePersistedAssistantWorkspaces(state)
	idSet := make(map[string]struct{}, len(preview.Assistants)+len(extraAgentIDs))
	for id := range preview.Assistants {
		if computerconfig.IsValidOpaqueAssistantID(id) {
			idSet[id] = struct{}{}
		}
	}
	for _, id := range extraAgentIDs {
		if computerconfig.IsValidOpaqueAssistantID(id) {
			idSet[id] = struct{}{}
		}
	}
	sorted := make([]string, 0, len(idSet))
	for id := range idSet {
		sorted = append(sorted, id)
	}
	slices.Sort(sorted)
	for _, id := range sorted {
		entry := preview.Assistants[id]
		if _, _, err := allocateFolderNameWithRootLocked(&preview, builtInDefaultRoot, id, entry.DisplayName, maxProbes); err != nil {
			return persistedAssistantWorkspaces{}, err
		}
	}
	return preview, nil
}

func previewReservationsExcluding(preview persistedAssistantWorkspaces, excludeAgentID string) map[string]string {
	out := make(map[string]string, len(preview.Assistants))
	for id, entry := range preview.Assistants {
		if id == excludeAgentID || strings.TrimSpace(entry.FolderName) == "" {
			continue
		}
		out[id] = entry.FolderName
	}
	return out
}

func resolveEffectivePathForAssistant(
	state persistedAssistantWorkspaces,
	builtInDefaultRoot string,
	agentID string,
	folderName string,
) (effectivePath string, isCustomOverride bool, customPath string) {
	if entry, ok := state.Assistants[agentID]; ok && strings.TrimSpace(entry.CustomPath) != "" {
		cleaned := filepath.Clean(strings.TrimSpace(entry.CustomPath))
		return cleaned, true, cleaned
	}
	effectiveRoot, _ := effectiveDefaultRootFromState(state, builtInDefaultRoot)
	return filepath.Join(effectiveRoot, folderName), false, ""
}

// knownContextAgentIDs collects valid assistant IDs from context snapshots
// and active operations OUTSIDE s.withAssistantStateLock to prevent lock
// re-entry while keeping first-time registration order aligned with
// AssistantWorkspacesSummary.
func (s *Service) knownContextAgentIDs(ctx context.Context, extraIDs ...string) []string {
	idSet := make(map[string]struct{}, len(extraIDs))
	for _, id := range extraIDs {
		if computerconfig.IsValidOpaqueAssistantID(id) {
			idSet[id] = struct{}{}
		}
	}
	if s.deps.AgentContexts != nil {
		if snaps, err := s.deps.AgentContexts(ctx); err == nil {
			for _, snap := range snaps {
				if computerconfig.IsValidOpaqueAssistantID(snap.AgentID) {
					idSet[snap.AgentID] = struct{}{}
				}
			}
		}
	}
	ops, residents, _ := s.activeSnapshot()
	for _, op := range ops {
		if id := strings.TrimSpace(op.AgentID); computerconfig.IsValidOpaqueAssistantID(id) {
			idSet[id] = struct{}{}
		}
	}
	for _, res := range residents {
		if res.Parked {
			continue
		}
		if id := strings.TrimSpace(res.AgentID); computerconfig.IsValidOpaqueAssistantID(id) {
			idSet[id] = struct{}{}
		}
	}
	out := make([]string, 0, len(idSet))
	for id := range idSet {
		out = append(out, id)
	}
	slices.Sort(out)
	return out
}

// ResolveOrCreateAssistantWorkspaceForNewContext resolves and safely creates
// the visible workspace directory for a newly created execution context of
// agentID. Existing contexts keep their previously bound path and never call
// this function, preserving "cut-new, never disrupt active/existing contexts".
func (s *Service) ResolveOrCreateAssistantWorkspaceForNewContext(agentID string) (string, error) {
	if !computerconfig.IsValidOpaqueAssistantID(agentID) {
		return "", fmt.Errorf("%w: %q", ErrInvalidAgentID, agentID)
	}
	knownIDs := s.knownContextAgentIDs(context.Background(), agentID)
	var created string
	var committedState persistedAssistantWorkspaces
	var stateChanged bool
	err := s.withAssistantStateLock(func() error {
		state, loadErr := s.loadAssistantStateFromDiskLocked()
		if loadErr != nil {
			return loadErr
		}
		prev := clonePersistedAssistantWorkspaces(state)
		builtIn := s.builtInDefaultAssistantRoot()
		maxProbes := s.folderCollisionMaxProbes()
		var folderName string
		var changed bool
		existing := state.Assistants[agentID]
		if strings.TrimSpace(existing.FolderName) == "" {
			preview, previewErr := previewAllAgentFolders(state, builtIn, knownIDs, maxProbes)
			if previewErr != nil {
				return previewErr
			}
			folderName = preview.Assistants[agentID].FolderName
			existing.FolderName = folderName
			if state.Assistants == nil {
				state.Assistants = make(map[string]persistedAssistantEntry)
			}
			state.Assistants[agentID] = existing
			changed = true
		} else {
			var allocErr error
			folderName, changed, allocErr = allocateFolderNameWithRootLocked(&state, builtIn, agentID, "", maxProbes)
			if allocErr != nil {
				return allocErr
			}
		}
		effectivePath, _, _ := resolveEffectivePathForAssistant(state, builtIn, agentID, folderName)
		valOpts := s.workspaceValidationOptions()
		dir, mkErr := ensureRealDirectorySafe(effectivePath, valOpts)
		if mkErr != nil {
			return mkErr
		}
		if changed {
			saved, saveErr := s.saveAssistantStateAtomicLocked(prev, state)
			if saveErr != nil {
				return saveErr
			}
			committedState = saved
			stateChanged = true
		}
		created = dir
		return nil
	})
	if err != nil {
		return "", err
	}
	if stateChanged {
		s.syncDropWatchersFromState(committedState)
	}
	return created, nil
}

// EnsureSafeExistingVisibleWorkspace validates and ensures an already-bound
// visible workspace path is still a real directory (not replaced by a symlink,
// junction, or protected location).
func (s *Service) EnsureSafeExistingVisibleWorkspace(dir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" {
		return fmt.Errorf("%w: empty visible workspace path", ErrUnsafeWorkspacePath)
	}
	_, err := ensureRealDirectorySafe(clean, s.workspaceValidationOptions())
	return err
}

// AssistantWorkspacesSummary returns the global default root, per-assistant
// effective visible folder stats, active task status, and legacy context-view
// playground stats.
func (s *Service) AssistantWorkspacesSummary(ctx context.Context) (AssistantWorkspacesSummary, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return AssistantWorkspacesSummary{}, ErrStateDirectoryMissing
	}
	var state persistedAssistantWorkspaces
	if err := s.withAssistantStateLock(func() error {
		loaded, loadErr := s.loadAssistantStateFromDiskLocked()
		if loadErr != nil {
			return loadErr
		}
		state = loaded
		return nil
	}); err != nil {
		return AssistantWorkspacesSummary{}, err
	}
	return s.buildSummaryForState(ctx, state)
}

// buildSummaryForState computes the full summary strictly from the provided
// persisted state snapshot without reloading newer disk revisions (P1-03).
func (s *Service) buildSummaryForState(ctx context.Context, state persistedAssistantWorkspaces) (AssistantWorkspacesSummary, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return AssistantWorkspacesSummary{}, ErrStateDirectoryMissing
	}
	now := s.deps.Now()
	builtInDefault := s.builtInDefaultAssistantRoot()

	effectiveDefaultRoot, isCustomDefault := effectiveDefaultRootFromState(state, builtInDefault)

	ops, residents, _ := s.activeSnapshot()
	activeAgentIDs := make(map[string]struct{}, len(ops)+len(residents))
	for _, op := range ops {
		if id := strings.TrimSpace(op.AgentID); id != "" {
			activeAgentIDs[id] = struct{}{}
		}
	}
	for _, res := range residents {
		// Parked idle residents are NOT executing a task and must never mark
		// an assistant as busy or block legacy output migration.
		if res.Parked {
			continue
		}
		if id := strings.TrimSpace(res.AgentID); id != "" {
			activeAgentIDs[id] = struct{}{}
		}
	}

	var snapshots []AgentContextSnapshot
	if s.deps.AgentContexts != nil {
		if list, err := s.deps.AgentContexts(ctx); err == nil {
			snapshots = list
		}
	}
	contextsByAgent := make(map[string][]AgentContextSnapshot)
	agentIDSet := make(map[string]struct{}, len(state.Assistants)+len(snapshots)+len(activeAgentIDs))
	for agentID := range state.Assistants {
		agentIDSet[agentID] = struct{}{}
	}
	for _, snap := range snapshots {
		if !computerconfig.IsValidOpaqueAssistantID(snap.AgentID) {
			continue
		}
		agentIDSet[snap.AgentID] = struct{}{}
		contextsByAgent[snap.AgentID] = append(contextsByAgent[snap.AgentID], snap)
	}
	for agentID := range activeAgentIDs {
		if computerconfig.IsValidOpaqueAssistantID(agentID) {
			agentIDSet[agentID] = struct{}{}
		}
	}

	sortedAgentIDs := make([]string, 0, len(agentIDSet))
	for id := range agentIDSet {
		sortedAgentIDs = append(sortedAgentIDs, id)
	}
	slices.Sort(sortedAgentIDs)

	scanCtx, cancel := context.WithTimeout(ctx, s.deps.ScanTimeout)
	defer cancel()
	budget := newScanBudget(s.deps.MaxScanEntries)

	stateRoot, stateRootErr := openStateRoot(filepath.Clean(stateDir))
	if stateRootErr == nil && stateRoot != nil {
		defer func() { _ = stateRoot.Close() }()
	}

	valOpts := s.workspaceValidationOptions()
	items := make([]AssistantWorkspaceItem, 0, len(sortedAgentIDs))
	summaryIncomplete := false
	// Share one deterministic preview state across all known rows so Summary
	// and Migrate always compute identical folder names even for unregistered
	// IDs with colliding 48-char prefixes.
	maxProbes := s.folderCollisionMaxProbes()
	previewState, previewErr := previewAllAgentFolders(state, builtInDefault, sortedAgentIDs, maxProbes)
	if previewErr != nil {
		return AssistantWorkspacesSummary{}, previewErr
	}

	for _, agentID := range sortedAgentIDs {
		entry := previewState.Assistants[agentID]
		folderName := entry.FolderName
		if folderName == "" {
			var allocErr error
			folderName, _, allocErr = allocateFolderNameWithRootLocked(&previewState, builtInDefault, agentID, entry.DisplayName, maxProbes)
			if allocErr != nil {
				return AssistantWorkspacesSummary{}, allocErr
			}
		}
		effectivePath, isCustomOverride, customPath := resolveEffectivePathForAssistant(previewState, builtInDefault, agentID, folderName)

		var visibleBytes int64
		var visibleEntries int
		var visibleExists bool
		var visibleIncomplete bool
		var lastActiveMs int64

		if err := ValidateAssistantWorkspacePath(effectivePath, valOpts); err == nil {
			if visRoot, openErr := openStateRoot(effectivePath); openErr == nil {
				visScan := scanRootTreeSafe(scanCtx, visRoot, treeScanOptions{Budget: budget})
				_ = visRoot.Close()
				visibleExists = visScan.Exists
				visibleBytes = visScan.Bytes
				visibleEntries = visScan.EntryCount
				visibleIncomplete = visScan.Truncated || visScan.Incomplete
				if !visScan.ModTime.IsZero() {
					lastActiveMs = visScan.ModTime.UnixMilli()
				}
			} else if !errors.Is(openErr, fs.ErrNotExist) {
				visibleIncomplete = true
			}
		} else {
			visibleIncomplete = true
		}

		legacyInfo, legacyModMs, legacyLocked := scanAgentLegacyPlaygrounds(
			scanCtx,
			stateRoot,
			filepath.Clean(stateDir),
			contextsByAgent[agentID],
			budget,
		)
		legacyInfo.LastMigratedAtMs = entry.LastMigratedAtMs
		legacyInfo.LastMigratedTo = entry.LastMigratedTo
		if legacyModMs > lastActiveMs {
			lastActiveMs = legacyModMs
		}
		if visibleIncomplete || legacyInfo.Incomplete {
			summaryIncomplete = true
		}

		_, isAgentActive := activeAgentIDs[agentID]
		if !isAgentActive && legacyLocked {
			isAgentActive = true
		}

		persistedEntry, hasPersisted := state.Assistants[agentID]
		isRegistered := hasPersisted && (strings.TrimSpace(persistedEntry.FolderName) != "" || strings.TrimSpace(persistedEntry.CustomPath) != "")

		items = append(items, AssistantWorkspaceItem{
			AgentID:          agentID,
			DisplayName:      entry.DisplayName,
			FolderName:       folderName,
			Registered:       isRegistered,
			EffectivePath:    effectivePath,
			IsCustomOverride: isCustomOverride,
			CustomPath:       customPath,
			Exists:           visibleExists,
			Bytes:            visibleBytes,
			EntryCount:       visibleEntries,
			Incomplete:       visibleIncomplete,
			LastActiveAtMs:   lastActiveMs,
			ActiveTask:       isAgentActive,
			Legacy:           legacyInfo,
		})
	}

	if budget.truncated || scanCtx.Err() != nil {
		summaryIncomplete = true
	}

	return AssistantWorkspacesSummary{
		ScannedAtMs:          now.UnixMilli(),
		InstanceID:           strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
		ConfigRevision:       state.Revision,
		DefaultRoot:          builtInDefault,
		EffectiveDefaultRoot: effectiveDefaultRoot,
		IsCustomDefaultRoot:  isCustomDefault,
		Incomplete:           summaryIncomplete,
		Assistants:           items,
	}, nil
}

// UpdateAssistantWorkspaceConfig atomically updates the global default root
// and/or a single assistant's custom workspace override after strict path,
// explicit reset semantics, optimistic revision, and opaque ID validation.
// Existing contexts are never modified or disrupted.
func (s *Service) UpdateAssistantWorkspaceConfig(
	ctx context.Context,
	req AssistantWorkspaceConfigUpdateRequest,
) (AssistantWorkspacesSummary, error) {
	if strings.TrimSpace(s.deps.StateDirectory) == "" {
		return AssistantWorkspacesSummary{}, ErrStateDirectoryMissing
	}
	if req.ResetDefaultRoot && req.SetDefaultRoot != nil {
		return AssistantWorkspacesSummary{}, ErrInvalidRequest
	}
	if req.ClearCustomPath && req.SetCustomPath != nil {
		return AssistantWorkspacesSummary{}, ErrInvalidRequest
	}
	if req.SetDefaultRoot != nil && strings.TrimSpace(*req.SetDefaultRoot) == "" {
		return AssistantWorkspacesSummary{}, ErrInvalidRequest
	}
	if req.SetCustomPath != nil && strings.TrimSpace(*req.SetCustomPath) == "" {
		return AssistantWorkspacesSummary{}, ErrInvalidRequest
	}
	if req.SetDefaultRoot == nil && !req.ResetDefaultRoot && req.SetCustomPath == nil && !req.ClearCustomPath && !req.EnsureAgent {
		return AssistantWorkspacesSummary{}, ErrInvalidRequest
	}
	if (req.SetCustomPath != nil || req.ClearCustomPath || req.EnsureAgent) && !computerconfig.IsValidOpaqueAssistantID(req.AgentID) {
		return AssistantWorkspacesSummary{}, fmt.Errorf("%w: %q", ErrInvalidAgentID, req.AgentID)
	}
	if req.AgentID != "" && !computerconfig.IsValidOpaqueAssistantID(req.AgentID) {
		return AssistantWorkspacesSummary{}, fmt.Errorf("%w: %q", ErrInvalidAgentID, req.AgentID)
	}

	valOpts := s.workspaceValidationOptions()
	builtInDefault := s.builtInDefaultAssistantRoot()
	maxProbes := s.folderCollisionMaxProbes()
	var knownIDs []string
	if req.AgentID != "" &&
		(req.SetCustomPath != nil || req.ClearCustomPath || req.EnsureAgent) &&
		strings.TrimSpace(req.PreferredFolderName) == "" {
		// Always gather known unregistered context IDs for online registration
		// (even when display_name is non-empty) so a colliding display_name
		// cannot steal an earlier-sorted unregistered assistant's preview slot (F11).
		knownIDs = s.knownContextAgentIDs(ctx, req.AgentID)
	}

	var committedState persistedAssistantWorkspaces
	err := s.withAssistantStateLock(func() error {
		state, loadErr := s.loadAssistantStateFromDiskLocked()
		if loadErr != nil {
			return loadErr
		}
		if req.ExpectedRevision != nil && state.Revision != *req.ExpectedRevision {
			return ErrConfigConflict
		}
		prev := clonePersistedAssistantWorkspaces(state)

		if req.ResetDefaultRoot {
			state.DefaultRoot = ""
			if builtInDefault != "" {
				if _, mkErr := ensureRealDirectorySafe(builtInDefault, valOpts); mkErr != nil {
					return mkErr
				}
			}
		} else if req.SetDefaultRoot != nil {
			cleanRoot, mkErr := ensureRealDirectorySafe(strings.TrimSpace(*req.SetDefaultRoot), valOpts)
			if mkErr != nil {
				return mkErr
			}
			if builtInDefault != "" && samePathForPlatform(cleanRoot, filepath.Clean(builtInDefault), runtime.GOOS) {
				state.DefaultRoot = ""
			} else {
				state.DefaultRoot = cleanRoot
			}
		}

		if req.AgentID != "" && (req.SetCustomPath != nil || req.ClearCustomPath || req.EnsureAgent) {
			var folderName string
			existing := state.Assistants[req.AgentID]
			var extraReserved map[string]string
			if strings.TrimSpace(existing.FolderName) == "" &&
				strings.TrimSpace(req.PreferredFolderName) == "" &&
				len(knownIDs) > 0 {
				preview, previewErr := previewAllAgentFolders(state, builtInDefault, knownIDs, maxProbes)
				if previewErr != nil {
					return previewErr
				}
				extraReserved = previewReservationsExcluding(preview, req.AgentID)
			}
			var allocErr error
			folderName, _, allocErr = allocateFolderNameWithReservationsLocked(
				&state,
				builtInDefault,
				req.AgentID,
				req.DisplayName,
				req.PreferredFolderName,
				extraReserved,
				maxProbes,
			)
			if allocErr != nil {
				return allocErr
			}
			entry := state.Assistants[req.AgentID]
			if req.ClearCustomPath {
				entry.CustomPath = ""
				state.Assistants[req.AgentID] = entry
				effectivePath, _, _ := resolveEffectivePathForAssistant(state, builtInDefault, req.AgentID, folderName)
				if _, mkErr := ensureRealDirectorySafe(effectivePath, valOpts); mkErr != nil {
					return mkErr
				}
			} else if req.SetCustomPath != nil {
				cleanCustom, mkErr := ensureRealDirectorySafe(strings.TrimSpace(*req.SetCustomPath), valOpts)
				if mkErr != nil {
					return mkErr
				}
				entry.CustomPath = cleanCustom
				state.Assistants[req.AgentID] = entry
			} else if req.EnsureAgent {
				effectivePath, _, _ := resolveEffectivePathForAssistant(state, builtInDefault, req.AgentID, folderName)
				if _, mkErr := ensureRealDirectorySafe(effectivePath, valOpts); mkErr != nil {
					return mkErr
				}
			}
		}

		saved, saveErr := s.saveAssistantStateAtomicLocked(prev, state)
		if saveErr != nil {
			return saveErr
		}
		committedState = saved
		return nil
	})
	if err != nil {
		return AssistantWorkspacesSummary{}, err
	}

	if s.afterUpdateCommitBeforeSummary != nil {
		s.afterUpdateCommitBeforeSummary()
	}
	s.syncDropWatchersFromState(committedState)

	return s.postCommitSummary(ctx, committedState), nil
}

// postCommitSummary builds the confirmation summary directly from the exact
// committedState snapshot captured under withAssistantStateLock so a concurrent
// writer advancing disk state after unlock can NEVER leak into this PUT's 200
// response (P1-03). Falls back to an incomplete committed-state summary if disk
// scanning fails.
func (s *Service) postCommitSummary(ctx context.Context, committedState persistedAssistantWorkspaces) AssistantWorkspacesSummary {
	if s.injectPostCommitSummaryError != nil {
		if s.injectPostCommitSummaryError() != nil {
			return s.buildFallbackSummaryFromState(committedState)
		}
	}
	summary, sumErr := s.buildSummaryForState(ctx, committedState)
	if sumErr != nil {
		return s.buildFallbackSummaryFromState(committedState)
	}
	return summary
}

func (s *Service) buildFallbackSummaryFromState(state persistedAssistantWorkspaces) AssistantWorkspacesSummary {
	builtInDefault := s.builtInDefaultAssistantRoot()
	effectiveDefaultRoot, isCustomDefault := effectiveDefaultRootFromState(state, builtInDefault)
	previewState := clonePersistedAssistantWorkspaces(state)
	ids := make([]string, 0, len(previewState.Assistants))
	for id := range previewState.Assistants {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	items := make([]AssistantWorkspaceItem, 0, len(ids))
	maxProbes := s.folderCollisionMaxProbes()
	for _, agentID := range ids {
		entry := previewState.Assistants[agentID]
		folderName := entry.FolderName
		if folderName == "" {
			if allocName, _, allocErr := allocateFolderNameWithRootLocked(&previewState, builtInDefault, agentID, entry.DisplayName, maxProbes); allocErr == nil {
				folderName = allocName
			}
		}
		effectivePath, isCustomOverride, customPath := resolveEffectivePathForAssistant(previewState, builtInDefault, agentID, folderName)
		items = append(items, AssistantWorkspaceItem{
			AgentID:          agentID,
			DisplayName:      entry.DisplayName,
			FolderName:       folderName,
			Registered:       strings.TrimSpace(entry.FolderName) != "" || strings.TrimSpace(entry.CustomPath) != "",
			EffectivePath:    effectivePath,
			IsCustomOverride: isCustomOverride,
			CustomPath:       customPath,
			Incomplete:       true,
			Legacy: AssistantWorkspaceLegacyInfo{
				Incomplete:       true,
				LastMigratedAtMs: entry.LastMigratedAtMs,
				LastMigratedTo:   entry.LastMigratedTo,
			},
		})
	}
	return AssistantWorkspacesSummary{
		ScannedAtMs:          s.deps.Now().UnixMilli(),
		InstanceID:           strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
		ConfigRevision:       state.Revision,
		DefaultRoot:          builtInDefault,
		EffectiveDefaultRoot: effectiveDefaultRoot,
		IsCustomDefaultRoot:  isCustomDefault,
		Incomplete:           true,
		Assistants:           items,
	}
}

func (s *Service) acquireAgentMigrationLock(agentID string) (func(), bool) {
	if s.deps.AcquireAgentMigrationLock == nil {
		return func() {}, true
	}
	return s.deps.AcquireAgentMigrationLock(agentID)
}

type migrationByteBudget struct {
	remaining int64
	exceeded  bool
}

func (b *migrationByteBudget) consume(n int64) bool {
	if b == nil || b.remaining < 0 {
		return true
	}
	if n > b.remaining {
		b.exceeded = true
		return false
	}
	b.remaining -= n
	return true
}

func classifyMigrationErrorCode(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrMigrationLimitExceeded):
		return MigrationErrLimitExceeded
	case errors.Is(err, ErrHardlinkUnsupported), isHardlinkUnsupported(err):
		return MigrationErrLinkUnsupported
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return MigrationErrCancelled
	case errors.Is(err, ErrAssistantActive):
		return MigrationErrAssistantActive
	case errors.Is(err, errUnsafeSymlink), errors.Is(err, ErrUnsafeWorkspacePath):
		return MigrationErrUnsafeLink
	case errors.Is(err, fs.ErrPermission):
		return MigrationErrPermission
	default:
		return MigrationErrCopyFailed
	}
}

func appendMigrationError(res *AssistantWorkspaceMigrateResult, code string) {
	if code == "" {
		return
	}
	if !slices.Contains(res.ErrorCodes, code) {
		res.ErrorCodes = append(res.ErrorCodes, code)
	}
	res.Errors = append(res.Errors, code)
}

// MigrateAssistantLegacyOutputs safely copies user-visible files from an
// assistant's legacy <StateDirectory>/context-views/*/workspace/playground
// folders into <assistantVisibleFolder>/Migrated-<YYYYMMDD-HHMMSS>/ with
// shared per-agent admission locking, os.Root confinement, private temp files
// with atomic non-overwriting publish, chunked cancellation + byte budget
// enforcement, and per-file byte verification. Source directories are NEVER deleted.
func (s *Service) MigrateAssistantLegacyOutputs(
	ctx context.Context,
	req AssistantWorkspaceMigrateRequest,
) (AssistantWorkspaceMigrateResult, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return AssistantWorkspaceMigrateResult{}, ErrStateDirectoryMissing
	}
	if !computerconfig.IsValidOpaqueAssistantID(req.AgentID) {
		return AssistantWorkspaceMigrateResult{}, fmt.Errorf("%w: %q", ErrInvalidAgentID, req.AgentID)
	}

	s.migrateMu.Lock()
	defer s.migrateMu.Unlock()

	releaseMigrationGate, acquired := s.acquireAgentMigrationLock(req.AgentID)
	if !acquired {
		return AssistantWorkspaceMigrateResult{}, ErrAssistantActive
	}
	defer releaseMigrationGate()

	if s.isAgentCurrentlyActive(req.AgentID) {
		return AssistantWorkspaceMigrateResult{}, ErrAssistantActive
	}

	if ctx.Err() != nil {
		return AssistantWorkspaceMigrateResult{
			InstanceID: strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
			AgentID:    req.AgentID,
			Status:     MigrationStatusFailed,
			ErrorCodes: []string{MigrationErrCancelled},
			Errors:     []string{MigrationErrCancelled},
		}, nil
	}
	var snapshots []AgentContextSnapshot
	if s.deps.AgentContexts != nil {
		var err error
		snapshots, err = s.deps.AgentContexts(ctx)
		if err != nil {
			return AssistantWorkspaceMigrateResult{}, err
		}
	}
	var agentContexts []AgentContextSnapshot
	knownAgentIDs := make([]string, 0, len(snapshots)+1)
	knownAgentIDs = append(knownAgentIDs, req.AgentID)
	for _, snap := range snapshots {
		if computerconfig.IsValidOpaqueAssistantID(snap.AgentID) {
			knownAgentIDs = append(knownAgentIDs, snap.AgentID)
		}
		if snap.AgentID == req.AgentID {
			agentContexts = append(agentContexts, snap)
		}
	}

	// Verify none of the agent's context dirs hold an active runtime/operation lock.
	for _, snap := range agentContexts {
		if snap.WorkspacePath != "" && (directoryHasActiveLock(snap.WorkspacePath) || directoryHasActiveLock(filepath.Dir(snap.WorkspacePath))) {
			return AssistantWorkspaceMigrateResult{}, ErrAssistantActive
		}
	}

	// Helper computing candidate destination folder & path for req on a state
	// copy without mutating disk (used both for read-only preflight before
	// pre-scan and for final commit after pre-scan passes, F10).
	maxProbes := s.folderCollisionMaxProbes()
	resolveMigrationTarget := func(state *persistedAssistantWorkspaces, builtIn string) (effectivePath string, changed bool, err error) {
		existingEntry := state.Assistants[req.AgentID]
		unregistered := strings.TrimSpace(existingEntry.FolderName) == "" && strings.TrimSpace(existingEntry.CustomPath) == ""
		wantTarget := strings.TrimSpace(req.ExpectedTargetPath)
		var extraReserved map[string]string
		var previewState persistedAssistantWorkspaces
		if unregistered && len(knownAgentIDs) > 0 {
			var previewErr error
			previewState, previewErr = previewAllAgentFolders(*state, builtIn, knownAgentIDs, maxProbes)
			if previewErr != nil {
				return "", false, previewErr
			}
			extraReserved = previewReservationsExcluding(previewState, req.AgentID)
		}

		if wantTarget != "" {
			cleanWant := filepath.Clean(wantTarget)
			withDisplayState := clonePersistedAssistantWorkspaces(*state)
			folderWithDisplay, _, allocErr := allocateFolderNameWithReservationsLocked(
				&withDisplayState, builtIn, req.AgentID, req.DisplayName, "", extraReserved, maxProbes,
			)
			if allocErr != nil {
				return "", false, allocErr
			}
			pathWithDisplay, _, _ := resolveEffectivePathForAssistant(withDisplayState, builtIn, req.AgentID, folderWithDisplay)
			if samePathForPlatform(filepath.Clean(pathWithDisplay), cleanWant, runtime.GOOS) {
				folderName, didChange, commitAllocErr := allocateFolderNameWithReservationsLocked(
					state, builtIn, req.AgentID, req.DisplayName, "", extraReserved, maxProbes,
				)
				if commitAllocErr != nil {
					return "", false, commitAllocErr
				}
				eff, _, _ := resolveEffectivePathForAssistant(*state, builtIn, req.AgentID, folderName)
				return eff, didChange, nil
			}
			if unregistered {
				folderPreview := previewState.Assistants[req.AgentID].FolderName
				pathPreview, _, _ := resolveEffectivePathForAssistant(previewState, builtIn, req.AgentID, folderPreview)
				if !samePathForPlatform(filepath.Clean(pathPreview), cleanWant, runtime.GOOS) {
					return "", false, ErrConfigConflict
				}
				entry := state.Assistants[req.AgentID]
				entry.FolderName = folderPreview
				if trimmedName := strings.TrimSpace(req.DisplayName); trimmedName != "" {
					entry.DisplayName = trimmedName
				}
				if state.Assistants == nil {
					state.Assistants = make(map[string]persistedAssistantEntry)
				}
				state.Assistants[req.AgentID] = entry
				eff, _, _ := resolveEffectivePathForAssistant(*state, builtIn, req.AgentID, folderPreview)
				return eff, true, nil
			}
			return "", false, ErrConfigConflict
		}

		folderName, didChange, allocErr := allocateFolderNameWithReservationsLocked(
			state, builtIn, req.AgentID, req.DisplayName, "", extraReserved, maxProbes,
		)
		if allocErr != nil {
			return "", false, allocErr
		}
		eff, _, _ := resolveEffectivePathForAssistant(*state, builtIn, req.AgentID, folderName)
		return eff, didChange, nil
	}

	// Step 1 (read-only): resolve and validate candidate destination path and
	// frozen config revision BEFORE pre-scanning, without creating any parent
	// directory or committing registration yet (F10).
	var initialRevision int64
	var expectedCandidatePath string
	valOpts := s.workspaceValidationOptions()
	if err := s.withAssistantStateLock(func() error {
		state, loadErr := s.loadAssistantStateFromDiskLocked()
		if loadErr != nil {
			return loadErr
		}
		if req.ExpectedConfigRevision != nil && state.Revision != *req.ExpectedConfigRevision {
			return ErrConfigConflict
		}
		builtIn := s.builtInDefaultAssistantRoot()
		candidateState := clonePersistedAssistantWorkspaces(state)
		effectivePath, _, resolveErr := resolveMigrationTarget(&candidateState, builtIn)
		if resolveErr != nil {
			return resolveErr
		}
		if valErr := ValidateAssistantWorkspacePath(effectivePath, valOpts); valErr != nil {
			return valErr
		}
		initialRevision = state.Revision
		expectedCandidatePath = filepath.Clean(effectivePath)
		return nil
	}); err != nil {
		return AssistantWorkspaceMigrateResult{}, err
	}

	// Step 2: Re-check cancellation and active operations, then perform full
	// read-only pre-scan across all legacy playgrounds BEFORE creating any
	// parent directory, registering the assistant, or bumping revision (F10).
	if ctx.Err() != nil {
		return AssistantWorkspaceMigrateResult{
			InstanceID: strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
			AgentID:    req.AgentID,
			Status:     MigrationStatusFailed,
			ErrorCodes: []string{MigrationErrCancelled},
			Errors:     []string{MigrationErrCancelled},
		}, nil
	}
	if s.isAgentCurrentlyActive(req.AgentID) {
		return AssistantWorkspaceMigrateResult{}, ErrAssistantActive
	}

	cleanStateDir := filepath.Clean(stateDir)
	stateRoot, err := openStateRoot(cleanStateDir)
	if err != nil {
		return AssistantWorkspaceMigrateResult{}, err
	}
	defer func() { _ = stateRoot.Close() }()

	cvRoot, cvExists, cvUnsafe, cvErr := openRealSubroot(stateRoot, "context-views")
	if cvUnsafe {
		return AssistantWorkspaceMigrateResult{}, fmt.Errorf("%w: context-views is a symlink or reparse point", ErrUnsafeWorkspacePath)
	}
	if cvErr != nil {
		return AssistantWorkspaceMigrateResult{}, cvErr
	}
	if !cvExists || cvRoot == nil {
		if ctx.Err() != nil {
			return AssistantWorkspaceMigrateResult{
				InstanceID: strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
				AgentID:    req.AgentID,
				Status:     MigrationStatusFailed,
				ErrorCodes: []string{MigrationErrCancelled},
				Errors:     []string{MigrationErrCancelled},
			}, nil
		}
		return AssistantWorkspaceMigrateResult{
			InstanceID: strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
			AgentID:    req.AgentID,
			Status:     MigrationStatusEmpty,
			ErrorCodes: []string{},
			Errors:     []string{},
		}, nil
	}
	defer func() { _ = cvRoot.Close() }()

	contextNames := legacyContextDirNames(cleanStateDir, agentContexts)
	if len(contextNames) == 0 {
		if ctx.Err() != nil {
			return AssistantWorkspaceMigrateResult{
				InstanceID: strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
				AgentID:    req.AgentID,
				Status:     MigrationStatusFailed,
				ErrorCodes: []string{MigrationErrCancelled},
				Errors:     []string{MigrationErrCancelled},
			}, nil
		}
		return AssistantWorkspaceMigrateResult{
			InstanceID: strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
			AgentID:    req.AgentID,
			Status:     MigrationStatusEmpty,
			ErrorCodes: []string{},
			Errors:     []string{},
		}, nil
	}

	res := AssistantWorkspaceMigrateResult{
		InstanceID: strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID),
		AgentID:    req.AgentID,
		ErrorCodes: []string{},
		Errors:     []string{},
	}

	// Pre-scan all legacy playgrounds while surfacing ALL source open/read
	// errors, cancellations, file/depth truncations, and cumulative byte
	// budget overruns. Abort BEFORE creating target parent dir, registering
	// the assistant, creating Migrated-*, or copying files (F10, P2-05).
	maxFiles := s.deps.MaxMigrationFiles
	if maxFiles <= 0 {
		maxFiles = maxMigrationFiles
	}
	budget := newScanBudget(maxFiles)
	preScanByteBudget := &migrationByteBudget{remaining: s.deps.MaxMigrationBytes}
	hasAnyFile := false
	for _, ctxDirName := range contextNames {
		if ctx.Err() != nil {
			appendMigrationError(&res, MigrationErrCancelled)
			break
		}
		foundFiles, inspectErrCodes := inspectMigratablePlayground(ctx, cvRoot, ctxDirName, budget, preScanByteBudget)
		for _, code := range inspectErrCodes {
			appendMigrationError(&res, code)
		}
		if foundFiles {
			hasAnyFile = true
		}
		if ctx.Err() != nil {
			appendMigrationError(&res, MigrationErrCancelled)
			break
		}
		if budget.truncated || preScanByteBudget.exceeded {
			appendMigrationError(&res, MigrationErrLimitExceeded)
			break
		}
	}
	if ctx.Err() != nil {
		appendMigrationError(&res, MigrationErrCancelled)
		res.Status = MigrationStatusFailed
		return res, nil
	}
	if budget.truncated || preScanByteBudget.exceeded || slices.Contains(res.ErrorCodes, MigrationErrLimitExceeded) {
		appendMigrationError(&res, MigrationErrLimitExceeded)
		res.Status = MigrationStatusFailed
		return res, nil
	}
	if len(res.ErrorCodes) > 0 || len(res.Errors) > 0 {
		// Any hard read/open/permission/link failure during pre-scan means the
		// total migration set and cumulative byte budget could not be verified:
		// abort BEFORE creating the parent folder or registering the assistant (P2-05).
		res.Status = MigrationStatusFailed
		return res, nil
	}
	if !hasAnyFile {
		res.Status = MigrationStatusEmpty
		return res, nil
	}

	// Step 3: All pre-scan checks passed; re-check cancellation & active tasks,
	// re-verify config revision and destination target under lock, and ONLY NOW
	// create the destination parent directory and persist registration (F10).
	if ctx.Err() != nil {
		appendMigrationError(&res, MigrationErrCancelled)
		res.Status = MigrationStatusFailed
		return res, nil
	}
	if s.isAgentCurrentlyActive(req.AgentID) {
		return AssistantWorkspaceMigrateResult{}, ErrAssistantActive
	}
	var cleanDestParent string
	var committedMigrationState persistedAssistantWorkspaces
	var migrationStateChanged bool
	if err := s.withAssistantStateLock(func() error {
		state, loadErr := s.loadAssistantStateFromDiskLocked()
		if loadErr != nil {
			return loadErr
		}
		if req.ExpectedConfigRevision != nil && state.Revision != *req.ExpectedConfigRevision {
			return ErrConfigConflict
		}
		if state.Revision != initialRevision {
			return ErrConfigConflict
		}
		prev := clonePersistedAssistantWorkspaces(state)
		builtIn := s.builtInDefaultAssistantRoot()
		effectivePath, changed, resolveErr := resolveMigrationTarget(&state, builtIn)
		if resolveErr != nil {
			return resolveErr
		}
		if !samePathForPlatform(filepath.Clean(effectivePath), expectedCandidatePath, runtime.GOOS) {
			return ErrConfigConflict
		}
		dir, mkErr := ensureRealDirectorySafe(effectivePath, valOpts)
		if mkErr != nil {
			return mkErr
		}
		if changed {
			saved, saveErr := s.saveAssistantStateAtomicLocked(prev, state)
			if saveErr != nil {
				return saveErr
			}
			committedMigrationState = saved
			migrationStateChanged = true
		}
		cleanDestParent = dir
		return nil
	}); err != nil {
		return AssistantWorkspaceMigrateResult{}, err
	}
	if migrationStateChanged {
		s.syncDropWatchersFromState(committedMigrationState)
	}

	// Pin destination parent via os.Root and atomically create Migrated-<YYYYMMDD-HHMMSS>[-N].
	destParentRoot, err := openStateRoot(cleanDestParent)
	if err != nil {
		return AssistantWorkspaceMigrateResult{}, fmt.Errorf("%w: %w", ErrUnsafeWorkspacePath, err)
	}
	defer func() { _ = destParentRoot.Close() }()

	baseMigName := "Migrated-" + s.deps.Now().Format("20060102-150405")
	migName, migRoot, err := createUniqueMigrationDir(destParentRoot, baseMigName)
	if err != nil {
		return AssistantWorkspaceMigrateResult{}, err
	}
	defer func() { _ = migRoot.Close() }()

	res.DestinationPath = filepath.Join(cleanDestParent, migName)

	copyBudget := newScanBudget(maxFiles)
	byteBudget := &migrationByteBudget{remaining: s.deps.MaxMigrationBytes}
	for _, ctxDirName := range contextNames {
		if ctx.Err() != nil {
			appendMigrationError(&res, MigrationErrCancelled)
			break
		}
		if byteBudget.exceeded {
			break
		}
		if s.isAgentCurrentlyActive(req.AgentID) {
			appendMigrationError(&res, MigrationErrAssistantActive)
			break
		}
		pgRoot, exists, pgErr := openLegacyPlaygroundRoot(cvRoot, ctxDirName)
		if pgErr != nil {
			appendMigrationError(&res, classifyMigrationErrorCode(pgErr))
			continue
		}
		if !exists || pgRoot == nil {
			continue
		}
		s.copyTreeRootSafe(ctx, pgRoot, migRoot, 0, copyBudget, byteBudget, &res)
		_ = pgRoot.Close()
	}

	if copyBudget.truncated {
		appendMigrationError(&res, MigrationErrLimitExceeded)
	}

	switch {
	case len(res.Errors) == 0 && res.CopiedFiles == 0:
		res.Status = MigrationStatusEmpty
	case len(res.Errors) == 0 && res.CopiedFiles > 0:
		res.Status = MigrationStatusCompleted
	case len(res.Errors) > 0 && res.CopiedFiles > 0:
		res.Status = MigrationStatusPartial
	default:
		res.Status = MigrationStatusFailed
		// Remove the brand-new empty migration subfolder if nothing was copied.
		_ = migRoot.Close()
		_ = destParentRoot.Remove(migName)
		res.DestinationPath = ""
	}

	if res.CopiedFiles > 0 {
		metaErr := s.withAssistantStateLock(func() error {
			if s.injectMigrationMetaSaveError != nil {
				if hookErr := s.injectMigrationMetaSaveError(); hookErr != nil {
					return hookErr
				}
			}
			latest, loadErr := s.loadAssistantStateFromDiskLocked()
			if loadErr != nil {
				return loadErr
			}
			prev := clonePersistedAssistantWorkspaces(latest)
			entry := latest.Assistants[req.AgentID]
			entry.LastMigratedAtMs = s.deps.Now().UnixMilli()
			entry.LastMigratedTo = res.DestinationPath
			latest.Assistants[req.AgentID] = entry
			_, saveErr := s.saveAssistantStateAtomicLocked(prev, latest)
			return saveErr
		})
		if metaErr != nil {
			// Copied user files stay intact; surface metadata persistence
			// failure explicitly rather than discarding it silently.
			appendMigrationError(&res, MigrationErrMetadataSaveFailed)
			res.Status = MigrationStatusPartial
		}
	}

	return res, nil
}

func (s *Service) isAgentCurrentlyActive(agentID string) bool {
	ops, residents, _ := s.activeSnapshot()
	for _, op := range ops {
		if strings.TrimSpace(op.AgentID) == agentID {
			return true
		}
	}
	for _, res := range residents {
		if res.Parked {
			continue
		}
		if strings.TrimSpace(res.AgentID) == agentID {
			return true
		}
	}
	return false
}

func shouldSkipMigrationEntry(name string) bool {
	if !isSinglePathSegment(name) {
		return true
	}
	if strings.HasPrefix(name, ".") {
		return true
	}
	_, skipped := migrationSkippedNames[strings.ToLower(name)]
	return skipped
}

func legacyContextDirNames(cleanStateDir string, snapshots []AgentContextSnapshot) []string {
	cvPrefix := filepath.Join(cleanStateDir, "context-views") + string(filepath.Separator)
	seen := make(map[string]struct{}, len(snapshots))
	names := make([]string, 0, len(snapshots))
	for _, snap := range snapshots {
		cleanWS := filepath.Clean(strings.TrimSpace(snap.WorkspacePath))
		if cleanWS == "" || !strings.HasPrefix(cleanWS, cvPrefix) {
			continue
		}
		rel := strings.TrimPrefix(cleanWS, cvPrefix)
		parts := strings.Split(rel, string(filepath.Separator))
		if len(parts) < 2 || parts[1] != "workspace" || !isSinglePathSegment(parts[0]) {
			continue
		}
		if _, dup := seen[parts[0]]; dup {
			continue
		}
		seen[parts[0]] = struct{}{}
		names = append(names, parts[0])
	}
	slices.Sort(names)
	return names
}

// openLegacyPlaygroundRoot descends context-views/<ctx>/workspace/playground
// using pinned *os.Root handles. Missing directories return (nil, false, nil);
// permission/IO errors and unsafe links are returned explicitly and never swallowed.
func openLegacyPlaygroundRoot(cvRoot *os.Root, ctxDirName string) (*os.Root, bool, error) {
	ctxRoot, exists, unsafeLink, err := openRealSubroot(cvRoot, ctxDirName)
	if unsafeLink {
		return nil, true, errUnsafeSymlink
	}
	if err != nil {
		return nil, exists, err
	}
	if !exists || ctxRoot == nil {
		return nil, false, nil
	}
	wsRoot, wsExists, wsUnsafe, wsErr := openRealSubroot(ctxRoot, "workspace")
	_ = ctxRoot.Close()
	if wsUnsafe {
		return nil, true, errUnsafeSymlink
	}
	if wsErr != nil {
		return nil, wsExists, wsErr
	}
	if !wsExists || wsRoot == nil {
		return nil, false, nil
	}
	pgRoot, pgExists, pgUnsafe, pgErr := openRealSubroot(wsRoot, "playground")
	_ = wsRoot.Close()
	if pgUnsafe {
		return nil, true, errUnsafeSymlink
	}
	if pgErr != nil {
		return nil, pgExists, pgErr
	}
	if !pgExists || pgRoot == nil {
		return nil, false, nil
	}
	return pgRoot, true, nil
}

func scanAgentLegacyPlaygrounds(
	ctx context.Context,
	stateRoot *os.Root,
	cleanStateDir string,
	snapshots []AgentContextSnapshot,
	budget *scanBudget,
) (info AssistantWorkspaceLegacyInfo, newestModMs int64, locked bool) {
	if stateRoot == nil || len(snapshots) == 0 {
		return info, 0, false
	}
	cvRoot, exists, unsafeLink, err := openRealSubroot(stateRoot, "context-views")
	if err != nil || unsafeLink || !exists || cvRoot == nil {
		if err != nil && !unsafeLink && !errors.Is(err, fs.ErrNotExist) {
			info.Incomplete = true
		}
		return info, 0, false
	}
	defer func() { _ = cvRoot.Close() }()

	dirNames := legacyContextDirNames(cleanStateDir, snapshots)
	for _, ctxDirName := range dirNames {
		wsPath := filepath.Join(cleanStateDir, "context-views", ctxDirName, "workspace")
		if directoryHasActiveLock(wsPath) || directoryHasActiveLock(filepath.Dir(wsPath)) {
			locked = true
		}
		pgRoot, pgExists, pgErr := openLegacyPlaygroundRoot(cvRoot, ctxDirName)
		if pgErr != nil {
			info.Incomplete = true
			continue
		}
		if !pgExists || pgRoot == nil {
			continue
		}
		sub := scanMigratablePlaygroundTree(ctx, pgRoot, 0, budget, nil)
		_ = pgRoot.Close()
		info.Bytes += sub.Bytes
		info.FileCount += sub.EntryCount
		if sub.Truncated || sub.Incomplete {
			info.Incomplete = true
		}
		if sub.EntryCount > 0 {
			info.HasLegacyOutputs = true
			if info.LegacyPath == "" {
				info.LegacyPath = filepath.Join(wsPath, "playground")
			}
		}
		if !sub.ModTime.IsZero() && sub.ModTime.UnixMilli() > newestModMs {
			newestModMs = sub.ModTime.UnixMilli()
		}
	}
	return info, newestModMs, locked
}

func scanMigratablePlaygroundTree(ctx context.Context, dirRoot *os.Root, depth int, budget *scanBudget, byteBudget *migrationByteBudget) treeScanResult {
	var res treeScanResult
	res.Exists = true
	if ctx.Err() != nil {
		budget.markTruncated()
		res.Truncated = true
		res.Cancelled = true
		return res
	}
	if byteBudget != nil && byteBudget.exceeded {
		res.Truncated = true
		return res
	}
	if depth > maxMigrationDepth {
		budget.markTruncated()
		res.Truncated = true
		return res
	}
	trunc, readErr := readRootDirBatched(ctx, dirRoot, budget, func(entry os.DirEntry) bool {
		if ctx.Err() != nil {
			res.Cancelled = true
			res.Truncated = true
			return false
		}
		if byteBudget != nil && byteBudget.exceeded {
			res.Truncated = true
			return false
		}
		name := entry.Name()
		if shouldSkipMigrationEntry(name) {
			return true
		}
		childInfo, lErr := dirRoot.Lstat(name)
		if lErr != nil {
			if !errors.Is(lErr, fs.ErrNotExist) {
				res.Incomplete = true
			}
			return true
		}
		if isSymlinkOrReparse(childInfo) {
			return true
		}
		if childInfo.ModTime().After(res.ModTime) {
			res.ModTime = childInfo.ModTime()
		}
		if childInfo.IsDir() {
			subRoot, exists, unsafeLink, openErr := openRealSubroot(dirRoot, name)
			if unsafeLink || !exists || subRoot == nil {
				if openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist) {
					res.Incomplete = true
				}
				return true
			}
			if openErr != nil {
				if !errors.Is(openErr, fs.ErrNotExist) {
					res.Incomplete = true
				}
				return true
			}
			sub := scanMigratablePlaygroundTree(ctx, subRoot, depth+1, budget, byteBudget)
			_ = subRoot.Close()
			res.Bytes += sub.Bytes
			res.EntryCount += sub.EntryCount
			if sub.Truncated {
				res.Truncated = true
			}
			if sub.Cancelled {
				res.Cancelled = true
			}
			if sub.Incomplete {
				res.Incomplete = true
			}
			if sub.ModTime.After(res.ModTime) {
				res.ModTime = sub.ModTime
			}
			return !budget.truncated && !(byteBudget != nil && byteBudget.exceeded) && ctx.Err() == nil
		}
		if childInfo.Mode().IsRegular() {
			if byteBudget != nil && !byteBudget.consume(childInfo.Size()) {
				res.Truncated = true
				return false
			}
			res.Bytes += childInfo.Size()
			res.EntryCount++
		}
		return true
	})
	if trunc {
		res.Truncated = true
	}
	if ctx.Err() != nil || errors.Is(readErr, context.Canceled) || errors.Is(readErr, context.DeadlineExceeded) {
		res.Cancelled = true
		res.Truncated = true
	} else if readErr != nil && !errors.Is(readErr, fs.ErrNotExist) {
		res.Incomplete = true
	}
	return res
}

func inspectMigratablePlayground(ctx context.Context, cvRoot *os.Root, ctxDirName string, budget *scanBudget, byteBudget *migrationByteBudget) (hasFiles bool, errCodes []string) {
	if ctx.Err() != nil {
		return false, []string{MigrationErrCancelled}
	}
	pgRoot, exists, pgErr := openLegacyPlaygroundRoot(cvRoot, ctxDirName)
	if pgErr != nil {
		code := classifyMigrationErrorCode(pgErr)
		if code == MigrationErrCopyFailed {
			code = MigrationErrReadFailed
		}
		return false, []string{code}
	}
	if !exists || pgRoot == nil {
		return false, nil
	}
	defer func() { _ = pgRoot.Close() }()
	scan := scanMigratablePlaygroundTree(ctx, pgRoot, 0, budget, byteBudget)
	if ctx.Err() != nil || scan.Cancelled {
		errCodes = append(errCodes, MigrationErrCancelled)
	} else if scan.Truncated || budget.truncated || (byteBudget != nil && byteBudget.exceeded) {
		errCodes = append(errCodes, MigrationErrLimitExceeded)
	}
	if scan.Incomplete {
		errCodes = append(errCodes, MigrationErrReadFailed)
	}
	return scan.EntryCount > 0, errCodes
}

func createUniqueMigrationDir(parentRoot *os.Root, baseName string) (string, *os.Root, error) {
	for idx := 0; idx < 1000; idx++ {
		cand := baseName
		if idx > 0 {
			cand = fmt.Sprintf("%s-%d", baseName, idx)
		}
		err := parentRoot.Mkdir(cand, 0o755)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return "", nil, err
		}
		subRoot, exists, unsafeLink, openErr := openRealSubroot(parentRoot, cand)
		if unsafeLink {
			return "", nil, fmt.Errorf("%w: migration destination replaced with symlink", ErrUnsafeWorkspacePath)
		}
		if openErr != nil {
			return "", nil, openErr
		}
		if !exists || subRoot == nil {
			return "", nil, errors.New("migration destination directory unavailable")
		}
		return cand, subRoot, nil
	}
	return "", nil, errors.New("could not allocate unique migration directory")
}

func (s *Service) copyTreeRootSafe(
	ctx context.Context,
	srcRoot *os.Root,
	dstRoot *os.Root,
	depth int,
	budget *scanBudget,
	byteBudget *migrationByteBudget,
	res *AssistantWorkspaceMigrateResult,
) {
	if depth > maxMigrationDepth {
		budget.markTruncated()
		return
	}
	_, readErr := readRootDirBatched(ctx, srcRoot, budget, func(entry os.DirEntry) bool {
		if ctx.Err() != nil {
			appendMigrationError(res, MigrationErrCancelled)
			return false
		}
		if byteBudget.exceeded {
			return false
		}
		name := entry.Name()
		if shouldSkipMigrationEntry(name) {
			res.SkippedItems++
			return true
		}
		info, lErr := srcRoot.Lstat(name)
		if lErr != nil {
			if !errors.Is(lErr, fs.ErrNotExist) {
				code := classifyMigrationErrorCode(lErr)
				if code == MigrationErrCopyFailed {
					code = MigrationErrReadFailed
				}
				appendMigrationError(res, code)
			}
			res.SkippedItems++
			return true
		}
		if isSymlinkOrReparse(info) {
			res.SkippedItems++
			return true
		}
		if info.IsDir() {
			srcSub, exists, unsafeLink, openErr := openRealSubroot(srcRoot, name)
			if unsafeLink {
				res.SkippedItems++
				return true
			}
			if openErr != nil {
				code := classifyMigrationErrorCode(openErr)
				if code == MigrationErrCopyFailed {
					code = MigrationErrReadFailed
				}
				appendMigrationError(res, code)
				res.SkippedItems++
				return true
			}
			if !exists || srcSub == nil {
				res.SkippedItems++
				return true
			}
			defer func() { _ = srcSub.Close() }()

			if mkErr := dstRoot.Mkdir(name, 0o755); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
				appendMigrationError(res, classifyMigrationErrorCode(mkErr))
				res.SkippedItems++
				return true
			}
			dstSub, dstExists, dstUnsafe, dstErr := openRealSubroot(dstRoot, name)
			if dstUnsafe || dstErr != nil || !dstExists || dstSub == nil {
				if dstUnsafe {
					appendMigrationError(res, MigrationErrUnsafeLink)
				} else if dstErr != nil {
					appendMigrationError(res, classifyMigrationErrorCode(dstErr))
				} else {
					appendMigrationError(res, MigrationErrCopyFailed)
				}
				res.SkippedItems++
				return true
			}
			defer func() { _ = dstSub.Close() }()

			s.copyTreeRootSafe(ctx, srcSub, dstSub, depth+1, budget, byteBudget, res)
			return !budget.truncated && !byteBudget.exceeded && ctx.Err() == nil
		}
		if !info.Mode().IsRegular() {
			res.SkippedItems++
			return true
		}
		copiedBytes, copyErr := s.copyFileVerifiedRoot(ctx, srcRoot, dstRoot, name, info.Size(), byteBudget)
		if copyErr != nil {
			appendMigrationError(res, classifyMigrationErrorCode(copyErr))
			res.SkippedItems++
			if errors.Is(copyErr, ErrMigrationLimitExceeded) || errors.Is(copyErr, context.Canceled) || errors.Is(copyErr, context.DeadlineExceeded) {
				return false
			}
			return true
		}
		res.CopiedFiles++
		res.CopiedBytes += copiedBytes
		return true
	})
	if readErr != nil && !errors.Is(readErr, fs.ErrNotExist) {
		code := classifyMigrationErrorCode(readErr)
		if code == MigrationErrCopyFailed {
			code = MigrationErrReadFailed
		}
		appendMigrationError(res, code)
	}
}

func uniqueMigrationCandidateName(name string, idx int) string {
	if idx == 0 {
		return name
	}
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	if stem == "" {
		stem = name
		ext = ""
	}
	return fmt.Sprintf("%s-%d%s", stem, idx, ext)
}

func openPrivateMigrationTempFile(dstRoot *os.Root) (string, *os.File, error) {
	for range 32 {
		var nonce [16]byte
		if _, err := rand.Read(nonce[:]); err != nil {
			return "", nil, err
		}
		tmpName := ".linger-migrate-" + hex.EncodeToString(nonce[:]) + ".tmp"
		f, err := dstRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return "", nil, err
		}
		return tmpName, f, nil
	}
	return "", nil, errors.New("could not allocate private migration temp file")
}

// publishTempFileNoOverwrite atomically publishes tmpName into dstRoot without
// ever overwriting or removing any final filename: it uses os.Root.Link +
// Remove(tmpName), retrying with -1/-2 suffixes on EEXIST, and respects ctx.
// If the destination filesystem does not support hardlinks, it fails closed
// with ErrHardlinkUnsupported (cleaning up ONLY the private tmpName).
func (s *Service) publishTempFileNoOverwrite(ctx context.Context, dstRoot *os.Root, tmpName, desiredName string) (string, error) {
	_ = dstRoot.Chmod(tmpName, 0o644)
	for idx := 0; idx < 10_000; idx++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		cand := uniqueMigrationCandidateName(desiredName, idx)
		if s.onBeforePublishMigrationFile != nil {
			if hookErr := s.onBeforePublishMigrationFile(dstRoot, cand); hookErr != nil {
				return "", hookErr
			}
		}
		var linkErr error
		if s.disableHardlinkPublish {
			linkErr = errors.ErrUnsupported
		} else {
			linkErr = dstRoot.Link(tmpName, cand)
		}
		if linkErr == nil {
			_ = dstRoot.Remove(tmpName)
			return cand, nil
		}
		if errors.Is(linkErr, fs.ErrExist) {
			continue
		}
		if isHardlinkUnsupported(linkErr) {
			return "", fmt.Errorf("%w: %w", ErrHardlinkUnsupported, linkErr)
		}
		return "", linkErr
	}
	return "", fmt.Errorf("could not allocate unique filename for %q", desiredName)
}

func (s *Service) copyFileVerifiedRoot(
	ctx context.Context,
	srcRoot, dstRoot *os.Root,
	name string,
	expectedSize int64,
	byteBudget *migrationByteBudget,
) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	srcFile, err := srcRoot.Open(name)
	if err != nil {
		return 0, err
	}
	defer func() { _ = srcFile.Close() }()

	srcInfo, err := srcFile.Stat()
	if err != nil {
		return 0, err
	}
	if !srcInfo.Mode().IsRegular() {
		return 0, errors.New("source entry is not a regular file")
	}
	if srcInfo.Size() != expectedSize {
		expectedSize = srcInfo.Size()
	}
	if byteBudget != nil && byteBudget.remaining >= 0 && expectedSize > byteBudget.remaining {
		byteBudget.exceeded = true
		return 0, ErrMigrationLimitExceeded
	}

	tmpName, tmpFile, err := openPrivateMigrationTempFile(dstRoot)
	if err != nil {
		return 0, err
	}
	published := false
	defer func() {
		if !published {
			// Clean up ONLY our private hidden temp file; NEVER remove any final filename.
			_ = dstRoot.Remove(tmpName)
		}
	}()

	buf := make([]byte, migrationCopyChunkBytes)
	var written int64
	var copyErr error
	for {
		if err := ctx.Err(); err != nil {
			copyErr = err
			break
		}
		nr, rErr := srcFile.Read(buf)
		if nr > 0 {
			if !byteBudget.consume(int64(nr)) {
				copyErr = ErrMigrationLimitExceeded
				break
			}
			nw, wErr := tmpFile.Write(buf[:nr])
			written += int64(nw)
			if wErr != nil {
				copyErr = wErr
				break
			}
			if nw != nr {
				copyErr = io.ErrShortWrite
				break
			}
			if s.onMigrationChunkCopied != nil {
				if hookErr := s.onMigrationChunkCopied(int64(nw)); hookErr != nil {
					copyErr = hookErr
					break
				}
			}
		}
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			copyErr = rErr
			break
		}
	}

	var syncErr error
	if copyErr == nil {
		syncErr = tmpFile.Sync()
	}
	closeErr := tmpFile.Close()
	if copyErr != nil || syncErr != nil || closeErr != nil {
		return 0, errors.Join(copyErr, syncErr, closeErr)
	}
	if written != expectedSize {
		return 0, fmt.Errorf("byte count mismatch: wrote %d, expected %d", written, expectedSize)
	}
	tmpInfo, statErr := dstRoot.Lstat(tmpName)
	if statErr != nil || !tmpInfo.Mode().IsRegular() || tmpInfo.Size() != written {
		if statErr != nil {
			return 0, statErr
		}
		return 0, errors.New("staged migration file verification failed")
	}

	if _, pubErr := s.publishTempFileNoOverwrite(ctx, dstRoot, tmpName, name); pubErr != nil {
		return 0, pubErr
	}
	published = true
	return written, nil
}
