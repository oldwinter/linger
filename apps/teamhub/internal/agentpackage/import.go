package agentpackage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"
	"time"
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
	"precheck_command":  true,
}

var sensitiveArchiveDirNames = map[string]bool{
	".git":        true,
	".ssh":        true,
	".aws":        true,
	".gnupg":      true,
	".kube":       true,
	".docker":     true,
	"credentials": true,
	"secrets":     true,
	"keychain":    true,
	"mcp-tokens":  true,
}

var sensitiveArchiveExtensions = []string{
	".env", ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore",
	".crt", ".cer", ".der", ".sqlite", ".sqlite3", ".db", ".kdbx",
	".netrc", ".npmrc", ".pypirc",
}

var sensitiveExactFilenames = map[string]bool{
	"auth.json":        true,
	"credentials.json": true,
	"id_rsa":           true,
	"id_rsa.pub":       true,
	"id_ed25519":       true,
	"id_ed25519.pub":   true,
	"id_ecdsa":         true,
	"id_dsa":           true,
	".netrc":           true,
	".npmrc":           true,
	".pypirc":          true,
}

// ParseAndValidateArchive safely extracts and validates a single-Agent
// .linger-agent.zip archive (v1.0, v1.1, or v2.0).
func ParseAndValidateArchive(data []byte, limits Limits) (ParsedPackage, error) {
	upload, err := ParseAndValidateUpload(data, "", limits)
	if err != nil {
		return ParsedPackage{}, err
	}
	if upload.Single == nil {
		return ParsedPackage{}, fmt.Errorf("%w: expected a single-agent archive, got %q", ErrInvalidArchive, upload.PackageKind)
	}
	return *upload.Single, nil
}

