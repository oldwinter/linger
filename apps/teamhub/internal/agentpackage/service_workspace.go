package agentpackage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxUserMemoryMarkdownBytes = 16384
	maxProactiveRulesCount     = 20
	maxProactiveCluesCount     = 20
	maxProactiveDeletedCount   = 20
	maxProactiveRuleRunes      = 200
)

var canonicalUserMemorySectionOrder = []struct {
	key   string
	title string
}{
	{key: "profile", title: "Profile"},
	{key: "career", title: "Career"},
	{key: "interests", title: "Interests"},
	{
		key:   "communication_and_working_style",
		title: "Communication & Working Style",
	},
	{key: "milestones", title: "Milestones"},
}

func normalizeWorkspaceMergePolicy(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case WorkspaceMergeKeepExisting:
		return WorkspaceMergeKeepExisting
	case WorkspaceMergeReplace:
		return WorkspaceMergeReplace
	case "", WorkspaceMergeMerge:
		return WorkspaceMergeMerge
	default:
		return ""
	}
}

func (s *Service) loadWorkspacePersonalProfile(ctx context.Context, tenantID, ownerActorID string) (*WorkspacePersonalProfile, error) {
	out := &WorkspacePersonalProfile{}

	// 1. L1 Personal Profile (personal_profile_currents + personal_profile_revisions).
	var promptVersion, markdown string
	var profileDoc []byte
	var sourceApps []string
	err := s.pool.QueryRow(ctx, `
		SELECT r.prompt_version, r.markdown, r.profile, r.source_apps
		FROM personal_profile_currents c
		JOIN personal_profile_revisions r ON r.id = c.revision_id
		WHERE c.tenant_id = $1 AND c.owner_actor_id = $2
	`, tenantID, ownerActorID).Scan(&promptVersion, &markdown, &profileDoc, &sourceApps)
	if err == nil && len(profileDoc) > 0 {
		out.Profile = &WorkspaceProfileDocument{
			Document:      json.RawMessage(append([]byte(nil), profileDoc...)),
			Markdown:      markdown,
			PromptVersion: promptVersion,
			SourceApps:    sortedUniqueStrings(sourceApps),
		}
	} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	// 2. L1 User Memory (latest user_memory_revisions).
	var rawSections []byte
	var umMarkdown string
	err = s.pool.QueryRow(ctx, `
		SELECT sections, markdown
		FROM user_memory_revisions
		WHERE tenant_id = $1 AND owner_actor_id = $2
		ORDER BY version DESC
		LIMIT 1
	`, tenantID, ownerActorID).Scan(&rawSections, &umMarkdown)
	if err == nil && len(rawSections) > 0 {
		sections := map[string][]WorkspaceUserMemoryEntry{}
		if uErr := json.Unmarshal(rawSections, &sections); uErr == nil {
			out.UserMemory = &WorkspaceUserMemory{
				Sections: sections,
				Markdown: umMarkdown,
			}
		}
	} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	if out.Profile == nil && out.UserMemory == nil {
		return nil, nil
	}
	return out, nil
}

func (s *Service) loadWorkspaceMyRules(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) (*WorkspaceMyRules, error) {
	guidelineParams := store.GetLatestProactiveGuidelineParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}
	row, err := queries.GetLatestProactiveGuideline(ctx, guidelineParams)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &WorkspaceMyRules{
		Rules:        json.RawMessage(append([]byte(nil), row.Rules...)),
		DeletedRules: json.RawMessage(append([]byte(nil), row.DeletedRules...)),
		Clues:        json.RawMessage(append([]byte(nil), row.Clues...)),
	}, nil
}

