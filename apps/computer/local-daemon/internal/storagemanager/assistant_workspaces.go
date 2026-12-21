// Package storagemanager implements os.Root-confined Local Daemon disk
// accounting, allowlisted cleanup, and visible assistant workspace management.
package storagemanager

import (
	"context"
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
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	assistantWorkspacesStateFile = "assistant-workspaces.json"
	defaultAssistantsDirParent   = "LingerX"
	defaultAssistantsDirChild    = "Assistants"
	maxWorkspacePathLen          = 4096
	maxFolderNameRunes           = 48
	maxFolderNameUTF8Bytes       = 120
	maxMigrationDepth            = 16
	maxMigrationFiles            = 50_000
)

var (
	// ErrInvalidAgentID indicates an assistant identifier failed opaque ID checks.
	ErrInvalidAgentID = errors.New("invalid assistant id")
	// ErrUnsafeWorkspacePath indicates a requested assistant workspace path violates safety rules.
	ErrUnsafeWorkspacePath = errors.New("unsafe assistant workspace path")
	// ErrAssistantActive indicates an assistant has an active running task and cannot migrate now.
	ErrAssistantActive = errors.New("assistant has an active running task")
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
	DefaultRoot          string                   `json:"default_root"`
	EffectiveDefaultRoot string                   `json:"effective_default_root"`
	IsCustomDefaultRoot  bool                     `json:"is_custom_default_root"`
	Incomplete           bool                     `json:"incomplete"`
	Assistants           []AssistantWorkspaceItem `json:"assistants"`
}

// AssistantWorkspaceConfigUpdateRequest is accepted by PUT /v1/storage/assistant-workspaces/config.
type AssistantWorkspaceConfigUpdateRequest struct {
	SetDefaultRoot *string `json:"set_default_root,omitempty"`
	AgentID        string  `json:"agent_id,omitempty"`
	DisplayName    string  `json:"display_name,omitempty"`
	SetCustomPath  *string `json:"set_custom_path,omitempty"`
	EnsureAgent    bool    `json:"ensure_agent,omitempty"`
}

// AssistantWorkspaceMigrateRequest is accepted by POST /v1/storage/assistant-workspaces/migrate.
// Arbitrary paths are never accepted; only an opaque agent_id (and optional display_name
// for deterministic default folder naming) is allowed.
type AssistantWorkspaceMigrateRequest struct {
	AgentID     string `json:"agent_id"`
	DisplayName string `json:"display_name,omitempty"`
}