// ParseAndValidateUpload auto-detects encrypted backup envelopes (LGRENC01),
// v1.0/v1.1/v2.0 single-Agent archives, and v2.0 multi-Agent migration bundles,
// enforcing zip-slip, symlink, zip-bomb, binary-magic, JSON schema, and secret
// scanning protections.
func ParseAndValidateUpload(data []byte, passphrase string, limits Limits) (ParsedUpload, error) {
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
		return ParsedUpload{}, fmt.Errorf("%w: archive is empty", ErrInvalidArchive)
	}
	if int64(len(data)) > limits.MaxArchiveBytes {
		return ParsedUpload{}, fmt.Errorf("%w: compressed archive exceeds %d bytes", ErrArchiveTooLarge, limits.MaxArchiveBytes)
	}

	encrypted := false
	zipData := data
	if IsEncryptedEnvelope(data) {
		encrypted = true
		decrypted, err := DecryptArchiveEnvelope(data, passphrase)
		if err != nil {
			return ParsedUpload{}, err
		}
		if int64(len(decrypted)) > limits.MaxArchiveBytes {
			return ParsedUpload{}, fmt.Errorf("%w: decrypted archive exceeds %d bytes", ErrArchiveTooLarge, limits.MaxArchiveBytes)
		}
		zipData = decrypted
	}

	if !looksLikeZIP(zipData) {
		return ParsedUpload{}, fmt.Errorf("%w: file is not a valid ZIP archive", ErrInvalidArchive)
	}

	zr, err := zip.NewReader(bytes.NewReader(zipData), int64(len(zipData)))
	if err != nil {
		return ParsedUpload{}, fmt.Errorf("%w: %w", ErrInvalidArchive, err)
	}
	if len(zr.File) == 0 {
		return ParsedUpload{}, fmt.Errorf("%w: archive has no entries", ErrInvalidArchive)
	}
	maxEntries := limits.MaxFiles * 4
	if len(zr.File) > maxEntries {
		return ParsedUpload{}, fmt.Errorf("%w: archive entry count exceeds %d", ErrArchiveTooLarge, maxEntries)
	}

	// First pass: check whether this archive is a bundle (bundle.json) or single-Agent (manifest.json).
	hasBundleRoot := false
	hasSingleRoot := false
	for _, entry := range zr.File {
		if entry.Name == BundleManifestFilename {
			hasBundleRoot = true
		}
		if entry.Name == ManifestFilename {
			hasSingleRoot = true
		}
	}
	if hasBundleRoot && hasSingleRoot {
		return ParsedUpload{}, fmt.Errorf("%w: archive cannot contain both %s and %s at root", ErrInvalidArchive, BundleManifestFilename, ManifestFilename)
	}
	isBundle := hasBundleRoot

	files := make(map[string][]byte, len(zr.File))
	folded := make(map[string]struct{}, len(zr.File))
	var totalBytes int64
	regularFiles := 0

	for _, entry := range zr.File {
		isDir := strings.HasSuffix(entry.Name, "/")
		mode := entry.Mode()
		if mode&os.ModeSymlink != 0 {
			return ParsedUpload{}, fmt.Errorf("%w: symlink entry %q is forbidden", ErrUnsafeArchivePath, entry.Name)
		}
		if (!isDir && !mode.IsRegular()) || (isDir && mode&os.ModeType != 0 && !mode.IsDir()) {
			return ParsedUpload{}, fmt.Errorf("%w: special file entry %q is forbidden", ErrUnsafeArchivePath, entry.Name)
		}
		normPath, err := normalizeSafeRelativePath(entry.Name)
		if err != nil {
			return ParsedUpload{}, err
		}
		if strings.Count(normPath, "/")+1 > maxArchivePathDepth {
			return ParsedUpload{}, fmt.Errorf("%w: path %q exceeds maximum nesting depth %d", ErrUnsafeArchivePath, normPath, maxArchivePathDepth)
		}
		if isDir {
			if entry.UncompressedSize64 > 0 || entry.CompressedSize64 > 0 {
				return ParsedUpload{}, fmt.Errorf("%w: directory entry %q must not carry payload", ErrInvalidArchive, normPath)
			}
			if isSensitiveArchivePath(normPath + "/placeholder") {
				return ParsedUpload{}, fmt.Errorf("%w: sensitive directory %q is blocked", ErrUnsafeArchivePath, normPath)
			}
			continue
		}
		regularFiles++
		if regularFiles > limits.MaxFiles {
			return ParsedUpload{}, fmt.Errorf("%w: archive contains more than %d files", ErrArchiveTooLarge, limits.MaxFiles)
		}
		lower := strings.ToLower(normPath)
		if _, dup := folded[lower]; dup {
			return ParsedUpload{}, fmt.Errorf("%w: duplicate or case-colliding path %q", ErrUnsafeArchivePath, normPath)
		}
		folded[lower] = struct{}{}

		if isSensitiveArchivePath(normPath) {
			return ParsedUpload{}, fmt.Errorf("%w: sensitive file %q is blocked", ErrUnsafeArchivePath, normPath)
		}
		if !isAllowedArchivePath(normPath, isBundle) {
			return ParsedUpload{}, fmt.Errorf("%w: path %q is outside the declarative Agent package layout", ErrUnsafeArchivePath, normPath)
		}
		if entry.CompressedSize64 > uint64(len(zipData)) {
			return ParsedUpload{}, fmt.Errorf("%w: entry %q declares compressed size exceeding archive size", ErrInvalidArchive, normPath)
		}
		if entry.UncompressedSize64 > uint64(limits.MaxFileBytes) || entry.UncompressedSize64 > uint64(limits.MaxUncompressedBytes) {
			return ParsedUpload{}, fmt.Errorf("%w: entry %q exceeds maximum file size", ErrArchiveTooLarge, normPath)
		}
		if isExcessiveCompressionRatio(entry.CompressedSize64, entry.UncompressedSize64, limits.MaxCompressionRatio) {
			return ParsedUpload{}, fmt.Errorf("%w: entry %q exceeds compression ratio limit", ErrArchiveTooLarge, normPath)
		}

		readLimit := min(limits.MaxFileBytes, limits.MaxUncompressedBytes-totalBytes)
		content, err := readBoundedZIPEntry(entry, readLimit)
		if err != nil {
			return ParsedUpload{}, fmt.Errorf("%w: %w", ErrArchiveTooLarge, err)
		}
		if isExcessiveCompressionRatio(entry.CompressedSize64, uint64(len(content)), limits.MaxCompressionRatio) {
			return ParsedUpload{}, fmt.Errorf("%w: entry %q exceeds actual compression ratio limit", ErrArchiveTooLarge, normPath)
		}
		if int64(len(content)) > limits.MaxUncompressedBytes-totalBytes {
			return ParsedUpload{}, fmt.Errorf("%w: total uncompressed size exceeds %d bytes", ErrArchiveTooLarge, limits.MaxUncompressedBytes)
		}
		totalBytes += int64(len(content))
		if totalBytes >= minTotalBytesForArchiveRatioCheck &&
			isExcessiveCompressionRatio(uint64(len(zipData)), uint64(totalBytes), limits.MaxCompressionRatio) {
			return ParsedUpload{}, fmt.Errorf("%w: archive aggregate compression ratio exceeds limit", ErrArchiveTooLarge)
		}

		// Validate binary vs text content.
		if isAvatarAssetPath(normPath) {
			if len(content) > MaxAvatarBinaryBytes {
				return ParsedUpload{}, fmt.Errorf("%w: avatar %q exceeds %d bytes", ErrArchiveTooLarge, normPath, MaxAvatarBinaryBytes)
			}
			if !isValidAllowedBinaryContent(normPath, content) {
				return ParsedUpload{}, fmt.Errorf("%w: avatar %q failed image magic-byte validation", ErrInvalidArchive, normPath)
			}
		} else if bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
			if !isAllowedBinaryAssetPath(normPath) || !isValidAllowedBinaryContent(normPath, content) {
				return ParsedUpload{}, fmt.Errorf("%w: entry %q must be valid UTF-8 text or an allowlisted static binary asset", ErrInvalidArchive, normPath)
			}
		} else if isAllowedBinaryAssetPath(normPath) && !isValidAllowedBinaryContent(normPath, content) {
			// Guard against spoofed text files pretending to be PNG/PDF/etc.
			return ParsedUpload{}, fmt.Errorf("%w: binary asset %q failed magic-byte validation", ErrInvalidArchive, normPath)
		}

		files[normPath] = content
	}

	// Ensure no file path collides with a parent directory of another file.
	for filePath := range files {
		for parent := path.Dir(filePath); parent != "."; parent = path.Dir(parent) {
			if _, conflict := folded[strings.ToLower(parent)]; conflict {
				return ParsedUpload{}, fmt.Errorf("%w: path %q conflicts with file %q", ErrUnsafeArchivePath, filePath, parent)
			}
		}
	}

	if isBundle {
		parsedBundle, err := parseBundleFiles(files, encrypted)
		if err != nil {
			return ParsedUpload{}, err
		}
		return ParsedUpload{
			PackageKind: BundlePackageKind,
			Encrypted:   encrypted,
			Blocked:     parsedBundle.Blocked,
			Findings:    parsedBundle.Findings,
			Bundle:      &parsedBundle,
		}, nil
	}

	parsedSingle, err := parseAgentFiles("", files, encrypted, true)
	if err != nil {
		return ParsedUpload{}, err
	}
	return ParsedUpload{
		PackageKind: PackageKind,
		Encrypted:   encrypted,
		Blocked:     parsedSingle.Blocked,
		Findings:    parsedSingle.Findings,
		Single:      &parsedSingle,
	}, nil
}