func (s *Service) loadWorkspaceAccountSettings(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, ownerActorID string,
	clientPrefs map[string]any,
) (*WorkspaceAccountSettings, error) {
	settings := &WorkspaceAccountSettings{}
	hasAny := false

	// 1. Account text profile (display_name, bio, organization — never email/password/session).
	profSvc := account.NewProfileService(s.pool)
	if prof, err := profSvc.GetActor(ctx, tenantID, ownerActorID); err == nil {
		if strings.TrimSpace(prof.Name) != "" || strings.TrimSpace(prof.Bio) != "" || strings.TrimSpace(prof.Organization) != "" {
			settings.AccountProfile = &WorkspaceAccountProfile{
				DisplayName:  strings.TrimSpace(prof.Name),
				Bio:          strings.TrimSpace(prof.Bio),
				Organization: strings.TrimSpace(prof.Organization),
			}
			hasAny = true
		}
	} else if !errors.Is(err, account.ErrProfileNotFound) {
		return nil, err
	}

	// 2. Voice & TTS settings (voice_settings — never voice provider keys or local_computer_id).
	if vs, err := queries.GetVoiceSettings(ctx, store.GetVoiceSettingsParams{
		AccountID: accountID,
		TenantID:  tenantID,
	}); err == nil {
		settings.VoiceSettings = &WorkspaceVoiceSettings{
			SpeechProvider:        vs.SpeechProvider,
			LocalModelID:          vs.LocalModelID.String,
			Language:              vs.Language,
			SilenceTimeoutSeconds: vs.SilenceTimeoutSeconds,
			UseGPU:                vs.UseGpu,
			KeepLoadedSeconds:     vs.KeepLoadedSeconds,
			TTSShowReadButton:     vs.TtsShowReadButton,
			TTSAutoReadReply:      vs.TtsAutoReadReply,
			TTSEngine:             vs.TtsEngine,
			TTSModelID:            vs.TtsModelID.String,
			TTSVoice:              vs.TtsVoice.String,
			TTSSpeed:              vs.TtsSpeed,
			TTSVolume:             vs.TtsVolume,
			TTSCoexistPolicy:      vs.TtsCoexistPolicy,
		}
		hasAny = true
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	// 3. System Model Routes (system_model_routes — omit host-local computer_id).
	if routeRows, err := queries.ListOwnerSystemModelRoutes(ctx, store.ListOwnerSystemModelRoutesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err == nil && len(routeRows) > 0 {
		routes := make([]WorkspaceSystemModelRoute, 0, len(routeRows))
		for _, r := range routeRows {
			var temp *float64
			if r.RuntimeTemperature.Valid {
				v := r.RuntimeTemperature.Float64
				temp = &v
			}
			routes = append(routes, WorkspaceSystemModelRoute{
				WorkloadKind:           r.WorkloadKind,
				Mode:                   r.Mode,
				LocalRuntimeType:       r.LocalRuntimeType,
				RuntimeModel:           r.RuntimeModel,
				RuntimeReasoningEffort: r.RuntimeReasoningEffort,
				RuntimeTemperature:     temp,
			})
		}
		settings.SystemModelRoutes = routes
		hasAny = true
	} else if err != nil {
		return nil, err
	}

	// 4. Privacy Router policy & custom glossary from caller's primary/latest computer in this tenant.
	if primaryCompID, err := s.findPrimaryPrivacyRouterComputerID(ctx, tenantID, ownerActorID); err == nil && primaryCompID != "" {
		labSvc := localailab.NewService(queries)
		if prCfg, prErr := labSvc.GetPrivacyRouterConfig(ctx, tenantID, primaryCompID); prErr == nil {
			glossary := make([]WorkspaceGlossaryEntry, 0, len(prCfg.Glossary))
			for _, g := range prCfg.Glossary {
				glossary = append(glossary, WorkspaceGlossaryEntry{
					Term:          g.Term,
					Category:      g.Category,
					CaseSensitive: g.CaseSensitive,
					WholeWord:     g.WholeWord,
				})
			}
			settings.PrivacyRouter = &WorkspacePrivacyRouterConfig{
				Policy: WorkspacePrivacyPolicy{
					Mode:                   prCfg.Policy.Mode,
					BlockCategories:        slices.Clone(prCfg.Policy.BlockCategories),
					MaxHighRiskBeforeBlock: prCfg.Policy.MaxHighRiskBeforeBlock,
					LocalClassifierEnabled: prCfg.Policy.LocalClassifierEnabled,
					ClassifierEngine:       prCfg.Policy.ClassifierEngine,
				},
				Glossary:         glossary,
				ReferenceModelID: prCfg.ReferenceModelID,
			}
			hasAny = true
		}
	} else if err != nil {
		return nil, err
	}

	// 5. Optional client local preferences JSON passthrough.
	if len(clientPrefs) > 0 {
		settings.ClientPreferences = clientPrefs
		hasAny = true
	}

	if !hasAny {
		return nil, nil
	}
	return settings, nil
}

func (s *Service) findPrimaryPrivacyRouterComputerID(ctx context.Context, tenantID, ownerActorID string) (string, error) {
	var compID string
	err := s.pool.QueryRow(ctx, `
		SELECT p.computer_id
		FROM local_privacy_router_configs p
		JOIN local_computers c
		  ON c.computer_id = p.computer_id
		 AND c.owner_tenant_id = p.tenant_id
		 AND c.owner_actor_id = $2
		 AND c.removed_at IS NULL
		WHERE p.tenant_id = $1
		ORDER BY p.updated_at DESC, p.computer_id ASC
		LIMIT 1
	`, tenantID, ownerActorID).Scan(&compID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return compID, err
}

func (s *Service) loadTenantSharedRawMCPServers(ctx context.Context, tenantID string) ([]RawMCPServer, error) {
	rows, err := store.New(s.pool).ListTenantSharedMCPServers(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	return rawMCPServersFromStoreRows(rows), nil
}

func buildWorkspacePreviewSummary(bundle *ParsedBundle) *WorkspacePreviewSummary {
	if bundle == nil {
		return nil
	}
	summary := &WorkspacePreviewSummary{
		SharedMCPsCount: len(bundle.SharedMCPs),
		IncludedModules: slices.Clone(bundle.Manifest.SourceSummary.IncludedModules),
	}
	if summary.IncludedModules == nil {
		summary.IncludedModules = []string{}
	}
	if bundle.PersonalProfile != nil {
		summary.HasPersonalProfile = bundle.PersonalProfile.Profile != nil
		summary.HasUserMemory = bundle.PersonalProfile.UserMemory != nil
	}
	if bundle.MyRules != nil {
		var rules []proactive.Rule
		if json.Unmarshal(bundle.MyRules.Rules, &rules) == nil {
			summary.MyRulesCount = len(rules)
		}
		var clues []proactive.Clue
		if len(bundle.MyRules.Clues) > 0 && json.Unmarshal(bundle.MyRules.Clues, &clues) == nil {
			summary.MyCluesCount = len(clues)
		}
	}
	if bundle.AccountSettings != nil {
		summary.HasAccountProfile = bundle.AccountSettings.AccountProfile != nil
		summary.HasVoiceSettings = bundle.AccountSettings.VoiceSettings != nil
		summary.SystemModelRouteCount = len(bundle.AccountSettings.SystemModelRoutes)
		summary.HasPrivacyRouter = bundle.AccountSettings.PrivacyRouter != nil
		summary.HasClientPreferences = len(bundle.AccountSettings.ClientPreferences) > 0
	}
	return summary
}

func (s *Service) importWorkspaceModules(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, ownerActorID string,
	bundle *ParsedBundle,
	opts ImportOptions,
	computers []httpapi.LocalComputer,
) (*WorkspaceImportResult, []PostImportChecklistItem) {
	if bundle == nil {
		return nil, nil
	}
	policy := normalizeWorkspaceMergePolicy(opts.WorkspaceMergePolicy)
	if policy == "" {
		policy = WorkspaceMergeMerge
	}
	result := &WorkspaceImportResult{Warnings: []string{}}
	checklist := make([]PostImportChecklistItem, 0)

	// Pick a target computer (if any) for privacy router / system model routes / local voice settings.
	targetComp, hasTargetComp := selectTargetComputer(computers, opts.ComputerID, "")
	targetCompID := ""
	if hasTargetComp {
		targetCompID = targetComp.ComputerId
	}

	// 1. L1 Personal Profile & User Memory.
	if opts.ImportPersonalProfile && bundle.PersonalProfile != nil {
		if bundle.PersonalProfile.Profile != nil {
			action, err := s.importPersonalProfileDoc(ctx, tenantID, ownerActorID, *bundle.PersonalProfile.Profile, policy)
			if err != nil {
				result.Warnings = append(result.Warnings, fmt.Sprintf("Personal profile import skipped: %v", err))
			} else {
				result.PersonalProfileAction = action
			}
		}
		if bundle.PersonalProfile.UserMemory != nil {
			action, err := s.importUserMemory(ctx, tenantID, ownerActorID, *bundle.PersonalProfile.UserMemory, policy)
			if err != nil {
				result.Warnings = append(result.Warnings, fmt.Sprintf("User memory import skipped: %v", err))
			} else {
				result.UserMemoryAction = action
			}
		}
	}

	// 2. My Rules (proactive_guidelines).
	if opts.ImportMyRules && bundle.MyRules != nil {
		action, count, err := s.importMyRules(ctx, queries, tenantID, ownerActorID, *bundle.MyRules, policy)
		if err != nil {
			result.Warnings = append(result.Warnings, fmt.Sprintf("My Rules import skipped: %v", err))
		} else {
			result.MyRulesAction = action
			result.MyRulesImported = count
		}
	}

	// 3. Account & Workspace Global Settings.
	if opts.ImportAccountSettings && bundle.AccountSettings != nil {
		as := bundle.AccountSettings
		if as.AccountProfile != nil {
			action, err := s.importAccountProfile(ctx, tenantID, ownerActorID, *as.AccountProfile, policy)
			if err != nil {
				result.Warnings = append(result.Warnings, fmt.Sprintf("Account profile import skipped: %v", err))
			} else {
				result.AccountProfileAction = action
			}
		}
		if as.VoiceSettings != nil {
			action, warn, err := s.importVoiceSettings(ctx, queries, accountID, tenantID, *as.VoiceSettings, targetCompID, policy)
			if err != nil {
				result.Warnings = append(result.Warnings, fmt.Sprintf("Voice settings import skipped: %v", err))
			} else {
				result.VoiceSettingsAction = action
				if warn != "" {
					checklist = append(checklist, PostImportChecklistItem{
						Category: "workspace_settings_review",
						Severity: "review",
						Title:    "Review Voice settings on this device",
						Detail:   warn,
					})
				}
			}
		}
		if len(as.SystemModelRoutes) > 0 {
			applied, routeChecklist, err := s.importSystemModelRoutes(ctx, queries, tenantID, ownerActorID, as.SystemModelRoutes, targetComp, hasTargetComp, policy)
			if err != nil {
				result.Warnings = append(result.Warnings, fmt.Sprintf("System model routes import skipped: %v", err))
			} else {
				result.SystemModelRoutesApplied = applied
				checklist = append(checklist, routeChecklist...)
			}
		}
		if as.PrivacyRouter != nil {
			if targetCompID == "" {
				checklist = append(checklist, PostImportChecklistItem{
					Category: "workspace_settings_review",
					Severity: "review",
					Title:    "Privacy Airlock settings deferred",
					Detail:   "No target computer was available to store Privacy Airlock policy and glossary; re-apply once a computer connects.",
				})
			} else {
				action, err := s.importPrivacyRouterConfig(ctx, queries, tenantID, targetCompID, *as.PrivacyRouter, policy)
				if err != nil {
					result.Warnings = append(result.Warnings, fmt.Sprintf("Privacy Router settings import skipped: %v", err))
				} else {
					result.PrivacyRouterAction = action
				}
			}
		}
		if len(as.ClientPreferences) > 0 {
			result.ClientPreferences = as.ClientPreferences
		}
	}

	// 4. Tenant-shared MCP servers (grouped under Account & workspace settings).
	if opts.ImportAccountSettings && len(bundle.SharedMCPs) > 0 && s.mcpServers != nil {
		imported, sharedChecklist, sharedWarnings := s.importSharedMCPServers(ctx, accountID, tenantID, bundle.SharedMCPs)
		result.SharedMCPsImported = imported
		checklist = append(checklist, sharedChecklist...)
		result.Warnings = append(result.Warnings, sharedWarnings...)
	}

	return result, checklist
}

func (s *Service) importPersonalProfileDoc(ctx context.Context, tenantID, ownerActorID string, imported WorkspaceProfileDocument, policy string) (string, error) {
	var inDoc personalprofile.Document
	if err := json.Unmarshal(imported.Document, &inDoc); err != nil {
		return "", fmt.Errorf("decode personal profile document: %w", err)
	}
	inDoc, err := personalprofile.NormalizeDocument(inDoc)
	if err != nil {
		return "", fmt.Errorf("invalid personal profile document: %w", err)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)

	const profileAdvisoryLockSQL = `
		SELECT pg_advisory_xact_lock(
			hashtextextended('user-profile|' || $1 || '|' || $2, 0)
		)`
	if _, err := tx.Exec(ctx, profileAdvisoryLockSQL, tenantID, ownerActorID); err != nil {
		return "", err
	}
	var currentRevID string
	var currentRaw []byte
	err = tx.QueryRow(ctx, `
		SELECT c.revision_id, r.profile
		FROM personal_profile_currents c
		JOIN personal_profile_revisions r ON r.id = c.revision_id
		WHERE c.tenant_id = $1 AND c.owner_actor_id = $2
		FOR UPDATE OF c
	`, tenantID, ownerActorID).Scan(&currentRevID, &currentRaw)
	hasExisting := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}

	var finalDoc personalprofile.Document
	var action string
	switch {
	case !hasExisting:
		finalDoc = inDoc
		action = "imported"
	case policy == WorkspaceMergeKeepExisting:
		return "kept_existing", nil
	case policy == WorkspaceMergeReplace:
		finalDoc = inDoc
		action = "replaced"
	default:
		var existingDoc personalprofile.Document
		if uErr := json.Unmarshal(currentRaw, &existingDoc); uErr != nil {
			finalDoc = inDoc
		} else {
			finalDoc = mergePersonalProfileDocuments(existingDoc, inDoc)
		}
		var normErr error
		finalDoc, normErr = personalprofile.NormalizeDocument(finalDoc)
		if normErr != nil {
			return "", normErr
		}
		action = "merged"
	}

	markdown := strings.TrimSpace(imported.Markdown)
	if action == "merged" || markdown == "" {
		markdown = renderBasicProfileMarkdown(finalDoc)
	}
	promptVer := strings.TrimSpace(imported.PromptVersion)
	if promptVer == "" {
		promptVer = "import-v2"
	}
	revisionID := idgen.New("personal_profile_revision")
	if _, err := tx.Exec(ctx, `
		INSERT INTO personal_profile_revisions (id, tenant_id, owner_actor_id, prompt_version, markdown, profile, source_profile_generation_id, source_apps)
		VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL)
	`, revisionID, tenantID, ownerActorID, promptVer, markdown, personalprofile.CanonicalJSON(finalDoc)); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO personal_profile_currents (tenant_id, owner_actor_id, revision_id)
		VALUES ($1, $2, $3)
		ON CONFLICT (tenant_id, owner_actor_id)
		DO UPDATE SET revision_id = EXCLUDED.revision_id, updated_at = now()
	`, tenantID, ownerActorID, revisionID); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return action, nil
}

func mergePersonalProfileDocuments(existing, incoming personalprofile.Document) personalprofile.Document {
	out := existing
	if strings.TrimSpace(out.Name) == "" {
		out.Name = incoming.Name
	}
	out.Background = personalprofile.Background{
		Overview: nonEmptyOrDefault(existing.Background.Overview, incoming.Background.Overview),
		Points:   mergeProfilePoints(existing.Background.Points, incoming.Background.Points, 20),
		Timeline: mergeProfileTimeline(existing.Background.Timeline, incoming.Background.Timeline, 40),
	}
	out.CommunicationStyle = mergeProfileModule(existing.CommunicationStyle, incoming.CommunicationStyle)
	out.WorkingStyle = mergeProfileModule(existing.WorkingStyle, incoming.WorkingStyle)
	out.Preferences = mergeProfileModule(existing.Preferences, incoming.Preferences)
	out.WritingStyle = mergeProfileModule(existing.WritingStyle, incoming.WritingStyle)
	return out
}

func mergeProfileModule(existing, incoming personalprofile.Module) personalprofile.Module {
	return personalprofile.Module{
		Overview: nonEmptyOrDefault(existing.Overview, incoming.Overview),
		Points:   mergeProfilePoints(existing.Points, incoming.Points, 20),
	}
}

func mergeProfilePoints(existing, incoming []personalprofile.Point, limit int) []personalprofile.Point {
	out := make([]personalprofile.Point, 0, min(limit, len(existing)+len(incoming)))
	seen := make(map[string]bool)
	for _, p := range existing {
		key := strings.ToLower(strings.TrimSpace(p.Title)) + "|" + strings.ToLower(strings.TrimSpace(p.Text))
		seen[key] = true
		out = append(out, p)
	}
	for _, p := range incoming {
		if len(out) >= limit {
			break
		}
		key := strings.ToLower(strings.TrimSpace(p.Title)) + "|" + strings.ToLower(strings.TrimSpace(p.Text))
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, p)
	}
	return out
}

func mergeProfileTimeline(existing, incoming []personalprofile.TimelineEntry, limit int) []personalprofile.TimelineEntry {
	out := make([]personalprofile.TimelineEntry, 0, min(limit, len(existing)+len(incoming)))
	seen := make(map[string]bool)
	for _, e := range existing {
		key := strings.ToLower(strings.TrimSpace(e.Organization)) + "|" + strings.ToLower(strings.TrimSpace(e.Period)) + "|" + strings.ToLower(strings.TrimSpace(e.Role))
		seen[key] = true
		out = append(out, e)
	}
	for _, e := range incoming {
		if len(out) >= limit {
			break
		}
		key := strings.ToLower(strings.TrimSpace(e.Organization)) + "|" + strings.ToLower(strings.TrimSpace(e.Period)) + "|" + strings.ToLower(strings.TrimSpace(e.Role))
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, e)
	}
	return out
}

func renderBasicProfileMarkdown(doc personalprofile.Document) string {
	var b strings.Builder
	b.WriteString("# ")
	b.WriteString(doc.Name)
	b.WriteString("\n")
	writeMod := func(heading, overview string, points []personalprofile.Point) {
		if overview == "" && len(points) == 0 {
			return
		}
		b.WriteString("\n## ")
		b.WriteString(heading)
		b.WriteString("\n")
		if overview != "" {
			b.WriteString("\n")
			b.WriteString(overview)
			b.WriteString("\n")
		}
		for _, p := range points {
			b.WriteString("\n- ")
			if p.Title != "" {
				b.WriteString("**")
				b.WriteString(p.Title)
				b.WriteString("**: ")
			}
			b.WriteString(p.Text)
			for _, item := range p.Items {
				b.WriteString("\n  - ")
				b.WriteString(item)
			}
		}
		b.WriteString("\n")
	}
	writeMod("Background", doc.Background.Overview, doc.Background.Points)
	if len(doc.Background.Timeline) > 0 {
		b.WriteString("\n### Timeline\n")
		for _, t := range doc.Background.Timeline {
			b.WriteString("- ")
			b.WriteString(t.Organization)
			if t.Role != "" {
				b.WriteString(" — ")
				b.WriteString(t.Role)
			}
			if t.Period != "" {
				b.WriteString(" (")
				b.WriteString(t.Period)
				b.WriteString(")")
			}
			b.WriteString("\n")
		}
	}
	writeMod("Communication Style", doc.CommunicationStyle.Overview, doc.CommunicationStyle.Points)
	writeMod("Working Style", doc.WorkingStyle.Overview, doc.WorkingStyle.Points)
	writeMod("Preferences", doc.Preferences.Overview, doc.Preferences.Points)
	writeMod("Writing Style", doc.WritingStyle.Overview, doc.WritingStyle.Points)
	return strings.TrimSpace(b.String()) + "\n"
}

func (s *Service) importUserMemory(ctx context.Context, tenantID, ownerActorID string, imported WorkspaceUserMemory, policy string) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)

	var currentVersion int
	var currentSectionsRaw []byte
	var baseProfileRevID pgtype.Text
	err = tx.QueryRow(ctx, `
		SELECT version, sections, base_profile_revision_id
		FROM user_memory_revisions
		WHERE tenant_id = $1 AND owner_actor_id = $2
		ORDER BY version DESC
		LIMIT 1
		FOR UPDATE
	`, tenantID, ownerActorID).Scan(&currentVersion, &currentSectionsRaw, &baseProfileRevID)
	hasExisting := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}

	if hasExisting && policy == WorkspaceMergeKeepExisting {
		return "kept_existing", nil
	}

	mergedSections := make(map[string][]WorkspaceUserMemoryEntry, len(canonicalUserMemorySectionOrder))
	for _, spec := range canonicalUserMemorySectionOrder {
		mergedSections[spec.key] = []WorkspaceUserMemoryEntry{}
	}

	action := "imported"
	if hasExisting && policy == WorkspaceMergeMerge {
		existing := map[string][]WorkspaceUserMemoryEntry{}
		_ = json.Unmarshal(currentSectionsRaw, &existing)
		for _, spec := range canonicalUserMemorySectionOrder {
			seen := make(map[string]bool)
			combined := make([]WorkspaceUserMemoryEntry, 0, len(existing[spec.key])+len(imported.Sections[spec.key]))
			for _, e := range existing[spec.key] {
				norm := strings.ToLower(strings.TrimSpace(e.Text))
				if norm == "" || seen[norm] {
					continue
				}
				seen[norm] = true
				combined = append(combined, e)
			}
			for _, e := range imported.Sections[spec.key] {
				norm := strings.ToLower(strings.TrimSpace(e.Text))
				if norm == "" || seen[norm] {
					continue
				}
				seen[norm] = true
				combined = append(combined, e)
			}
			mergedSections[spec.key] = combined
		}
		action = "merged"
	} else {
		for _, spec := range canonicalUserMemorySectionOrder {
			for _, e := range imported.Sections[spec.key] {
				if strings.TrimSpace(e.Text) != "" {
					mergedSections[spec.key] = append(mergedSections[spec.key], e)
				}
			}
		}
		if hasExisting {
			action = "replaced"
		}
	}

	rendered := renderUserMemoryMarkdown(mergedSections)
	if len(rendered) > maxUserMemoryMarkdownBytes {
		rendered = truncateUTF8Bytes(rendered, maxUserMemoryMarkdownBytes)
	}
	encodedSections, err := json.Marshal(mergedSections)
	if err != nil {
		return "", err
	}

	// Link current profile revision if present on target tenant.
	var profileRev string
	if tx.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id = $1 AND owner_actor_id = $2`, tenantID, ownerActorID).Scan(&profileRev) == nil && profileRev != "" {
		baseProfileRevID = pgtype.Text{String: profileRev, Valid: true}
	}

	nextVersion := currentVersion + 1
	if _, err := tx.Exec(ctx, `
		INSERT INTO user_memory_revisions (
			tenant_id, owner_actor_id, version, sections, markdown,
			base_profile_revision_id, change_note, source, evidence
		) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, 'profile', '[]'::jsonb)
	`, tenantID, ownerActorID, nextVersion, encodedSections, rendered, baseProfileRevID, "Imported from Linger backup bundle"); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return action, nil
}

func renderUserMemoryMarkdown(sections map[string][]WorkspaceUserMemoryEntry) string {
	var b strings.Builder
	b.WriteString("# User Memory\n")
	for _, spec := range canonicalUserMemorySectionOrder {
		entries := sections[spec.key]
		if len(entries) == 0 {
			continue
		}
		b.WriteString("\n## ")
		b.WriteString(spec.title)
		b.WriteString("\n")
		for _, e := range entries {
			b.WriteString("- ")
			b.WriteString(strings.TrimSpace(e.Text))
			if strings.TrimSpace(e.Date) != "" {
				b.WriteString(" [")
				b.WriteString(strings.TrimSpace(e.Date))
				b.WriteString("]")
			}
			b.WriteByte('\n')
		}
	}
	return b.String()
}

func (s *Service) importMyRules(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string, imported WorkspaceMyRules, policy string) (string, int, error) {
	var inRules []proactive.Rule
	if len(imported.Rules) > 0 {
		if err := json.Unmarshal(imported.Rules, &inRules); err != nil {
			return "", 0, fmt.Errorf("decode my_rules.rules: %w", err)
		}
	}
	var inDeleted []proactive.DeletedRule
	if len(imported.DeletedRules) > 0 {
		if err := json.Unmarshal(imported.DeletedRules, &inDeleted); err != nil {
			return "", 0, fmt.Errorf("decode my_rules.deleted_rules: %w", err)
		}
	}
	var inClues []proactive.Clue
	if len(imported.Clues) > 0 {
		if err := json.Unmarshal(imported.Clues, &inClues); err != nil {
			return "", 0, fmt.Errorf("decode my_rules.clues: %w", err)
		}
	}

	// Sanitize and enforce DB CHECK bounds on imported rules.
	cleanRules := make([]proactive.Rule, 0, min(len(inRules), maxProactiveRulesCount))
	now := time.Now().UTC()
	for _, r := range inRules {
		if len(cleanRules) >= maxProactiveRulesCount {
			break
		}
		r.Text = strings.TrimSpace(r.Text)
		if r.Text == "" || utf8.RuneCountInString(r.Text) > maxProactiveRuleRunes {
			continue
		}
		if strings.TrimSpace(r.ID) == "" {
			r.ID = idgen.New("pr")
		}
		if r.Status != proactive.RuleActive && r.Status != proactive.RuleShadow {
			r.Status = proactive.RuleActive
		}
		if r.Source != proactive.RuleByHuman && r.Source != proactive.RuleLearned {
			r.Source = proactive.RuleByHuman
		}
		if r.Mandate != "" && r.Mandate != "none" && r.Mandate != "create" && r.Mandate != "create_and_delegate" {
			r.Mandate = "none"
		}
		if r.CreatedAt.IsZero() {
			r.CreatedAt = now
		}
		cleanRules = append(cleanRules, r)
	}

	existingRow, err := queries.GetLatestProactiveGuideline(ctx, store.GetLatestProactiveGuidelineParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	hasExisting := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", 0, err
	}

	var existingRules []proactive.Rule
	var existingDeleted []proactive.DeletedRule
	var existingClues []proactive.Clue
	currentVersion := int32(1)
	if hasExisting {
		currentVersion = existingRow.Version
		_ = json.Unmarshal(existingRow.Rules, &existingRules)
		_ = json.Unmarshal(existingRow.DeletedRules, &existingDeleted)
		_ = json.Unmarshal(existingRow.Clues, &existingClues)
	}
	targetNonEmpty := len(existingRules) > 0 || len(existingDeleted) > 0 || len(existingClues) > 0
	if targetNonEmpty && policy == WorkspaceMergeKeepExisting {
		return "kept_existing", 0, nil
	}

	finalRules := cleanRules
	finalDeleted := inDeleted
	finalClues := inClues
	action := "imported"
	importedCount := len(cleanRules)

	if targetNonEmpty && policy == WorkspaceMergeMerge {
		action = "merged"
		seenRule := make(map[string]bool, len(existingRules))
		finalRules = slices.Clone(existingRules)
		for _, r := range existingRules {
			seenRule[strings.ToLower(strings.TrimSpace(r.Text))] = true
		}
		added := 0
		for _, r := range cleanRules {
			if len(finalRules) >= maxProactiveRulesCount {
				break
			}
			key := strings.ToLower(strings.TrimSpace(r.Text))
			if seenRule[key] {
				continue
			}
			seenRule[key] = true
			finalRules = append(finalRules, r)
			added++
		}
		importedCount = added

		seenDel := make(map[string]bool, len(existingDeleted))
		finalDeleted = slices.Clone(existingDeleted)
		for _, d := range existingDeleted {
			seenDel[strings.ToLower(strings.TrimSpace(d.Text))] = true
		}
		for _, d := range inDeleted {
			if len(finalDeleted) >= maxProactiveDeletedCount {
				break
			}
			key := strings.ToLower(strings.TrimSpace(d.Text))
			if key == "" || seenDel[key] {
				continue
			}
			seenDel[key] = true
			finalDeleted = append(finalDeleted, d)
		}

		seenClue := make(map[string]bool, len(existingClues))
		finalClues = slices.Clone(existingClues)
		for _, c := range existingClues {
			seenClue[strings.ToLower(c.Kind+"|"+c.Matter)] = true
		}
		for _, c := range inClues {
			if len(finalClues) >= maxProactiveCluesCount {
				break
			}
			key := strings.ToLower(c.Kind + "|" + c.Matter)
			if strings.TrimSpace(c.Matter) == "" || seenClue[key] {
				continue
			}
			seenClue[key] = true
			finalClues = append(finalClues, c)
		}
	} else if targetNonEmpty && policy == WorkspaceMergeReplace {
		action = "replaced"
	}

	if len(finalRules) > maxProactiveRulesCount {
		finalRules = finalRules[:maxProactiveRulesCount]
	}
	if len(finalDeleted) > maxProactiveDeletedCount {
		finalDeleted = finalDeleted[:maxProactiveDeletedCount]
	}
	if len(finalClues) > maxProactiveCluesCount {
		finalClues = finalClues[:maxProactiveCluesCount]
	}
	if finalRules == nil {
		finalRules = []proactive.Rule{}
	}
	if finalDeleted == nil {
		finalDeleted = []proactive.DeletedRule{}
	}
	if finalClues == nil {
		finalClues = []proactive.Clue{}
	}

	rulesJSON, err := json.Marshal(finalRules)
	if err != nil {
		return "", 0, err
	}
	deletedJSON, err := json.Marshal(finalDeleted)
	if err != nil {
		return "", 0, err
	}
	cluesJSON, err := json.Marshal(finalClues)
	if err != nil {
		return "", 0, err
	}

	nextVersion := currentVersion + 1
	if !hasExisting {
		nextVersion = 1
	}
	if err := queries.InsertProactiveGuideline(ctx, store.InsertProactiveGuidelineParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Version:      nextVersion,
		Rules:        rulesJSON,
		DeletedRules: deletedJSON,
		Clues:        cluesJSON,
		ChangeNote:   "Imported from Linger backup bundle",
	}); err != nil {
		return "", 0, err
	}
	return action, importedCount, nil
}

func (s *Service) importAccountProfile(ctx context.Context, tenantID, ownerActorID string, imported WorkspaceAccountProfile, policy string) (string, error) {
	profSvc := account.NewProfileService(s.pool)
	current, err := profSvc.GetActor(ctx, tenantID, ownerActorID)
	if err != nil {
		return "", err
	}
	patch := account.Patch{}
	changed := false
	if policy == WorkspaceMergeReplace {
		if imported.DisplayName != "" {
			n := imported.DisplayName
			patch.Name = &n
			changed = true
		}
		if imported.Bio != "" {
			b := imported.Bio
			patch.Bio = &b
			changed = true
		}
		if imported.Organization != "" {
			o := imported.Organization
			patch.Organization = &o
			changed = true
		}
	} else {
		// Merge / keep_existing: fill empty fields without clobbering existing profile fields.
		if current.Bio == "" && imported.Bio != "" {
			b := imported.Bio
			patch.Bio = &b
			changed = true
		}
		if current.Organization == "" && imported.Organization != "" {
			o := imported.Organization
			patch.Organization = &o
			changed = true
		}
		if current.Name == "" && imported.DisplayName != "" {
			n := imported.DisplayName
			patch.Name = &n
			changed = true
		}
	}
	if !changed {
		return "kept_existing", nil
	}
	if _, err := profSvc.PatchActor(ctx, tenantID, ownerActorID, patch); err != nil {
		return "", err
	}
	if policy == WorkspaceMergeReplace {
		return "replaced", nil
	}
	return "merged", nil
}

func (s *Service) importVoiceSettings(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID string,
	imported WorkspaceVoiceSettings,
	targetComputerID string,
	policy string,
) (string, string, error) {
	if s.pool == nil {
		return importVoiceSettingsTx(ctx, queries, accountID, tenantID, imported, targetComputerID, policy)
	}
	var action, warn string
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := store.New(tx)
		// Serialize on the same per-(tenant, account) advisory lock as
		// voice.Service.UpdateVoiceSettings and SweepAudioRetention so a
		// concurrent retention switch (e.g. to 'forever') can never race.
		// store.UpsertVoiceSettings omits audio_retention_policy from UPDATE
		// and relies on the table DEFAULT 'forever' for new rows.
		if lockErr := q.AcquireAdvisoryTransactionLock(ctx, "voice_audio_retention_policy:"+tenantID+":"+accountID); lockErr != nil {
			return lockErr
		}
		var txErr error
		action, warn, txErr = importVoiceSettingsTx(ctx, q, accountID, tenantID, imported, targetComputerID, policy)
		return txErr
	})
	return action, warn, err
}

