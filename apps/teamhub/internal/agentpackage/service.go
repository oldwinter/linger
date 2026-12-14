package agentpackage

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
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
	DryRun                   bool
	Passphrase               string
	NameOverride             string
	ComputerID               string
	WorkspaceGrantID         string
	RuntimeType              string
	Model                    string
	ReasoningEffort          string
	VisibilityScope          string
	ConflictPolicy           string
	WorkspaceMergePolicy     string
	ImportMemory             bool
	ImportSkills             bool
	ImportSchedules          bool
	ImportLookAround         bool
	ImportMCPServers         bool
	ImportPersonalProfile    bool
	ImportMyRules            bool
	ImportAccountSettings    bool
	AgentOverrides           []ImportAgentOverride
	FallbackAgentActorID     string
	PruneAbsentGeneralAgents bool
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

type mcpServerStore interface {
	SetAgentInheritShared(ctx context.Context, accountID, tenantID, agentActorID string, inherit bool) (httpapi.AgentMcpSettingsResponse, error)
	ListAgentServers(ctx context.Context, accountID, tenantID, agentActorID string) (httpapi.AgentMcpServerListResponse, error)
	CreateAgentServer(ctx context.Context, accountID, tenantID, agentActorID string, req httpapi.AgentMcpServerCreateRequest) (httpapi.AgentMcpServer, error)
	ListTenantSharedServers(ctx context.Context, accountID, tenantID string) (httpapi.TenantSharedMcpServerListResponse, error)
	CreateTenantSharedServer(ctx context.Context, accountID, tenantID string, req httpapi.AgentMcpServerCreateRequest) (httpapi.AgentMcpServer, error)
}

var _ mcpServerStore = (*mcpserver.Service)(nil)

