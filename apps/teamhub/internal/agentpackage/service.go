package agentpackage

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	avatarDataURLPrefixPattern = regexp.MustCompile(`^data:(image/(?:jpeg|png|webp));base64,`)
	hex64Pattern               = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// ExportOptions controls which optional sections and protections apply during single-Agent export.
type ExportOptions struct {
	IncludeMemory     bool
	IncludeSkills     bool
	IncludeSchedules  bool
	IncludeLookAround bool
	IncludeMCPServers bool
	Tagline           string
	DemoPrompts       []string
	RedactSecrets     bool
	Passphrase        string
}

// DefaultExportOptions returns export defaults (all portable sections included,
// with high-risk items forced disabled and all secrets stripped or blocked).
func DefaultExportOptions() ExportOptions {
	return ExportOptions{
		IncludeMemory:     true,
		IncludeSkills:     true,
		IncludeSchedules:  true,
		IncludeLookAround: true,
		IncludeMCPServers: true,
	}
}

// BundleExportOptions controls multi-Agent and workspace-module full-machine migration exports.
type BundleExportOptions struct {
	AgentIDs               []string
	IncludeAllAgents       bool
	IncludeMemory          bool
	IncludeSkills          bool
	IncludeSchedules       bool
	IncludeLookAround      bool
	IncludeMCPServers      bool
	IncludePersonalProfile bool
	IncludeMyRules         bool
	IncludeAccountSettings bool
	ClientPreferences      map[string]any
	RedactSecrets          bool
	Passphrase             string
}

// DefaultBundleExportOptions returns full-machine bundle export defaults.
func DefaultBundleExportOptions() BundleExportOptions {
	return BundleExportOptions{
		IncludeAllAgents:       true,
		IncludeMemory:          true,
		IncludeSkills:          true,
		IncludeSchedules:       true,
		IncludeLookAround:      true,
		IncludeMCPServers:      true,
		IncludePersonalProfile: false,
		IncludeMyRules:         false,
		IncludeAccountSettings: false,
	}
}

// ImportAgentOverride customizes conflict policy, naming, or target placement for one Agent inside a bundle.
type ImportAgentOverride struct {
	Slug             string `json:"slug"`
	Include          *bool  `json:"include,omitempty"`
	Name             string `json:"name,omitempty"`
	ConflictPolicy   string `json:"conflict_policy,omitempty"`
	ComputerID       string `json:"computer_id,omitempty"`
	WorkspaceGrantID string `json:"workspace_grant_id,omitempty"`
	RuntimeType      string `json:"runtime_type,omitempty"`
	Model            string `json:"model,omitempty"`
	ReasoningEffort  string `json:"reasoning_effort,omitempty"`
	VisibilityScope  string `json:"visibility_scope,omitempty"`
}

// ImportOptions controls dry-run preview and confirmed single-Agent or bundle import.
type ImportOptions struct {
	DryRun                bool
	Passphrase            string
	NameOverride          string
	ComputerID            string
	WorkspaceGrantID      string
	RuntimeType           string
	Model                 string
	ReasoningEffort       string
	VisibilityScope       string
	ConflictPolicy        string
	WorkspaceMergePolicy  string
	ImportMemory          bool
	ImportSkills          bool
	ImportSchedules       bool
	ImportLookAround      bool
	ImportMCPServers      bool
	ImportPersonalProfile bool
	ImportMyRules         bool
	ImportAccountSettings bool
	AgentOverrides        []ImportAgentOverride
	FallbackAgentActorID  string
}

// DefaultImportOptions returns safe import defaults matching v1/v2 expectations.
func DefaultImportOptions() ImportOptions {
	return ImportOptions{
		ConflictPolicy:        ConflictPolicyRename,
		WorkspaceMergePolicy:  WorkspaceMergeMerge,
		ImportMemory:          true,
		ImportSkills:          true,
		ImportSchedules:       true,
		ImportLookAround:      true,
		ImportMCPServers:      true,
		ImportPersonalProfile: true,
		ImportMyRules:         true,
		ImportAccountSettings: true,
	}
}

// ImportedAgentSummary reports one created, merged, overwritten, or skipped Agent and its asset counts.
type ImportedAgentSummary struct {
	ActorID            string
	Name               string
	Description        string
	AgentType          string
	Action             string // "created" | "merged" | "overwritten" | "skipped"
	AvatarKey          string
	HasAvatarImage     bool
	DirectRoomID       string
	MemoryImported     bool
	SkillsImported     int
	SkillsReused       int
	SchedulesImported  int
	LookAroundImported bool
	MCPServersImported int
}

// ImportAgentOutcome describes the dry-run preview and/or confirmed result for one Agent in an upload.
type ImportAgentOutcome struct {
	Slug                    string
	AgentType               string
	ConflictDetected        bool
	ExistingActorID         string
	ExistingAgentName       string
	EffectiveConflictPolicy string
	RuntimeResolution       RuntimeResolution
	Parsed                  ParsedPackage
	ImportedAgent           *ImportedAgentSummary
}

// ImportOutcome returns the complete validation result, per-Agent outcomes,
// workspace module summary/result, candidate computers, and Post-import Checklist.
type ImportOutcome struct {
	DryRun              bool
	Encrypted           bool
	PackageKind         string
	SchemaVersion       string
	Parsed              ParsedPackage
	ImportedAgent       *ImportedAgentSummary
	Agents              []ImportAgentOutcome
	AvailableComputers  []TargetComputerSummary
	WorkspacePreview    *WorkspacePreviewSummary
	WorkspaceImport     *WorkspaceImportResult
	PostImportChecklist []PostImportChecklistItem
	Redactions          []RedactionItem
}

// Service coordinates Agent package and full-machine bundle export/import
// against TeamHub's existing storage tables and domain services with zero SQL migrations.
type Service struct {
	pool              *pgxpool.Pool
	artifacts         artifactstore.ObjectStore
	agents            *agentregistry.Service
	agentRuntimeState *agentruntimestate.Service
	collaboration     *collaboration.Service
	mcpServers        *mcpserver.Service
	logger            *slog.Logger
}

// NewService constructs a Service backed by TeamHub's existing stores and services.
func NewService(
	pool *pgxpool.Pool,
	artifacts artifactstore.ObjectStore,
	agents *agentregistry.Service,
	agentRuntimeState *agentruntimestate.Service,
	collab *collaboration.Service,
	mcpServers *mcpserver.Service,
	logger *slog.Logger,
) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:              pool,
		artifacts:         artifacts,
		agents:            agents,
		agentRuntimeState: agentRuntimeState,
		collaboration:     collab,
		mcpServers:        mcpServers,
		logger:            logger,
	}
}

// ExportForSponsor exports one Sponsor-owned active Agent as a v2.0 archive
// (or Argon2id + AES-256-GCM encrypted backup when opts.Passphrase is set).
func (s *Service) ExportForSponsor(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	opts ExportOptions,
) (ExportResult, error) {
	queries := store.New(s.pool)
	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: pgtype.Text{String: accountID, Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ExportResult{}, ErrNotFound
	}
	if err != nil {
		return ExportResult{}, err
	}

	source, err := s.loadExportSourceForAgent(ctx, queries, caller.ID, tenantID, agentActorID, opts)
	if err != nil {
		return ExportResult{}, err
	}
	return BuildArchive(source)
}

// ExportBundleForSponsor exports multiple (or all) Sponsor-owned active Agents
// (including Another Me) plus optional L1 Personal Profile/User Memory, My Rules,
// Account/Workspace Settings, and Tenant-shared MCP descriptors.
func (s *Service) ExportBundleForSponsor(
	ctx context.Context,
	accountID, tenantID string,
	opts BundleExportOptions,
) (ExportResult, error) {
	queries := store.New(s.pool)
	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: pgtype.Text{String: accountID, Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ExportResult{}, ErrNotFound
	}
	if err != nil {
		return ExportResult{}, err
	}

	targetAgentIDs := sortedUniqueStrings(opts.AgentIDs)
	if opts.IncludeAllAgents || (len(targetAgentIDs) == 0 && !opts.IncludePersonalProfile && !opts.IncludeMyRules && !opts.IncludeAccountSettings) {
		ids, err := s.listSponsorOwnedAgentIDs(ctx, tenantID, caller.ID)
		if err != nil {
			return ExportResult{}, err
		}
		targetAgentIDs = ids
	}

	now := time.Now().UTC().Truncate(time.Second)
	agentOpts := ExportOptions{
		IncludeMemory:     opts.IncludeMemory,
		IncludeSkills:     opts.IncludeSkills,
		IncludeSchedules:  opts.IncludeSchedules,
		IncludeLookAround: opts.IncludeLookAround,
		IncludeMCPServers: opts.IncludeMCPServers,
	}

	agentSources := make([]ExportSource, 0, len(targetAgentIDs))
	for _, agentID := range targetAgentIDs {
		src, err := s.loadExportSourceForAgent(ctx, queries, caller.ID, tenantID, agentID, agentOpts)
		if err != nil {
			return ExportResult{}, err
		}
		src.ExportedAt = now
		agentSources = append(agentSources, src)
	}

	bundleSrc := BundleExportSource{
		ExportedAt:    now,
		Agents:        agentSources,
		RedactSecrets: opts.RedactSecrets,
		Passphrase:    opts.Passphrase,
	}

	if opts.IncludeMCPServers {
		sharedMCPs, err := s.loadTenantSharedRawMCPServers(ctx, tenantID)
		if err != nil {
			return ExportResult{}, err
		}
		bundleSrc.SharedMCPs = sharedMCPs
	}

	if opts.IncludePersonalProfile {
		pp, err := s.loadWorkspacePersonalProfile(ctx, tenantID, caller.ID)
		if err != nil {
			return ExportResult{}, err
		}
		bundleSrc.PersonalProfile = pp
	}

	if opts.IncludeMyRules {
		mr, err := s.loadWorkspaceMyRules(ctx, queries, tenantID, caller.ID)
		if err != nil {
			return ExportResult{}, err
		}
		bundleSrc.MyRules = mr
	}

	if opts.IncludeAccountSettings || len(opts.ClientPreferences) > 0 {
		as, err := s.loadWorkspaceAccountSettings(ctx, queries, accountID, tenantID, caller.ID, opts.ClientPreferences)
		if err != nil {
			return ExportResult{}, err
		}
		bundleSrc.AccountSettings = as
	}

	return BuildBundleArchive(bundleSrc)
}