func importVoiceSettingsTx(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID string,
	imported WorkspaceVoiceSettings,
	targetComputerID string,
	policy string,
) (string, string, error) {
	existing, err := queries.GetVoiceSettings(ctx, store.GetVoiceSettingsParams{
		AccountID: accountID,
		TenantID:  tenantID,
	})
	hasExisting := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", "", err
	}
	if hasExisting && policy == WorkspaceMergeKeepExisting {
		return "kept_existing", "", nil
	}

	speechProvider := strings.TrimSpace(imported.SpeechProvider)
	if speechProvider == "" {
		speechProvider = "cloud"
	}
	var localCompID pgtype.Text
	warn := ""
	if speechProvider == "local" {
		if targetComputerID != "" {
			localCompID = pgtype.Text{String: targetComputerID, Valid: true}
		} else {
			warn = "Voice transcription was set to local speech, but no target computer is connected yet; verify local speech model after connecting."
		}
	}
	var localModelID pgtype.Text
	if strings.TrimSpace(imported.LocalModelID) != "" {
		localModelID = pgtype.Text{String: strings.TrimSpace(imported.LocalModelID), Valid: true}
	}
	var ttsModelID pgtype.Text
	if strings.TrimSpace(imported.TTSModelID) != "" {
		ttsModelID = pgtype.Text{String: strings.TrimSpace(imported.TTSModelID), Valid: true}
	}
	var ttsVoice pgtype.Text
	if strings.TrimSpace(imported.TTSVoice) != "" {
		ttsVoice = pgtype.Text{String: strings.TrimSpace(imported.TTSVoice), Valid: true}
	}
	lang := nonEmptyOrDefault(imported.Language, "auto")
	ttsEngine := nonEmptyOrDefault(imported.TTSEngine, "auto")
	coexist := nonEmptyOrDefault(imported.TTSCoexistPolicy, "duck")
	silenceTimeout := imported.SilenceTimeoutSeconds
	if silenceTimeout <= 0 {
		silenceTimeout = 15
	}
	keepLoaded := imported.KeepLoadedSeconds
	if keepLoaded < 0 {
		keepLoaded = 300
	}
	ttsSpeed := imported.TTSSpeed
	if ttsSpeed <= 0 {
		ttsSpeed = 1.0
	}
	ttsVolume := imported.TTSVolume
	if ttsVolume <= 0 || ttsVolume > 100 {
		ttsVolume = 100
	}

	customVocabulary := []byte("[]")
	spokenLanguages := []byte("[]")
	var summaryOutputLanguage pgtype.Text
	if hasExisting {
		if len(existing.CustomVocabulary) > 0 {
			customVocabulary = existing.CustomVocabulary
		}
		if len(existing.SpokenLanguages) > 0 {
			spokenLanguages = existing.SpokenLanguages
		}
		summaryOutputLanguage = existing.SummaryOutputLanguage
	}

	if _, err := queries.UpsertVoiceSettings(ctx, store.UpsertVoiceSettingsParams{
		AccountID:             accountID,
		TenantID:              tenantID,
		SpeechProvider:        speechProvider,
		LocalComputerID:       localCompID,
		LocalModelID:          localModelID,
		Language:              lang,
		SilenceTimeoutSeconds: silenceTimeout,
		UseGpu:                imported.UseGPU,
		KeepLoadedSeconds:     keepLoaded,
		TtsShowReadButton:     imported.TTSShowReadButton,
		TtsAutoReadReply:      imported.TTSAutoReadReply,
		TtsEngine:             ttsEngine,
		TtsModelID:            ttsModelID,
		TtsVoice:              ttsVoice,
		TtsSpeed:              ttsSpeed,
		TtsVolume:             ttsVolume,
		TtsCoexistPolicy:      coexist,
		CustomVocabulary:      customVocabulary,
		SpokenLanguages:       spokenLanguages,
		SummaryOutputLanguage: summaryOutputLanguage,
	}); err != nil {
		return "", "", err
	}
	if hasExisting {
		return "replaced", warn, nil
	}
	return "imported", warn, nil
}