func parseBundleFiles(files map[string][]byte, encrypted bool) (ParsedBundle, error) {
	rawBundle, ok := files[BundleManifestFilename]
	if !ok {
		return ParsedBundle{}, fmt.Errorf("%w: missing required %s", ErrInvalidArchive, BundleManifestFilename)
	}
	if err := rejectSecretBearingJSONKeys(BundleManifestFilename, rawBundle); err != nil {
		return ParsedBundle{}, err
	}
	var bundleManifest BundleManifest
	if err := decodeStrictJSONObject(rawBundle, &bundleManifest); err != nil {
		return ParsedBundle{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, BundleManifestFilename, err)
	}
	if strings.TrimSpace(bundleManifest.SchemaVersion) != SchemaVersionV2 {
		return ParsedBundle{}, fmt.Errorf("%w: bundle schema_version %q (supported: %s)", ErrUnsupportedSchemaVersion, bundleManifest.SchemaVersion, SchemaVersionV2)
	}
	if strings.TrimSpace(bundleManifest.PackageKind) != BundlePackageKind {
		return ParsedBundle{}, fmt.Errorf("%w: unexpected package_kind %q", ErrInvalidArchive, bundleManifest.PackageKind)
	}

	// Secret scan across EVERY file inside the bundle before proceeding.
	findings := filterFindingsForExport(ScanFiles(files), encrypted)
	if len(findings) > 0 {
		return ParsedBundle{
			Blocked:   true,
			Encrypted: encrypted,
			Findings:  findings,
			Manifest:  bundleManifest,
		}, nil
	}

	// Validate shared MCPs if declared in bundle.json.
	sharedMCPs, _, _, err := validateMCPDescriptors(bundleManifest.SharedMCPs, SchemaVersionV2)
	if err != nil {
		return ParsedBundle{}, err
	}

	// Partition agents/<slug>/... sub-trees.
	agentTrees := make(map[string]map[string][]byte)
	for filePath, raw := range files {
		if !strings.HasPrefix(filePath, "agents/") {
			continue
		}
		rest := strings.TrimPrefix(filePath, "agents/")
		slug, relPath, ok := strings.Cut(rest, "/")
		if !ok || !safeSkillDirPattern.MatchString(slug) || relPath == "" {
			return ParsedBundle{}, fmt.Errorf("%w: invalid bundle agent path %q", ErrUnsafeArchivePath, filePath)
		}
		if agentTrees[slug] == nil {
			agentTrees[slug] = make(map[string][]byte)
		}
		agentTrees[slug][relPath] = raw
	}

	// Preserve bundle.json agent order, plus any unlisted valid agent directories in sorted order.
	orderedSlugs := make([]string, 0, len(agentTrees))
	seenSlugs := make(map[string]bool, len(agentTrees))
	for _, entry := range bundleManifest.Agents {
		slug := strings.TrimSpace(entry.Slug)
		if _, exists := agentTrees[slug]; !exists {
			return ParsedBundle{}, fmt.Errorf("%w: bundle lists agent %q but agents/%s/ is missing", ErrInvalidArchive, slug, slug)
		}
		if !seenSlugs[slug] {
			seenSlugs[slug] = true
			orderedSlugs = append(orderedSlugs, slug)
		}
	}
	extraSlugs := make([]string, 0)
	for slug := range agentTrees {
		if !seenSlugs[slug] {
			extraSlugs = append(extraSlugs, slug)
		}
	}
	slices.Sort(extraSlugs)
	orderedSlugs = append(orderedSlugs, extraSlugs...)

	parsedAgents := make([]ParsedPackage, 0, len(orderedSlugs))
	for _, slug := range orderedSlugs {
		parsedAgent, err := parseAgentFiles(slug, agentTrees[slug], encrypted, false)
		if err != nil {
			return ParsedBundle{}, fmt.Errorf("agent %q: %w", slug, err)
		}
		parsedAgents = append(parsedAgents, parsedAgent)
	}

	// Optional workspace modules.
	var personalProfile *WorkspacePersonalProfile
	if rawPP, exists := files[WorkspacePersonalProfilePath]; exists {
		if err := rejectSecretBearingJSONKeys(WorkspacePersonalProfilePath, rawPP); err != nil {
			return ParsedBundle{}, err
		}
		var pp WorkspacePersonalProfile
		if err := decodeStrictJSONObject(rawPP, &pp); err != nil {
			return ParsedBundle{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, WorkspacePersonalProfilePath, err)
		}
		personalProfile = &pp
	}

	var myRules *WorkspaceMyRules
	if rawRules, exists := files[WorkspaceMyRulesPath]; exists {
		if err := rejectSecretBearingJSONKeys(WorkspaceMyRulesPath, rawRules); err != nil {
			return ParsedBundle{}, err
		}
		var mr WorkspaceMyRules
		if err := decodeStrictJSONObject(rawRules, &mr); err != nil {
			return ParsedBundle{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, WorkspaceMyRulesPath, err)
		}
		myRules = &mr
	}

	var accountSettings *WorkspaceAccountSettings
	if rawSettings, exists := files[WorkspaceAccountSettingsPath]; exists {
		if err := rejectSecretBearingJSONKeys(WorkspaceAccountSettingsPath, rawSettings); err != nil {
			return ParsedBundle{}, err
		}
		var as WorkspaceAccountSettings
		if err := decodeStrictJSONObject(rawSettings, &as); err != nil {
			return ParsedBundle{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, WorkspaceAccountSettingsPath, err)
		}
		if len(as.ClientPreferences) > 0 {
			prefRaw, mErr := json.Marshal(as.ClientPreferences)
			if mErr != nil || len(prefRaw) > MaxClientPreferencesBytes {
				return ParsedBundle{}, fmt.Errorf("%w: client_preferences exceeds %d bytes", ErrArchiveTooLarge, MaxClientPreferencesBytes)
			}
		}
		accountSettings = &as
	}

	return ParsedBundle{
		Blocked:         false,
		Encrypted:       encrypted,
		Findings:        []SecretFinding{},
		Manifest:        bundleManifest,
		Agents:          parsedAgents,
		SharedMCPs:      sharedMCPs,
		PersonalProfile: personalProfile,
		MyRules:         myRules,
		AccountSettings: accountSettings,
	}, nil
}