// ImportForSponsor validates a v1.0/v1.1/v2.0 single-Agent archive, v2.0
// multi-Agent bundle, or encrypted backup envelope and either returns a rich
// dry-run preview (including smart runtime mapping, conflict detection, and
// candidate computers) or executes confirmed import with Direct Room creation,
// Another Me merge, memory summary synthesis, skill dedup, and Post-import Checklist.
func (s *Service) ImportForSponsor(
	ctx context.Context,
	accountID, tenantID string,
	archiveBytes []byte,
	opts ImportOptions,
) (ImportOutcome, error) {
	queries := store.New(s.pool)
	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: pgtype.Text{String: accountID, Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ImportOutcome{}, ErrNotFound
	}
	if err != nil {
		return ImportOutcome{}, err
	}

	// Normalize default booleans when caller zero-initialized new v2 options
	// (e.g., existing callers setting only ImportMemory / ImportMCPServers).
	if opts.ConflictPolicy == "" {
		opts.ConflictPolicy = ConflictPolicyRename
	}
	if !isValidConflictPolicy(opts.ConflictPolicy) {
		return ImportOutcome{}, fmt.Errorf("%w: invalid conflict_policy %q", ErrInvalidArchive, opts.ConflictPolicy)
	}
	if opts.WorkspaceMergePolicy == "" {
		opts.WorkspaceMergePolicy = WorkspaceMergeMerge
	}
	if normalizeWorkspaceMergePolicy(opts.WorkspaceMergePolicy) == "" {
		return ImportOutcome{}, fmt.Errorf("%w: invalid workspace_merge_policy %q", ErrInvalidArchive, opts.WorkspaceMergePolicy)
	}

	upload, err := ParseAndValidateUpload(archiveBytes, opts.Passphrase, DefaultBundleLimits())
	if err != nil {
		return ImportOutcome{}, err
	}
	if upload.Blocked {
		blockedPkg := ParsedPackage{Blocked: true, Encrypted: upload.Encrypted, Findings: upload.Findings}
		if upload.Single != nil {
			blockedPkg = *upload.Single
		}
		return ImportOutcome{
			DryRun:      opts.DryRun,
			Encrypted:   upload.Encrypted,
			PackageKind: upload.PackageKind,
			Parsed:      blockedPkg,
		}, nil
	}

	computers, err := s.listTargetComputers(ctx, tenantID, caller.ID)
	if err != nil {
		return ImportOutcome{}, err
	}
	existingAgents, err := s.listSponsorExistingAgents(ctx, tenantID, caller.ID)
	if err != nil {
		return ImportOutcome{}, err
	}

	overridesBySlug := make(map[string]ImportAgentOverride, len(opts.AgentOverrides))
	for _, ov := range opts.AgentOverrides {
		if slug := strings.TrimSpace(ov.Slug); slug != "" {
			overridesBySlug[slug] = ov
		}
	}

	var packages []ParsedPackage
	var bundle *ParsedBundle
	schemaVersion := SchemaVersionV2
	var redactions []RedactionItem
	if upload.Single != nil {
		packages = []ParsedPackage{*upload.Single}
		schemaVersion = upload.Single.Manifest.SchemaVersion
		redactions = upload.Single.Manifest.Redactions
	} else if upload.Bundle != nil {
		bundle = upload.Bundle
		packages = bundle.Agents
		schemaVersion = bundle.Manifest.SchemaVersion
		redactions = bundle.Manifest.Redactions
	}

	outcome := ImportOutcome{
		DryRun:              opts.DryRun,
		Encrypted:           upload.Encrypted,
		PackageKind:         upload.PackageKind,
		SchemaVersion:       schemaVersion,
		AvailableComputers:  projectTargetComputers(computers),
		WorkspacePreview:    buildWorkspacePreviewSummary(bundle),
		Agents:              make([]ImportAgentOutcome, 0, len(packages)),
		PostImportChecklist: make([]PostImportChecklistItem, 0),
		Redactions:          redactions,
	}

	// Build per-Agent resolution plans first (used for both dry-run and confirmed import).
	notifiedManagementIDs := make([]string, 0, len(packages))
	usedNames := make(map[string]bool, len(existingAgents))
	for _, ea := range existingAgents {
		usedNames[strings.ToLower(strings.TrimSpace(ea.displayName))] = true
	}

	for idx, pkg := range packages {
		ov, hasOv := overridesBySlug[pkg.Slug]
		if hasOv && ov.Include != nil && !*ov.Include {
			continue
		}
		targetName := strings.TrimSpace(ov.Name)
		if targetName == "" && len(packages) == 1 && strings.TrimSpace(opts.NameOverride) != "" {
			targetName = strings.TrimSpace(opts.NameOverride)
		}
		if targetName == "" {
			targetName = pkg.Manifest.Agent.Name
		}
		if !utf8.ValidString(targetName) || utf8.RuneCountInString(targetName) > MaxAgentNameRunes {
			return ImportOutcome{}, fmt.Errorf("%w: agent name override must be 1 to %d valid UTF-8 characters", ErrInvalidArchive, MaxAgentNameRunes)
		}

		effPolicy := strings.TrimSpace(ov.ConflictPolicy)
		if effPolicy == "" {
			if pkg.Manifest.Agent.AgentType == "anotherme" {
				effPolicy = ConflictPolicyMergeIntoAnotherMe
			} else {
				effPolicy = opts.ConflictPolicy
			}
		}
		if !isValidConflictPolicy(effPolicy) {
			return ImportOutcome{}, fmt.Errorf("%w: invalid conflict_policy %q for agent %q", ErrInvalidArchive, effPolicy, pkg.Slug)
		}

		conflictDetected, existingMatch := detectAgentConflict(existingAgents, pkg.Manifest.Agent.AgentType, targetName)

		compOverride := nonEmptyOrDefault(ov.ComputerID, opts.ComputerID)
		grantOverride := nonEmptyOrDefault(ov.WorkspaceGrantID, opts.WorkspaceGrantID)
		rtOverride := nonEmptyOrDefault(ov.RuntimeType, opts.RuntimeType)
		modelOverride := nonEmptyOrDefault(ov.Model, opts.Model)
		effortOverride := nonEmptyOrDefault(ov.ReasoningEffort, opts.ReasoningEffort)

		runtimeCfg, runtimeRes, rtErr := s.resolveImportRuntimePlan(
			ctx, queries, tenantID, caller.ID,
			pkg.Manifest.Agent.SuggestedRuntime,
			compOverride, grantOverride, rtOverride, modelOverride, effortOverride,
			opts.FallbackAgentActorID, computers,
		)

		agentOut := ImportAgentOutcome{
			Slug:                    pkg.Slug,
			AgentType:               pkg.Manifest.Agent.AgentType,
			ConflictDetected:        conflictDetected,
			EffectiveConflictPolicy: effPolicy,
			RuntimeResolution:       runtimeRes,
			Parsed:                  pkg,
		}
		if conflictDetected {
			agentOut.ExistingActorID = existingMatch.actorID
			agentOut.ExistingAgentName = existingMatch.displayName
		}

		if opts.DryRun {
			checklist := buildAgentPostImportChecklist(pkg, existingMatch.actorID, targetName, runtimeRes)
			outcome.PostImportChecklist = append(outcome.PostImportChecklist, checklist...)
			outcome.Agents = append(outcome.Agents, agentOut)
			if idx == 0 {
				outcome.Parsed = pkg
			}
			continue
		}

		// Confirmed import execution for this Agent.
		if conflictDetected && effPolicy == ConflictPolicySkip {
			directRoomID := ""
			if s.collaboration != nil {
				if dr, drErr := s.collaboration.OpenDirectRoom(ctx, accountID, tenantID, existingMatch.actorID); drErr == nil {
					directRoomID = dr.Room.Id
				}
			}
			agentOut.ImportedAgent = &ImportedAgentSummary{
				ActorID:      existingMatch.actorID,
				Name:         existingMatch.displayName,
				Description:  existingMatch.description,
				AgentType:    existingMatch.agentType,
				Action:       "skipped",
				AvatarKey:    existingMatch.avatarKey,
				DirectRoomID: directRoomID,
			}
			outcome.Agents = append(outcome.Agents, agentOut)
			if idx == 0 {
				outcome.Parsed = agentOut.Parsed
				outcome.ImportedAgent = agentOut.ImportedAgent
			}
			continue
		}

		if rtErr != nil && !(conflictDetected && (effPolicy == ConflictPolicyMergeIntoAnotherMe || effPolicy == ConflictPolicyOverwrite)) {
			return ImportOutcome{}, rtErr
		}

		visibilityOverride := nonEmptyOrDefault(ov.VisibilityScope, opts.VisibilityScope)
		impSummary, mgmtID, updatedPkg, impErr := s.importSingleAgentConfirmed(
			ctx, queries, accountID, tenantID, caller.ID,
			pkg, targetName, effPolicy, conflictDetected, existingMatch,
			runtimeCfg, runtimeRes, visibilityOverride, opts, usedNames,
		)
		if impErr != nil {
			return ImportOutcome{}, impErr
		}
		agentOut.Parsed = updatedPkg
		agentOut.ImportedAgent = impSummary
		if mgmtID != "" {
			notifiedManagementIDs = append(notifiedManagementIDs, mgmtID)
		}
		usedNames[strings.ToLower(strings.TrimSpace(impSummary.Name))] = true
		existingAgents = append(existingAgents, existingSponsorAgent{
			actorID:           impSummary.ActorID,
			agentManagementID: mgmtID,
			displayName:       impSummary.Name,
			description:       impSummary.Description,
			agentType:         impSummary.AgentType,
			avatarKey:         impSummary.AvatarKey,
		})

		checklist := buildAgentPostImportChecklist(updatedPkg, impSummary.ActorID, impSummary.Name, runtimeRes)
		outcome.PostImportChecklist = append(outcome.PostImportChecklist, checklist...)
		outcome.Agents = append(outcome.Agents, agentOut)

		if idx == 0 {
			outcome.Parsed = updatedPkg
			outcome.ImportedAgent = impSummary
		}
	}

	// If bundle has 0 agents (workspace-only bundle), synthesize a minimal ParsedPackage manifest summary.
	if len(outcome.Agents) == 0 && bundle != nil {
		outcome.Parsed = ParsedPackage{
			Encrypted: upload.Encrypted,
			Manifest: Manifest{
				SchemaVersion: bundle.Manifest.SchemaVersion,
				PackageKind:   bundle.Manifest.PackageKind,
				ExportedAt:    bundle.Manifest.ExportedAt,
				Agent: ManifestAgent{
					Name:        "Workspace Backup",
					Description: "Linger workspace settings and personal profile bundle",
				},
			},
			Plan: ImportPlan{
				Comes:              []PlanItem{},
				Stripped:           bundle.Manifest.Stripped,
				Warnings:           []string{},
				RequiredConnectors: []string{},
			},
		}
	}

	// Confirmed workspace module import (L1 Personal Profile, User Memory, My Rules, Account Settings, Shared MCPs).
	if !opts.DryRun && bundle != nil {
		wsResult, wsChecklist := s.importWorkspaceModules(ctx, queries, accountID, tenantID, caller.ID, bundle, opts, computers)
		outcome.WorkspaceImport = wsResult
		outcome.PostImportChecklist = append(outcome.PostImportChecklist, wsChecklist...)
	}

	// Notify subscribers and connected daemons about all created/updated Agents.
	if !opts.DryRun && len(notifiedManagementIDs) > 0 && s.agents != nil {
		s.agents.NotifyAgentRegistrationsChanged(ctx, sortedUniqueStrings(notifiedManagementIDs))
	}

	return outcome, nil
}

