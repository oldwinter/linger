package agentpackage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

var (
	safeSkillDirPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	safeSlugNonASCII    = regexp.MustCompile(`[^a-z0-9]+`)
	fixedZipModTime     = time.Date(1980, time.January, 1, 0, 0, 0, 0, time.UTC)
)

// BuildArchive validates, sanitizes, secret-scans, and packages an Agent into a
// deterministic .linger-agent.zip archive. If any secret is detected across any
// exported file, BuildArchive sets Blocked=true, leaves Archive strictly nil,
// and returns sanitized findings without echoing secret values.
func BuildArchive(source ExportSource) (ExportResult, error) {
	name := strings.TrimSpace(source.Name)
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > MaxAgentNameRunes {
		return ExportResult{}, fmt.Errorf("%w: agent name must be 1 to %d characters", ErrInvalidArchive, MaxAgentNameRunes)
	}
	description := strings.TrimSpace(source.Description)
	if !utf8.ValidString(description) || utf8.RuneCountInString(description) > MaxAgentDescriptionRunes {
		return ExportResult{}, fmt.Errorf("%w: agent description exceeds %d characters", ErrInvalidArchive, MaxAgentDescriptionRunes)
	}
	tagline, err := validateTagline(source.Tagline)
	if err != nil {
		return ExportResult{}, err
	}
	demoPrompts, err := validateDemoPrompts(source.DemoPrompts)
	if err != nil {
		return ExportResult{}, err
	}
	soul := strings.TrimSpace(source.SoulMarkdown)
	if soul == "" || !utf8.ValidString(soul) || utf8.RuneCountInString(soul) > MaxSoulRunes {
		return ExportResult{}, fmt.Errorf("%w: SOUL.md instructions must be 1 to %d characters", ErrInvalidArchive, MaxSoulRunes)
	}

	exportedAt := source.ExportedAt.UTC()
	if exportedAt.IsZero() {
		exportedAt = time.Now().UTC().Truncate(time.Second)
	}

	files := make(map[string][]byte)
	files[SoulFilename] = []byte(soul + "\n")

	stripped := make([]StrippedItem, 0)

	// 1. Optional curated memory files.
	hasMemory := false
	memoryFileNames := make([]string, 0)
	if source.IncludeMemory {
		mem := strings.TrimSpace(source.MemoryMarkdown)
		if mem != "" {
			if !utf8.ValidString(mem) || len(mem) > MaxMemoryBytes {
				return ExportResult{}, fmt.Errorf("%w: MEMORY.md is invalid or exceeds size limit", ErrInvalidArchive)
			}
			files[MemoryFilename] = []byte(mem + "\n")
			hasMemory = true
		}
		for _, mf := range source.MemoryFiles {
			cleanPath, err := normalizeMemoryFilePath(mf.Path)
			if err != nil {
				return ExportResult{}, err
			}
			body := strings.TrimSpace(mf.Content)
			if body == "" {
				continue
			}
			if !utf8.ValidString(body) || len(body) > MaxMemoryBytes {
				return ExportResult{}, fmt.Errorf("%w: memory file %q is invalid or too large", ErrInvalidArchive, cleanPath)
			}
			files[cleanPath] = []byte(body + "\n")
			memoryFileNames = append(memoryFileNames, cleanPath)
			hasMemory = true
		}
		slices.Sort(memoryFileNames)
		memoryFileNames = slices.Compact(memoryFileNames)
	}

	// 2. Optional bound Skills (skills/<name>/SKILL.md + bundled text files).
	skillNames := make([]string, 0)
	if source.IncludeSkills {
		for _, skillEntry := range source.Skills {
			skillName := strings.TrimSpace(skillEntry.Name)
			if !safeSkillDirPattern.MatchString(skillName) {
				return ExportResult{}, fmt.Errorf("%w: invalid skill directory name %q", ErrUnsafeArchivePath, skillName)
			}
			hasSkillMD := false
			staged := make(map[string][]byte, len(skillEntry.Files))
			for relPath, content := range skillEntry.Files {
				normRel, err := normalizeSafeRelativePath(relPath)
				if err != nil {
					return ExportResult{}, fmt.Errorf("%w: skill %q file %q", ErrUnsafeArchivePath, skillName, relPath)
				}
				if isSensitiveArchivePath(normRel) {
					stripped = append(stripped, StrippedItem{
						Kind:   "sensitive_skill_file",
						Name:   "skills/" + skillName + "/" + normRel,
						Reason: "Sensitive credential or key filename stripped from exported Skill.",
					})
					continue
				}
				if normRel == "SKILL.md" {
					hasSkillMD = true
				}
				staged["skills/"+skillName+"/"+normRel] = append([]byte(nil), content...)
			}
			if hasSkillMD {
				for pathKey, content := range staged {
					files[pathKey] = content
				}
				skillNames = append(skillNames, skillName)
			}
		}
		slices.Sort(skillNames)
		skillNames = slices.Compact(skillNames)
	}

	// 3. Optional schedules: ALWAYS forced enabled=false and stripped of precheck shell hooks.
	schedules := make([]ScheduleEntry, 0)
	if source.IncludeSchedules {
		for _, raw := range source.Schedules {
			schedName := strings.TrimSpace(raw.Name)
			instruction := strings.TrimSpace(raw.Instruction)
			if schedName == "" || instruction == "" {
				continue
			}
			if raw.Enabled {
				stripped = append(stripped, StrippedItem{
					Kind:   "schedule_enabled",
					Name:   schedName,
					Reason: "Schedule enabled flag forced to false so imported Agents never double-fire unexpectedly.",
				})
			}
			if raw.HasPrecheck {
				stripped = append(stripped, StrippedItem{
					Kind:   "precheck_command",
					Name:   schedName,
					Reason: "Local shell precheck command stripped from portable schedule export.",
				})
			}
			cadence := strings.TrimSpace(raw.CadenceKind)
			tz := strings.TrimSpace(raw.Timezone)
			if tz == "" {
				tz = "UTC"
			}
			schedules = append(schedules, ScheduleEntry{
				ID:              strings.TrimSpace(raw.ID),
				Name:            schedName,
				CadenceKind:     cadence,
				Timezone:        tz,
				CronExpression:  strings.TrimSpace(raw.CronExpression),
				Hour:            cloneInt32Ptr(raw.Hour),
				Minute:          cloneInt32Ptr(raw.Minute),
				Weekdays:        slices.Clone(raw.Weekdays),
				IntervalMinutes: cloneInt32Ptr(raw.IntervalMinutes),
				Instruction:     instruction,
				ModelOverride:   strings.TrimSpace(raw.ModelOverride),
				Enabled:         false,
			})
		}
		slices.SortFunc(schedules, func(a, b ScheduleEntry) int {
			if c := strings.Compare(a.Name, b.Name); c != 0 {
				return c
			}
			return strings.Compare(a.ID, b.ID)
		})
		if len(schedules) > 0 {
			encoded, err := marshalPrettyJSON(schedules)
			if err != nil {
				return ExportResult{}, err
			}
			files[SchedulesFilename] = encoded
		}
	}

	// 4. Optional MCP servers: ONLY non-secret HTTP/SSE descriptors.
	// Local stdio command MCPs and all secret headers/env are stripped automatically.
	mcpDescriptors := make([]MCPServerDescriptor, 0)
	if source.IncludeMCPServers {
		for _, raw := range source.MCPServers {
			serverName := strings.TrimSpace(raw.Name)
			transport := strings.ToLower(strings.TrimSpace(raw.Transport))
			if serverName == "" {
				continue
			}
			if transport != "streamable_http" && transport != "sse" {
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_stdio",
					Name:   serverName,
					Reason: "Local command (stdio) MCP server stripped from portable Agent package.",
				})
				continue
			}
			trimmedURL := strings.TrimSpace(raw.URL)
			// Only strip non-portable (e.g., loopback/private/http) MCP URLs when
			// they do not carry embedded credentials or secret params; secret-bearing
			// URLs proceed to the hard secret scanner below so export blocks explicitly.
			if err := validatePortableHTTPURL(trimmedURL); err != nil && len(ScanContent(MCPServersFilename, trimmedURL)) == 0 {
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_non_portable_url",
					Name:   serverName,
					Reason: "Non-portable, private, or non-HTTPS MCP server URL stripped from portable Agent package.",
				})
				continue
			}
			if raw.HasSecretHeaders || raw.HasSecretEnv {
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_secrets",
					Name:   serverName,
					Reason: "Secret MCP headers, environment variables, and credentials stripped; re-authenticate after import.",
				})
			}
			mcpDescriptors = append(mcpDescriptors, MCPServerDescriptor{
				Name:         serverName,
				Transport:    transport,
				URL:          trimmedURL,
				AuthRequired: raw.HasSecretHeaders || raw.HasSecretEnv,
			})
		}
		slices.SortFunc(mcpDescriptors, func(a, b MCPServerDescriptor) int {
			return strings.Compare(a.Name, b.Name)
		})
		if len(mcpDescriptors) > 0 {
			encoded, err := marshalPrettyJSON(mcpDescriptors)
			if err != nil {
				return ExportResult{}, err
			}
			files[MCPServersFilename] = encoded
		}
	}

	// 5. Record stripped webhooks, OAuth tokens, and local import notes without exporting them.
	for _, hookName := range sortedUniqueStrings(source.StrippedWebhooks) {
		stripped = append(stripped, StrippedItem{
			Kind:   "webhook",
			Name:   hookName,
			Reason: "Inbound webhook endpoints and signing secrets are never included in Agent packages.",
		})
	}
	for _, connKey := range sortedUniqueStrings(source.StrippedOAuthConnectors) {
		stripped = append(stripped, StrippedItem{
			Kind:   "oauth_token",
			Name:   connKey,
			Reason: "OAuth credentials and connected-app grants are never exported; listed under required_connectors instead.",
		})
	}
	if source.HasImportNotes {
		stripped = append(stripped, StrippedItem{
			Kind:   "import_note",
			Name:   "local-import-notes",
			Reason: "Machine-specific import notes stripped from portable Agent package.",
		})
	}

	requiredConnectors := sortedUniqueStrings(append(slices.Clone(source.RequiredConnectors), source.StrippedOAuthConnectors...))

	manifest := Manifest{
		SchemaVersion: SchemaVersion,
		PackageKind:   PackageKind,
		ExportedAt:    exportedAt,
		Agent: ManifestAgent{
			Name:             name,
			Description:      description,
			Tagline:          tagline,
			DemoPrompts:      demoPrompts,
			AvatarKey:        strings.TrimSpace(source.AvatarKey),
			SuggestedRuntime: cloneSuggestedRuntime(source.SuggestedRuntime),
		},
		Includes: ManifestIncludes{
			Memory:          hasMemory,
			MemoryFiles:     memoryFileNames,
			Skills:          skillNames,
			SchedulesCount:  len(schedules),
			MCPServersCount: len(mcpDescriptors),
		},
		RequiredConnectors: requiredConnectors,
		Stripped:           stripped,
	}
	manifestBytes, err := marshalPrettyJSON(manifest)
	if err != nil {
		return ExportResult{}, err
	}
	files[ManifestFilename] = manifestBytes

	// 6. HARD SECRET-SCAN BLOCKING across EVERY exported file before emitting any archive bytes.
	findings := ScanFiles(files)
	if len(findings) > 0 {
		return ExportResult{
			Blocked:  true,
			Findings: findings,
			Archive:  nil,
			Filename: "",
			SHA256:   "",
			Manifest: manifest,
			Stripped: stripped,
		}, nil
	}

	// 7. Build deterministic ZIP archive.
	archiveBytes, err := writeDeterministicZIP(files)
	if err != nil {
		return ExportResult{}, err
	}
	digest := sha256.Sum256(archiveBytes)
	return ExportResult{
		Blocked:  false,
		Findings: []SecretFinding{},
		Archive:  archiveBytes,
		Filename: packageFilename(name),
		SHA256:   hex.EncodeToString(digest[:]),
		Manifest: manifest,
		Stripped: stripped,
	}, nil
}