func (s *Service) importSystemModelRoutes(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	routes []WorkspaceSystemModelRoute,
	targetComp httpapi.LocalComputer,
	hasTargetComp bool,
	policy string,
) (int, []PostImportChecklistItem, error) {
	existingRows, err := queries.ListOwnerSystemModelRoutes(ctx, store.ListOwnerSystemModelRoutesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return 0, nil, err
	}
	existingByKind := make(map[string]bool, len(existingRows))
	for _, r := range existingRows {
		existingByKind[r.WorkloadKind] = true
	}

	applied := 0
	checklist := make([]PostImportChecklistItem, 0)
	for _, r := range routes {
		kind := strings.TrimSpace(r.WorkloadKind)
		if !httpapi.SystemWorkloadKind(kind).Valid() {
			continue
		}
		if policy == WorkspaceMergeKeepExisting && existingByKind[kind] {
			continue
		}
		mode := strings.TrimSpace(r.Mode)
		if mode != "follow_another_me" && mode != "custom" {
			mode = "follow_another_me"
		}
		params := store.UpsertSystemModelRouteParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			WorkloadKind: kind,
			Mode:         mode,
		}
		if mode == "custom" {
			if !hasTargetComp || targetComp.ComputerId == "" {
				params.Mode = "follow_another_me"
				checklist = append(checklist, PostImportChecklistItem{
					Category:   "workspace_settings_review",
					Severity:   "info",
					Title:      fmt.Sprintf("System model route %q reset to Follow Another Me", kind),
					Detail:     fmt.Sprintf("Custom background model route (%s/%s) could not bind without a connected target computer.", r.LocalRuntimeType, r.RuntimeModel),
					TargetName: kind,
				})
			} else {
				suggested := ManifestSuggestedRuntime{
					RuntimeType:     r.LocalRuntimeType,
					Model:           r.RuntimeModel,
					ReasoningEffort: r.RuntimeReasoningEffort,
				}
				rtType, modelID, effort, matchKind, _, ok := matchSuggestedRuntimeOnComputer(targetComp, suggested, fallbackPlacement{}, false)
				if !ok {
					params.Mode = "follow_another_me"
					checklist = append(checklist, PostImportChecklistItem{
						Category:   "workspace_settings_review",
						Severity:   "info",
						Title:      fmt.Sprintf("System model route %q reset to Follow Another Me", kind),
						Detail:     fmt.Sprintf("Target computer %q had no ready runtime for custom route %s/%s.", targetComp.DisplayName, r.LocalRuntimeType, r.RuntimeModel),
						TargetName: kind,
					})
				} else {
					params.ComputerID = pgtype.Text{String: targetComp.ComputerId, Valid: true}
					params.LocalRuntimeType = pgtype.Text{String: rtType, Valid: true}
					if modelID != "" {
						params.RuntimeModel = pgtype.Text{String: modelID, Valid: true}
					}
					if effort != "" {
						params.RuntimeReasoningEffort = pgtype.Text{String: effort, Valid: true}
					}
					if r.RuntimeTemperature != nil && *r.RuntimeTemperature >= 0 && *r.RuntimeTemperature <= 2 {
						params.RuntimeTemperature = pgtype.Float8{Float64: *r.RuntimeTemperature, Valid: true}
					}
					if matchKind != "exact" {
						checklist = append(checklist, PostImportChecklistItem{
							Category:   "workspace_settings_review",
							Severity:   "info",
							Title:      fmt.Sprintf("System model route %q mapped to %s/%s", kind, rtType, modelID),
							Detail:     fmt.Sprintf("Original custom route %s/%s was mapped onto %s.", r.LocalRuntimeType, r.RuntimeModel, targetComp.DisplayName),
							TargetName: kind,
						})
					}
				}
			}
		}
		if _, err := queries.UpsertSystemModelRoute(ctx, params); err != nil {
			return applied, checklist, err
		}
		applied++
	}
	return applied, checklist, nil
}