// SponsorAccountForActor resolves the owning Human Account ID of an active
// Sponsor actor for Agent CLI package commands.
func (s *Service) SponsorAccountForActor(ctx context.Context, tenantID, sponsorActorID string) (string, error) {
	actor, err := store.New(s.pool).GetActor(ctx, store.GetActorParams{
		ID:       sponsorActorID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if actor.Kind != "human" || !actor.AccountID.Valid || actor.AccountID.String == "" {
		return "", ErrForbidden
	}
	return actor.AccountID.String, nil
}

type existingSponsorAgent struct {
	actorID           string
	agentManagementID string
	displayName       string
	description       string
	agentType         string
	avatarKey         string
}

func (s *Service) listSponsorOwnedAgentIDs(ctx context.Context, tenantID, sponsorActorID string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT r.actor_id
		FROM agent_registrations r
		JOIN actors a ON a.id = r.actor_id AND a.tenant_id = r.tenant_id
		WHERE r.tenant_id = $1
		  AND r.status = 'active'
		  AND (r.created_by_actor_id = $2 OR (r.agent_type = 'anotherme' AND r.represented_human_actor_id = $2))
		ORDER BY CASE WHEN r.agent_type = 'anotherme' THEN 0 ELSE 1 END, lower(a.display_name), r.actor_id
	`, tenantID, sponsorActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Service) listSponsorExistingAgents(ctx context.Context, tenantID, sponsorActorID string) ([]existingSponsorAgent, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT r.actor_id, COALESCE(r.agent_management_id, ''), a.display_name, r.description, r.agent_type, COALESCE(r.avatar_key, '')
		FROM agent_registrations r
		JOIN actors a ON a.id = r.actor_id AND a.tenant_id = r.tenant_id
		WHERE r.tenant_id = $1
		  AND r.status = 'active'
		  AND (r.created_by_actor_id = $2 OR (r.agent_type = 'anotherme' AND r.represented_human_actor_id = $2))
		ORDER BY CASE WHEN r.agent_type = 'anotherme' THEN 0 ELSE 1 END, r.created_at ASC
	`, tenantID, sponsorActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]existingSponsorAgent, 0)
	for rows.Next() {
		var item existingSponsorAgent
		if err := rows.Scan(&item.actorID, &item.agentManagementID, &item.displayName, &item.description, &item.agentType, &item.avatarKey); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func detectAgentConflict(existing []existingSponsorAgent, incomingType, targetName string) (bool, existingSponsorAgent) {
	if incomingType == "anotherme" {
		for _, ea := range existing {
			if ea.agentType == "anotherme" {
				return true, ea
			}
		}
	}
	lowerName := strings.ToLower(strings.TrimSpace(targetName))
	for _, ea := range existing {
		if ea.agentType != "anotherme" && strings.ToLower(strings.TrimSpace(ea.displayName)) == lowerName {
			return true, ea
		}
	}
	return false, existingSponsorAgent{}
}

func isValidConflictPolicy(p string) bool {
	switch p {
	case ConflictPolicyRename, ConflictPolicySkip, ConflictPolicyOverwrite, ConflictPolicyMergeIntoAnotherMe:
		return true
	default:
		return false
	}
}

func pickUniqueRenamedAgentName(base string, usedNames map[string]bool) string {
	trimmed := strings.TrimSpace(base)
	if !usedNames[strings.ToLower(trimmed)] {
		return trimmed
	}
	for n := 2; n <= 999; n++ {
		suffix := fmt.Sprintf(" (%d)", n)
		candidate := trimmed
		if utf8.RuneCountInString(candidate)+utf8.RuneCountInString(suffix) > MaxAgentNameRunes {
			runes := []rune(candidate)
			candidate = string(runes[:MaxAgentNameRunes-utf8.RuneCountInString(suffix)])
		}
		candidate = strings.TrimSpace(candidate) + suffix
		if !usedNames[strings.ToLower(candidate)] {
			return candidate
		}
	}
	return trimmed
}

func (s *Service) loadExportSourceForAgent(
	ctx context.Context,
	queries *store.Queries,
	callerActorID, tenantID, agentActorID string,
	opts ExportOptions,
) (ExportSource, error) {
	var (
		regActorID, status, instructions, description, runtimeModel, createdBy, agentType, visibilityScope string
		agentManagementID, avatarKey, avatarImage, localRuntimeType, reasoningEffort, representedHuman     pgtype.Text
		inheritSharedMCPs, followsAnotherMe, receivesAllMessages                                           bool
	)
	err := s.pool.QueryRow(ctx, `
		SELECT actor_id, status, instructions, description, runtime_model,
		       created_by_actor_id, agent_type, visibility_scope,
		       agent_management_id, avatar_key, avatar_image,
		       local_runtime_type, runtime_reasoning_effort, represented_human_actor_id,
		       inherit_shared_mcps, follows_another_me_runtime, receives_all_messages
		FROM agent_registrations
		WHERE actor_id = $1 AND tenant_id = $2
	`, agentActorID, tenantID).Scan(
		&regActorID, &status, &instructions, &description, &runtimeModel,
		&createdBy, &agentType, &visibilityScope,
		&agentManagementID, &avatarKey, &avatarImage,
		&localRuntimeType, &reasoningEffort, &representedHuman,
		&inheritSharedMCPs, &followsAnotherMe, &receivesAllMessages,
	)
	if errors.Is(err, pgx.ErrNoRows) || status != "active" {
		return ExportSource{}, ErrNotFound
	}
	if err != nil {
		return ExportSource{}, err
	}
	isOwner := createdBy == callerActorID || (agentType == "anotherme" && representedHuman.Valid && representedHuman.String == callerActorID)
	if !isOwner {
		return ExportSource{}, ErrForbidden
	}

	actor, err := queries.GetActor(ctx, store.GetActorParams{
		ID:       agentActorID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ExportSource{}, ErrNotFound
	}
	if err != nil {
		return ExportSource{}, err
	}

	source := ExportSource{
		ExportedAt:              time.Now().UTC().Truncate(time.Second),
		Name:                    actor.DisplayName,
		Description:             description,
		AgentType:               agentType,
		VisibilityScope:         visibilityScope,
		InheritSharedMCPs:       inheritSharedMCPs,
		FollowsAnotherMeRuntime: followsAnotherMe,
		ReceivesAllMessages:     receivesAllMessages,
		Tagline:                 opts.Tagline,
		DemoPrompts:             opts.DemoPrompts,
		AvatarKey:               avatarKey.String,
		SoulMarkdown:            instructions,
		IncludeMemory:           opts.IncludeMemory,
		IncludeSkills:           opts.IncludeSkills,
		IncludeSchedules:        opts.IncludeSchedules,
		IncludeLookAround:       opts.IncludeLookAround,
		IncludeMCPServers:       opts.IncludeMCPServers,
		RedactSecrets:           opts.RedactSecrets,
		Passphrase:              opts.Passphrase,
	}
	if localRuntimeType.Valid || runtimeModel != "" {
		source.SuggestedRuntime = &ManifestSuggestedRuntime{
			RuntimeType:     localRuntimeType.String,
			Model:           runtimeModel,
			ReasoningEffort: reasoningEffort.String,
		}
	}

	// Custom uploaded avatar image (data:image/{png,jpeg,webp};base64,... -> assets/avatar.*).
	if avatarImage.Valid && strings.TrimSpace(avatarImage.String) != "" {
		if asset, ok := decodeAvatarDataURLToAsset(avatarImage.String); ok {
			source.AvatarAsset = asset
		}
	}

	// Full working memory: memory + summary + sessions + monthly journals + active 14-day retired entries.
	if opts.IncludeMemory && agentManagementID.Valid && agentManagementID.String != "" {
		memMD, memState, memErr := s.loadFullAgentMemory(ctx, queries, agentManagementID.String)
		if memErr != nil {
			return ExportSource{}, memErr
		}
		source.MemoryMarkdown = memMD
		source.MemoryState = memState
	}

	// All explicitly bound Skills (enabled + disabled, with binding.config, schema, sha256, and binary assets).
	if opts.IncludeSkills {
		skills, skillErr := s.loadBoundSkills(ctx, queries, tenantID, agentActorID)
		if skillErr != nil {
			return ExportSource{}, skillErr
		}
		source.Skills = skills
	}

	// All Routines (daily/weekly/every_n_minutes/cron/once/once_wait/event-triggered) with direct vs group room scope.
	if opts.IncludeSchedules {
		schedules, schedErr := s.loadAgentSchedules(ctx, tenantID, agentActorID)
		if schedErr != nil {
			return ExportSource{}, schedErr
		}
		source.Schedules = schedules
	}

	// Proactive Look Around configuration.
	if opts.IncludeLookAround {
		laCfg, laErr := s.loadAgentLookAroundConfig(ctx, queries, tenantID, agentActorID)
		if laErr != nil {
			return ExportSource{}, laErr
		}
		source.LookAround = laCfg
	}

	// Per-Agent MCP servers (never reads plaintext secrets; captures allowed_tools, enabled, stdio & local HTTP declarations).
	if opts.IncludeMCPServers {
		mcpRows, mcpErr := queries.ListAgentOwnedMCPServers(ctx, store.ListAgentOwnedMCPServersParams{
			TenantID:     tenantID,
			AgentActorID: agentActorID,
		})
		if mcpErr != nil {
			return ExportSource{}, mcpErr
		}
		source.MCPServers = rawMCPServersFromStoreRows(mcpRows)
	}

	// Non-secret integration templates: webhooks, external channel bindings, external askers, OAuth connectors.
	webhooks, err := s.loadAgentWebhookSpecs(ctx, tenantID, agentActorID)
	if err != nil {
		return ExportSource{}, err
	}
	source.Webhooks = webhooks

	chBindings, err := s.loadAgentExternalChannelBindings(ctx, tenantID, agentActorID)
	if err != nil {
		return ExportSource{}, err
	}
	source.ExternalChannelBindings = chBindings

	askers, err := s.loadAgentExternalAskers(ctx, tenantID, agentActorID)
	if err != nil {
		return ExportSource{}, err
	}
	source.ExternalAskers = askers

	connectors, err := s.loadAgentConnectorKeys(ctx, tenantID, agentActorID)
	if err != nil {
		return ExportSource{}, err
	}
	source.StrippedOAuthConnectors = connectors
	source.RequiredConnectors = connectors

	return source, nil
}

func (s *Service) importSingleAgentConfirmed(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, callerActorID string,
	parsed ParsedPackage,
	targetName, effPolicy string,
	conflictDetected bool,
	existingMatch existingSponsorAgent,
	runtimeCfg httpapi.AgentRuntimeConfig,
	runtimeRes RuntimeResolution,
	visibilityOverride string,
	opts ImportOptions,
	usedNames map[string]bool,
) (*ImportedAgentSummary, string, ParsedPackage, error) {
	visibility := httpapi.AgentVisibilityScope(parsed.Manifest.Agent.VisibilityScope)
	if !visibility.Valid() {
		visibility = httpapi.AgentVisibilityScopeSponsor
	}
	if strings.TrimSpace(visibilityOverride) != "" {
		parsedScope := httpapi.AgentVisibilityScope(strings.TrimSpace(visibilityOverride))
		if !parsedScope.Valid() {
			return nil, "", parsed, fmt.Errorf("%w: invalid visibility_scope %q", ErrInvalidArchive, visibilityOverride)
		}
		visibility = parsedScope
	}

	var (
		actorID           string
		agentManagementID string
		finalName         string
		finalDescription  string
		finalAgentType    string
		finalAvatarKey    string
		action            string
	)

	switch {
	case effPolicy == ConflictPolicyMergeIntoAnotherMe && parsed.Manifest.Agent.AgentType == "anotherme":
		targetAnotherMe := existingMatch
		if !conflictDetected {
			// Fresh 0-Agent tenant: materialize the canonical Another Me via EnsureAnotherMe
			// when a target computer is available so we merge cleanly without creating a duplicate General Agent.
			ensured, ensuredOK, ensureErr := s.ensureTargetAnotherMe(ctx, tenantID, callerActorID, runtimeRes.ComputerID)
			if ensureErr != nil {
				return nil, "", parsed, ensureErr
			}
			if ensuredOK {
				targetAnotherMe = ensured
				conflictDetected = true
			}
		}
		if conflictDetected && targetAnotherMe.actorID != "" {
			actorID = targetAnotherMe.actorID
			agentManagementID = targetAnotherMe.agentManagementID
			finalAgentType = "anotherme"
			finalName = targetAnotherMe.displayName
			finalDescription = targetAnotherMe.description
			action = "merged"

			// Update Another Me instructions, avatar key, and inherit_shared_mcps in place.
			if _, err := s.pool.Exec(ctx, `
				UPDATE agent_registrations
				SET instructions = $3,
				    inherit_shared_mcps = $4,
				    configuration_revision = configuration_revision + 1,
				    updated_at = clock_timestamp()
				WHERE actor_id = $1 AND tenant_id = $2 AND status = 'active'
			`, actorID, tenantID, parsed.SoulMarkdown, parsed.Manifest.Agent.InheritSharedMCPs); err != nil {
				return nil, "", parsed, err
			}
			if parsed.Manifest.Agent.AvatarKey != "" && agentregistry.ValidAgentAvatarKey(parsed.Manifest.Agent.AvatarKey) {
				finalAvatarKey = parsed.Manifest.Agent.AvatarKey
				_ = queries.UpdateAgentRegistrationAvatarKey(ctx, store.UpdateAgentRegistrationAvatarKeyParams{
					AvatarKey: finalAvatarKey, ActorID: actorID, TenantID: tenantID,
				})
			} else {
				finalAvatarKey = targetAnotherMe.avatarKey
			}
		} else {
			// Fallback when no computer could instantiate Another Me: create General Agent.
			var err error
			actorID, agentManagementID, finalName, finalDescription, finalAvatarKey, err = s.createGeneralAgentForImport(
				ctx, accountID, tenantID, pickUniqueRenamedAgentName(targetName, usedNames),
				parsed, visibility, runtimeCfg,
			)
			if err != nil {
				return nil, "", parsed, err
			}
			finalAgentType = "general"
			action = "created"
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, "Target tenant has no Another Me yet; imported as a General Agent.")
		}

	case effPolicy == ConflictPolicyOverwrite && conflictDetected && existingMatch.agentType != "anotherme":
		actorID = existingMatch.actorID
		agentManagementID = existingMatch.agentManagementID
		finalName = existingMatch.displayName
		finalDescription = parsed.Manifest.Agent.Description
		finalAgentType = existingMatch.agentType
		action = "overwritten"

		if _, err := s.pool.Exec(ctx, `
			UPDATE agent_registrations
			SET description = $3,
			    instructions = $4,
			    visibility_scope = $5,
			    inherit_shared_mcps = $6,
			    configuration_revision = configuration_revision + 1,
			    updated_at = clock_timestamp()
			WHERE actor_id = $1 AND tenant_id = $2 AND status = 'active'
		`, actorID, tenantID, finalDescription, parsed.SoulMarkdown, string(visibility), parsed.Manifest.Agent.InheritSharedMCPs); err != nil {
			return nil, "", parsed, err
		}
		if parsed.Manifest.Agent.AvatarKey != "" && agentregistry.ValidAgentAvatarKey(parsed.Manifest.Agent.AvatarKey) {
			finalAvatarKey = parsed.Manifest.Agent.AvatarKey
			_ = queries.UpdateAgentRegistrationAvatarKey(ctx, store.UpdateAgentRegistrationAvatarKeyParams{
				AvatarKey: finalAvatarKey, ActorID: actorID, TenantID: tenantID,
			})
		} else {
			finalAvatarKey = existingMatch.avatarKey
		}

	default:
		createName := targetName
		if effPolicy == ConflictPolicyRename {
			createName = pickUniqueRenamedAgentName(targetName, usedNames)
		}
		var err error
		actorID, agentManagementID, finalName, finalDescription, finalAvatarKey, err = s.createGeneralAgentForImport(
			ctx, accountID, tenantID, createName, parsed, visibility, runtimeCfg,
		)
		if err != nil {
			return nil, "", parsed, err
		}
		finalAgentType = "general"
		action = "created"
	}

	summary := &ImportedAgentSummary{
		ActorID:     actorID,
		Name:        finalName,
		Description: finalDescription,
		AgentType:   finalAgentType,
		Action:      action,
		AvatarKey:   finalAvatarKey,
	}

	// 1. Restore custom avatar image (strictly validated and normalized).
	if parsed.AvatarAsset != nil && len(parsed.AvatarAsset.Data) > 0 {
		rawDataURL := "data:" + parsed.AvatarAsset.MediaType + ";base64," + base64.StdEncoding.EncodeToString(parsed.AvatarAsset.Data)
		normalized, _, normErr := agentregistry.NormalizeUploadedAgentAvatarImage(rawDataURL)
		if normErr != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Custom avatar image skipped: %v", normErr))
		} else if normalized != "" {
			if err := queries.UpsertAgentAvatarImage(ctx, store.UpsertAgentAvatarImageParams{
				ActorID:     actorID,
				TenantID:    tenantID,
				AvatarImage: normalized,
			}); err != nil {
				parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Custom avatar image could not be saved: %v", err))
			} else {
				summary.HasAvatarImage = true
			}
		}
	}

	// 2. Restore inherit_shared_mcps setting via mcpServers service or DB.
	if parsed.Manifest.Agent.InheritSharedMCPs && s.mcpServers != nil {
		if _, err := s.mcpServers.SetAgentInheritShared(ctx, accountID, tenantID, actorID, true); err != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Shared MCP inheritance setting skipped: %v", err))
		}
	}

	// 3. Seed full working memory (MEMORY.md + deterministic summary + sessions + monthly journals + retired ledger, revision source='import').
	if opts.ImportMemory && agentManagementID != "" {
		importedMem, memErr := s.restoreImportedMemory(ctx, queries, callerActorID, agentManagementID, parsed)
		if memErr != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Memory import skipped: %v", memErr))
		} else {
			summary.MemoryImported = importedMem
		}
	}

	// 4. Bind packaged Skills with SHA-256 deduplication, preserving binding.config, config_schema, and disabled state.
	if opts.ImportSkills && s.agents != nil {
		for _, sk := range parsed.Skills {
			reused, err := s.importOrReuseSkill(ctx, queries, accountID, tenantID, callerActorID, actorID, sk)
			if err != nil {
				parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Skill %q skipped: %v", sk.Name, err))
				continue
			}
			summary.SkillsImported++
			if reused {
				summary.SkillsReused++
			}
		}
	}

	// 5. Register MCP server descriptors (preserving allowed_tools; disabling auth/stdio; local HTTP left in checklist).
	if opts.ImportMCPServers && s.mcpServers != nil {
		count, mcpWarnings := s.importAgentMCPServers(ctx, accountID, tenantID, actorID, parsed.MCPServers)
		summary.MCPServersImported = count
		parsed.Plan.Warnings = append(parsed.Plan.Warnings, mcpWarnings...)
	}

	// 6. ALWAYS open Direct Room so the imported Agent is immediately visible and clickable in the sidebar.
	if s.collaboration != nil {
		directRoom, roomErr := s.collaboration.OpenDirectRoom(ctx, accountID, tenantID, actorID)
		if roomErr != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Direct Room could not be opened: %v", roomErr))
		} else {
			summary.DirectRoomID = directRoom.Room.Id
			// Import direct-room Routines strictly disabled (group-room Routines stay in Post-import Checklist).
			if opts.ImportSchedules && len(parsed.Schedules) > 0 {
				importedCount, schedWarnings := s.insertDisabledRoutines(ctx, queries, tenantID, directRoom.Room.Id, callerActorID, actorID, parsed.Schedules)
				summary.SchedulesImported = importedCount
				parsed.Plan.Warnings = append(parsed.Plan.Warnings, schedWarnings...)
			}
		}
	}

	// 7. Restore Look Around proactive sweep config strictly disabled.
	if opts.ImportLookAround && parsed.LookAround != nil {
		if err := s.importDisabledLookAround(ctx, queries, tenantID, callerActorID, actorID, *parsed.LookAround); err != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Look Around import skipped: %v", err))
		} else {
			summary.LookAroundImported = true
		}
	}

	return summary, agentManagementID, parsed, nil
}

