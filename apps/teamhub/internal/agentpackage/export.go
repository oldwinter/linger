package agentpackage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

var (
	safeSkillDirPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	safeSlugNonASCII    = regexp.MustCompile(`[^a-z0-9]+`)
	monthKeyRegexp      = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}$`)
	fixedZipModTime     = time.Date(1980, time.January, 1, 0, 0, 0, 0, time.UTC)
)

type builtAgentFiles struct {
	files    map[string][]byte
	manifest Manifest
	stripped []StrippedItem
}

// BuildArchive validates, sanitizes, secret-scans (or optionally auto-redacts),
// and packages an Agent into a deterministic v2.0 .linger-agent.zip archive
// (or an Argon2id + AES-256-GCM encrypted backup envelope when Passphrase is set).
// If any blocking secret is detected, BuildArchive sets Blocked=true, leaves
// Archive strictly nil, and returns sanitized findings with redacted line context.
func BuildArchive(source ExportSource) (ExportResult, error) {
	encrypted := source.Passphrase != ""
	if encrypted {
		if err := ValidatePassphrase(source.Passphrase); err != nil {
			return ExportResult{}, err
		}
	}

	built, err := buildAgentFileMap(source)
	if err != nil {
		return ExportResult{}, err
	}

	files := built.files
	manifest := built.manifest
	if err := snapshotSkillMetadata(&manifest, files[ManifestFilename]); err != nil {
		return ExportResult{}, err
	}
	redactions := make([]RedactionItem, 0)

	if source.RedactSecrets {
		redactedFiles, items := RedactFiles(files)
		files = redactedFiles
		redactions = items
		if len(redactions) > 0 {
			var redactedManifest Manifest
			if err := json.Unmarshal(files[ManifestFilename], &redactedManifest); err != nil {
				return ExportResult{}, fmt.Errorf("re-parse redacted %s: %w", ManifestFilename, err)
			}
			redactedManifest.Redactions = redactions
			manifestBytes, mErr := marshalPrettyJSON(redactedManifest)
			if mErr != nil {
				return ExportResult{}, mErr
			}
			manifest = redactedManifest
			files[ManifestFilename] = manifestBytes
		}
	}

	findings := scanFilesForExport(files, encrypted, source.RedactSecrets)
	if len(findings) > 0 {
		return ExportResult{
			Blocked:    true,
			Encrypted:  encrypted,
			Findings:   findings,
			Redactions: redactions,
			Archive:    nil,
			Filename:   "",
			SHA256:     "",
			Manifest:   manifest,
			Stripped:   manifest.Stripped,
		}, nil
	}

	archiveBytes, err := writeDeterministicZIP(files)
	if err != nil {
		return ExportResult{}, err
	}
	filename := packageFilename(manifest.Agent.Name)
	if encrypted {
		archiveBytes, err = EncryptArchiveEnvelope(archiveBytes, source.Passphrase)
		if err != nil {
			return ExportResult{}, err
		}
		filename = strings.TrimSuffix(filename, ArchiveExtension) + EncryptedArchiveExtension
	}
	digest := sha256.Sum256(archiveBytes)
	return ExportResult{
		Blocked:    false,
		Encrypted:  encrypted,
		Findings:   []SecretFinding{},
		Redactions: redactions,
		Archive:    archiveBytes,
		Filename:   filename,
		SHA256:     hex.EncodeToString(digest[:]),
		Manifest:   manifest,
		Stripped:   manifest.Stripped,
	}, nil
}

// scanFilesForExport scans packaged files for residual secrets, enforcing full
// zero-secret blocking whenever plaintext export or explicit auto-redaction is active.
func scanFilesForExport(files map[string][]byte, encrypted, redactSecrets bool) []SecretFinding {
	return filterFindingsForExport(ScanFiles(files), encrypted && !redactSecrets)
}

// filterFindingsForExport enforces strict zero-secret blocking on plaintext
// packages while allowing non-critical local config / high-entropy text inside
// passphrase-encrypted personal backups (private keys and Linger credentials
// always remain blocked unless auto-redacted).
func filterFindingsForExport(findings []SecretFinding, encrypted bool) []SecretFinding {
	if !encrypted || len(findings) == 0 {
		return findings
	}
	out := make([]SecretFinding, 0)
	for _, f := range findings {
		switch f.Rule {
		case "pem_private_key", "linger_credential":
			out = append(out, f)
		}
	}
	return out
}

func buildAgentFileMap(source ExportSource) (builtAgentFiles, error) {
	name := strings.TrimSpace(source.Name)
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > MaxAgentNameRunes {
		return builtAgentFiles{}, fmt.Errorf("%w: agent name must be 1 to %d characters", ErrInvalidArchive, MaxAgentNameRunes)
	}
	description := strings.TrimSpace(source.Description)
	if !utf8.ValidString(description) || utf8.RuneCountInString(description) > MaxAgentDescriptionRunes {
		return builtAgentFiles{}, fmt.Errorf("%w: agent description exceeds %d characters", ErrInvalidArchive, MaxAgentDescriptionRunes)
	}
	tagline, err := validateTagline(source.Tagline)
	if err != nil {
		return builtAgentFiles{}, err
	}
	demoPrompts, err := validateDemoPrompts(source.DemoPrompts)
	if err != nil {
		return builtAgentFiles{}, err
	}
	soul := strings.TrimSpace(source.SoulMarkdown)
	if soul == "" || !utf8.ValidString(soul) || utf8.RuneCountInString(soul) > MaxSoulRunes {
		return builtAgentFiles{}, fmt.Errorf("%w: SOUL.md instructions must be 1 to %d characters", ErrInvalidArchive, MaxSoulRunes)
	}

	agentType := strings.TrimSpace(source.AgentType)
	if agentType == "" {
		agentType = "general"
	}
	if agentType != "general" && agentType != "anotherme" {
		return builtAgentFiles{}, fmt.Errorf("%w: unsupported agent_type %q", ErrInvalidArchive, agentType)
	}

	visibilityScope := strings.TrimSpace(source.VisibilityScope)
	if visibilityScope == "" {
		visibilityScope = "sponsor"
	}
	if visibilityScope != "sponsor" && visibilityScope != "workspace" {
		return builtAgentFiles{}, fmt.Errorf("%w: unsupported visibility_scope %q", ErrInvalidArchive, visibilityScope)
	}

	exportedAt := source.ExportedAt.UTC()
	if exportedAt.IsZero() {
		exportedAt = time.Now().UTC().Truncate(time.Second)
	}

	files := make(map[string][]byte)
	files[SoulFilename] = []byte(soul + "\n")

	stripped := make([]StrippedItem, 0)

	// 0. Optional custom avatar image (assets/avatar.{png,jpg,webp}).
	avatarFile := ""
	if source.AvatarAsset != nil && len(source.AvatarAsset.Data) > 0 {
		if len(source.AvatarAsset.Data) > MaxAvatarBinaryBytes {
			return builtAgentFiles{}, fmt.Errorf("%w: avatar image exceeds %d bytes", ErrArchiveTooLarge, MaxAvatarBinaryBytes)
		}
		targetPath := strings.TrimSpace(source.AvatarAsset.Path)
		if targetPath == "" {
			var ok bool
			targetPath, ok = avatarPathForMediaType(source.AvatarAsset.MediaType)
			if !ok {
				return builtAgentFiles{}, fmt.Errorf("%w: unsupported avatar image media type %q", ErrInvalidArchive, source.AvatarAsset.MediaType)
			}
		}
		if !isAvatarAssetPath(targetPath) || !isValidAllowedBinaryContent(targetPath, source.AvatarAsset.Data) {
			return builtAgentFiles{}, fmt.Errorf("%w: avatar image payload failed magic-byte validation", ErrInvalidArchive)
		}
		files[targetPath] = append([]byte(nil), source.AvatarAsset.Data...)
		avatarFile = targetPath
	}

	// 1. Optional curated memory, summary, journals, session summaries, and retired anti-resurrection ledger.
	hasMemory := false
	hasMemorySummary := false
	memoryFileNames := make([]string, 0)
	journalMonths := make([]string, 0)
	sessionSummariesCount := 0
	retiredEntriesCount := 0

	if source.IncludeMemory {
		mem := strings.TrimSpace(source.MemoryMarkdown)
		if mem != "" {
			if !utf8.ValidString(mem) || len(mem) > MaxMemoryBytes {
				return builtAgentFiles{}, fmt.Errorf("%w: MEMORY.md is invalid or exceeds size limit", ErrInvalidArchive)
			}
			files[MemoryFilename] = []byte(mem + "\n")
			hasMemory = true
		}
		for _, mf := range source.MemoryFiles {
			cleanPath, err := normalizeMemoryFilePath(mf.Path)
			if err != nil {
				return builtAgentFiles{}, err
			}
			body := strings.TrimSpace(mf.Content)
			if body == "" {
				continue
			}
			if !utf8.ValidString(body) || len(body) > MaxMemoryBytes {
				return builtAgentFiles{}, fmt.Errorf("%w: memory file %q is invalid or too large", ErrInvalidArchive, cleanPath)
			}
			files[cleanPath] = []byte(body + "\n")
			memoryFileNames = append(memoryFileNames, cleanPath)
			hasMemory = true
		}
		slices.Sort(memoryFileNames)
		memoryFileNames = slices.Compact(memoryFileNames)

		if source.MemoryState != nil {
			ms := MemoryState{
				Summary:        strings.TrimSpace(source.MemoryState.Summary),
				Sessions:       source.MemoryState.Sessions,
				JournalEntries: slices.Clone(source.MemoryState.JournalEntries),
				RetiredEntries: slices.Clone(source.MemoryState.RetiredEntries),
			}
			if len(ms.Summary) > MaxMemorySummaryBytes || !utf8.ValidString(ms.Summary) {
				return builtAgentFiles{}, fmt.Errorf("%w: memory summary is invalid or exceeds %d bytes", ErrInvalidArchive, MaxMemorySummaryBytes)
			}
			if ms.Summary != "" {
				hasMemorySummary = true
				hasMemory = true
			}

			// Render monthly journals to journal/YYYY-MM.md for readability & portability.
			if len(ms.JournalEntries) > 0 {
				byMonth := make(map[string][]MemoryJournalEntry)
				for _, je := range ms.JournalEntries {
					mk := strings.TrimSpace(je.MonthKey)
					line := strings.TrimSpace(je.EntryLine)
					if !monthKeyRegexp.MatchString(mk) || line == "" {
						continue
					}
					byMonth[mk] = append(byMonth[mk], je)
				}
				for mk := range byMonth {
					journalMonths = append(journalMonths, mk)
				}
				slices.Sort(journalMonths)
				for _, mk := range journalMonths {
					entries := byMonth[mk]
					slices.SortFunc(entries, func(a, b MemoryJournalEntry) int {
						if !a.OccurredAt.Equal(b.OccurredAt) {
							if a.OccurredAt.Before(b.OccurredAt) {
								return -1
							}
							return 1
						}
						return strings.Compare(a.EntryLine, b.EntryLine)
					})
					var jb strings.Builder
					jb.WriteString("# Work Journal ")
					jb.WriteString(mk)
					jb.WriteString("\n\n")
					for _, e := range entries {
						jb.WriteString("- ")
						jb.WriteString(strings.TrimSpace(e.EntryLine))
						jb.WriteByte('\n')
					}
					files["journal/"+mk+".md"] = []byte(jb.String())
				}
				hasMemory = true
			}

			// Render session summaries under session_summaries/<hash>.md.
			if len(ms.Sessions) > 0 {
				sessionKeys := make([]string, 0, len(ms.Sessions))
				for k := range ms.Sessions {
					sessionKeys = append(sessionKeys, k)
				}
				slices.Sort(sessionKeys)
				for _, sk := range sessionKeys {
					raw := ms.Sessions[sk]
					summaryText := renderSessionSummaryMarkdown(sk, raw)
					if summaryText == "" {
						continue
					}
					h := sha256.Sum256([]byte(sk))
					pathKey := "session_summaries/" + hex.EncodeToString(h[:8]) + ".md"
					files[pathKey] = []byte(summaryText)
					sessionSummariesCount++
				}
				if sessionSummariesCount > 0 {
					hasMemory = true
				}
			}

			retiredEntriesCount = len(ms.RetiredEntries)
			if ms.Summary != "" || len(ms.Sessions) > 0 || len(ms.JournalEntries) > 0 || len(ms.RetiredEntries) > 0 {
				encoded, mErr := marshalPrettyJSON(ms)
				if mErr != nil {
					return builtAgentFiles{}, mErr
				}
				files[MemoryStateFilename] = encoded
			}
		}
	}

	// 2. Optional bound Skills (skills/<name>/SKILL.md + bundled text & allowed static binary assets).
	skillNames := make([]string, 0)
	skillsMeta := make([]ManifestSkillMeta, 0)
	if source.IncludeSkills {
		for _, skillEntry := range source.Skills {
			skillName := strings.TrimSpace(skillEntry.Name)
			if !safeSkillDirPattern.MatchString(skillName) {
				return builtAgentFiles{}, fmt.Errorf("%w: invalid skill directory name %q", ErrUnsafeArchivePath, skillName)
			}
			hasSkillMD := false
			staged := make(map[string][]byte, len(skillEntry.Files))
			// Omitted files are recorded in traversal order in the manifest.
			for _, relPath := range slices.Sorted(maps.Keys(skillEntry.Files)) {
				content := skillEntry.Files[relPath]
				normRel, err := normalizeSafeRelativePath(relPath)
				if err != nil {
					return builtAgentFiles{}, fmt.Errorf("%w: skill %q file %q", ErrUnsafeArchivePath, skillName, relPath)
				}
				if isSensitiveArchivePath(normRel) {
					stripped = append(stripped, StrippedItem{
						Kind:   "sensitive_skill_file",
						Name:   "skills/" + skillName + "/" + normRel,
						Reason: "Sensitive credential or key filename stripped from exported Skill.",
					})
					continue
				}
				fullPath := "skills/" + skillName + "/" + normRel
				if bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
					if !isAllowedBinaryAssetPath(fullPath) || !isValidAllowedBinaryContent(fullPath, content) {
						stripped = append(stripped, StrippedItem{
							Kind:   "unsupported_skill_binary",
							Name:   fullPath,
							Reason: "Unsupported binary file stripped from exported Skill.",
						})
						continue
					}
				}
				if normRel == "SKILL.md" {
					hasSkillMD = true
				}
				staged[fullPath] = append([]byte(nil), content...)
			}
			if hasSkillMD {
				for pathKey, content := range staged {
					files[pathKey] = content
				}
				skillNames = append(skillNames, skillName)
				if skillEntry.Meta != nil {
					metaCopy := *skillEntry.Meta
					metaCopy.Name = skillName
					skillsMeta = append(skillsMeta, metaCopy)
				} else {
					skillsMeta = append(skillsMeta, ManifestSkillMeta{
						Name:    skillName,
						Enabled: true,
					})
				}
			}
		}
		slices.Sort(skillNames)
		skillNames = slices.Compact(skillNames)
		slices.SortFunc(skillsMeta, func(a, b ManifestSkillMeta) int {
			return strings.Compare(a.Name, b.Name)
		})
	}

	// 3. Optional Routines (routines.json): supports daily, weekly, every_n_minutes, cron, once, once_wait, and event-triggered routines.
	// ALWAYS forced enabled=false and stripped of precheck shell hooks.
	routines := make([]ScheduleEntry, 0)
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
					Reason: "Routine enabled flag forced to false so imported Agents never double-fire unexpectedly.",
				})
			}
			if raw.HasPrecheck {
				stripped = append(stripped, StrippedItem{
					Kind:   "precheck_command",
					Name:   schedName,
					Reason: "Local shell precheck command stripped from portable Routine export.",
				})
			}
			tz := strings.TrimSpace(raw.Timezone)
			if tz == "" {
				tz = "UTC"
			}
			roomScope := strings.TrimSpace(raw.RoomScope)
			if roomScope == "" {
				roomScope = "direct"
			}
			var runAtCopy *time.Time
			if raw.RunAt != nil {
				t := raw.RunAt.UTC()
				runAtCopy = &t
			}
			eventRules, strippedWebhookBinding := sanitizeRoutineEventRules(raw.EventRules)
			if strippedWebhookBinding {
				stripped = append(stripped, StrippedItem{
					Kind:   "routine_event_rule_webhook_id",
					Name:   schedName,
					Reason: "Tenant-bound webhook_id stripped from event_listener rule; rebind a webhook endpoint on the target workspace before enabling.",
				})
			}
			routines = append(routines, ScheduleEntry{
				ID:              strings.TrimSpace(raw.ID),
				Name:            schedName,
				CadenceKind:     strings.TrimSpace(raw.CadenceKind),
				Timezone:        tz,
				CronExpression:  strings.TrimSpace(raw.CronExpression),
				Hour:            cloneInt32Ptr(raw.Hour),
				Minute:          cloneInt32Ptr(raw.Minute),
				Weekdays:        slices.Clone(raw.Weekdays),
				IntervalMinutes: cloneInt32Ptr(raw.IntervalMinutes),
				RunAt:           runAtCopy,
				WaitEventSource: strings.TrimSpace(raw.WaitEventSource),
				WaitEventKey:    strings.TrimSpace(raw.WaitEventKey),
				WaitEventKinds:  slices.Clone(raw.WaitEventKinds),
				EventRules:      eventRules,
				Trigger:         cloneRoutineListeners(raw.Trigger),
				RoomScope:       roomScope,
				SourceRoomName:  strings.TrimSpace(raw.SourceRoomName),
				Instruction:     instruction,
				ModelOverride:   strings.TrimSpace(raw.ModelOverride),
				Enabled:         false,
				WasEnabled:      raw.Enabled,
			})
		}
		slices.SortFunc(routines, func(a, b ScheduleEntry) int {
			if c := strings.Compare(a.Name, b.Name); c != 0 {
				return c
			}
			return strings.Compare(a.ID, b.ID)
		})
		if len(routines) > 0 {
			encoded, err := marshalPrettyJSON(routines)
			if err != nil {
				return builtAgentFiles{}, err
			}
			files[RoutinesFilename] = encoded
		}
	}

	// 4. Optional Look Around proactive sweep configuration (always forced enabled=false).
	hasLookAround := false
	if source.IncludeLookAround && source.LookAround != nil {
		la := *source.LookAround
		if la.Enabled {
			la.WasEnabled = true
			stripped = append(stripped, StrippedItem{
				Kind:   "look_around_enabled",
				Name:   "look_around",
				Reason: "Look Around enabled flag forced to false on export; re-enable manually on the target device.",
			})
		}
		la.Enabled = false
		if strings.TrimSpace(la.Timezone) == "" {
			la.Timezone = "UTC"
		}
		la.ScopeRepos = sortedUniqueStrings(la.ScopeRepos)
		la.ScopeChannels = sortedUniqueStrings(la.ScopeChannels)
		encoded, err := marshalPrettyJSON(la)
		if err != nil {
			return builtAgentFiles{}, err
		}
		files[LookAroundFilename] = encoded
		hasLookAround = true
	}

	// 5. Optional MCP servers: preserve public HTTPS, local/private HTTP (non-metadata),
	//    and stdio declarative templates with allowed_tools and secret/env key names (ZERO secret values).
	mcpDescriptors := make([]MCPServerDescriptor, 0)
	if source.IncludeMCPServers {
		var mcpStripped []StrippedItem
		mcpDescriptors, mcpStripped = sanitizeMCPServersForExport(source.MCPServers)
		stripped = append(stripped, mcpStripped...)
		if len(mcpDescriptors) > 0 {
			encoded, err := marshalPrettyJSON(mcpDescriptors)
			if err != nil {
				return builtAgentFiles{}, err
			}
			files[MCPServersFilename] = encoded
		}
	}

	// 6. Record stripped webhooks, OAuth tokens, external channel bindings/askers, and local import notes.
	webhookNames := slices.Clone(source.StrippedWebhooks)
	for _, wh := range source.Webhooks {
		if n := strings.TrimSpace(wh.Name); n != "" {
			webhookNames = append(webhookNames, n)
		}
	}
	for _, hookName := range sortedUniqueStrings(webhookNames) {
		stripped = append(stripped, StrippedItem{
			Kind:   "webhook",
			Name:   hookName,
			Reason: "Inbound webhook endpoints and signing secrets are never included; non-secret template recorded in integrations_checklist.json.",
		})
	}
	for _, connKey := range sortedUniqueStrings(source.StrippedOAuthConnectors) {
		stripped = append(stripped, StrippedItem{
			Kind:   "oauth_token",
			Name:   connKey,
			Reason: "OAuth credentials and connected-app grants are never exported; listed under required_connectors instead.",
		})
	}
	for _, ch := range source.ExternalChannelBindings {
		label := strings.TrimSpace(ch.WorkspaceName)
		if label == "" {
			label = ch.Provider + ":" + ch.WorkspaceID
		}
		stripped = append(stripped, StrippedItem{
			Kind:   "external_channel_binding",
			Name:   label,
			Reason: "External channel bridge credentials are never exported; reconnect after import.",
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

	// Write integrations_checklist.json when any non-secret integration templates exist.
	checklist := IntegrationsChecklist{
		OAuthConnectors:         requiredConnectors,
		Webhooks:                slices.Clone(source.Webhooks),
		ExternalChannelBindings: slices.Clone(source.ExternalChannelBindings),
		ExternalAskers:          slices.Clone(source.ExternalAskers),
	}
	integrationsCount := len(checklist.OAuthConnectors) + len(checklist.Webhooks) + len(checklist.ExternalChannelBindings) + len(checklist.ExternalAskers)
	if integrationsCount > 0 {
		encoded, err := marshalPrettyJSON(checklist)
		if err != nil {
			return builtAgentFiles{}, err
		}
		files[IntegrationsChecklistFilename] = encoded
	}

	manifest := Manifest{
		SchemaVersion: SchemaVersion,
		PackageKind:   PackageKind,
		ExportedAt:    exportedAt,
		Agent: ManifestAgent{
			Name:                    name,
			Description:             description,
			AgentType:               agentType,
			VisibilityScope:         visibilityScope,
			InheritSharedMCPs:       source.InheritSharedMCPs,
			FollowsAnotherMeRuntime: source.FollowsAnotherMeRuntime,
			ReceivesAllMessages:     source.ReceivesAllMessages,
			Tagline:                 tagline,
			DemoPrompts:             demoPrompts,
			AvatarKey:               strings.TrimSpace(source.AvatarKey),
			AvatarFile:              avatarFile,
			SuggestedRuntime:        cloneSuggestedRuntime(source.SuggestedRuntime),
			SkillsMeta:              skillsMeta,
		},
		Includes: ManifestIncludes{
			Memory:                     hasMemory,
			MemoryFiles:                memoryFileNames,
			Skills:                     skillNames,
			SchedulesCount:             len(routines),
			MCPServersCount:            len(mcpDescriptors),
			HasAvatarImage:             avatarFile != "",
			HasMemorySummary:           hasMemorySummary,
			JournalMonths:              journalMonths,
			SessionSummariesCount:      sessionSummariesCount,
			RetiredEntriesCount:        retiredEntriesCount,
			RoutinesCount:              len(routines),
			HasLookAround:              hasLookAround,
			IntegrationsChecklistCount: integrationsCount,
		},
		RequiredConnectors: requiredConnectors,
		Stripped:           stripped,
	}
	manifestBytes, err := marshalPrettyJSON(manifest)
	if err != nil {
		return builtAgentFiles{}, err
	}
	files[ManifestFilename] = manifestBytes

	return builtAgentFiles{
		files:    files,
		manifest: manifest,
		stripped: stripped,
	}, nil
}

func sanitizeMCPServersForExport(rawServers []RawMCPServer) ([]MCPServerDescriptor, []StrippedItem) {
	descriptors := make([]MCPServerDescriptor, 0, len(rawServers))
	stripped := make([]StrippedItem, 0)
	for _, raw := range rawServers {
		serverName := strings.TrimSpace(raw.Name)
		transport := strings.ToLower(strings.TrimSpace(raw.Transport))
		if serverName == "" {
			continue
		}
		allowedTools := sortedUniqueStrings(raw.AllowedTools)
		if transport == "stdio" {
			cmd := strings.TrimSpace(raw.Command)
			if cmd == "" {
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_stdio",
					Name:   serverName,
					Reason: "Local command (stdio) MCP server without portable command stripped from Agent package.",
				})
				continue
			}
			envKeys := sortedUniqueStrings(raw.RequiredEnvKeys)
			authRequired := raw.HasSecretEnv || len(envKeys) > 0
			if authRequired {
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_secrets",
					Name:   serverName,
					Reason: "Stdio MCP environment secret values stripped; only required variable names are preserved.",
				})
			}
			stripped = append(stripped, StrippedItem{
				Kind:   "mcp_stdio",
				Name:   serverName,
				Reason: "Stdio MCP server declaration preserved disabled by default; review and enable manually on the target device.",
			})
			disabled := false
			descriptors = append(descriptors, MCPServerDescriptor{
				Name:            serverName,
				Transport:       "stdio",
				Command:         cmd,
				Args:            slices.Clone(raw.Args),
				AllowedTools:    allowedTools,
				Enabled:         &disabled,
				AuthRequired:    authRequired,
				RequiredEnvKeys: envKeys,
			})
			continue
		}
		if transport != "streamable_http" && transport != "sse" {
			stripped = append(stripped, StrippedItem{
				Kind:   "mcp_unsupported_transport",
				Name:   serverName,
				Reason: "Unsupported MCP transport stripped from Agent package.",
			})
			continue
		}

		trimmedURL := strings.TrimSpace(raw.URL)
		secretKeys := sortedUniqueStrings(raw.RequiredSecretKeys)
		authRequired := raw.HasSecretHeaders || raw.HasSecretEnv || len(secretKeys) > 0

		// If the URL carries credentials or secret query params, let it proceed
		// into the hard secret scanner below so export blocks (or auto-redacts)
		// explicitly instead of silently stripping a secret URL.
		hasEmbeddedSecret := len(ScanContent(MCPServersFilename, trimmedURL)) > 0
		locality := "public"
		if err := validatePortableHTTPURL(trimmedURL); err != nil {
			if !hasEmbeddedSecret {
				if isCloudMetadataOrUnsafeURL(trimmedURL) || !isDeclarativeLocalHTTPURL(trimmedURL) {
					stripped = append(stripped, StrippedItem{
						Kind:   "mcp_non_portable_url",
						Name:   serverName,
						Reason: "Non-portable, link-local/metadata, or malformed MCP server URL stripped from Agent package.",
					})
					continue
				}
				locality = "local_or_private"
				stripped = append(stripped, StrippedItem{
					Kind:   "mcp_local_http",
					Name:   serverName,
					Reason: "Local/intranet HTTP MCP server preserved disabled by default for manual review on the target device.",
				})
			}
		}

		if authRequired {
			stripped = append(stripped, StrippedItem{
				Kind:   "mcp_secrets",
				Name:   serverName,
				Reason: "Secret MCP headers, environment variables, and credentials stripped; re-authenticate after import.",
			})
		}

		enabledVal := raw.Enabled
		if locality == "local_or_private" || authRequired {
			enabledVal = false
		}
		desc := MCPServerDescriptor{
			Name:               serverName,
			Transport:          transport,
			URL:                trimmedURL,
			AllowedTools:       allowedTools,
			Enabled:            &enabledVal,
			AuthRequired:       authRequired,
			RequiredSecretKeys: secretKeys,
		}
		if locality != "public" {
			desc.Locality = locality
		}
		descriptors = append(descriptors, desc)
	}
	slices.SortFunc(descriptors, func(a, b MCPServerDescriptor) int {
		return strings.Compare(a.Name, b.Name)
	})
	return descriptors, stripped
}

func isCloudMetadataOrUnsafeURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n\\") {
		return true
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" || parsed.User != nil || parsed.Fragment != "" {
		return true
	}
	rawHost := parsed.Hostname()
	if rawHost == "" || strings.Contains(parsed.Host, "%") || strings.Contains(rawHost, "%") {
		return true
	}
	if err := netaddr.ValidateHostSyntax(rawHost); err != nil {
		return true
	}
	host := netaddr.NormalizeHost(rawHost)
	if host == "" ||
		host == "metadata" ||
		host == "instance-data" ||
		strings.HasSuffix(host, ".metadata.google.internal") ||
		strings.HasSuffix(host, ".metadata.goog") ||
		strings.HasSuffix(host, ".instance-data.ec2.internal") {
		return true
	}
	return false
}

func isDeclarativeLocalHTTPURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 || !utf8.ValidString(trimmed) || strings.ContainsAny(trimmed, " \t\r\n\\") {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" || parsed.User != nil || parsed.Fragment != "" {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if parsed.Hostname() == "" || strings.HasSuffix(parsed.Host, ":") {
		return false
	}
	if portStr := parsed.Port(); portStr != "" {
		port, pErr := strconv.Atoi(portStr)
		if pErr != nil || port < 1 || port > 65535 {
			return false
		}
	}
	for key := range parsed.Query() {
		if isSecretQueryKey(key) {
			return false
		}
	}
	return !isCloudMetadataOrUnsafeURL(trimmed)
}

func renderSessionSummaryMarkdown(sessionKey string, raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var asString string
	if json.Unmarshal(trimmed, &asString) == nil {
		asString = strings.TrimSpace(asString)
		if asString == "" {
			return ""
		}
		return fmt.Sprintf("# Session %s\n\n%s\n", sessionKey, asString)
	}
	var asObj map[string]any
	if json.Unmarshal(trimmed, &asObj) == nil && len(asObj) > 0 {
		if summary, ok := asObj["summary"].(string); ok && strings.TrimSpace(summary) != "" {
			return fmt.Sprintf("# Session %s\n\n%s\n", sessionKey, strings.TrimSpace(summary))
		}
		if pretty, err := marshalPrettyJSON(asObj); err == nil {
			return fmt.Sprintf("# Session %s\n\n```json\n%s```\n", sessionKey, string(pretty))
		}
	}
	return ""
}

func sanitizeRoutineEventRules(in []RoutineEventRule) ([]RoutineEventRule, bool) {
	if len(in) == 0 {
		return nil, false
	}
	out := make([]RoutineEventRule, 0, len(in))
	strippedWebhook := false
	for _, rule := range in {
		src := strings.TrimSpace(rule.Source)
		evt := strings.TrimSpace(rule.Event)
		if src == "" || evt == "" {
			continue
		}
		needsRebind := rule.NeedsWebhookRebind || strings.TrimSpace(rule.WebhookID) != ""
		if strings.TrimSpace(rule.WebhookID) != "" {
			strippedWebhook = true
		}
		out = append(out, RoutineEventRule{
			Source:             src,
			Event:              evt,
			In:                 slices.Clone(rule.In),
			Subject:            strings.TrimSpace(rule.Subject),
			Contains:           strings.TrimSpace(rule.Contains),
			From:               slices.Clone(rule.From),
			Except:             slices.Clone(rule.Except),
			Label:              strings.TrimSpace(rule.Label),
			Project:            strings.TrimSpace(rule.Project),
			NeedsWebhookRebind: needsRebind,
		})
	}
	if len(out) == 0 {
		return nil, strippedWebhook
	}
	return out, strippedWebhook
}

func cloneRoutineListeners(in []RoutineListenerSpec) []RoutineListenerSpec {
	if len(in) == 0 {
		return nil
	}
	out := make([]RoutineListenerSpec, len(in))
	for i, spec := range in {
		cp := spec
		if spec.Match != nil {
			m := *spec.Match
			cp.Match = &m
		}
		cp.Events = slices.Clone(spec.Events)
		out[i] = cp
	}
	return out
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

func slugifyAgentName(name string) string {
	slug := strings.ToLower(strings.TrimSpace(name))
	slug = safeSlugNonASCII.ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-")
	if slug == "" {
		slug = "agent"
	}
	if len(slug) > 48 {
		slug = strings.TrimRight(slug[:48], "-")
		if slug == "" {
			slug = "agent"
		}
	}
	return slug
}

func packageFilename(name string) string {
	return slugifyAgentName(name) + ArchiveExtension
}

func bundleFilename(encrypted bool) string {
	if encrypted {
		return "linger-migration-backup" + EncryptedArchiveExtension
	}
	return "linger-migration-bundle" + BundleArchiveExtension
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