func (s *Service) importPrivacyRouterConfig(
	ctx context.Context,
	queries *store.Queries,
	tenantID, computerID string,
	imported WorkspacePrivacyRouterConfig,
	policy string,
) (string, error) {
	labSvc := localailab.NewService(queries)
	_, rowErr := queries.GetLocalPrivacyRouterConfig(ctx, store.GetLocalPrivacyRouterConfigParams{
		TenantID:   tenantID,
		ComputerID: computerID,
	})
	hasExisting := rowErr == nil
	if rowErr != nil && !errors.Is(rowErr, pgx.ErrNoRows) {
		return "", rowErr
	}
	if hasExisting && policy == WorkspaceMergeKeepExisting {
		return "kept_existing", nil
	}

	glossary := make([]localailab.GlossaryEntry, 0, len(imported.Glossary))
	for _, g := range imported.Glossary {
		glossary = append(glossary, localailab.GlossaryEntry{
			Term:          g.Term,
			Category:      g.Category,
			CaseSensitive: g.CaseSensitive,
			WholeWord:     g.WholeWord,
		})
	}
	nextCfg := localailab.PrivacyRouterConfig{
		TenantID:   tenantID,
		ComputerID: computerID,
		Policy: localailab.PrivacyPolicyState{
			Mode:                   nonEmptyOrDefault(imported.Policy.Mode, "standard"),
			BlockCategories:        slices.Clone(imported.Policy.BlockCategories),
			MaxHighRiskBeforeBlock: imported.Policy.MaxHighRiskBeforeBlock,
			LocalClassifierEnabled: imported.Policy.LocalClassifierEnabled,
			ClassifierEngine:       imported.Policy.ClassifierEngine,
		},
		Glossary:         glossary,
		ReferenceModelID: nonEmptyOrDefault(imported.ReferenceModelID, "claude-sonnet-4-5"),
	}

	action := "imported"
	if hasExisting && policy == WorkspaceMergeMerge {
		existing, err := labSvc.GetPrivacyRouterConfig(ctx, tenantID, computerID)
		if err == nil {
			seen := make(map[string]bool, len(existing.Glossary))
			merged := slices.Clone(existing.Glossary)
			for _, g := range existing.Glossary {
				seen[strings.ToLower(g.Term+"|"+g.Category)] = true
			}
			for _, g := range glossary {
				if len(merged) >= localailab.MaxGlossaryEntries {
					break
				}
				key := strings.ToLower(g.Term + "|" + g.Category)
				if seen[key] {
					continue
				}
				seen[key] = true
				merged = append(merged, g)
			}
			nextCfg.Glossary = merged
			action = "merged"
		}
	} else if hasExisting {
		action = "replaced"
	}

	if _, err := labSvc.SavePrivacyRouterConfig(ctx, nextCfg); err != nil {
		return "", err
	}
	return action, nil
}

