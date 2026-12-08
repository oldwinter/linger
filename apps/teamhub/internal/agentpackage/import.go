package agentpackage

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
)

const (
	maxArchivePathDepth               = 16
	minTotalBytesForArchiveRatioCheck = 64 * 1024
)

var forbiddenSecretJSONKeys = map[string]bool{
	"secret":            true,
	"secrets":           true,
	"token":             true,
	"tokens":            true,
	"access_token":      true,
	"refresh_token":     true,
	"auth_token":        true,
	"session_token":     true,
	"bot_token":         true,
	"bearer":            true,
	"bearer_token":      true,
	"oauth":             true,
	"oauth_token":       true,
	"api_key":           true,
	"apikey":            true,
	"x_api_key":         true,
	"api_token":         true,
	"api_secret":        true,
	"client_secret":     true,
	"app_secret":        true,
	"access_key":        true,
	"secret_key":        true,
	"secret_access_key": true,
	"signing_key":       true,
	"encryption_key":    true,
	"master_key":        true,
	"private_key":       true,
	"password":          true,
	"passwd":            true,
	"authorization":     true,
	"cookie":            true,
	"cookies":           true,
	"headers":           true,
	"secret_headers":    true,
	"env":               true,
	"secret_env":        true,
	"credentials":       true,
	"credential":        true,
	"webhook_secret":    true,
	"signing_secret":    true,
	"command":           true,
	"args":              true,
	"precheck_command":  true,
}

var sensitiveArchiveDirNames = map[string]bool{
	".git":        true,
	".ssh":        true,
	".aws":        true,
	".gnupg":      true,
	"credentials": true,
	"secrets":     true,
	"tokens":      true,
	"vault":       true,
	"keychain":    true,
	"mcp-tokens":  true,
}

var sensitiveArchiveExtensions = []string{
	".env", ".pem", ".key", ".p12", ".pfx", ".jks", ".crt", ".cer", ".der",
	".sqlite", ".sqlite3", ".db", ".kdbx", ".netrc", ".npmrc", ".pypirc",
}

var sensitiveArchiveNameSubstrings = []string{
	"secret", "token", "credential", "password", "passwd", "id_rsa", "id_ed25519", "auth.json",
}