func (s *Service) createGeneralAgentForImport(
	ctx context.Context,
	accountID, tenantID, agentName string,
	parsed ParsedPackage,
	visibility httpapi.AgentVisibilityScope,
	runtimeCfg httpapi.AgentRuntimeConfig,
) (actorID, mgmtID, displayName, description, avatarKey string, err error) {
	desc := parsed.Manifest.Agent.Description
	agentType := httpapi.CreatableAgentTypeGeneral
	createReq := httpapi.TenantAgentCreateRequest{
		Name:            agentName,
		Description:     &desc,
		Instructions:    parsed.SoulMarkdown,
		AgentType:       &agentType,
		VisibilityScope: &visibility,
		Runtime:         runtimeCfg,
	}
	if parsed.Manifest.Agent.AvatarKey != "" && agentregistry.ValidAgentAvatarKey(parsed.Manifest.Agent.AvatarKey) {
		ak := parsed.Manifest.Agent.AvatarKey
		createReq.AvatarKey = &ak
	}

	regResult, err := s.agents.ExecuteTenantAgentRegistration(ctx, accountID, tenantID, createReq, "")
	if err != nil {
		return "", "", "", "", "", err
	}
	var created httpapi.TenantAgent
	if err := json.Unmarshal(regResult.Body, &created); err != nil {
		return "", "", "", "", "", fmt.Errorf("decode created agent: %w", err)
	}
	if created.AvatarKey != nil {
		avatarKey = *created.AvatarKey
	}
	var mID pgtype.Text
	_ = s.pool.QueryRow(ctx, `SELECT agent_management_id FROM agent_registrations WHERE actor_id = $1 AND tenant_id = $2`, created.Actor.Id, tenantID).Scan(&mID)
	if parsed.Manifest.Agent.FollowsAnotherMeRuntime {
		_, _ = s.pool.Exec(ctx, `UPDATE agent_registrations SET follows_another_me_runtime = true WHERE actor_id = $1 AND tenant_id = $2`, created.Actor.Id, tenantID)
	}
	return created.Actor.Id, mID.String, created.Actor.DisplayName, created.Description, avatarKey, nil
}