func parseAgentFiles(slug string, files map[string][]byte, encrypted, runSecretScan bool) (ParsedPackage, error) {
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
	schemaVer := strings.TrimSpace(manifest.SchemaVersion)
	if !SupportedSchemaVersion(schemaVer) {
		return ParsedPackage{}, fmt.Errorf("%w: %q (supported: %s, %s, %s)", ErrUnsupportedSchemaVersion, manifest.SchemaVersion, SchemaVersionV1, SchemaVersionV11, SchemaVersionV2)
	}
	manifest.SchemaVersion = schemaVer
	if strings.TrimSpace(manifest.PackageKind) != PackageKind {
		return ParsedPackage{}, fmt.Errorf("%w: unexpected package_kind %q", ErrInvalidArchive, manifest.PackageKind)
	}
	manifest.Agent.Name = strings.TrimSpace(manifest.Agent.Name)
	manifest.Agent.Description = strings.TrimSpace(manifest.Agent.Description)
	manifest.Agent.AvatarKey = strings.TrimSpace(manifest.Agent.AvatarKey)
	manifest.Agent.AgentType = strings.TrimSpace(manifest.Agent.AgentType)
	if manifest.Agent.AgentType == "" {
		manifest.Agent.AgentType = "general"
	}
	if manifest.Agent.AgentType != "general" && manifest.Agent.AgentType != "anotherme" {
		return ParsedPackage{}, fmt.Errorf("%w: invalid manifest agent.agent_type %q", ErrInvalidArchive, manifest.Agent.AgentType)
	}
	manifest.Agent.VisibilityScope = strings.TrimSpace(manifest.Agent.VisibilityScope)
	if manifest.Agent.VisibilityScope == "" {
		manifest.Agent.VisibilityScope = "sponsor"
	}
	if manifest.Agent.VisibilityScope != "sponsor" && manifest.Agent.VisibilityScope != "workspace" {
		return ParsedPackage{}, fmt.Errorf("%w: invalid manifest agent.visibility_scope %q", ErrInvalidArchive, manifest.Agent.VisibilityScope)
	}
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

	if runSecretScan {
		findings := filterFindingsForExport(ScanFiles(files), encrypted)
		if len(findings) > 0 {
			return ParsedPackage{
				Slug:      slug,
				Blocked:   true,
				Encrypted: encrypted,
				Findings:  findings,
				Manifest:  manifest,
			}, nil
		}
	}

	// Parse optional custom avatar binary (assets/avatar.{png,jpg,webp}).
	var avatarAsset *AvatarAsset
	avatarPath := strings.TrimSpace(manifest.Agent.AvatarFile)
	if avatarPath == "" {
		for filePath := range files {
			if isAvatarAssetPath(filePath) {
				avatarPath = filePath
				break
			}
		}
	}
	if avatarPath != "" {
		rawAvatar, exists := files[avatarPath]
		if !exists {
			return ParsedPackage{}, fmt.Errorf("%w: manifest references missing avatar_file %q", ErrInvalidArchive, avatarPath)
		}
		mt, ok := avatarMediaTypeForPath(avatarPath)
		if !ok || len(rawAvatar) > MaxAvatarBinaryBytes || !isValidAllowedBinaryContent(avatarPath, rawAvatar) {
			return ParsedPackage{}, fmt.Errorf("%w: invalid avatar image %q", ErrInvalidArchive, avatarPath)
		}
		avatarAsset = &AvatarAsset{
			Path:      avatarPath,
			MediaType: mt,
			Data:      append([]byte(nil), rawAvatar...),
		}
		manifest.Agent.AvatarFile = avatarPath
	}

	// Parse optional curated memory, memory_state.json, legacy topic files, and journal/YYYY-MM.md.
	memoryMarkdown := ""
	if rawMem, exists := files[MemoryFilename]; exists {
		memoryMarkdown = strings.TrimSpace(string(rawMem))
		if len(memoryMarkdown) > MaxMemoryBytes {
			return ParsedPackage{}, fmt.Errorf("%w: %s exceeds maximum size", ErrArchiveTooLarge, MemoryFilename)
		}
	}
	var memoryState *MemoryState
	if rawState, exists := files[MemoryStateFilename]; exists {
		if err := rejectSecretBearingJSONKeys(MemoryStateFilename, rawState); err != nil {
			return ParsedPackage{}, err
		}
		var decoded MemoryState
		if err := decodeStrictJSONObject(rawState, &decoded); err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, MemoryStateFilename, err)
		}
		decoded.Summary = strings.TrimSpace(decoded.Summary)
		if len(decoded.Summary) > MaxMemorySummaryBytes {
			return ParsedPackage{}, fmt.Errorf("%w: memory summary exceeds %d bytes", ErrArchiveTooLarge, MaxMemorySummaryBytes)
		}
		memoryState = &decoded
	}
	// Fallback: parse journal/YYYY-MM.md if memory_state.json had no structured journal_entries.
	journalEntriesFromMD := parseJournalMarkdownFiles(files)
	if len(journalEntriesFromMD) > 0 {
		if memoryState == nil {
			memoryState = &MemoryState{}
		}
		if len(memoryState.JournalEntries) == 0 {
			memoryState.JournalEntries = journalEntriesFromMD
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

	// Parse optional skills under skills/<name>/... and pair with manifest.Agent.SkillsMeta.
	skillMetaByName := make(map[string]*ManifestSkillMeta, len(manifest.Agent.SkillsMeta))
	for i := range manifest.Agent.SkillsMeta {
		m := &manifest.Agent.SkillsMeta[i]
		name := strings.TrimSpace(m.Name)
		if name != "" {
			skillMetaByName[name] = m
		}
	}
	if err := snapshotSkillMetadata(&manifest, manifestRaw); err != nil {
		return ParsedPackage{}, err
	}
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
		skills = append(skills, SkillEntry{
			Name:  skillName,
			Files: bucket,
			Meta:  skillMetaByName[skillName],
		})
	}
	slices.SortFunc(skills, func(a, b SkillEntry) int { return strings.Compare(a.Name, b.Name) })

	stripped := append([]StrippedItem(nil), manifest.Stripped...)
	warnings := make([]string, 0)

	// Parse optional routines.json (v2.0) or legacy schedules.json (v1.0/v1.1) — ALWAYS force enabled=false.
	schedules := make([]ScheduleEntry, 0)
	routineSourceFile := ""
	var rawRoutines []byte
	if raw, exists := files[RoutinesFilename]; exists {
		routineSourceFile = RoutinesFilename
		rawRoutines = raw
	} else if raw, exists := files[SchedulesFilename]; exists {
		routineSourceFile = SchedulesFilename
		rawRoutines = raw
	}
	if routineSourceFile != "" {
		if err := rejectSecretBearingJSONKeys(routineSourceFile, rawRoutines); err != nil {
			return ParsedPackage{}, err
		}
		var decoded []ScheduleEntry
		if err := decodeStrictJSONValue(rawRoutines, &decoded); err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, routineSourceFile, err)
		}
		for _, entry := range decoded {
			entry.Name = strings.TrimSpace(entry.Name)
			entry.Instruction = strings.TrimSpace(entry.Instruction)
			entry.CadenceKind = strings.TrimSpace(entry.CadenceKind)
			entry.RoomScope = strings.TrimSpace(entry.RoomScope)
			if entry.RoomScope == "" {
				entry.RoomScope = "direct"
			}
			if entry.RoomScope != "direct" && entry.RoomScope != "group" {
				return ParsedPackage{}, fmt.Errorf("%w: routine %q has invalid room_scope %q", ErrInvalidArchive, entry.Name, entry.RoomScope)
			}
			if entry.Name == "" || entry.Instruction == "" {
				return ParsedPackage{}, fmt.Errorf("%w: routine entry requires name and instruction", ErrInvalidArchive)
			}
			if entry.CadenceKind != "" && len(entry.Trigger) > 0 {
				return ParsedPackage{}, fmt.Errorf("%w: routine %q cannot declare both cadence_kind and trigger", ErrInvalidArchive, entry.Name)
			}
			if entry.CadenceKind == "event_listener" {
				if len(entry.EventRules) == 0 || len(entry.EventRules) > 8 {
					return ParsedPackage{}, fmt.Errorf("%w: event_listener routine %q requires 1..8 event_rules", ErrInvalidArchive, entry.Name)
				}
				entry.EventRules, _ = sanitizeRoutineEventRules(entry.EventRules)
				if len(entry.EventRules) == 0 {
					return ParsedPackage{}, fmt.Errorf("%w: event_listener routine %q has no valid event_rules", ErrInvalidArchive, entry.Name)
				}
				if routineEventRulesNeedWebhookRebind(entry.EventRules) {
					warnings = append(warnings, fmt.Sprintf("Event-listener routine %q requires rebinding a webhook endpoint on this workspace before enabling.", entry.Name))
				}
			} else if len(entry.EventRules) > 0 {
				return ParsedPackage{}, fmt.Errorf("%w: routine %q declares event_rules without cadence_kind=event_listener", ErrInvalidArchive, entry.Name)
			}
			if entry.Enabled {
				entry.WasEnabled = true
				stripped = append(stripped, StrippedItem{
					Kind:   "schedule_enabled",
					Name:   entry.Name,
					Reason: "Routine enabled flag forced false on import to prevent unexpected runs.",
				})
				entry.Enabled = false
			}
			if strings.TrimSpace(entry.Timezone) == "" {
				entry.Timezone = "UTC"
			}
			schedules = append(schedules, entry)
		}
		if len(schedules) > 0 {
			warnings = append(warnings, fmt.Sprintf("%d routine(s) will be imported disabled by default; review and enable them manually.", len(schedules)))
		}
	}

	// Parse optional look_around.json — ALWAYS force enabled=false.
	var lookAround *LookAroundConfig
	if rawLA, exists := files[LookAroundFilename]; exists {
		if err := rejectSecretBearingJSONKeys(LookAroundFilename, rawLA); err != nil {
			return ParsedPackage{}, err
		}
		var decoded LookAroundConfig
		if err := decodeStrictJSONObject(rawLA, &decoded); err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, LookAroundFilename, err)
		}
		if decoded.Enabled {
			decoded.WasEnabled = true
			stripped = append(stripped, StrippedItem{
				Kind:   "look_around_enabled",
				Name:   "look_around",
				Reason: "Look Around enabled flag forced false on import.",
			})
			decoded.Enabled = false
		}
		if strings.TrimSpace(decoded.Timezone) == "" {
			decoded.Timezone = "UTC"
		}
		lookAround = &decoded
		warnings = append(warnings, "Look Around sweep configuration will be imported disabled by default; review and enable it manually.")
	}

	// Parse optional mcp_servers.json.
	mcpServers := make([]MCPServerDescriptor, 0)
	if rawMCP, exists := files[MCPServersFilename]; exists {
		if err := rejectSecretBearingJSONKeys(MCPServersFilename, rawMCP); err != nil {
			return ParsedPackage{}, err
		}
		if schemaVer != SchemaVersionV2 {
			// Legacy v1.0/v1.1 archives must continue rejecting command/args fields in mcp_servers.json.
			if err := rejectLegacyCommandFields(MCPServersFilename, rawMCP); err != nil {
				return ParsedPackage{}, err
			}
		}
		var decoded []MCPServerDescriptor
		if err := decodeStrictJSONValue(rawMCP, &decoded); err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, MCPServersFilename, err)
		}
		validServers, mcpStripped, mcpWarnings, err := validateMCPDescriptors(decoded, schemaVer)
		if err != nil {
			return ParsedPackage{}, err
		}
		mcpServers = validServers
		stripped = append(stripped, mcpStripped...)
		warnings = append(warnings, mcpWarnings...)
	}

	// Parse optional integrations_checklist.json.
	var integrationsChecklist *IntegrationsChecklist
	if rawChecklist, exists := files[IntegrationsChecklistFilename]; exists {
		if err := rejectSecretBearingJSONKeys(IntegrationsChecklistFilename, rawChecklist); err != nil {
			return ParsedPackage{}, err
		}
		var decoded IntegrationsChecklist
		if err := decodeStrictJSONObject(rawChecklist, &decoded); err != nil {
			return ParsedPackage{}, fmt.Errorf("%w: invalid %s: %w", ErrInvalidArchive, IntegrationsChecklistFilename, err)
		}
		integrationsChecklist = &decoded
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
	journalMonths := make([]string, 0)
	hasMemorySummary := false
	sessionSummariesCount := 0
	retiredEntriesCount := 0
	if memoryState != nil {
		hasMemorySummary = memoryState.Summary != ""
		sessionSummariesCount = len(memoryState.Sessions)
		retiredEntriesCount = len(memoryState.RetiredEntries)
		seenMonths := make(map[string]bool)
		for _, je := range memoryState.JournalEntries {
			if monthKeyRegexp.MatchString(je.MonthKey) && !seenMonths[je.MonthKey] {
				seenMonths[je.MonthKey] = true
				journalMonths = append(journalMonths, je.MonthKey)
			}
		}
		slices.Sort(journalMonths)
	}
	hasMemory := memoryMarkdown != "" || len(memoryFiles) > 0 || hasMemorySummary || len(journalMonths) > 0 || sessionSummariesCount > 0

	manifest.Includes = ManifestIncludes{
		Memory:                hasMemory,
		MemoryFiles:           memFilePaths,
		Skills:                skillNames,
		SchedulesCount:        len(schedules),
		MCPServersCount:       len(mcpServers),
		HasAvatarImage:        avatarAsset != nil,
		HasMemorySummary:      hasMemorySummary,
		JournalMonths:         journalMonths,
		SessionSummariesCount: sessionSummariesCount,
		RetiredEntriesCount:   retiredEntriesCount,
		RoutinesCount:         len(schedules),
		HasLookAround:         lookAround != nil,
	}
	allConnectors := slices.Clone(manifest.RequiredConnectors)
	if integrationsChecklist != nil {
		allConnectors = append(allConnectors, integrationsChecklist.OAuthConnectors...)
		manifest.Includes.IntegrationsChecklistCount = len(integrationsChecklist.OAuthConnectors) +
			len(integrationsChecklist.Webhooks) +
			len(integrationsChecklist.ExternalChannelBindings) +
			len(integrationsChecklist.ExternalAskers)
	}
	for _, rt := range schedules {
		for _, tr := range rt.Trigger {
			if tr.Type != "" {
				allConnectors = append(allConnectors, tr.Type)
			}
		}
	}
	manifest.RequiredConnectors = sortedUniqueStrings(allConnectors)

	comes := make([]PlanItem, 0, 3+len(skills)+len(schedules)+len(mcpServers))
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
	if hasMemory {
		detail := "Curated working memory (MEMORY.md)"
		extras := make([]string, 0, 3)
		if hasMemorySummary {
			extras = append(extras, "summary index")
		}
		if len(journalMonths) > 0 {
			extras = append(extras, fmt.Sprintf("%d journal month(s)", len(journalMonths)))
		}
		if len(memoryFiles) > 0 {
			extras = append(extras, fmt.Sprintf("%d topic file(s)", len(memoryFiles)))
		}
		if len(extras) > 0 {
			detail += " plus " + strings.Join(extras, ", ")
		}
		comes = append(comes, PlanItem{
			Kind:   "memory",
			Name:   MemoryFilename,
			Detail: detail,
		})
	}
	for _, sk := range skills {
		detail := fmt.Sprintf("Skill package (%d file(s))", len(sk.Files))
		if sk.Meta != nil && !sk.Meta.Enabled {
			detail += " — disabled"
		}
		comes = append(comes, PlanItem{
			Kind:   "skill",
			Name:   sk.Name,
			Detail: detail,
		})
	}
	for _, sched := range schedules {
		kindDesc := sched.CadenceKind
		if kindDesc == "" && len(sched.Trigger) > 0 {
			kindDesc = "event:" + sched.Trigger[0].Type
		}
		scopeSuffix := "imported disabled"
		if sched.RoomScope == "group" {
			scopeSuffix = "group routine — manual review in checklist"
		}
		comes = append(comes, PlanItem{
			Kind:   "schedule",
			Name:   sched.Name,
			Detail: fmt.Sprintf("%s (%s) — %s", kindDesc, sched.Timezone, scopeSuffix),
		})
	}
	if lookAround != nil {
		comes = append(comes, PlanItem{
			Kind:   "schedule",
			Name:   "Look Around",
			Detail: fmt.Sprintf("%s (%s) — imported disabled", lookAround.CadencePreset, lookAround.Timezone),
		})
	}
	for _, srv := range mcpServers {
		var detail string
		switch {
		case srv.Transport == "stdio":
			detail = fmt.Sprintf("stdio template: %s (imported disabled)", srv.Command)
		case srv.Locality == "local_or_private":
			detail = fmt.Sprintf("local/intranet %s endpoint: %s (review in checklist)", srv.Transport, srv.URL)
		default:
			detail = fmt.Sprintf("%s endpoint: %s", srv.Transport, srv.URL)
			if srv.AuthRequired {
				detail += " (re-authentication required, imported disabled)"
			}
		}
		if len(srv.AllowedTools) > 0 {
			detail += fmt.Sprintf(" [%d allowed tool(s)]", len(srv.AllowedTools))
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
	if encrypted {
		warnings = append(warnings, "Imported from a passphrase-encrypted personal backup.")
	}

	if slug == "" {
		slug = slugifyAgentName(manifest.Agent.Name)
	}

	return ParsedPackage{
		Slug:                  slug,
		Blocked:               false,
		Encrypted:             encrypted,
		Findings:              []SecretFinding{},
		Manifest:              manifest,
		SoulMarkdown:          soul,
		AvatarAsset:           avatarAsset,
		MemoryMarkdown:        memoryMarkdown,
		MemoryState:           memoryState,
		MemoryFiles:           memoryFiles,
		Skills:                skills,
		Schedules:             schedules,
		LookAround:            lookAround,
		MCPServers:            mcpServers,
		IntegrationsChecklist: integrationsChecklist,
		Plan: ImportPlan{
			Comes:              comes,
			Stripped:           stripped,
			Warnings:           warnings,
			RequiredConnectors: manifest.RequiredConnectors,
		},
	}, nil
}

func validateMCPDescriptors(decoded []MCPServerDescriptor, schemaVer string) ([]MCPServerDescriptor, []StrippedItem, []string, error) {
	mcpServers := make([]MCPServerDescriptor, 0, len(decoded))
	stripped := make([]StrippedItem, 0)
	warnings := make([]string, 0)

	for _, srv := range decoded {
		srv.Name = strings.TrimSpace(srv.Name)
		srv.Transport = strings.ToLower(strings.TrimSpace(srv.Transport))
		srv.URL = strings.TrimSpace(srv.URL)
		srv.Locality = strings.ToLower(strings.TrimSpace(srv.Locality))
		srv.Command = strings.TrimSpace(srv.Command)
		srv.AllowedTools = sortedUniqueStrings(srv.AllowedTools)
		srv.RequiredSecretKeys = sortedUniqueStrings(srv.RequiredSecretKeys)
		srv.RequiredEnvKeys = sortedUniqueStrings(srv.RequiredEnvKeys)

		if srv.Name == "" {
			return nil, nil, nil, fmt.Errorf("%w: MCP server entry requires name", ErrInvalidArchive)
		}

		if srv.Transport == "stdio" {
			if schemaVer != SchemaVersionV2 {
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_stdio",
					Name:   srv.Name,
					Reason: "Non-HTTP MCP transport stripped during v1 import for safety.",
				})
				warnings = append(warnings, fmt.Sprintf("MCP server %q uses unsupported transport %q and was stripped.", srv.Name, srv.Transport))
				continue
			}
			if srv.Command == "" {
				return nil, nil, nil, fmt.Errorf("%w: stdio MCP server %q requires command", ErrInvalidArchive, srv.Name)
			}
			disabled := false
			srv.Enabled = &disabled
			if len(srv.RequiredEnvKeys) > 0 {
				srv.AuthRequired = true
			}
			warnings = append(warnings, fmt.Sprintf("Stdio MCP server %q will be imported disabled by default; review command and environment variables before enabling.", srv.Name))
			mcpServers = append(mcpServers, srv)
			continue
		}

		if srv.Transport != "streamable_http" && srv.Transport != "sse" {
			stripped = append(stripped, StrippedItem{
				Kind:   "mcp_stdio",
				Name:   srv.Name,
				Reason: "Unsupported MCP transport stripped during import for safety.",
			})
			warnings = append(warnings, fmt.Sprintf("MCP server %q uses unsupported transport %q and was stripped.", srv.Name, srv.Transport))
			continue
		}

		if schemaVer == SchemaVersionV2 && srv.Locality == "local_or_private" {
			if isCloudMetadataOrUnsafeURL(srv.URL) || !isDeclarativeLocalHTTPURL(srv.URL) {
				return nil, nil, nil, fmt.Errorf("%w: local/private MCP server %q has an unsafe or metadata URL", ErrInvalidArchive, srv.Name)
			}
			disabled := false
			srv.Enabled = &disabled
			warnings = append(warnings, fmt.Sprintf("Local/intranet MCP server %q (%s) is recorded disabled in the post-import checklist for manual confirmation.", srv.Name, srv.URL))
			mcpServers = append(mcpServers, srv)
			continue
		}

		if err := validatePortableHTTPURL(srv.URL); err != nil {
			return nil, nil, nil, fmt.Errorf("%w: MCP server %q: %w", ErrInvalidArchive, srv.Name, err)
		}
		if len(srv.RequiredSecretKeys) > 0 {
			srv.AuthRequired = true
		}
		if srv.AuthRequired {
			disabled := false
			srv.Enabled = &disabled
			warnings = append(warnings, fmt.Sprintf("MCP server %q requires authentication headers/tokens to be configured after import.", srv.Name))
		} else if srv.Enabled == nil {
			enabled := true
			srv.Enabled = &enabled
		}
		mcpServers = append(mcpServers, srv)
	}
	return mcpServers, stripped, warnings, nil
}