// ParseAndValidateArchive safely extracts and validates a .linger-agent.zip
// archive against zip-slip, symlinks, zip bombs, sensitive filenames, unknown
// schema versions, secret-bearing JSON fields, and embedded credentials.
func ParseAndValidateArchive(data []byte, limits Limits) (ParsedPackage, error) {
	defaults := DefaultLimits()
	if limits.MaxArchiveBytes <= 0 {
		limits.MaxArchiveBytes = defaults.MaxArchiveBytes
	}
	if limits.MaxUncompressedBytes <= 0 {
		limits.MaxUncompressedBytes = defaults.MaxUncompressedBytes
	}
	if limits.MaxFileBytes <= 0 {
		limits.MaxFileBytes = defaults.MaxFileBytes
	}
	if limits.MaxFiles <= 0 {
		limits.MaxFiles = defaults.MaxFiles
	}
	if limits.MaxCompressionRatio == 0 {
		limits.MaxCompressionRatio = defaults.MaxCompressionRatio
	}
	if len(data) == 0 {
		return ParsedPackage{}, fmt.Errorf("%w: archive is empty", ErrInvalidArchive)
	}
	if int64(len(data)) > limits.MaxArchiveBytes {
		return ParsedPackage{}, fmt.Errorf("%w: compressed archive exceeds %d bytes", ErrArchiveTooLarge, limits.MaxArchiveBytes)
	}
	if !looksLikeZIP(data) {
		return ParsedPackage{}, fmt.Errorf("%w: file is not a valid ZIP archive", ErrInvalidArchive)
	}

	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return ParsedPackage{}, fmt.Errorf("%w: %w", ErrInvalidArchive, err)
	}
	if len(zr.File) == 0 {
		return ParsedPackage{}, fmt.Errorf("%w: archive has no entries", ErrInvalidArchive)
	}
	maxEntries := limits.MaxFiles * 4
	if len(zr.File) > maxEntries {
		return ParsedPackage{}, fmt.Errorf("%w: archive entry count exceeds %d", ErrArchiveTooLarge, maxEntries)
	}

	files := make(map[string][]byte, len(zr.File))
	folded := make(map[string]struct{}, len(zr.File))
	var totalBytes int64
	regularFiles := 0

	for _, entry := range zr.File {
		isDir := strings.HasSuffix(entry.Name, "/")
		mode := entry.Mode()
		if mode&os.ModeSymlink != 0 {
			return ParsedPackage{}, fmt.Errorf("%w: symlink entry %q is forbidden", ErrUnsafeArchivePath, entry.Name)
		}
		if (!isDir && !mode.IsRegular()) || (isDir && mode&os.ModeType != 0 && !mode.IsDir()) {
			return ParsedPackage{}, fmt.Errorf("%w: special file entry %q is forbidden", ErrUnsafeArchivePath, entry.Name)
		}
		normPath, err := normalizeSafeRelativePath(entry.Name)
		if err != nil {
			return ParsedPackage{}, err
		}
		if strings.Count(normPath, "/")+1 > maxArchivePathDepth {
			return ParsedPackage{}, fmt.Errorf("%w: path %q exceeds maximum nesting depth %d", ErrUnsafeArchivePath, normPath, maxArchivePathDepth)
		}
		if isDir {
			if entry.UncompressedSize64 > 0 || entry.CompressedSize64 > 0 {
				return ParsedPackage{}, fmt.Errorf("%w: directory entry %q must not carry payload", ErrInvalidArchive, normPath)
			}
			if isSensitiveArchivePath(normPath + "/placeholder") {
				return ParsedPackage{}, fmt.Errorf("%w: sensitive directory %q is blocked", ErrUnsafeArchivePath, normPath)
			}
			continue
		}
		regularFiles++
		if regularFiles > limits.MaxFiles {
			return ParsedPackage{}, fmt.Errorf("%w: archive contains more than %d files", ErrArchiveTooLarge, limits.MaxFiles)
		}
		lower := strings.ToLower(normPath)
		if _, dup := folded[lower]; dup {
			return ParsedPackage{}, fmt.Errorf("%w: duplicate or case-colliding path %q", ErrUnsafeArchivePath, normPath)
		}
		folded[lower] = struct{}{}

		if isSensitiveArchivePath(normPath) {
			return ParsedPackage{}, fmt.Errorf("%w: sensitive file %q is blocked", ErrUnsafeArchivePath, normPath)
		}
		if !isAllowedPackagePath(normPath) {
			return ParsedPackage{}, fmt.Errorf("%w: path %q is outside the declarative Agent package layout", ErrUnsafeArchivePath, normPath)
		}
		if entry.CompressedSize64 > uint64(len(data)) {
			return ParsedPackage{}, fmt.Errorf("%w: entry %q declares compressed size exceeding archive size", ErrInvalidArchive, normPath)
		}
		if entry.UncompressedSize64 > uint64(limits.MaxFileBytes) || entry.UncompressedSize64 > uint64(limits.MaxUncompressedBytes) {
			return ParsedPackage{}, fmt.Errorf("%w: entry %q exceeds maximum file size", ErrArchiveTooLarge, normPath)
		}
		if isExcessiveCompressionRatio(entry.CompressedSize64, entry.UncompressedSize64, limits.MaxCompressionRatio) {
			return ParsedPackage{}, fmt.Errorf("%w: entry %q exceeds compression ratio limit", ErrArchiveTooLarge, normPath)
		}

		readLimit := min(limits.MaxFileBytes, limits.MaxUncompressedBytes-totalBytes)
		content, err := readBoundedZIPEntry(entry, readLimit)
		if err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: %w", ErrArchiveTooLarge, err)
		}
		// Re-check compression ratio against actual decompressed byte count so
		// spoofed central-directory UncompressedSize64 headers cannot hide zip bombs.
		if isExcessiveCompressionRatio(entry.CompressedSize64, uint64(len(content)), limits.MaxCompressionRatio) {
			return ParsedPackage{}, fmt.Errorf("%w: entry %q exceeds actual compression ratio limit", ErrArchiveTooLarge, normPath)
		}
		if int64(len(content)) > limits.MaxUncompressedBytes-totalBytes {
			return ParsedPackage{}, fmt.Errorf("%w: total uncompressed size exceeds %d bytes", ErrArchiveTooLarge, limits.MaxUncompressedBytes)
		}
		totalBytes += int64(len(content))
		// Also enforce an aggregate compression ratio against the real compressed
		// archive byte size so overlapping local headers or inflated central-directory
		// CompressedSize64 fields cannot bypass per-entry zip-bomb detection.
		if totalBytes >= minTotalBytesForArchiveRatioCheck &&
			isExcessiveCompressionRatio(uint64(len(data)), uint64(totalBytes), limits.MaxCompressionRatio) {
			return ParsedPackage{}, fmt.Errorf("%w: archive aggregate compression ratio exceeds limit", ErrArchiveTooLarge)
		}
		if bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
			return ParsedPackage{}, fmt.Errorf("%w: entry %q must be valid UTF-8 text without binary NUL bytes", ErrInvalidArchive, normPath)
		}
		files[normPath] = content
	}

	// Ensure no file path collides with a parent directory of another file.
	for filePath := range files {
		for parent := path.Dir(filePath); parent != "."; parent = path.Dir(parent) {
			if _, conflict := folded[strings.ToLower(parent)]; conflict {
				return ParsedPackage{}, fmt.Errorf("%w: path %q conflicts with file %q", ErrUnsafeArchivePath, filePath, parent)
			}
		}
	}

	manifestRaw, ok := files[ManifestFilename]
	if !ok {
		return ParsedPackage{}, fmt.Errorf("%w: missing required %s", ErrInvalidArchive, ManifestFilename)
	}
	if err := rejectSecretBearingJSONKeys(ManifestFilename, manifestRaw); err != nil {
		return ParsedPackage{}, err
	}
	var manifest Manifest
	if err := decodeStrictJSONObject(manifestRaw, &manifest); err != nil {
		return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, ManifestFilename, err)
	}
	if !SupportedSchemaVersion(strings.TrimSpace(manifest.SchemaVersion)) {
		return ParsedPackage{}, fmt.Errorf("%w: %q (supported: %s, %s)", ErrUnsupportedSchemaVersion, manifest.SchemaVersion, SchemaVersionV1, SchemaVersion)
	}
	if strings.TrimSpace(manifest.PackageKind) != PackageKind {
		return ParsedPackage{}, fmt.Errorf("%w: unexpected package_kind %q", ErrInvalidArchive, manifest.PackageKind)
	}
	manifest.Agent.Name = strings.TrimSpace(manifest.Agent.Name)
	manifest.Agent.Description = strings.TrimSpace(manifest.Agent.Description)
	manifest.Agent.AvatarKey = strings.TrimSpace(manifest.Agent.AvatarKey)
	if manifest.Agent.Name == "" || utf8.RuneCountInString(manifest.Agent.Name) > MaxAgentNameRunes {
		return ParsedPackage{}, fmt.Errorf("%w: manifest agent.name must be 1 to %d characters", ErrInvalidArchive, MaxAgentNameRunes)
	}
	if utf8.RuneCountInString(manifest.Agent.Description) > MaxAgentDescriptionRunes {
		return ParsedPackage{}, fmt.Errorf("%w: manifest agent.description exceeds %d characters", ErrInvalidArchive, MaxAgentDescriptionRunes)
	}
	tagline, err := validateTagline(manifest.Agent.Tagline)
	if err != nil {
		return ParsedPackage{}, err
	}
	demoPrompts, err := validateDemoPrompts(manifest.Agent.DemoPrompts)
	if err != nil {
		return ParsedPackage{}, err
	}
	manifest.Agent.Tagline = tagline
	manifest.Agent.DemoPrompts = demoPrompts

	soulRaw, ok := files[SoulFilename]
	if !ok {
		return ParsedPackage{}, fmt.Errorf("%w: missing required %s", ErrInvalidArchive, SoulFilename)
	}
	soul := strings.TrimSpace(string(soulRaw))
	if soul == "" || utf8.RuneCountInString(soul) > MaxSoulRunes {
		return ParsedPackage{}, fmt.Errorf("%w: %s must be 1 to %d characters", ErrInvalidArchive, SoulFilename, MaxSoulRunes)
	}

	// Hard secret scan across EVERY file inside the imported archive.
	findings := ScanFiles(files)
	if len(findings) > 0 {
		return ParsedPackage{
			Blocked:  true,
			Findings: findings,
			Manifest: manifest,
		}, nil
	}

	// Parse optional memory files.
	memoryMarkdown := ""
	if rawMem, exists := files[MemoryFilename]; exists {
		memoryMarkdown = strings.TrimSpace(string(rawMem))
		if len(memoryMarkdown) > MaxMemoryBytes {
			return ParsedPackage{}, fmt.Errorf("%w: %s exceeds maximum size", ErrArchiveTooLarge, MemoryFilename)
		}
	}
	memoryFiles := make([]MemoryFile, 0)
	for filePath, raw := range files {
		if strings.HasPrefix(filePath, "memory/") {
			body := strings.TrimSpace(string(raw))
			if len(body) > MaxMemoryBytes {
				return ParsedPackage{}, fmt.Errorf("%w: %s exceeds maximum size", ErrArchiveTooLarge, filePath)
			}
			if body != "" {
				memoryFiles = append(memoryFiles, MemoryFile{Path: filePath, Content: body})
			}
		}
	}
	slices.SortFunc(memoryFiles, func(a, b MemoryFile) int { return strings.Compare(a.Path, b.Path) })

	// Parse optional skills under skills/<name>/...
	skillBuckets := make(map[string]map[string][]byte)
	for filePath, raw := range files {
		if !strings.HasPrefix(filePath, "skills/") {
			continue
		}
		rest := strings.TrimPrefix(filePath, "skills/")
		skillName, relPath, hasSlash := strings.Cut(rest, "/")
		if !hasSlash || !safeSkillDirPattern.MatchString(skillName) || relPath == "" {
			return ParsedPackage{}, fmt.Errorf("%w: invalid skill path %q", ErrUnsafeArchivePath, filePath)
		}
		if skillBuckets[skillName] == nil {
			skillBuckets[skillName] = make(map[string][]byte)
		}
		skillBuckets[skillName][relPath] = raw
	}
	skills := make([]SkillEntry, 0, len(skillBuckets))
	for skillName, bucket := range skillBuckets {
		if _, hasSkillMD := bucket["SKILL.md"]; !hasSkillMD {
			return ParsedPackage{}, fmt.Errorf("%w: skill %q is missing SKILL.md", ErrInvalidArchive, skillName)
		}
		skills = append(skills, SkillEntry{Name: skillName, Files: bucket})
	}
	slices.SortFunc(skills, func(a, b SkillEntry) int { return strings.Compare(a.Name, b.Name) })

	stripped := append([]StrippedItem(nil), manifest.Stripped...)
	warnings := make([]string, 0)

	// Parse optional schedules.json — force enabled=false on every entry.
	schedules := make([]ScheduleEntry, 0)
	if rawSched, exists := files[SchedulesFilename]; exists {
		if err := rejectSecretBearingJSONKeys(SchedulesFilename, rawSched); err != nil {
			return ParsedPackage{}, err
		}
		var decoded []ScheduleEntry
		if err := decodeStrictJSONValue(rawSched, &decoded); err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, SchedulesFilename, err)
		}
		for _, entry := range decoded {
			entry.Name = strings.TrimSpace(entry.Name)
			entry.Instruction = strings.TrimSpace(entry.Instruction)
			if entry.Name == "" || entry.Instruction == "" {
				return ParsedPackage{}, fmt.Errorf("%w: schedule entry requires name and instruction", ErrInvalidArchive)
			}
			if entry.Enabled {
				stripped = append(stripped, StrippedItem{
					Kind:   "schedule_enabled",
					Name:   entry.Name,
					Reason: "Schedule enabled flag forced false on import to prevent unexpected runs.",
				})
				entry.Enabled = false
			}
			if strings.TrimSpace(entry.Timezone) == "" {
				entry.Timezone = "UTC"
			}
			schedules = append(schedules, entry)
		}
		if len(schedules) > 0 {
			warnings = append(warnings, fmt.Sprintf("%d schedule(s) will be imported disabled by default; review and enable them manually.", len(schedules)))
		}
	}

	// Parse optional mcp_servers.json — strictly HTTP/SSE only, no credentials.
	mcpServers := make([]MCPServerDescriptor, 0)
	if rawMCP, exists := files[MCPServersFilename]; exists {
		if err := rejectSecretBearingJSONKeys(MCPServersFilename, rawMCP); err != nil {
			return ParsedPackage{}, err
		}
		var decoded []MCPServerDescriptor
		if err := decodeStrictJSONValue(rawMCP, &decoded); err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, MCPServersFilename, err)
		}
		for _, srv := range decoded {
			srv.Name = strings.TrimSpace(srv.Name)
			srv.Transport = strings.ToLower(strings.TrimSpace(srv.Transport))
			srv.URL = strings.TrimSpace(srv.URL)
			if srv.Name == "" {
				return ParsedPackage{}, fmt.Errorf("%w: MCP server entry requires name", ErrInvalidArchive)
			}
			if srv.Transport != "streamable_http" && srv.Transport != "sse" {
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_stdio",
					Name:   srv.Name,
					Reason: "Non-HTTP MCP transport stripped during import for safety.",
				})
				warnings = append(warnings, fmt.Sprintf("MCP server %q uses unsupported transport %q and was stripped.", srv.Name, srv.Transport))
				continue
			}
			if err := validatePortableHTTPURL(srv.URL); err != nil {
				return ParsedPackage{}, fmt.Errorf("%w: MCP server %q: %w", ErrInvalidArchive, srv.Name, err)
			}
			if srv.AuthRequired {
				warnings = append(warnings, fmt.Sprintf("MCP server %q requires authentication headers/tokens to be configured after import.", srv.Name))
			}
			mcpServers = append(mcpServers, srv)
		}
	}

	// Build normalized manifest includes and structured ImportPlan.
	memFilePaths := make([]string, 0, len(memoryFiles))
	for _, mf := range memoryFiles {
		memFilePaths = append(memFilePaths, mf.Path)
	}
	skillNames := make([]string, 0, len(skills))
	for _, sk := range skills {
		skillNames = append(skillNames, sk.Name)
	}
	manifest.Includes = ManifestIncludes{
		Memory:          memoryMarkdown != "" || len(memoryFiles) > 0,
		MemoryFiles:     memFilePaths,
		Skills:          skillNames,
		SchedulesCount:  len(schedules),
		MCPServersCount: len(mcpServers),
	}
	manifest.RequiredConnectors = sortedUniqueStrings(manifest.RequiredConnectors)

	comes := make([]PlanItem, 0, 2+len(skills)+len(schedules)+len(mcpServers))
	comes = append(comes,
		PlanItem{
			Kind:   "agent",
			Name:   manifest.Agent.Name,
			Detail: manifest.Agent.Description,
		},
		PlanItem{
			Kind:   "soul",
			Name:   SoulFilename,
			Detail: fmt.Sprintf("%d characters of Agent instructions", utf8.RuneCountInString(soul)),
		},
	)
	if memoryMarkdown != "" || len(memoryFiles) > 0 {
		detail := "Curated working memory (MEMORY.md)"
		if len(memoryFiles) > 0 {
			detail = fmt.Sprintf("Curated working memory plus %d topic file(s)", len(memoryFiles))
		}
		comes = append(comes, PlanItem{
			Kind:   "memory",
			Name:   MemoryFilename,
			Detail: detail,
		})
	}
	for _, sk := range skills {
		comes = append(comes, PlanItem{
			Kind:   "skill",
			Name:   sk.Name,
			Detail: fmt.Sprintf("Skill package (%d file(s))", len(sk.Files)),
		})
	}
	for _, sched := range schedules {
		comes = append(comes, PlanItem{
			Kind:   "schedule",
			Name:   sched.Name,
			Detail: fmt.Sprintf("%s (%s) — imported disabled", sched.CadenceKind, sched.Timezone),
		})
	}
	for _, srv := range mcpServers {
		detail := fmt.Sprintf("%s endpoint: %s", srv.Transport, srv.URL)
		if srv.AuthRequired {
			detail += " (re-authentication required)"
		}
		comes = append(comes, PlanItem{
			Kind:   "mcp_server",
			Name:   srv.Name,
			Detail: detail,
		})
	}
	if len(manifest.RequiredConnectors) > 0 {
		warnings = append(warnings, fmt.Sprintf("Connect %s after import so this Agent can access external tools.", strings.Join(manifest.RequiredConnectors, ", ")))
	}

	return ParsedPackage{
		Blocked:        false,
		Findings:       []SecretFinding{},
		Manifest:       manifest,
		SoulMarkdown:   soul,
		MemoryMarkdown: memoryMarkdown,
		MemoryFiles:    memoryFiles,
		Skills:         skills,
		Schedules:      schedules,
		MCPServers:     mcpServers,
		Plan: ImportPlan{
			Comes:              comes,
			Stripped:           stripped,
			Warnings:           warnings,
			RequiredConnectors: manifest.RequiredConnectors,
		},
	}, nil
}