func (s *Service) ensureTargetAnotherMe(ctx context.Context, tenantID, ownerActorID, computerID string) (existingSponsorAgent, bool, error) {
	if s.agents == nil || strings.TrimSpace(computerID) == "" {
		return existingSponsorAgent{}, false, nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return existingSponsorAgent{}, false, err
	}
	defer tx.Rollback(ctx)
	if err := s.agents.EnsureAnotherMe(ctx, tx, agentruntimestate.LocalComputer{
		ComputerID: computerID,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		},
	}); err != nil {
		return existingSponsorAgent{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return existingSponsorAgent{}, false, err
	}
	agents, err := s.listSponsorExistingAgents(ctx, tenantID, ownerActorID)
	if err != nil {
		return existingSponsorAgent{}, false, err
	}
	for _, a := range agents {
		if a.agentType == "anotherme" {
			return a, true, nil
		}
	}
	return existingSponsorAgent{}, false, nil
}

func decodeAvatarDataURLToAsset(dataURL string) (*AvatarAsset, bool) {
	matches := avatarDataURLPrefixPattern.FindStringSubmatch(dataURL)
	if len(matches) != 2 {
		return nil, false
	}
	mediaType := matches[1]
	payload := dataURL[len(matches[0]):]
	raw, err := base64.StdEncoding.DecodeString(payload)
	if err != nil || len(raw) == 0 || len(raw) > MaxAvatarBinaryBytes {
		return nil, false
	}
	targetPath, ok := avatarPathForMediaType(mediaType)
	if !ok || !isValidAllowedBinaryContent(targetPath, raw) {
		return nil, false
	}
	return &AvatarAsset{
		Path:      targetPath,
		MediaType: mediaType,
		Data:      raw,
	}, true
}

func (s *Service) loadFullAgentMemory(ctx context.Context, queries *store.Queries, agentManagementID string) (string, *MemoryState, error) {
	var rawDoc []byte
	err := s.pool.QueryRow(ctx, `SELECT document FROM agent_memories WHERE agent_id = $1`, agentManagementID).Scan(&rawDoc)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", nil, err
	}

	var doc struct {
		Summary  string                     `json:"summary"`
		Memory   string                     `json:"memory"`
		Sessions map[string]json.RawMessage `json:"sessions"`
	}
	if len(rawDoc) > 0 {
		_ = json.Unmarshal(rawDoc, &doc)
	}

	journalRows, err := queries.ListAgentMemoryJournalEntries(ctx, agentManagementID)
	if err != nil {
		return "", nil, err
	}
	journalEntries := make([]MemoryJournalEntry, 0, len(journalRows))
	for _, row := range journalRows {
		journalEntries = append(journalEntries, MemoryJournalEntry{
			MonthKey:         row.MonthKey,
			EntryLine:        row.EntryLine,
			EntrySource:      row.EntrySource,
			EntryFingerprint: row.EntryFingerprint.String,
			OccurredAt:       row.OccurredAt.Time.UTC(),
		})
	}

	retiredRows, err := queries.ListActiveAgentMemoryRetiredEntries(ctx, agentManagementID)
	if err != nil {
		return "", nil, err
	}
	retiredEntries := make([]MemoryRetiredEntry, 0, len(retiredRows))
	for _, row := range retiredRows {
		retiredEntries = append(retiredEntries, MemoryRetiredEntry{
			NormalizedText: row.NormalizedText,
			Fingerprint:    row.Fingerprint,
			Reason:         row.Reason,
			RetiredAt:      row.RetiredAt.Time.UTC(),
			ExpiresAt:      row.ExpiresAt.Time.UTC(),
		})
	}

	var state *MemoryState
	if strings.TrimSpace(doc.Summary) != "" || len(doc.Sessions) > 0 || len(journalEntries) > 0 || len(retiredEntries) > 0 {
		state = &MemoryState{
			Summary:        strings.TrimSpace(doc.Summary),
			Sessions:       doc.Sessions,
			JournalEntries: journalEntries,
			RetiredEntries: retiredEntries,
		}
	}
	return doc.Memory, state, nil
}

// synthesizeMemorySummary deterministically produces a concise summary index
// from MEMORY.md when an imported package (such as v1.0/v1.1) omits summary,
// ensuring node-services injects memory index guidance on the very first chat turn.
func synthesizeMemorySummary(memoryMarkdown string) string {
	trimmed := strings.TrimSpace(memoryMarkdown)
	if trimmed == "" {
		return ""
	}
	lines := strings.Split(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\n")
	headings := make([]string, 0, 8)
	highlights := make([]string, 0, 6)
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#") {
			h := strings.TrimSpace(strings.TrimLeft(line, "#"))
			if h != "" && len(headings) < 8 {
				headings = append(headings, h)
			}
			continue
		}
		if len(highlights) < 6 {
			clean := strings.TrimSpace(strings.TrimLeft(line, "-*• "))
			if clean != "" {
				if len(clean) > 160 {
					clean = truncateUTF8Bytes(clean, 160) + "..."
				}
				highlights = append(highlights, clean)
			}
		}
	}
	var b strings.Builder
	b.WriteString("Imported working memory index.")
	if len(headings) > 0 {
		b.WriteString(" Topics: ")
		b.WriteString(strings.Join(headings, "; "))
		b.WriteString(".")
	}
	if len(highlights) > 0 {
		b.WriteString(" Key notes: ")
		b.WriteString(strings.Join(highlights, " | "))
	}
	return truncateUTF8Bytes(b.String(), min(MaxMemorySummaryBytes, 1500))
}