// Service coordinates Agent package and full-machine bundle export/import
// against TeamHub's existing storage tables and domain services with zero SQL migrations.
type Service struct {
	pool              *pgxpool.Pool
	artifacts         artifactstore.ObjectStore
	agents            *agentregistry.Service
	agentRuntimeState *agentruntimestate.Service
	collaboration     *collaboration.Service
	mcpServers        mcpServerStore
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
	var mcpStore mcpServerStore
	if mcpServers != nil {
		mcpStore = mcpServers
	}
	return &Service{
		pool:              pool,
		artifacts:         artifacts,
		agents:            agents,
		agentRuntimeState: agentRuntimeState,
		collaboration:     collab,
		mcpServers:        mcpStore,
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
	initialExistingAgents := append([]existingSponsorAgent(nil), existingAgents...)
	retainedActorIDs := make(map[string]bool, len(packages))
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
		hasExplicitRuntimeOverride := hasAnyExplicitRuntimeOverride(compOverride, grantOverride, rtOverride, modelOverride, effortOverride)
		hasExplicitPlacementOverride := strings.TrimSpace(compOverride) != "" || strings.TrimSpace(grantOverride) != ""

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
			retainedActorIDs[existingMatch.actorID] = true
			outcome.Agents = append(outcome.Agents, agentOut)
			if idx == 0 {
				outcome.Parsed = agentOut.Parsed
				outcome.ImportedAgent = agentOut.ImportedAgent
			}
			continue
		}

		if shouldRejectUnresolvedImportRuntime(rtErr, conflictDetected, effPolicy, hasExplicitRuntimeOverride) {
			return ImportOutcome{}, rtErr
		}

		visibilityOverride := nonEmptyOrDefault(ov.VisibilityScope, opts.VisibilityScope)
		impSummary, mgmtID, updatedPkg, impErr := s.importSingleAgentConfirmed(
			ctx, queries, accountID, tenantID, caller.ID,
			pkg, targetName, effPolicy, conflictDetected, existingMatch,
			runtimeCfg, runtimeRes, hasExplicitRuntimeOverride, hasExplicitPlacementOverride,
			visibilityOverride, opts, usedNames,
		)
		if impErr != nil {
			return ImportOutcome{}, impErr
		}
		agentOut.Parsed = updatedPkg
		agentOut.ImportedAgent = impSummary
		retainedActorIDs[impSummary.ActorID] = true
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

	// Confirmed full-snapshot sync / Time Machine rollback pruning: remove or
	// archive Sponsor-owned General Agents that are absent from the synced
	// bundle so cross-device deletions converge instead of resurrecting.
	// Protected Another Me agents are never pruned.
	if !opts.DryRun && opts.PruneAbsentGeneralAgents && bundle != nil && s.agents != nil {
		for _, ea := range initialExistingAgents {
			if ea.agentType == "anotherme" || retainedActorIDs[ea.actorID] {
				continue
			}
			if _, delErr := s.agents.ExecuteTenantAgentDeletion(ctx, accountID, tenantID, ea.actorID); delErr != nil {
				if errors.Is(delErr, pgx.ErrNoRows) {
					continue
				}
				if errors.Is(delErr, collaboration.ErrPendingCardDecision) || errors.Is(delErr, agentregistry.ErrAgentDeletionUnavailable) {
					rev := ea.configurationRevision
					if rev < 1 {
						rev = 1
					}
					activePolicy := httpapi.AgentArchiveActiveRunPolicyCancelAndArchive
					pendingPolicy := httpapi.AgentArchivePendingDecisionPolicyKeepOpen
					archiveKey := fmt.Sprintf("companion-sync-prune:%s:%d", ea.actorID, rev)
					if _, archErr := s.agents.ArchiveTenantAgent(ctx, accountID, tenantID, ea.actorID, archiveKey, httpapi.AgentArchiveRequest{
						ExpectedConfigurationRevision: rev,
						ActiveRunPolicy:               &activePolicy,
						PendingDecisionPolicy:         &pendingPolicy,
					}); archErr != nil && !errors.Is(archErr, pgx.ErrNoRows) {
						return ImportOutcome{}, archErr
					}
					if ea.agentManagementID != "" {
						notifiedManagementIDs = append(notifiedManagementIDs, ea.agentManagementID)
					}
					continue
				}
				return ImportOutcome{}, delErr
			}
			if ea.agentManagementID != "" {
				notifiedManagementIDs = append(notifiedManagementIDs, ea.agentManagementID)
			}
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
	actorID               string
	agentManagementID     string
	displayName           string
	description           string
	agentType             string
	avatarKey             string
	computerID            string
	workspaceGrantID      string
	configurationRevision int64
}

func (s *Service) listSponsorOwnedAgentIDs(ctx context.Context, tenantID, sponsorActorID string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT r.actor_id
		FROM agent_registrations r
		JOIN actors a ON a.id = r.actor_id AND a.tenant_id = r.tenant_id
		WHERE r.tenant_id = $1
		  AND r.status = 'active'
		  AND ((r.agent_type <> 'anotherme' AND r.created_by_actor_id = $2) OR (r.agent_type = 'anotherme' AND r.represented_human_actor_id = $2))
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
		SELECT r.actor_id, COALESCE(r.agent_management_id, ''), a.display_name, r.description, r.agent_type, COALESCE(r.avatar_key, ''), COALESCE(r.computer_id, ''), COALESCE(r.workspace_grant_id, ''), r.configuration_revision
		FROM agent_registrations r
		JOIN actors a ON a.id = r.actor_id AND a.tenant_id = r.tenant_id
		WHERE r.tenant_id = $1
		  AND r.status = 'active'
		  AND ((r.agent_type <> 'anotherme' AND r.created_by_actor_id = $2) OR (r.agent_type = 'anotherme' AND r.represented_human_actor_id = $2))
		ORDER BY CASE WHEN r.agent_type = 'anotherme' THEN 0 ELSE 1 END, r.created_at ASC
	`, tenantID, sponsorActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]existingSponsorAgent, 0)
	for rows.Next() {
		var item existingSponsorAgent
		if err := rows.Scan(&item.actorID, &item.agentManagementID, &item.displayName, &item.description, &item.agentType, &item.avatarKey, &item.computerID, &item.workspaceGrantID, &item.configurationRevision); err != nil {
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
	var isOwner bool
	if agentType == "anotherme" {
		isOwner = representedHuman.Valid && representedHuman.String == callerActorID
	} else {
		isOwner = createdBy == callerActorID
	}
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
	hasExplicitRuntimeOverride, hasExplicitPlacementOverride bool,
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
			if ak, ok := validPackageAvatarKey(parsed); ok {
				finalAvatarKey = ak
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

		if rtUpdate, applyRuntime := buildOverwriteRuntimeUpdate(runtimeCfg, runtimeRes, parsed, hasExplicitRuntimeOverride); applyRuntime {
			placementChanged := rtUpdate.computerID != existingMatch.computerID || rtUpdate.workspaceGrantID != existingMatch.workspaceGrantID
			if placementChanged || hasExplicitPlacementOverride {
				if err := s.validateOwnedWritablePlacement(ctx, queries, tenantID, callerActorID, rtUpdate.computerID, rtUpdate.workspaceGrantID); err != nil {
					return nil, "", parsed, err
				}
			}
			if placementChanged && existingMatch.computerID != "" {
				prevComp, prevErr := queries.GetAgentRuntimeLocalComputer(ctx, existingMatch.computerID)
				if prevErr == nil && prevComp.Status != "online" {
					if _, termErr := agentruntimestate.TerminateLocalWorkForUnreachableComputer(ctx, queries, tenantID, actorID); termErr != nil {
						return nil, "", parsed, termErr
					}
				} else if prevErr != nil && !errors.Is(prevErr, pgx.ErrNoRows) {
					return nil, "", parsed, prevErr
				}
			}
			updatedRows, err := queries.OverwriteImportedAgentRegistrationWithRuntime(ctx, store.OverwriteImportedAgentRegistrationWithRuntimeParams{
				Description:             finalDescription,
				Instructions:            parsed.SoulMarkdown,
				VisibilityScope:         string(visibility),
				InheritSharedMcps:       parsed.Manifest.Agent.InheritSharedMCPs,
				ComputerID:              rtUpdate.computerID,
				LocalRuntimeType:        rtUpdate.localRuntimeType,
				WorkspaceGrantID:        rtUpdate.workspaceGrantID,
				RuntimeModel:            rtUpdate.runtimeModel,
				RuntimeReasoningEffort:  rtUpdate.reasoningEffort,
				FollowsAnotherMeRuntime: rtUpdate.followsAnotherMeRuntime,
				ActorID:                 actorID,
				TenantID:                tenantID,
			})
			if err != nil {
				return nil, "", parsed, err
			}
			if updatedRows != 1 {
				return nil, "", parsed, ErrNotFound
			}
		} else {
			updatedRows, err := queries.OverwriteImportedAgentRegistrationProfile(ctx, store.OverwriteImportedAgentRegistrationProfileParams{
				Description:       finalDescription,
				Instructions:      parsed.SoulMarkdown,
				VisibilityScope:   string(visibility),
				InheritSharedMcps: parsed.Manifest.Agent.InheritSharedMCPs,
				ActorID:           actorID,
				TenantID:          tenantID,
			})
			if err != nil {
				return nil, "", parsed, err
			}
			if updatedRows != 1 {
				return nil, "", parsed, ErrNotFound
			}
		}
		if ak, ok := validPackageAvatarKey(parsed); ok {
			finalAvatarKey = ak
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
			avatarParams := store.UpsertAgentAvatarImageParams{
				ActorID:     actorID,
				TenantID:    tenantID,
				AvatarImage: normalized,
			}
			if err := queries.UpsertAgentAvatarImage(ctx, avatarParams); err != nil {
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