func looksLikeZIP(content []byte) bool {
	return len(content) >= 4 && content[0] == 'P' && content[1] == 'K' &&
		((content[2] == 3 && content[3] == 4) || (content[2] == 5 && content[3] == 6))
}

func isExcessiveCompressionRatio(compressedBytes, uncompressedBytes, maxRatio uint64) bool {
	if maxRatio == 0 || uncompressedBytes == 0 {
		return false
	}
	if compressedBytes == 0 {
		return uncompressedBytes > 1024
	}
	return uncompressedBytes/compressedBytes > maxRatio
}

func readBoundedZIPEntry(entry *zip.File, maxBytes int64) ([]byte, error) {
	rc, err := entry.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("entry %q exceeds %d bytes", entry.Name, maxBytes)
	}
	return data, nil
}

func isAllowedPackagePath(normPath string) bool {
	switch normPath {
	case ManifestFilename, SoulFilename, MemoryFilename, SchedulesFilename, MCPServersFilename:
		return true
	}
	if strings.HasPrefix(normPath, "memory/") && strings.HasSuffix(strings.ToLower(normPath), ".md") && strings.Count(normPath, "/") == 1 {
		return true
	}
	if strings.HasPrefix(normPath, "skills/") {
		rest := strings.TrimPrefix(normPath, "skills/")
		skillName, rel, ok := strings.Cut(rest, "/")
		return ok && safeSkillDirPattern.MatchString(skillName) && rel != ""
	}
	return false
}