func (s *Service) restoreImportedMemory(
	ctx context.Context,
	queries *store.Queries,
	callerActorID, agentManagementID string,
	parsed ParsedPackage,
) (bool, error) {
	combinedMemory := composeImportedMemory(parsed.MemoryMarkdown, parsed.MemoryFiles)
	summary := ""
	var sessions map[string]json.RawMessage
	var journals []MemoryJournalEntry
	var retired []MemoryRetiredEntry

	if parsed.MemoryState != nil {
		summary = strings.TrimSpace(parsed.MemoryState.Summary)
		sessions = parsed.MemoryState.Sessions
		journals = parsed.MemoryState.JournalEntries
		retired = parsed.MemoryState.RetiredEntries
	}
	if summary == "" && combinedMemory != "" {
		summary = synthesizeMemorySummary(combinedMemory)
	}
	if len(summary) > MaxMemorySummaryBytes {
		summary = truncateUTF8Bytes(summary, MaxMemorySummaryBytes)
	}

	hasAnything := combinedMemory != "" || summary != "" || len(sessions) > 0 || len(journals) > 0 || len(retired) > 0
	if !hasAnything {
		return false, nil
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	txQueries := store.New(tx)

	var currentRevision int64
	var currentDoc []byte
	err = tx.QueryRow(ctx, `SELECT revision, document FROM agent_memories WHERE agent_id = $1 FOR UPDATE`, agentManagementID).Scan(&currentRevision, &currentDoc)
	if errors.Is(err, pgx.ErrNoRows) {
		currentRevision = 0
		currentDoc = []byte(`{"revision":0,"summary":"","memory":"","sessions":{},"cursors":{}}`)
	} else if err != nil {
		return false, err
	}

	var before struct {
		Summary string `json:"summary"`
		Memory  string `json:"memory"`
	}
	_ = json.Unmarshal(currentDoc, &before)

	envelope := map[string]json.RawMessage{}
	_ = json.Unmarshal(currentDoc, &envelope)
	if _, ok := envelope["cursors"]; !ok {
		envelope["cursors"] = json.RawMessage(`{}`)
	}
	if len(sessions) > 0 {
		if encodedSessions, sErr := json.Marshal(sessions); sErr == nil {
			envelope["sessions"] = encodedSessions
		}
	} else if _, ok := envelope["sessions"]; !ok {
		envelope["sessions"] = json.RawMessage(`{}`)
	}
	delete(envelope, "journals")
	encodedMemory, err := json.Marshal(combinedMemory)
	if err != nil {
		return false, err
	}
	encodedSummary, err := json.Marshal(summary)
	if err != nil {
		return false, err
	}
	envelope["memory"] = encodedMemory
	envelope["summary"] = encodedSummary
	nextDoc, err := json.Marshal(envelope)
	if err != nil {
		return false, err
	}

	var newRevision int64
	if currentRevision == 0 {
		err = tx.QueryRow(ctx, `
			INSERT INTO agent_memories (agent_id, revision, document)
			SELECT agent_management_id, 1, jsonb_set($2::jsonb - 'journals', '{revision}', '1'::jsonb)
			FROM agent_registrations
			WHERE agent_management_id = $1 AND status = 'active'
			ON CONFLICT (agent_id) DO NOTHING
			RETURNING revision
		`, agentManagementID, nextDoc).Scan(&newRevision)
	} else {
		err = tx.QueryRow(ctx, `
			UPDATE agent_memories m
			SET revision = m.revision + 1,
			    document = jsonb_set($3::jsonb - 'journals', '{revision}', to_jsonb(m.revision + 1))
			FROM agent_registrations a
			WHERE m.agent_id = $1 AND m.revision = $2
			  AND a.agent_management_id = m.agent_id AND a.status = 'active'
			RETURNING m.revision
		`, agentManagementID, currentRevision, nextDoc).Scan(&newRevision)
	}
	if err != nil {
		return false, err
	}

	// Record memory audit revision explicitly marked source='import'.
	if _, err := txQueries.InsertAgentMemoryRevision(ctx, store.InsertAgentMemoryRevisionParams{
		ID:            idgen.New("amrev"),
		AgentID:       agentManagementID,
		Revision:      newRevision,
		Source:        "import",
		ActorID:       pgtype.Text{String: callerActorID, Valid: callerActorID != ""},
		Note:          "Imported from Linger Agent package",
		BeforeSummary: before.Summary,
		AfterSummary:  summary,
		BeforeMemory:  before.Memory,
		AfterMemory:   combinedMemory,
	}); err != nil {
		return false, err
	}

	// Restore monthly journal entries idempotently using memory_salvage + SHA-256 fingerprint.
	for _, je := range journals {
		mk := strings.TrimSpace(je.MonthKey)
		line := strings.TrimSpace(je.EntryLine)
		if !monthKeyRegexp.MatchString(mk) || line == "" {
			continue
		}
		if len(line) > 1000 {
			line = truncateUTF8Bytes(line, 1000)
		}
		fp := strings.ToLower(strings.TrimSpace(je.EntryFingerprint))
		if !hex64Pattern.MatchString(fp) {
			sum := sha256.Sum256([]byte(mk + "\x00" + line))
			fp = hex.EncodeToString(sum[:])
		}
		occ := je.OccurredAt.UTC()
		if occ.IsZero() {
			occ = time.Now().UTC()
		}
		if _, err := txQueries.InsertAgentMemorySalvageJournalEntry(ctx, store.InsertAgentMemorySalvageJournalEntryParams{
			ID:               idgen.New("amj"),
			AgentID:          agentManagementID,
			MonthKey:         mk,
			EntryLine:        line,
			EntryFingerprint: fp,
			OccurredAt:       pgtype.Timestamptz{Time: occ, Valid: true},
		}); err != nil {
			return false, err
		}
	}

	// Restore non-expired 14-day retired anti-resurrection entries.
	now := time.Now().UTC()
	for _, re := range retired {
		normText := strings.TrimSpace(re.NormalizedText)
		if normText == "" {
			continue
		}
		if len(normText) > 2000 {
			normText = truncateUTF8Bytes(normText, 2000)
		}
		fp := strings.ToLower(strings.TrimSpace(re.Fingerprint))
		if !hex64Pattern.MatchString(fp) {
			sum := sha256.Sum256([]byte(normText))
			fp = hex.EncodeToString(sum[:])
		}
		reason := strings.TrimSpace(re.Reason)
		if reason != "retired" && reason != "forgotten" && reason != "salvaged" {
			reason = "retired"
		}
		retiredAt := re.RetiredAt.UTC()
		if retiredAt.IsZero() {
			retiredAt = now
		}
		expiresAt := re.ExpiresAt.UTC()
		if expiresAt.IsZero() {
			expiresAt = now.Add(14 * 24 * time.Hour)
		}
		if !expiresAt.After(now) {
			continue
		}
		if err := txQueries.UpsertAgentMemoryRetiredEntry(ctx, store.UpsertAgentMemoryRetiredEntryParams{
			ID:             idgen.New("amret"),
			AgentID:        agentManagementID,
			NormalizedText: normText,
			Fingerprint:    fp,
			Reason:         reason,
			RetiredAt:      pgtype.Timestamptz{Time: retiredAt, Valid: true},
			ExpiresAt:      pgtype.Timestamptz{Time: expiresAt, Valid: true},
		}); err != nil {
			return false, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Service) loadBoundSkills(ctx context.Context, queries *store.Queries, tenantID, agentActorID string) ([]SkillEntry, error) {
	if s.artifacts == nil {
		return nil, nil
	}
	bindings, err := queries.ListAgentSkillBindings(ctx, store.ListAgentSkillBindingsParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
	})
	if err != nil {
		return nil, err
	}
	limits := DefaultLimits()
	var totalSkillBytes int64
	out := make([]SkillEntry, 0, len(bindings))
	for _, binding := range bindings {
		var (
			manifestID, skillName, accessScope string
			configSchema, frontmatterExtra     []byte
			contentHash                        []byte
		)
		err := s.pool.QueryRow(ctx, `
			SELECT m.manifest_id, sk.name, sk.access_scope, m.config_schema, m.frontmatter_extra, m.content_hash
			FROM skill_manifests m
			JOIN skills sk ON sk.skill_id = m.skill_id
			WHERE m.skill_id = $1
			  AND m.manifest_version = $2
			  AND m.package_state = 'sealed'
			  AND m.state = 'active'
			LIMIT 1
		`, binding.SkillID, binding.ManifestVersion).Scan(
			&manifestID, &skillName, &accessScope, &configSchema, &frontmatterExtra, &contentHash,
		)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !safeSkillDirPattern.MatchString(skillName) {
			continue
		}
		fileRows, err := queries.ListAgentSkillPackageFiles(ctx, manifestID)
		if err != nil {
			return nil, err
		}
		files := make(map[string][]byte, len(fileRows))
		for _, row := range fileRows {
			if row.SizeBytes < 0 || row.SizeBytes > limits.MaxFileBytes || row.SizeBytes > limits.MaxUncompressedBytes-totalSkillBytes {
				s.logger.Warn("agentpackage.export_skill_object_too_large", "skill", skillName, "path", row.Path, "size_bytes", row.SizeBytes)
				continue
			}
			obj, openErr := s.artifacts.Open(ctx, row.ObjectKey)
			if openErr != nil {
				s.logger.Warn("agentpackage.export_skill_object_skipped", "skill", skillName, "path", row.Path, "error", openErr)
				continue
			}
			data, readErr := io.ReadAll(io.LimitReader(obj, row.SizeBytes+1))
			_ = obj.Close()
			if readErr != nil || int64(len(data)) != row.SizeBytes {
				continue
			}
			totalSkillBytes += int64(len(data))
			files[row.Path] = data
		}
		if _, ok := files["SKILL.md"]; !ok {
			continue
		}
		var bindingCfg map[string]any
		if len(binding.Config) > 0 {
			_ = json.Unmarshal(binding.Config, &bindingCfg)
			if len(bindingCfg) == 0 {
				bindingCfg = nil
			}
		}
		meta := &ManifestSkillMeta{
			Name:             skillName,
			Enabled:          binding.Enabled,
			BindingConfig:    bindingCfg,
			SourceKind:       accessScope,
			ManifestVersion:  binding.ManifestVersion,
			ConfigSchema:     json.RawMessage(append([]byte(nil), configSchema...)),
			FrontmatterExtra: json.RawMessage(append([]byte(nil), frontmatterExtra...)),
			SHA256:           hex.EncodeToString(contentHash),
		}
		out = append(out, SkillEntry{
			Name:  skillName,
			Files: files,
			Meta:  meta,
		})
	}
	return out, nil
}

func (s *Service) importOrReuseSkill(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, callerActorID, agentActorID string,
	sk SkillEntry,
) (reused bool, err error) {
	skillZip, err := packSkillEntryZIP(sk)
	if err != nil {
		return false, err
	}
	skillPkg, err := skill.ParseUploadedPackage(skillZip, sk.Name+".zip", skill.PackageLimits{
		MaxFiles:            config.SkillPackageMaxFiles,
		MaxFileBytes:        config.SkillPackageMaxFileBytes,
		MaxTotalBytes:       config.SkillPackageMaxTotalBytes,
		MaxCompressionRatio: 200,
	})
	if err != nil {
		return false, err
	}

	desiredEnabled := true
	desiredConfig := map[string]any{}
	if sk.Meta != nil {
		desiredEnabled = sk.Meta.Enabled
		if len(sk.Meta.BindingConfig) > 0 {
			desiredConfig = sk.Meta.BindingConfig
		}
	}

	// 1. Check if an identical active sealed skill (matching name + SHA-256 content_hash)
	//    already exists in platform, tenant, or caller-owned scope — reuse without cloning!
	var existingSkillID, existingManifestVersion string
	err = s.pool.QueryRow(ctx, `
		SELECT sk.skill_id, m.manifest_version
		FROM skills sk
		JOIN skill_manifests m ON m.skill_id = sk.skill_id
		WHERE sk.name = $1
		  AND m.content_hash = $2
		  AND m.package_state = 'sealed'
		  AND m.state = 'active'
		  AND (
		      sk.access_scope = 'platform'
		      OR (sk.access_scope = 'tenant' AND sk.tenant_id = $3)
		      OR (sk.access_scope = 'owner' AND sk.tenant_id = $3 AND sk.owner_actor_id = $4)
		  )
		ORDER BY
		  CASE sk.access_scope WHEN 'platform' THEN 0 WHEN 'tenant' THEN 1 ELSE 2 END,
		  m.sealed_at DESC
		LIMIT 1
	`, skillPkg.Name, skillPkg.SHA256[:], tenantID, callerActorID).Scan(&existingSkillID, &existingManifestVersion)

	if err == nil && existingSkillID != "" {
		bindingVer, verErr := queries.GetAgentSkillBindingVersion(ctx, agentActorID)
		if verErr != nil {
			return false, verErr
		}
		_, putErr := s.agents.PutAgentSkillBindingTx(ctx, accountID, tenantID, agentActorID, existingSkillID, httpapi.AgentSkillBindingPutRequest{
			ExpectedBindingVersion: bindingVer,
			ManifestVersion:        existingManifestVersion,
			Enabled:                desiredEnabled,
			Config:                 desiredConfig,
		})
		if putErr == nil {
			return true, nil
		}
		// If existing manifest schema rejected desiredConfig or wasn't current, fall through to upload.
	} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, err
	}

	// 2. Upload as a new owner-scoped skill package with original config_schema,
	//    binding_config, and disabled state in one atomic transaction.
	uploadOpts := agentregistry.SkillPackageUploadOptions{
		InitialEnabled: &desiredEnabled,
		InitialConfig:  desiredConfig,
	}
	if sk.Meta != nil && len(sk.Meta.ConfigSchema) > 0 {
		if _, validErr := skill.ValidateManifest(sk.Meta.ConfigSchema); validErr == nil {
			uploadOpts.ConfigSchema = sk.Meta.ConfigSchema
		}
	}
	// If binding_config is non-empty without an explicit schema (or schema is empty),
	// allow non-secret object keys via "{}" so imported binding configs succeed cleanly.
	if len(desiredConfig) > 0 && len(uploadOpts.ConfigSchema) == 0 {
		uploadOpts.ConfigSchema = json.RawMessage(`{"type":"object"}`)
	}
	uploadKey := idgen.New("pkgskill")
	res, err := s.agents.UploadSkillPackageWithOptions(ctx, agentregistry.SponsorSkillUploadCaller(accountID), tenantID, agentActorID, uploadKey, skillPkg, uploadOpts)
	if err != nil {
		return false, err
	}

	// 3. When UploadSkillPackage updated an existing binding in place (re-upload
	//    on the same Agent), ensure disabled state & binding_config are synced.
	if sk.Meta != nil && (!desiredEnabled || len(desiredConfig) > 0) {
		var uploadedBinding httpapi.AgentSkillBinding
		if json.Unmarshal(res.Body, &uploadedBinding) == nil && uploadedBinding.Skill.SkillId != "" {
			if uploadedBinding.Enabled != desiredEnabled || len(desiredConfig) > 0 {
				bindingVer, verErr := queries.GetAgentSkillBindingVersion(ctx, agentActorID)
				if verErr == nil {
					_, _ = s.agents.PutAgentSkillBindingTx(ctx, accountID, tenantID, agentActorID, uploadedBinding.Skill.SkillId, httpapi.AgentSkillBindingPutRequest{
						ExpectedBindingVersion: bindingVer,
						ManifestVersion:        uploadedBinding.Skill.ManifestVersion,
						Enabled:                desiredEnabled,
						Config:                 desiredConfig,
					})
				}
			}
		}
	}
	return false, nil
}

func (s *Service) importAgentMCPServers(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	servers []MCPServerDescriptor,
) (int, []string) {
	imported := 0
	warnings := make([]string, 0)

	existingNames := make(map[string]bool)
	if list, err := s.mcpServers.ListAgentServers(ctx, accountID, tenantID, agentActorID); err == nil {
		for _, srv := range list.Servers {
			existingNames[strings.ToLower(srv.Name)] = true
		}
	}

	for _, srv := range servers {
		if existingNames[strings.ToLower(srv.Name)] {
			continue
		}
		if srv.Locality == "local_or_private" {
			// Preserved in Post-import Checklist for user review; do not hit SSRF-blocked public table insert.
			continue
		}
		req, ok := buildMCPCreateRequest(srv)
		if !ok {
			warnings = append(warnings, fmt.Sprintf("Stdio MCP server %q uses a non-allowlisted command %q; recorded in Post-import Checklist for manual setup.", srv.Name, srv.Command))
			continue
		}
		if _, err := s.mcpServers.CreateAgentServer(ctx, accountID, tenantID, agentActorID, req); err != nil {
			warnings = append(warnings, fmt.Sprintf("MCP server %q skipped: %v", srv.Name, err))
			continue
		}
		imported++
	}
	return imported, warnings
}

func (s *Service) loadAgentSchedules(ctx context.Context, tenantID, agentActorID string) ([]RawScheduleInput, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT r.id, r.name, COALESCE(r.cadence_kind, ''), r.timezone, COALESCE(r.cron_expression, ''),
		       r.hour, r.minute, r.weekdays, r.interval_minutes, r.run_at,
		       COALESCE(r.wait_event_source, ''), COALESCE(r.wait_event_key, ''), r.wait_event_kinds,
		       r."trigger", r.instruction, COALESCE(r.model_override, ''), r.enabled,
		       (r.precheck_command IS NOT NULL AND r.precheck_command <> '') AS has_precheck,
		       CASE WHEN rm.direct_agent_actor_id IS NOT NULL THEN 'direct' ELSE 'group' END AS room_kind,
		       COALESCE(rm.name, '') AS room_name
		FROM room_reminders r
		JOIN rooms rm ON rm.id = r.room_id AND rm.tenant_id = r.tenant_id
		WHERE r.tenant_id = $1
		  AND rm.deleted_at IS NULL
		  AND (r.mention_actor_id = $2 OR r.template_agent_actor_id = $2)
		ORDER BY r.created_at ASC, r.id ASC
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]RawScheduleInput, 0)
	for rows.Next() {
		var (
			item                          RawScheduleInput
			hour, minute, intervalMinutes pgtype.Int4
			runAt                         pgtype.Timestamptz
			triggerRaw                    []byte
			roomKind, roomName            string
		)
		if scanErr := rows.Scan(
			&item.ID,
			&item.Name,
			&item.CadenceKind,
			&item.Timezone,
			&item.CronExpression,
			&hour,
			&minute,
			&item.Weekdays,
			&intervalMinutes,
			&runAt,
			&item.WaitEventSource,
			&item.WaitEventKey,
			&item.WaitEventKinds,
			&triggerRaw,
			&item.Instruction,
			&item.ModelOverride,
			&item.Enabled,
			&item.HasPrecheck,
			&roomKind,
			&roomName,
		); scanErr != nil {
			return nil, scanErr
		}
		if hour.Valid {
			v := hour.Int32
			item.Hour = &v
		}
		if minute.Valid {
			v := minute.Int32
			item.Minute = &v
		}
		if intervalMinutes.Valid {
			v := intervalMinutes.Int32
			item.IntervalMinutes = &v
		}
		if runAt.Valid {
			t := runAt.Time.UTC()
			item.RunAt = &t
		}
		if len(triggerRaw) > 0 {
			var specs []reminder.ListenerSpec
			if json.Unmarshal(triggerRaw, &specs) == nil && len(specs) > 0 {
				portable := make([]RoutineListenerSpec, 0, len(specs))
				for _, sp := range specs {
					p := RoutineListenerSpec{
						Type:                sp.Type,
						Channel:             sp.Channel,
						CalendarID:          sp.CalendarID,
						Events:              slices.Clone(sp.Events),
						PollIntervalSeconds: sp.PollIntervalSeconds,
					}
					if sp.Match != nil {
						p.Match = &RoutineListenerMatch{
							Kind:    sp.Match.Kind,
							LabelID: sp.Match.LabelID,
						}
					}
					portable = append(portable, p)
				}
				item.Trigger = portable
			}
		}
		if roomKind == "group" {
			item.RoomScope = "group"
			item.SourceRoomName = roomName
		} else {
			item.RoomScope = "direct"
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Service) loadAgentLookAroundConfig(ctx context.Context, queries *store.Queries, tenantID, agentActorID string) (*LookAroundConfig, error) {
	row, err := queries.GetAgentLookAroundConfig(ctx, store.GetAgentLookAroundConfigParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var repos, channels []string
	_ = json.Unmarshal(row.ScopeReposJson, &repos)
	_ = json.Unmarshal(row.ScopeChannelsJson, &channels)
	return &LookAroundConfig{
		Enabled:                  row.Enabled,
		CadencePreset:            row.CadencePreset,
		IntervalHours:            row.IntervalHours,
		WeekdaysOnly:             row.WeekdaysOnly,
		ActiveHoursStart:         row.ActiveHoursStart,
		ActiveHoursEnd:           row.ActiveHoursEnd,
		Timezone:                 row.Timezone,
		MaxDurationSec:           row.MaxDurationSec,
		MaxActiveSuggestions:     row.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
		ScopeRepos:               repos,
		ScopeChannels:            channels,
	}, nil
}

func (s *Service) importDisabledLookAround(
	ctx context.Context,
	queries *store.Queries,
	tenantID, callerActorID, agentActorID string,
	cfg LookAroundConfig,
) error {
	repos := sortedUniqueStrings(cfg.ScopeRepos)
	channels := sortedUniqueStrings(cfg.ScopeChannels)
	reposJSON, err := json.Marshal(repos)
	if err != nil {
		return err
	}
	channelsJSON, err := json.Marshal(channels)
	if err != nil {
		return err
	}
	cadence := strings.TrimSpace(cfg.CadencePreset)
	if cadence != "weekdays_4h" && cadence != "daily" && cadence != "custom_hours" {
		cadence = "weekdays_4h"
	}
	intervalHours := cfg.IntervalHours
	if intervalHours <= 0 {
		intervalHours = 4
	}
	activeStart := cfg.ActiveHoursStart
	activeEnd := cfg.ActiveHoursEnd
	if activeStart < 0 || activeStart > 23 {
		activeStart = 9
	}
	if activeEnd < 0 || activeEnd > 23 {
		activeEnd = 18
	}
	maxDur := cfg.MaxDurationSec
	if maxDur <= 0 {
		maxDur = 120
	}
	maxActive := cfg.MaxActiveSuggestions
	if maxActive <= 0 {
		maxActive = 10
	}
	featured := cfg.FeaturedSuggestionsLimit
	if featured <= 0 {
		featured = 3
	}
	_, err = queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  false, // Always disabled on import.
		CadencePreset:            cadence,
		IntervalHours:            intervalHours,
		WeekdaysOnly:             cfg.WeekdaysOnly,
		ActiveHoursStart:         activeStart,
		ActiveHoursEnd:           activeEnd,
		Timezone:                 nonEmptyOrDefault(cfg.Timezone, "UTC"),
		MaxDurationSec:           maxDur,
		MaxActiveSuggestions:     maxActive,
		FeaturedSuggestionsLimit: featured,
		ConsecutiveFailures:      0,
		AutoDisabledReason:       "",
		ScopeReposJson:           reposJSON,
		ScopeChannelsJson:        channelsJSON,
		LastStatus:               "idle",
		LastError:                "",
		UpdatedByActorID:         pgtype.Text{String: callerActorID, Valid: callerActorID != ""},
		LastFingerprint:          "",
	})
	return err
}