// AssistantWorkspaceMigrateResult is returned by POST /v1/storage/assistant-workspaces/migrate.
type AssistantWorkspaceMigrateResult struct {
	AgentID         string   `json:"agent_id"`
	DestinationPath string   `json:"destination_path"`
	CopiedFiles     int      `json:"copied_files"`
	CopiedBytes     int64    `json:"copied_bytes"`
	SkippedItems    int      `json:"skipped_items"`
	Errors          []string `json:"errors"`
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
	Version     int                                `json:"version"`
	DefaultRoot string                             `json:"default_root,omitempty"`
	Assistants  map[string]persistedAssistantEntry `json:"assistants,omitempty"`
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
	".teamhub":     {},
	".agents":      {},
	".claude":      {},
	".linger":      {},
	".git":         {},
	".venv":        {},
	"node_modules": {},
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
		cleaned = truncateFolderName(cleaned, maxFolderNameRunes-len("-folder"), maxFolderNameUTF8Bytes-len("-folder"))
		cleaned = strings.Trim(cleaned, ". ")
		if cleaned == "" {
			cleaned = "Assistant"
		}
		cleaned += "-folder"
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
	if err := validateWorkspacePathPolicy(resolved, platform, opts.HomeDir, opts.ProtectedPaths, opts.Env); err != nil {
		return err
	}
	// Also validate against canonicalized HomeDir when HomeDir itself is under a
	// platform symlink (e.g. /var -> /private/var on macOS).
	if opts.HomeDir != "" {
		if realHome, homeErr := filepath.EvalSymlinks(opts.HomeDir); homeErr == nil && realHome != "" && realHome != opts.HomeDir {
			if err := validateWorkspacePathPolicy(resolved, platform, realHome, opts.ProtectedPaths, opts.Env); err != nil {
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

// loadAssistantStateLocked initializes s.awState from <StateDirectory>/assistant-workspaces.json
// merged with initial config overrides (caller holds s.awMu).
func (s *Service) loadAssistantStateLocked() persistedAssistantWorkspaces {
	if s.awLoaded {
		return clonePersistedAssistantWorkspaces(s.awState)
	}
	state := persistedAssistantWorkspaces{
		Version:    1,
		Assistants: make(map[string]persistedAssistantEntry),
	}
	if stateDir := strings.TrimSpace(s.deps.StateDirectory); stateDir != "" {
		stateFile := filepath.Join(filepath.Clean(stateDir), assistantWorkspacesStateFile)
		if raw, err := privatefs.ReadFile(stateFile, 2*1024*1024); err == nil && len(raw) > 0 {
			var decoded persistedAssistantWorkspaces
			if json.Unmarshal(raw, &decoded) == nil {
				state.DefaultRoot = strings.TrimSpace(decoded.DefaultRoot)
				for agentID, entry := range decoded.Assistants {
					if !computerconfig.IsValidOpaqueAssistantID(agentID) {
						continue
					}
					state.Assistants[agentID] = entry
				}
			}
		}
	}
	// Seed from initial computerconfig when not already set in runtime state.
	if state.DefaultRoot == "" && strings.TrimSpace(s.deps.InitialDefaultAssistantWorkspaceRoot) != "" {
		state.DefaultRoot = filepath.Clean(strings.TrimSpace(s.deps.InitialDefaultAssistantWorkspaceRoot))
	}
	for agentID, ov := range s.deps.InitialAssistantWorkspaceOverrides {
		if !computerconfig.IsValidOpaqueAssistantID(agentID) {
			continue
		}
		entry := state.Assistants[agentID]
		if entry.CustomPath == "" && strings.TrimSpace(ov.CustomPath) != "" {
			entry.CustomPath = filepath.Clean(strings.TrimSpace(ov.CustomPath))
		}
		if entry.FolderName == "" && strings.TrimSpace(ov.FolderName) != "" && isSinglePathSegment(ov.FolderName) {
			entry.FolderName = strings.TrimSpace(ov.FolderName)
		}
		state.Assistants[agentID] = entry
	}
	s.awState = state
	s.awLoaded = true
	return clonePersistedAssistantWorkspaces(state)
}

func (s *Service) saveAssistantStateLocked(next persistedAssistantWorkspaces) error {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return ErrStateDirectoryMissing
	}
	if err := privatefs.EnsureDir(stateDir); err != nil {
		return err
	}
	next.Version = 1
	encoded, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	stateFile := filepath.Join(filepath.Clean(stateDir), assistantWorkspacesStateFile)
	if err := privatefs.WriteFile(stateFile, encoded, false); err != nil {
		return err
	}
	if configPath := strings.TrimSpace(s.deps.ConfigPath); configPath != "" {
		overrides := make(map[string]computerconfig.AssistantWorkspaceOverride, len(next.Assistants))
		for agentID, entry := range next.Assistants {
			if entry.CustomPath == "" && entry.FolderName == "" {
				continue
			}
			overrides[agentID] = computerconfig.AssistantWorkspaceOverride{
				CustomPath: entry.CustomPath,
				FolderName: entry.FolderName,
			}
		}
		if err := computerconfig.UpdateAssistantWorkspaces(configPath, next.DefaultRoot, overrides); err != nil {
			// Roll back state file failure visibility by surfacing error; caller sees failure.
			return err
		}
	}
	s.awState = clonePersistedAssistantWorkspaces(next)
	s.awLoaded = true
	return nil
}

func clonePersistedAssistantWorkspaces(src persistedAssistantWorkspaces) persistedAssistantWorkspaces {
	out := persistedAssistantWorkspaces{
		Version:     src.Version,
		DefaultRoot: src.DefaultRoot,
		Assistants:  make(map[string]persistedAssistantEntry, len(src.Assistants)),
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

// allocateFolderNameLocked returns an existing persisted folder name for
// agentID or computes a deterministic collision-free folder name and records
// it into state (returning changed=true when state was updated).
func allocateFolderNameLocked(state *persistedAssistantWorkspaces, agentID, displayName string) (folderName string, changed bool) {
	if state.Assistants == nil {
		state.Assistants = make(map[string]persistedAssistantEntry)
	}
	entry := state.Assistants[agentID]
	if entry.DisplayName == "" && strings.TrimSpace(displayName) != "" {
		entry.DisplayName = strings.TrimSpace(displayName)
		changed = true
	} else if strings.TrimSpace(displayName) != "" && entry.DisplayName != strings.TrimSpace(displayName) {
		entry.DisplayName = strings.TrimSpace(displayName)
		changed = true
	}
	if entry.FolderName != "" && isSinglePathSegment(entry.FolderName) {
		if changed {
			state.Assistants[agentID] = entry
		}
		return entry.FolderName, changed
	}
	baseSource := displayName
	if strings.TrimSpace(baseSource) == "" {
		baseSource = entry.DisplayName
	}
	if strings.TrimSpace(baseSource) == "" {
		baseSource = agentID
	}
	base := SanitizeAssistantFolderName(baseSource)
	claimedByOther := func(cand string) bool {
		for otherID, other := range state.Assistants {
			if otherID == agentID || other.FolderName == "" {
				continue
			}
			if strings.EqualFold(other.FolderName, cand) {
				return true
			}
		}
		return false
	}
	chosen := base
	if claimedByOther(chosen) {
		for hashLen := 6; hashLen <= 16; hashLen += 2 {
			suffix := "-" + stableShortAgentHash(agentID, hashLen)
			trimmedBase := truncateFolderName(base, maxFolderNameRunes-len(suffix), maxFolderNameUTF8Bytes-len(suffix))
			trimmedBase = strings.Trim(trimmedBase, ". ")
			if trimmedBase == "" {
				trimmedBase = "Assistant"
			}
			cand := trimmedBase + suffix
			if !claimedByOther(cand) {
				chosen = cand
				break
			}
		}
	}
	entry.FolderName = chosen
	state.Assistants[agentID] = entry
	return chosen, true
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

// ResolveOrCreateAssistantWorkspaceForNewContext resolves and safely creates
// the visible workspace directory for a newly created execution context of
// agentID. Existing contexts keep their previously bound path and never call
// this function, preserving "cut-new, never disrupt active/existing contexts".
func (s *Service) ResolveOrCreateAssistantWorkspaceForNewContext(agentID string) (string, error) {
	if !computerconfig.IsValidOpaqueAssistantID(agentID) {
		return "", fmt.Errorf("%w: %q", ErrInvalidAgentID, agentID)
	}
	s.awMu.Lock()
	state := s.loadAssistantStateLocked()
	folderName, changed := allocateFolderNameLocked(&state, agentID, "")
	effectivePath, _, _ := resolveEffectivePathForAssistant(state, s.builtInDefaultAssistantRoot(), agentID, folderName)
	valOpts := s.workspaceValidationOptions()
	created, err := ensureRealDirectorySafe(effectivePath, valOpts)
	if err != nil {
		s.awMu.Unlock()
		return "", err
	}
	if changed {
		if saveErr := s.saveAssistantStateLocked(state); saveErr != nil {
			s.awMu.Unlock()
			return "", saveErr
		}
	}
	s.awMu.Unlock()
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
	now := s.deps.Now()
	builtInDefault := s.builtInDefaultAssistantRoot()

	s.awMu.Lock()
	state := s.loadAssistantStateLocked()
	s.awMu.Unlock()

	effectiveDefaultRoot, isCustomDefault := effectiveDefaultRootFromState(state, builtInDefault)

	ops, residents, active := s.activeSnapshot()
	activeAgentIDs := make(map[string]struct{}, len(ops)+len(residents))
	for _, op := range ops {
		if id := strings.TrimSpace(op.AgentID); id != "" {
			activeAgentIDs[id] = struct{}{}
		}
	}
	for _, res := range residents {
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

	for _, agentID := range sortedAgentIDs {
		entry := state.Assistants[agentID]
		folderName := entry.FolderName
		if folderName == "" || !isSinglePathSegment(folderName) {
			// Compute read-only deterministic preview name without mutating state during GET.
			previewState := clonePersistedAssistantWorkspaces(state)
			folderName, _ = allocateFolderNameLocked(&previewState, agentID, entry.DisplayName)
		}
		effectivePath, isCustomOverride, customPath := resolveEffectivePathForAssistant(state, builtInDefault, agentID, folderName)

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
		if !isAgentActive && (legacyLocked || active.matchesPathOrName(effectivePath, agentID)) {
			isAgentActive = true
		}

		items = append(items, AssistantWorkspaceItem{
			AgentID:          agentID,
			DisplayName:      entry.DisplayName,
			FolderName:       folderName,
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
		DefaultRoot:          builtInDefault,
		EffectiveDefaultRoot: effectiveDefaultRoot,
		IsCustomDefaultRoot:  isCustomDefault,
		Incomplete:           summaryIncomplete,
		Assistants:           items,
	}, nil
}

// UpdateAssistantWorkspaceConfig atomically updates the global default root
// and/or a single assistant's custom workspace override after strict path and
// opaque ID validation. Existing contexts are never modified or disrupted.
func (s *Service) UpdateAssistantWorkspaceConfig(
	ctx context.Context,
	req AssistantWorkspaceConfigUpdateRequest,
) (AssistantWorkspacesSummary, error) {
	if strings.TrimSpace(s.deps.StateDirectory) == "" {
		return AssistantWorkspacesSummary{}, ErrStateDirectoryMissing
	}
	if req.SetDefaultRoot == nil && req.SetCustomPath == nil && !req.EnsureAgent {
		return AssistantWorkspacesSummary{}, ErrInvalidRequest
	}
	if (req.SetCustomPath != nil || req.EnsureAgent) && !computerconfig.IsValidOpaqueAssistantID(req.AgentID) {
		return AssistantWorkspacesSummary{}, fmt.Errorf("%w: %q", ErrInvalidAgentID, req.AgentID)
	}
	if req.AgentID != "" && !computerconfig.IsValidOpaqueAssistantID(req.AgentID) {
		return AssistantWorkspacesSummary{}, fmt.Errorf("%w: %q", ErrInvalidAgentID, req.AgentID)
	}

	valOpts := s.workspaceValidationOptions()
	builtInDefault := s.builtInDefaultAssistantRoot()

	s.awMu.Lock()
	state := s.loadAssistantStateLocked()

	if req.SetDefaultRoot != nil {
		rawRoot := strings.TrimSpace(*req.SetDefaultRoot)
		if rawRoot == "" {
			state.DefaultRoot = ""
			if builtInDefault != "" {
				if _, err := ensureRealDirectorySafe(builtInDefault, valOpts); err != nil {
					s.awMu.Unlock()
					return AssistantWorkspacesSummary{}, err
				}
			}
		} else {
			cleanRoot, err := ensureRealDirectorySafe(rawRoot, valOpts)
			if err != nil {
				s.awMu.Unlock()
				return AssistantWorkspacesSummary{}, err
			}
			if builtInDefault != "" && samePathForPlatform(cleanRoot, filepath.Clean(builtInDefault), runtime.GOOS) {
				state.DefaultRoot = ""
			} else {
				state.DefaultRoot = cleanRoot
			}
		}
	}

	if req.AgentID != "" && (req.SetCustomPath != nil || req.EnsureAgent) {
		folderName, _ := allocateFolderNameLocked(&state, req.AgentID, req.DisplayName)
		entry := state.Assistants[req.AgentID]
		if req.SetCustomPath != nil {
			rawCustom := strings.TrimSpace(*req.SetCustomPath)
			if rawCustom == "" {
				entry.CustomPath = ""
				state.Assistants[req.AgentID] = entry
				effectivePath, _, _ := resolveEffectivePathForAssistant(state, builtInDefault, req.AgentID, folderName)
				if _, err := ensureRealDirectorySafe(effectivePath, valOpts); err != nil {
					s.awMu.Unlock()
					return AssistantWorkspacesSummary{}, err
				}
			} else {
				cleanCustom, err := ensureRealDirectorySafe(rawCustom, valOpts)
				if err != nil {
					s.awMu.Unlock()
					return AssistantWorkspacesSummary{}, err
				}
				entry.CustomPath = cleanCustom
				state.Assistants[req.AgentID] = entry
			}
		} else if req.EnsureAgent {
			effectivePath, _, _ := resolveEffectivePathForAssistant(state, builtInDefault, req.AgentID, folderName)
			if _, err := ensureRealDirectorySafe(effectivePath, valOpts); err != nil {
				s.awMu.Unlock()
				return AssistantWorkspacesSummary{}, err
			}
		}
	}

	if err := s.saveAssistantStateLocked(state); err != nil {
		s.awMu.Unlock()
		return AssistantWorkspacesSummary{}, err
	}
	s.awMu.Unlock()

	return s.AssistantWorkspacesSummary(ctx)
}

// MigrateAssistantLegacyOutputs safely copies user-visible files from an
// assistant's legacy <StateDirectory>/context-views/*/workspace/playground
// folders into <assistantVisibleFolder>/Migrated-<YYYYMMDD-HHMMSS>/ with
// active-task locking, os.Root confinement, non-overwrite collision suffixes,
// and per-file byte verification. Source directories are NEVER deleted.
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

	if s.isAgentCurrentlyActive(req.AgentID) {
		return AssistantWorkspaceMigrateResult{}, ErrAssistantActive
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
	for _, snap := range snapshots {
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

	// Resolve and ensure the destination visible workspace directory.
	s.awMu.Lock()
	state := s.loadAssistantStateLocked()
	folderName, changed := allocateFolderNameLocked(&state, req.AgentID, req.DisplayName)
	effectivePath, _, _ := resolveEffectivePathForAssistant(state, s.builtInDefaultAssistantRoot(), req.AgentID, folderName)
	valOpts := s.workspaceValidationOptions()
	cleanDestParent, err := ensureRealDirectorySafe(effectivePath, valOpts)
	if err != nil {
		s.awMu.Unlock()
		return AssistantWorkspaceMigrateResult{}, err
	}
	if changed {
		if saveErr := s.saveAssistantStateLocked(state); saveErr != nil {
			s.awMu.Unlock()
			return AssistantWorkspaceMigrateResult{}, saveErr
		}
	}
	s.awMu.Unlock()

	// Re-check active operations right before touching disk.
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
		return AssistantWorkspaceMigrateResult{
			AgentID: req.AgentID,
			Errors:  []string{},
		}, nil
	}
	defer func() { _ = cvRoot.Close() }()

	contextNames := legacyContextDirNames(cleanStateDir, agentContexts)
	if len(contextNames) == 0 {
		return AssistantWorkspaceMigrateResult{
			AgentID: req.AgentID,
			Errors:  []string{},
		}, nil
	}

	// Check if there is at least one migratable entry before creating Migrated-*.
	budget := newScanBudget(maxMigrationFiles)
	hasAnyFile := false
	for _, ctxDirName := range contextNames {
		if ctxHasMigratablePlaygroundFiles(ctx, cvRoot, ctxDirName, budget) {
			hasAnyFile = true
			break
		}
	}
	if !hasAnyFile {
		return AssistantWorkspaceMigrateResult{
			AgentID: req.AgentID,
			Errors:  []string{},
		}, nil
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

	res := AssistantWorkspaceMigrateResult{
		AgentID:         req.AgentID,
		DestinationPath: filepath.Join(cleanDestParent, migName),
		Errors:          []string{},
	}

	copyBudget := newScanBudget(maxMigrationFiles)
	for _, ctxDirName := range contextNames {
		if ctx.Err() != nil {
			res.Errors = append(res.Errors, ctx.Err().Error())
			break
		}
		if s.isAgentCurrentlyActive(req.AgentID) {
			res.Errors = append(res.Errors, ErrAssistantActive.Error())
			break
		}
		pgRoot, ok := openLegacyPlaygroundRoot(cvRoot, ctxDirName)
		if !ok || pgRoot == nil {
			continue
		}
		copyTreeRootSafe(ctx, pgRoot, migRoot, 0, copyBudget, &res)
		_ = pgRoot.Close()
	}

	if copyBudget.truncated {
		res.Errors = append(res.Errors, "migration entry limit reached; some remaining files were skipped")
	}

	if len(res.Errors) == 0 && res.CopiedFiles > 0 {
		s.awMu.Lock()
		latest := s.loadAssistantStateLocked()
		entry := latest.Assistants[req.AgentID]
		entry.LastMigratedAtMs = s.deps.Now().UnixMilli()
		entry.LastMigratedTo = res.DestinationPath
		latest.Assistants[req.AgentID] = entry
		_ = s.saveAssistantStateLocked(latest)
		s.awMu.Unlock()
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

func openLegacyPlaygroundRoot(cvRoot *os.Root, ctxDirName string) (*os.Root, bool) {
	ctxRoot, exists, unsafeLink, err := openRealSubroot(cvRoot, ctxDirName)
	if err != nil || unsafeLink || !exists || ctxRoot == nil {
		return nil, false
	}
	wsRoot, wsExists, wsUnsafe, wsErr := openRealSubroot(ctxRoot, "workspace")
	_ = ctxRoot.Close()
	if wsErr != nil || wsUnsafe || !wsExists || wsRoot == nil {
		return nil, false
	}
	pgRoot, pgExists, pgUnsafe, pgErr := openRealSubroot(wsRoot, "playground")
	_ = wsRoot.Close()
	if pgErr != nil || pgUnsafe || !pgExists || pgRoot == nil {
		return nil, false
	}
	return pgRoot, true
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
		pgRoot, ok := openLegacyPlaygroundRoot(cvRoot, ctxDirName)
		if !ok || pgRoot == nil {
			continue
		}
		sub := scanMigratablePlaygroundTree(ctx, pgRoot, 0, budget)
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

func scanMigratablePlaygroundTree(ctx context.Context, dirRoot *os.Root, depth int, budget *scanBudget) treeScanResult {
	var res treeScanResult
	res.Exists = true
	if depth > maxMigrationDepth {
		budget.markTruncated()
		res.Truncated = true
		return res
	}
	trunc, readErr := readRootDirBatched(ctx, dirRoot, budget, func(entry os.DirEntry) bool {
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
				return true
			}
			if openErr != nil {
				if !errors.Is(openErr, fs.ErrNotExist) {
					res.Incomplete = true
				}
				return true
			}
			sub := scanMigratablePlaygroundTree(ctx, subRoot, depth+1, budget)
			_ = subRoot.Close()
			res.Bytes += sub.Bytes
			res.EntryCount += sub.EntryCount
			if sub.Truncated {
				res.Truncated = true
			}
			if sub.Incomplete {
				res.Incomplete = true
			}
			if sub.ModTime.After(res.ModTime) {
				res.ModTime = sub.ModTime
			}
			return !budget.truncated && ctx.Err() == nil
		}
		if childInfo.Mode().IsRegular() {
			res.Bytes += childInfo.Size()
			res.EntryCount++
		}
		return true
	})
	if trunc {
		res.Truncated = true
	}
	if readErr != nil && !errors.Is(readErr, fs.ErrNotExist) {
		res.Incomplete = true
	}
	return res
}

func ctxHasMigratablePlaygroundFiles(ctx context.Context, cvRoot *os.Root, ctxDirName string, budget *scanBudget) bool {
	pgRoot, ok := openLegacyPlaygroundRoot(cvRoot, ctxDirName)
	if !ok || pgRoot == nil {
		return false
	}
	defer func() { _ = pgRoot.Close() }()
	scan := scanMigratablePlaygroundTree(ctx, pgRoot, 0, budget)
	return scan.EntryCount > 0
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

func copyTreeRootSafe(
	ctx context.Context,
	srcRoot *os.Root,
	dstRoot *os.Root,
	depth int,
	budget *scanBudget,
	res *AssistantWorkspaceMigrateResult,
) {
	if depth > maxMigrationDepth {
		budget.markTruncated()
		return
	}
	_, readErr := readRootDirBatched(ctx, srcRoot, budget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if shouldSkipMigrationEntry(name) {
			res.SkippedItems++
			return true
		}
		info, lErr := srcRoot.Lstat(name)
		if lErr != nil {
			if !errors.Is(lErr, fs.ErrNotExist) {
				res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", name, lErr))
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
			if unsafeLink || !exists || srcSub == nil {
				res.SkippedItems++
				return true
			}
			if openErr != nil {
				res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", name, openErr))
				res.SkippedItems++
				return true
			}
			defer func() { _ = srcSub.Close() }()

			if mkErr := dstRoot.Mkdir(name, 0o755); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
				res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", name, mkErr))
				res.SkippedItems++
				return true
			}
			dstSub, dstExists, dstUnsafe, dstErr := openRealSubroot(dstRoot, name)
			if dstUnsafe || dstErr != nil || !dstExists || dstSub == nil {
				if dstErr != nil {
					res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", name, dstErr))
				} else {
					res.Errors = append(res.Errors, fmt.Sprintf("%s: destination directory is unsafe or occupied by a file", name))
				}
				res.SkippedItems++
				return true
			}
			defer func() { _ = dstSub.Close() }()

			copyTreeRootSafe(ctx, srcSub, dstSub, depth+1, budget, res)
			return !budget.truncated && ctx.Err() == nil
		}
		if !info.Mode().IsRegular() {
			res.SkippedItems++
			return true
		}
		copiedBytes, copyErr := copyFileVerifiedRoot(srcRoot, dstRoot, name, info.Size())
		if copyErr != nil {
			res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", name, copyErr))
			res.SkippedItems++
			return true
		}
		res.CopiedFiles++
		res.CopiedBytes += copiedBytes
		return true
	})
	if readErr != nil && !errors.Is(readErr, fs.ErrNotExist) {
		res.Errors = append(res.Errors, readErr.Error())
	}
}

func openUniqueDestFile(dstRoot *os.Root, name string) (string, *os.File, error) {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	if stem == "" {
		stem = name
		ext = ""
	}
	for idx := 0; idx < 10_000; idx++ {
		cand := name
		if idx > 0 {
			cand = fmt.Sprintf("%s-%d%s", stem, idx, ext)
		}
		f, err := dstRoot.OpenFile(cand, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return "", nil, err
		}
		return cand, f, nil
	}
	return "", nil, fmt.Errorf("could not allocate unique filename for %q", name)
}

func copyFileVerifiedRoot(srcRoot, dstRoot *os.Root, name string, expectedSize int64) (int64, error) {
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

	dstName, dstFile, err := openUniqueDestFile(dstRoot, name)
	if err != nil {
		return 0, err
	}
	written, copyErr := io.Copy(dstFile, srcFile)
	syncErr := dstFile.Sync()
	closeErr := dstFile.Close()
	if copyErr != nil || syncErr != nil || closeErr != nil {
		_ = dstRoot.Remove(dstName)
		return 0, errors.Join(copyErr, syncErr, closeErr)
	}
	if written != expectedSize {
		_ = dstRoot.Remove(dstName)
		return 0, fmt.Errorf("byte count mismatch: wrote %d, expected %d", written, expectedSize)
	}
	dstInfo, statErr := dstRoot.Lstat(dstName)
	if statErr != nil || !dstInfo.Mode().IsRegular() || dstInfo.Size() != written {
		_ = dstRoot.Remove(dstName)
		if statErr != nil {
			return 0, statErr
		}
		return 0, errors.New("destination verification failed after copy")
	}
	return written, nil
}