func isSensitiveArchivePath(normPath string) bool {
	parts := strings.Split(normPath, "/")
	for i, part := range parts {
		lower := strings.ToLower(part)
		if i < len(parts)-1 {
			if sensitiveArchiveDirNames[lower] || strings.Contains(lower, "secret") || strings.Contains(lower, "credential") {
				return true
			}
			continue
		}
		if lower == ".env" || strings.HasPrefix(lower, ".env.") {
			return true
		}
		for _, ext := range sensitiveArchiveExtensions {
			if strings.HasSuffix(lower, ext) {
				return true
			}
		}
		for _, sub := range sensitiveArchiveNameSubstrings {
			if strings.Contains(lower, sub) {
				return true
			}
		}
	}
	return false
}

func rejectSecretBearingJSONKeys(file string, raw []byte) error {
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return fmt.Errorf("%w: %s is not valid JSON", ErrInvalidArchive, file)
	}
	return walkJSONForForbiddenKeys(file, parsed)
}

func walkJSONForForbiddenKeys(file string, value any) error {
	switch node := value.(type) {
	case map[string]any:
		for key, child := range node {
			if isForbiddenSecretJSONKey(key) {
				return fmt.Errorf("%w: %s contains forbidden field %q", ErrSecretBearingField, file, key)
			}
			if err := walkJSONForForbiddenKeys(file, child); err != nil {
				return err
			}
		}
	case []any:
		for _, child := range node {
			if err := walkJSONForForbiddenKeys(file, child); err != nil {
				return err
			}
		}
	}
	return nil
}

func isForbiddenSecretJSONKey(key string) bool {
	lower := strings.ToLower(strings.TrimSpace(key))
	if forbiddenSecretJSONKeys[lower] {
		return true
	}
	compact := strings.NewReplacer("_", "", "-", "", ".", "", " ", "").Replace(lower)
	for forbidden := range forbiddenSecretJSONKeys {
		if strings.NewReplacer("_", "", "-", "", ".", "", " ", "").Replace(forbidden) == compact {
			return true
		}
	}
	return false
}

func decodeStrictJSONObject(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return fmt.Errorf("trailing tokens after JSON object")
	}
	return nil
}

func decodeStrictJSONValue(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return fmt.Errorf("trailing tokens after JSON value")
	}
	return nil
}

func validatePortableHTTPURL(raw string) error {
	normalized, err := mcpserver.ValidateExternalURL(raw)
	if err != nil {
		return fmt.Errorf("URL must be a public https URL without credentials, fragments, or private/internal targets")
	}
	parsed, err := url.Parse(normalized)
	if err != nil {
		return fmt.Errorf("invalid URL")
	}
	for key := range parsed.Query() {
		if isSecretQueryKey(key) {
			return fmt.Errorf("URL must not carry secret query parameters")
		}
	}
	return nil
}