func (s *Service) importSharedMCPServers(
	ctx context.Context,
	accountID, tenantID string,
	servers []MCPServerDescriptor,
) (int, []PostImportChecklistItem, []string) {
	imported := 0
	checklist := make([]PostImportChecklistItem, 0)
	warnings := make([]string, 0)

	existingNames := make(map[string]bool)
	if list, err := s.mcpServers.ListTenantSharedServers(ctx, accountID, tenantID); err == nil {
		for _, srv := range list.Servers {
			existingNames[strings.ToLower(srv.Name)] = true
		}
	}

	for _, srv := range servers {
		if existingNames[strings.ToLower(srv.Name)] {
			continue
		}
		if srv.Locality == "local_or_private" {
			checklist = append(checklist, PostImportChecklistItem{
				Category:   "mcp_local_http",
				Severity:   "action_required",
				Title:      fmt.Sprintf("Confirm shared local HTTP MCP %q", srv.Name),
				Detail:     fmt.Sprintf("Tenant-shared local/intranet MCP %q (%s) is recorded disabled for manual review.", srv.Name, srv.URL),
				TargetName: srv.Name,
				Metadata: map[string]any{
					"scope":                "tenant_shared",
					"transport":            srv.Transport,
					"url":                  srv.URL,
					"allowed_tools":        srv.AllowedTools,
					"required_secret_keys": srv.RequiredSecretKeys,
				},
			})
			continue
		}
		req, ok := buildMCPCreateRequest(srv)
		if !ok {
			checklist = append(checklist, PostImportChecklistItem{
				Category:   "mcp_stdio_review",
				Severity:   "action_required",
				Title:      fmt.Sprintf("Review shared stdio MCP %q", srv.Name),
				Detail:     fmt.Sprintf("Shared stdio MCP %q (%s) requires manual review before registering.", srv.Name, srv.Command),
				TargetName: srv.Name,
				Metadata: map[string]any{
					"scope":             "tenant_shared",
					"command":           srv.Command,
					"args":              srv.Args,
					"required_env_keys": srv.RequiredEnvKeys,
					"allowed_tools":     srv.AllowedTools,
				},
			})
			continue
		}
		if _, err := s.mcpServers.CreateTenantSharedServer(ctx, accountID, tenantID, req); err != nil {
			if !errors.Is(err, mcpserver.ErrConflict) {
				warnings = append(warnings, fmt.Sprintf("Shared MCP server %q skipped: %v", srv.Name, err))
			}
			continue
		}
		imported++
		if srv.Transport == "stdio" || srv.AuthRequired || len(srv.RequiredSecretKeys) > 0 || len(srv.RequiredEnvKeys) > 0 {
			cat := "mcp_credentials"
			if srv.Transport == "stdio" {
				cat = "mcp_stdio_review"
			}
			checklist = append(checklist, PostImportChecklistItem{
				Category:   cat,
				Severity:   "action_required",
				Title:      fmt.Sprintf("Configure & enable shared MCP %q", srv.Name),
				Detail:     fmt.Sprintf("Tenant-shared MCP %q was imported disabled; add credentials/env and enable it.", srv.Name),
				TargetName: srv.Name,
			})
		}
	}
	return imported, checklist, warnings
}