func (s *Service) loadAgentWebhookSpecs(ctx context.Context, tenantID, agentActorID string) ([]ExportedWebhookSpec, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT name, adapter, filters_json, rate_limit_per_hour, enabled
		FROM webhook_endpoints
		WHERE tenant_id = $1 AND target_agent_id = $2
		ORDER BY name ASC
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ExportedWebhookSpec, 0)
	for rows.Next() {
		var (
			spec       ExportedWebhookSpec
			filtersRaw []byte
		)
		if err := rows.Scan(&spec.Name, &spec.Adapter, &filtersRaw, &spec.RateLimitPerHour, &spec.Enabled); err != nil {
			return nil, err
		}
		if len(filtersRaw) > 0 {
			var f map[string]any
			if json.Unmarshal(filtersRaw, &f) == nil && len(f) > 0 {
				spec.Filters = f
			}
		}
		out = append(out, spec)
	}
	return out, rows.Err()
}

func (s *Service) loadAgentExternalChannelBindings(ctx context.Context, tenantID, agentActorID string) ([]ExportedExternalChannelBinding, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT provider, workspace_id, workspace_name, external_bot_handle, mirror_owner_replies, enabled
		FROM external_channel_bindings
		WHERE tenant_id = $1 AND agent_actor_id = $2
		ORDER BY provider ASC, workspace_id ASC
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ExportedExternalChannelBinding, 0)
	for rows.Next() {
		var item ExportedExternalChannelBinding
		if err := rows.Scan(&item.Provider, &item.WorkspaceID, &item.WorkspaceName, &item.ExternalBotHandle, &item.MirrorOwnerReplies, &item.Enabled); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Service) loadAgentExternalAskers(ctx context.Context, tenantID, agentActorID string) ([]ExportedExternalAsker, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT provider, workspace_id, external_user_id, display_name
		FROM agent_external_askers
		WHERE tenant_id = $1 AND agent_actor_id = $2 AND status = 'active'
		ORDER BY provider ASC, workspace_id ASC, external_user_id ASC
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ExportedExternalAsker, 0)
	for rows.Next() {
		var item ExportedExternalAsker
		if err := rows.Scan(&item.Provider, &item.WorkspaceID, &item.ExternalUserID, &item.DisplayName); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Service) loadAgentConnectorKeys(ctx context.Context, tenantID, agentActorID string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT COALESCE(NULLIF(conn.toolkit_slug, ''), conn.provider)
		FROM external_connection_agent_grants g
		JOIN external_connections conn ON conn.id = g.connection_id
		WHERE g.tenant_id = $1
		  AND g.agent_actor_id = $2
		  AND g.status = 'active'
		  AND conn.status = 'active'
		ORDER BY 1 ASC
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := make([]string, 0)
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, err
		}
		if strings.TrimSpace(key) != "" {
			keys = append(keys, strings.TrimSpace(key))
		}
	}
	return keys, rows.Err()
}