func writeDeterministicZIP(files map[string][]byte) ([]byte, error) {
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	slices.Sort(names)

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range names {
		header := &zip.FileHeader{
			Name:     name,
			Method:   zip.Deflate,
			Modified: fixedZipModTime,
		}
		header.SetMode(0o644)
		w, err := zw.CreateHeader(header)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		if _, err := w.Write(files[name]); err != nil {
			_ = zw.Close()
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func packageFilename(name string) string {
	slug := strings.ToLower(strings.TrimSpace(name))
	slug = safeSlugNonASCII.ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-")
	if slug == "" {
		slug = "agent"
	}
	if len(slug) > 48 {
		slug = strings.TrimRight(slug[:48], "-")
	}
	return slug + ArchiveExtension
}

func marshalPrettyJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func sortedUniqueStrings(values []string) []string {
	out := make([]string, 0, len(values))
	for _, val := range values {
		trimmed := strings.TrimSpace(val)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func cloneInt32Ptr(v *int32) *int32 {
	if v == nil {
		return nil
	}
	cp := *v
	return &cp
}

func cloneSuggestedRuntime(v *ManifestSuggestedRuntime) *ManifestSuggestedRuntime {
	if v == nil {
		return nil
	}
	cp := *v
	if cp.RuntimeType == "" && cp.Model == "" && cp.ReasoningEffort == "" {
		return nil
	}
	return &cp
}

func normalizeMemoryFilePath(raw string) (string, error) {
	norm, err := normalizeSafeRelativePath(raw)
	if err != nil {
		return "", fmt.Errorf("%w: unsafe memory file path %q", ErrUnsafeArchivePath, raw)
	}
	if !strings.HasPrefix(norm, "memory/") || !strings.HasSuffix(strings.ToLower(norm), ".md") || strings.Count(norm, "/") != 1 {
		return "", fmt.Errorf("%w: memory topic file must match memory/<topic>.md (%q)", ErrUnsafeArchivePath, raw)
	}
	if isSensitiveArchivePath(norm) {
		return "", fmt.Errorf("%w: sensitive filename %q is forbidden", ErrUnsafeArchivePath, norm)
	}
	return norm, nil
}

func normalizeSafeRelativePath(name string) (string, error) {
	if name == "" || strings.ContainsAny(name, `\:`) || path.IsAbs(name) {
		return "", fmt.Errorf("%w: %q", ErrUnsafeArchivePath, name)
	}
	for i := range len(name) {
		if name[i] < ' ' || name[i] > '~' {
			return "", fmt.Errorf("%w: non-ASCII path %q", ErrUnsafeArchivePath, name)
		}
	}
	trimmed := strings.TrimSuffix(name, "/")
	if trimmed == "" || len(trimmed) > 512 || path.Clean(trimmed) != trimmed || strings.HasPrefix(trimmed, "../") || trimmed == ".." {
		return "", fmt.Errorf("%w: %q", ErrUnsafeArchivePath, name)
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." ||
			strings.HasPrefix(seg, " ") || strings.HasSuffix(seg, " ") || strings.HasSuffix(seg, ".") {
			return "", fmt.Errorf("%w: %q", ErrUnsafeArchivePath, name)
		}
	}
	return trimmed, nil
}