func buildMCPCreateRequest(srv MCPServerDescriptor) (httpapi.AgentMcpServerCreateRequest, bool) {
	allowedTools := slices.Clone(srv.AllowedTools)
	if srv.Transport == "stdio" {
		if _, _, err := mcpserver.ValidateStdioCommand(srv.Command, srv.Args); err != nil {
			return httpapi.AgentMcpServerCreateRequest{}, false
		}
		cmd := srv.Command
		args := slices.Clone(srv.Args)
		disabled := false
		req := httpapi.AgentMcpServerCreateRequest{
			Name:      srv.Name,
			Transport: httpapi.AgentMcpTransportStdio,
			Command:   &cmd,
			Args:      &args,
			Enabled:   &disabled,
		}
		if len(allowedTools) > 0 {
			req.AllowedTools = &allowedTools
		}
		return req, true
	}

	urlCopy := srv.URL
	enabled := !srv.AuthRequired && len(srv.RequiredSecretKeys) == 0
	if srv.Enabled != nil && !*srv.Enabled {
		enabled = false
	}
	req := httpapi.AgentMcpServerCreateRequest{
		Name:      srv.Name,
		Transport: httpapi.AgentMcpTransport(srv.Transport),
		Url:       &urlCopy,
		Enabled:   &enabled,
	}
	if len(allowedTools) > 0 {
		req.AllowedTools = &allowedTools
	}
	return req, true
}