func (s *Service) insertDisabledRoutines(
	ctx context.Context,
	queries *store.Queries,
	tenantID, roomID, sponsorActorID, agentActorID string,
	schedules []ScheduleEntry,
) (int, []string) {
	existingKeys := make(map[string]bool)
	if existingRows, err := queries.ListRoomReminders(ctx, store.ListRoomRemindersParams{
		RoomID:    roomID,
		TenantID:  tenantID,
		ListLimit: 100,
	}); err == nil {
		for _, r := range existingRows {
			existingKeys[strings.ToLower(strings.TrimSpace(r.Name))+"\x00"+strings.TrimSpace(r.Instruction)] = true
		}
	}

	imported := 0
	warnings := make([]string, 0)
	for _, entry := range schedules {
		if entry.RoomScope == "group" {
			// Group-room Routines are intentionally NOT injected into Direct Room;
			// they are surfaced in Post-import Checklist for user placement.
			continue
		}
		dedupeKey := strings.ToLower(strings.TrimSpace(entry.Name)) + "\x00" + strings.TrimSpace(entry.Instruction)
		if existingKeys[dedupeKey] {
			continue
		}
		params, ok := buildDisabledReminderParams(tenantID, roomID, sponsorActorID, agentActorID, entry)
		if !ok {
			warnings = append(warnings, fmt.Sprintf("Routine %q has unsupported cadence/trigger and was skipped.", entry.Name))
			continue
		}
		if _, err := queries.CreateRoomReminder(ctx, params); err != nil {
			warnings = append(warnings, fmt.Sprintf("Routine %q could not be created: %v", entry.Name, err))
			continue
		}
		existingKeys[dedupeKey] = true
		imported++
	}
	return imported, warnings
}

func buildDisabledReminderParams(
	tenantID, roomID, sponsorActorID, agentActorID string,
	entry ScheduleEntry,
) (store.CreateRoomReminderParams, bool) {
	tz := strings.TrimSpace(entry.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	params := store.CreateRoomReminderParams{
		ID:               idgen.New("rem"),
		TenantID:         tenantID,
		RoomID:           roomID,
		CreatedByActorID: sponsorActorID,
		Name:             entry.Name,
		Instruction:      entry.Instruction,
		MentionActorID:   pgtype.Text{String: agentActorID, Valid: true},
		Timezone:         tz,
		Enabled:          false, // Always disabled on import so imported Agents never double-fire.
		NextRunAt:        pgtype.Timestamptz{Valid: false},
	}
	if strings.TrimSpace(entry.ModelOverride) != "" && len(entry.ModelOverride) <= 128 {
		params.ModelOverride = pgtype.Text{String: strings.TrimSpace(entry.ModelOverride), Valid: true}
	}

	// Event-triggered Routine (cadence_kind NULL, trigger JSON array 1..8).
	if entry.CadenceKind == "" && len(entry.Trigger) > 0 {
		if len(entry.Trigger) > 8 {
			return store.CreateRoomReminderParams{}, false
		}
		triggerJSON, err := json.Marshal(entry.Trigger)
		if err != nil {
			return store.CreateRoomReminderParams{}, false
		}
		params.TriggerSpec = triggerJSON
		return params, true
	}

	switch entry.CadenceKind {
	case "daily":
		if entry.Hour == nil || entry.Minute == nil || *entry.Hour < 0 || *entry.Hour > 23 || *entry.Minute < 0 || *entry.Minute > 59 {
			return store.CreateRoomReminderParams{}, false
		}
		params.CadenceKind = pgtype.Text{String: "daily", Valid: true}
		params.Hour = pgtype.Int4{Int32: *entry.Hour, Valid: true}
		params.Minute = pgtype.Int4{Int32: *entry.Minute, Valid: true}
		return params, true
	case "weekly":
		if entry.Hour == nil || entry.Minute == nil || *entry.Hour < 0 || *entry.Hour > 23 || *entry.Minute < 0 || *entry.Minute > 59 || len(entry.Weekdays) == 0 || len(entry.Weekdays) > 7 {
			return store.CreateRoomReminderParams{}, false
		}
		days := normalizeWeekdays(entry.Weekdays)
		if len(days) == 0 {
			return store.CreateRoomReminderParams{}, false
		}
		params.CadenceKind = pgtype.Text{String: "weekly", Valid: true}
		params.Hour = pgtype.Int4{Int32: *entry.Hour, Valid: true}
		params.Minute = pgtype.Int4{Int32: *entry.Minute, Valid: true}
		params.Weekdays = days
		return params, true
	case "every_n_minutes":
		if entry.IntervalMinutes == nil || *entry.IntervalMinutes < 1 || *entry.IntervalMinutes > 10080 {
			return store.CreateRoomReminderParams{}, false
		}
		params.CadenceKind = pgtype.Text{String: "every_n_minutes", Valid: true}
		params.IntervalMinutes = pgtype.Int4{Int32: *entry.IntervalMinutes, Valid: true}
		return params, true
	case "cron":
		cronExpr := strings.TrimSpace(entry.CronExpression)
		if len(cronExpr) < 9 || len(cronExpr) > 120 {
			return store.CreateRoomReminderParams{}, false
		}
		params.CadenceKind = pgtype.Text{String: "cron", Valid: true}
		params.CronExpression = pgtype.Text{String: cronExpr, Valid: true}
		return params, true
	case "once":
		runAt := time.Now().UTC().Add(24 * time.Hour)
		if entry.RunAt != nil && !entry.RunAt.IsZero() {
			runAt = entry.RunAt.UTC()
		}
		params.CadenceKind = pgtype.Text{String: "once", Valid: true}
		params.RunAt = pgtype.Timestamptz{Time: runAt, Valid: true}
		return params, true
	case "once_wait":
		src := strings.TrimSpace(entry.WaitEventSource)
		key := strings.TrimSpace(entry.WaitEventKey)
		if (src != "github" && src != "linear" && src != "webhook") || key == "" || len(key) > 512 {
			return store.CreateRoomReminderParams{}, false
		}
		runAt := time.Now().UTC().Add(24 * time.Hour)
		if entry.RunAt != nil && !entry.RunAt.IsZero() {
			runAt = entry.RunAt.UTC()
		}
		params.CadenceKind = pgtype.Text{String: "once_wait", Valid: true}
		params.RunAt = pgtype.Timestamptz{Time: runAt, Valid: true}
		params.WaitEventSource = pgtype.Text{String: src, Valid: true}
		params.WaitEventKey = pgtype.Text{String: key, Valid: true}
		if len(entry.WaitEventKinds) > 0 && len(entry.WaitEventKinds) <= 32 {
			params.WaitEventKinds = slices.Clone(entry.WaitEventKinds)
		}
		return params, true
	default:
		return store.CreateRoomReminderParams{}, false
	}
}

type fallbackPlacement struct {
	computerID       string
	workspaceGrantID string
	runtimeType      string
	model            string
	reasoningEffort  string
}

func (s *Service) lookupSponsorFallbackPlacement(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, fallbackActorID string,
) (fallbackPlacement, bool, error) {
	if strings.TrimSpace(fallbackActorID) != "" {
		reg, err := queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
			ActorID:  fallbackActorID,
			TenantID: tenantID,
		})
		if err == nil && reg.Status == "active" && reg.CreatedByActorID == sponsorActorID &&
			reg.ComputerID.Valid && reg.WorkspaceGrantID.Valid && reg.LocalRuntimeType.Valid && reg.RuntimeModel != "" {
			return fallbackPlacement{
				computerID:       reg.ComputerID.String,
				workspaceGrantID: reg.WorkspaceGrantID.String,
				runtimeType:      reg.LocalRuntimeType.String,
				model:            reg.RuntimeModel,
				reasoningEffort:  reg.RuntimeReasoningEffort.String,
			}, true, nil
		}
	}
	var fp fallbackPlacement
	var eff pgtype.Text
	err := s.pool.QueryRow(ctx, `
		SELECT computer_id, workspace_grant_id, local_runtime_type, runtime_model, runtime_reasoning_effort
		FROM agent_registrations
		WHERE tenant_id = $1
		  AND created_by_actor_id = $2
		  AND status = 'active'
		  AND computer_id IS NOT NULL
		  AND workspace_grant_id IS NOT NULL
		  AND local_runtime_type IS NOT NULL
		  AND runtime_model <> ''
		ORDER BY CASE WHEN agent_type = 'anotherme' THEN 0 ELSE 1 END, updated_at DESC
		LIMIT 1
	`, tenantID, sponsorActorID).Scan(&fp.computerID, &fp.workspaceGrantID, &fp.runtimeType, &fp.model, &eff)
	if errors.Is(err, pgx.ErrNoRows) {
		return fallbackPlacement{}, false, nil
	}
	if err != nil {
		return fallbackPlacement{}, false, err
	}
	fp.reasoningEffort = eff.String
	return fp, true, nil
}

func normalizeWeekdays(days []string) []string {
	valid := map[string]bool{
		"monday": true, "tuesday": true, "wednesday": true, "thursday": true,
		"friday": true, "saturday": true, "sunday": true,
	}
	out := make([]string, 0, len(days))
	seen := make(map[string]bool, len(days))
	for _, day := range days {
		lower := strings.ToLower(strings.TrimSpace(day))
		if !valid[lower] {
			return nil
		}
		if !seen[lower] {
			seen[lower] = true
			out = append(out, lower)
		}
	}
	return out
}

func composeImportedMemory(primary string, extras []MemoryFile) string {
	parts := make([]string, 0, 1+len(extras))
	if trimmed := strings.TrimSpace(primary); trimmed != "" {
		parts = append(parts, trimmed)
	}
	for _, mf := range extras {
		if trimmed := strings.TrimSpace(mf.Content); trimmed != "" {
			parts = append(parts, fmt.Sprintf("## %s\n\n%s", mf.Path, trimmed))
		}
	}
	combined := strings.Join(parts, "\n\n")
	if len(combined) > MaxMemoryBytes {
		return truncateUTF8Bytes(combined, MaxMemoryBytes)
	}
	return combined
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}

func packSkillEntryZIP(entry SkillEntry) ([]byte, error) {
	paths := make([]string, 0, len(entry.Files))
	for p := range entry.Files {
		paths = append(paths, p)
	}
	slices.Sort(paths)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, p := range paths {
		hdr := &zip.FileHeader{
			Name:     entry.Name + "/" + p,
			Method:   zip.Deflate,
			Modified: fixedZipModTime,
		}
		hdr.SetMode(0o644)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		if _, err := w.Write(entry.Files[p]); err != nil {
			_ = zw.Close()
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
