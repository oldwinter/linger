package agentpackage

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"time"
)

// BuildBundleArchive validates, sanitizes, secret-scans (or optionally auto-redacts),
// and packages multiple Agents plus optional L1 Personal Profile, My Rules,
// Account/Workspace Settings, and Tenant-shared MCP descriptors into a v2.0
// .linger-bundle.zip (or encrypted .linger-backup.enc when Passphrase is set).
func BuildBundleArchive(source BundleExportSource) (ExportResult, error) {
	encrypted := source.Passphrase != ""
	if encrypted {
		if err := ValidatePassphrase(source.Passphrase); err != nil {
			return ExportResult{}, err
		}
	}
	hasWorkspace := source.PersonalProfile != nil || source.MyRules != nil || source.AccountSettings != nil || len(source.SharedMCPs) > 0
	if len(source.Agents) == 0 && !hasWorkspace {
		return ExportResult{}, fmt.Errorf("%w: bundle must include at least one Agent or workspace module", ErrInvalidArchive)
	}

	exportedAt := source.ExportedAt.UTC()
	if exportedAt.IsZero() {
		exportedAt = time.Now().UTC().Truncate(time.Second)
	}

	files := make(map[string][]byte)
	stripped := make([]StrippedItem, 0)
	agentIndex := make([]BundleAgentIndexEntry, 0, len(source.Agents))
	usedSlugs := make(map[string]int, len(source.Agents))
	hasAnotherMe := false

	for _, agentSrc := range source.Agents {
		if agentSrc.ExportedAt.IsZero() {
			agentSrc.ExportedAt = exportedAt
		}
		built, err := buildAgentFileMap(agentSrc)
		if err != nil {
			return ExportResult{}, err
		}
		baseSlug := slugifyAgentName(built.manifest.Agent.Name)
		if built.manifest.Agent.AgentType == "anotherme" {
			hasAnotherMe = true
			if baseSlug == "agent" {
				baseSlug = "another-me"
			}
		}
		// A generated suffix can also be part of another Agent's name.
		// Reserve every final slug and remember the last suffix tried per base.
		slug := baseSlug
		for usedSlugs[slug] != 0 {
			usedSlugs[baseSlug]++
			slug = fmt.Sprintf("%s-%d", baseSlug, usedSlugs[baseSlug])
		}
		usedSlugs[slug] = 1

		prefix := "agents/" + slug + "/"
		for relPath, content := range built.files {
			files[prefix+relPath] = content
		}
		for _, sItem := range built.stripped {
			stripped = append(stripped, StrippedItem{
				Kind:   sItem.Kind,
				Name:   slug + "/" + sItem.Name,
				Reason: sItem.Reason,
			})
		}
		agentIndex = append(agentIndex, BundleAgentIndexEntry{
			Slug:           slug,
			Name:           built.manifest.Agent.Name,
			AgentType:      built.manifest.Agent.AgentType,
			Description:    built.manifest.Agent.Description,
			AvatarKey:      built.manifest.Agent.AvatarKey,
			HasAvatarImage: built.manifest.Includes.HasAvatarImage,
		})
	}

	includes := BundleIncludes{}
	includedModules := make([]string, 0)
	if len(agentIndex) > 0 {
		includedModules = append(includedModules, "agents")
	}

	// Optional Tenant-shared MCP server declarations (non-secret).
	var sharedMCPs []MCPServerDescriptor
	if len(source.SharedMCPs) > 0 {
		var sharedStripped []StrippedItem
		sharedMCPs, sharedStripped = sanitizeMCPServersForExport(source.SharedMCPs)
		for _, sItem := range sharedStripped {
			stripped = append(stripped, StrippedItem{
				Kind:   sItem.Kind,
				Name:   "shared_mcp/" + sItem.Name,
				Reason: sItem.Reason,
			})
		}
		includes.SharedMCPsCount = len(sharedMCPs)
		if len(sharedMCPs) > 0 {
			includedModules = append(includedModules, "shared_mcps")
		}
	}

	// Optional L1 Personal Profile & User Memory.
	if source.PersonalProfile != nil && (source.PersonalProfile.Profile != nil || source.PersonalProfile.UserMemory != nil) {
		encoded, err := marshalPrettyJSON(source.PersonalProfile)
		if err != nil {
			return ExportResult{}, err
		}
		if err := rejectSecretBearingJSONKeys(WorkspacePersonalProfilePath, encoded); err != nil {
			return ExportResult{}, err
		}
		files[WorkspacePersonalProfilePath] = encoded
		if source.PersonalProfile.Profile != nil {
			includes.PersonalProfile = true
			includedModules = append(includedModules, "personal_profile")
		}
		if source.PersonalProfile.UserMemory != nil {
			includes.UserMemory = true
			includedModules = append(includedModules, "user_memory")
		}
	}

	// Optional My Rules (proactive_guidelines).
	if source.MyRules != nil {
		encoded, err := marshalPrettyJSON(source.MyRules)
		if err != nil {
			return ExportResult{}, err
		}
		if err := rejectSecretBearingJSONKeys(WorkspaceMyRulesPath, encoded); err != nil {
			return ExportResult{}, err
		}
		files[WorkspaceMyRulesPath] = encoded
		includes.MyRules = true
		includedModules = append(includedModules, "my_rules")
	}

	// Optional Account & Workspace Global Settings (+ optional client_preferences).
	if source.AccountSettings != nil {
		if len(source.AccountSettings.ClientPreferences) > 0 {
			prefRaw, err := marshalPrettyJSON(source.AccountSettings.ClientPreferences)
			if err != nil {
				return ExportResult{}, err
			}
			if len(prefRaw) > MaxClientPreferencesBytes {
				return ExportResult{}, fmt.Errorf("%w: client_preferences exceeds %d bytes", ErrArchiveTooLarge, MaxClientPreferencesBytes)
			}
			if err := rejectSecretBearingJSONKeys(WorkspaceAccountSettingsPath, prefRaw); err != nil {
				return ExportResult{}, err
			}
			includes.ClientPreferences = true
		}
		encoded, err := marshalPrettyJSON(source.AccountSettings)
		if err != nil {
			return ExportResult{}, err
		}
		if err := rejectSecretBearingJSONKeys(WorkspaceAccountSettingsPath, encoded); err != nil {
			return ExportResult{}, err
		}
		files[WorkspaceAccountSettingsPath] = encoded
		includes.AccountSettings = true
		includedModules = append(includedModules, "account_settings")
	}

	slices.Sort(includedModules)
	includedModules = slices.Compact(includedModules)

	bundleManifest := BundleManifest{
		SchemaVersion: SchemaVersion,
		PackageKind:   BundlePackageKind,
		ExportedAt:    exportedAt,
		SourceSummary: BundleSourceSummary{
			ExportedAgentCount: len(agentIndex),
			HasAnotherMe:       hasAnotherMe,
			IncludedModules:    includedModules,
		},
		Agents:     agentIndex,
		SharedMCPs: sharedMCPs,
		Includes:   includes,
		Stripped:   stripped,
	}
	bundleBytes, err := marshalPrettyJSON(bundleManifest)
	if err != nil {
		return ExportResult{}, err
	}
	files[BundleManifestFilename] = bundleBytes

	redactions := make([]RedactionItem, 0)
	if source.RedactSecrets {
		redactedFiles, items := RedactFiles(files)
		files = redactedFiles
		redactions = items
		if len(redactions) > 0 {
			var redactedBundleManifest BundleManifest
			if err := json.Unmarshal(files[BundleManifestFilename], &redactedBundleManifest); err != nil {
				return ExportResult{}, fmt.Errorf("re-parse redacted %s: %w", BundleManifestFilename, err)
			}
			redactedBundleManifest.Redactions = redactions
			updatedManifest, mErr := marshalPrettyJSON(redactedBundleManifest)
			if mErr != nil {
				return ExportResult{}, mErr
			}
			bundleManifest = redactedBundleManifest
			files[BundleManifestFilename] = updatedManifest
		}
	}

	bundleFindings := scanFilesForExport(files, encrypted, source.RedactSecrets)
	if len(bundleFindings) > 0 {
		return ExportResult{
			Blocked:        true,
			Encrypted:      encrypted,
			Findings:       bundleFindings,
			Redactions:     redactions,
			Archive:        nil,
			Filename:       "",
			SHA256:         "",
			BundleManifest: &bundleManifest,
			Stripped:       bundleManifest.Stripped,
		}, nil
	}

	archiveBytes, err := writeDeterministicZIP(files)
	if err != nil {
		return ExportResult{}, err
	}
	if encrypted {
		archiveBytes, err = EncryptArchiveEnvelope(archiveBytes, source.Passphrase)
		if err != nil {
			return ExportResult{}, err
		}
	}
	digest := sha256.Sum256(archiveBytes)
	return ExportResult{
		Blocked:        false,
		Encrypted:      encrypted,
		Findings:       []SecretFinding{},
		Redactions:     redactions,
		Archive:        archiveBytes,
		Filename:       bundleFilename(encrypted),
		SHA256:         hex.EncodeToString(digest[:]),
		BundleManifest: &bundleManifest,
		Stripped:       bundleManifest.Stripped,
	}, nil
}