func rawMCPServersFromStoreRows(rows []store.AgentMcpServer) []RawMCPServer {
	out := make([]RawMCPServer, 0, len(rows))
	for _, row := range rows {
		var args []string
		_ = json.Unmarshal(row.ArgsJson, &args)
		var allowedTools []string
		_ = json.Unmarshal(row.AllowedToolsJson, &allowedTools)
		var meta []mcpserver.SecretMetadata
		_ = json.Unmarshal(row.SecretMetadataJson, &meta)
		secretKeys := make([]string, 0)
		envKeys := make([]string, 0)
		hasHeaders := len(row.HeadersCiphertext) > 0
		hasEnv := len(row.EnvCiphertext) > 0
		for _, m := range meta {
			if m.Kind == "header" && strings.TrimSpace(m.Key) != "" {
				hasHeaders = true
				secretKeys = append(secretKeys, strings.TrimSpace(m.Key))
			}
			if m.Kind == "env" && strings.TrimSpace(m.Key) != "" {
				hasEnv = true
				envKeys = append(envKeys, strings.TrimSpace(m.Key))
			}
		}
		out = append(out, RawMCPServer{
			Name:               row.Name,
			Transport:          row.Transport,
			URL:                row.Url.String,
			Command:            row.Command.String,
			Args:               args,
			AllowedTools:       allowedTools,
			Enabled:            row.Enabled,
			HasSecretHeaders:   hasHeaders,
			HasSecretEnv:       hasEnv,
			RequiredSecretKeys: sortedUniqueStrings(secretKeys),
			RequiredEnvKeys:    sortedUniqueStrings(envKeys),
		})
	}
	return out
}