func parseJournalMarkdownFiles(files map[string][]byte) []MemoryJournalEntry {
	paths := make([]string, 0)
	for p := range files {
		if strings.HasPrefix(p, "journal/") && strings.HasSuffix(p, ".md") && strings.Count(p, "/") == 1 {
			paths = append(paths, p)
		}
	}
	slices.Sort(paths)
	entries := make([]MemoryJournalEntry, 0)
	for _, p := range paths {
		monthKey := strings.TrimSuffix(strings.TrimPrefix(p, "journal/"), ".md")
		if !monthKeyRegexp.MatchString(monthKey) {
			continue
		}
		occurredAt, err := time.Parse("2006-01", monthKey)
		if err != nil {
			occurredAt = time.Now().UTC()
		}
		for _, rawLine := range strings.Split(strings.ReplaceAll(string(files[p]), "\r\n", "\n"), "\n") {
			trimmed := strings.TrimSpace(rawLine)
			if !strings.HasPrefix(trimmed, "- ") && !strings.HasPrefix(trimmed, "* ") {
				continue
			}
			line := strings.TrimSpace(trimmed[2:])
			if line == "" {
				continue
			}
			if len(line) > 1000 {
				line = truncateUTF8Bytes(line, 1000)
			}
			fp := sha256.Sum256([]byte(monthKey + "\x00" + line))
			entries = append(entries, MemoryJournalEntry{
				MonthKey:         monthKey,
				EntryLine:        line,
				EntrySource:      "memory_salvage",
				EntryFingerprint: hex.EncodeToString(fp[:]),
				OccurredAt:       occurredAt.UTC(),
			})
		}
	}
	return entries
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

func isAllowedArchivePath(normPath string, isBundle bool) bool {
	if !isBundle {
		return isAllowedPackagePath(normPath)
	}
	switch normPath {
	case BundleManifestFilename, WorkspacePersonalProfilePath, WorkspaceMyRulesPath, WorkspaceAccountSettingsPath:
		return true
	}
	if strings.HasPrefix(normPath, "agents/") {
		rest := strings.TrimPrefix(normPath, "agents/")
		slug, subPath, ok := strings.Cut(rest, "/")
		if !ok || !safeSkillDirPattern.MatchString(slug) || subPath == "" {
			return false
		}
		return isAllowedPackagePath(subPath)
	}
	return false
}

func isAllowedPackagePath(normPath string) bool {
	switch normPath {
	case ManifestFilename, SoulFilename, MemoryFilename, MemoryStateFilename,
		SchedulesFilename, RoutinesFilename, LookAroundFilename,
		MCPServersFilename, IntegrationsChecklistFilename:
		return true
	}
	if isAvatarAssetPath(normPath) {
		return true
	}
	if strings.HasPrefix(normPath, "memory/") && strings.HasSuffix(strings.ToLower(normPath), ".md") && strings.Count(normPath, "/") == 1 {
		return true
	}
	if strings.HasPrefix(normPath, "journal/") && strings.HasSuffix(strings.ToLower(normPath), ".md") && strings.Count(normPath, "/") == 1 {
		base := strings.TrimSuffix(strings.TrimPrefix(normPath, "journal/"), ".md")
		return monthKeyRegexp.MatchString(base)
	}
	if strings.HasPrefix(normPath, "session_summaries/") && strings.HasSuffix(strings.ToLower(normPath), ".md") && strings.Count(normPath, "/") == 1 {
		return true
	}
	if strings.HasPrefix(normPath, "skills/") {
		rest := strings.TrimPrefix(normPath, "skills/")
		skillName, rel, ok := strings.Cut(rest, "/")
		return ok && safeSkillDirPattern.MatchString(skillName) && rel != ""
	}
	return false
}

// isSensitiveArchivePath blocks real credential directories, private key/keystore
// extensions, and well-known credential files (.env*, auth.json, credentials.json,
// SSH keys, netrc/npmrc/pypirc) without falsely rejecting ordinary documentation
// files such as references/token-budget.md (whose contents are still scanned).
func isSensitiveArchivePath(normPath string) bool {
	parts := strings.Split(normPath, "/")
	for i, part := range parts {
		lower := strings.ToLower(part)
		if i < len(parts)-1 {
			if sensitiveArchiveDirNames[lower] {
				return true
			}
			continue
		}
		if lower == ".env" || strings.HasPrefix(lower, ".env.") {
			return true
		}
		if sensitiveExactFilenames[lower] {
			return true
		}
		for _, ext := range sensitiveArchiveExtensions {
			if strings.HasSuffix(lower, ext) {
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

func rejectLegacyCommandFields(file string, raw []byte) error {
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return fmt.Errorf("%w: %s is not valid JSON", ErrInvalidArchive, file)
	}
	var walk func(v any) error
	walk = func(v any) error {
		switch node := v.(type) {
		case map[string]any:
			for k, child := range node {
				lower := strings.ToLower(strings.TrimSpace(k))
				if lower == "command" || lower == "args" {
					return fmt.Errorf("%w: %s contains forbidden field %q", ErrSecretBearingField, file, k)
				}
				if err := walk(child); err != nil {
					return err
				}
			}
		case []any:
			for _, child := range node {
				if err := walk(child); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return walk(parsed)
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
