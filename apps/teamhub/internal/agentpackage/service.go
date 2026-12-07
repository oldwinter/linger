package agentpackage

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ExportOptions controls which optional sections are collected during export.
type ExportOptions struct {
	IncludeMemory     bool
	IncludeSkills     bool
	IncludeSchedules  bool
	IncludeMCPServers bool
	Tagline           string
	DemoPrompts       []string
}

// DefaultExportOptions returns export defaults (all portable sections included,
// with schedules forced disabled and all secrets/stdio/webhooks stripped).
func DefaultExportOptions() ExportOptions {
	return ExportOptions{
		IncludeMemory:     true,
		IncludeSkills:     true,
		IncludeSchedules:  true,
		IncludeMCPServers: true,
	}
}

// ImportOptions controls dry-run preview and confirmed General Agent import.
type ImportOptions struct {
	DryRun               bool
	NameOverride         string
	ComputerID           string
	WorkspaceGrantID     string
	RuntimeType          string
	Model                string
	ReasoningEffort      string
	VisibilityScope      string
	ImportMemory         bool
	ImportMCPServers     bool
	FallbackAgentActorID string
}

// ImportedAgentSummary reports the created General Agent and imported asset counts.
type ImportedAgentSummary struct {
	ActorID            string
	Name               string
	Description        string
	AvatarKey          string
	DirectRoomID       string
	MemoryImported     bool
	SkillsImported     int
	SchedulesImported  int
	MCPServersImported int
}

// ImportOutcome returns the validation result, plan, and optional created Agent.
type ImportOutcome struct {
	DryRun        bool
	Parsed        ParsedPackage
	ImportedAgent *ImportedAgentSummary
}

// Service coordinates Agent package export and import against TeamHub's existing
// storage tables and domain services without adding SQL migrations.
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

// ExportForSponsor exports one Sponsor-owned active Agent as a secret-scanned
// .linger-agent.zip archive. If any secret is found, ExportResult.Blocked is
// true and Archive is nil.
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

	registration, err := queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
		ActorID:  agentActorID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) || registration.Status != "active" {
		return ExportResult{}, ErrNotFound
	}
	if err != nil {
		return ExportResult{}, err
	}
	if registration.CreatedByActorID != caller.ID {
		return ExportResult{}, ErrForbidden
	}

	actor, err := queries.GetActor(ctx, store.GetActorParams{
		ID:       agentActorID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ExportResult{}, ErrNotFound
	}
	if err != nil {
		return ExportResult{}, err
	}

	source := ExportSource{
		ExportedAt:        time.Now().UTC().Truncate(time.Second),
		Name:              actor.DisplayName,
		Description:       registration.Description,
		Tagline:           opts.Tagline,
		DemoPrompts:       opts.DemoPrompts,
		AvatarKey:         registration.AvatarKey.String,
		SoulMarkdown:      registration.Instructions,
		IncludeMemory:     opts.IncludeMemory,
		IncludeSkills:     opts.IncludeSkills,
		IncludeSchedules:  opts.IncludeSchedules,
		IncludeMCPServers: opts.IncludeMCPServers,
	}
	if registration.LocalRuntimeType.Valid || registration.RuntimeModel != "" {
		source.SuggestedRuntime = &ManifestSuggestedRuntime{
			RuntimeType:     registration.LocalRuntimeType.String,
			Model:           registration.RuntimeModel,
			ReasoningEffort: registration.RuntimeReasoningEffort.String,
		}
	}

	// Curated memory from agent_runtime_state (optional).
	if opts.IncludeMemory && s.agentRuntimeState != nil {
		memState, memErr := s.agentRuntimeState.GetTenantAgentMemory(ctx, accountID, tenantID, agentActorID)
		if memErr == nil {
			source.MemoryMarkdown = memState.Memory
		} else if !errors.Is(memErr, agentruntimestate.ErrNotFound) {
			return ExportResult{}, memErr
		}
	}

	// Explicitly bound Skills from agent_skill_bindings + sealed artifacts.
	if opts.IncludeSkills {
		skills, skillErr := s.loadBoundSkills(ctx, queries, tenantID, agentActorID)
		if skillErr != nil {
			return ExportResult{}, skillErr
		}
		source.Skills = skills
	}

	// Schedules from room_reminders (all forced enabled=false by BuildArchive).
	if opts.IncludeSchedules {
		schedules, schedErr := s.loadAgentSchedules(ctx, tenantID, agentActorID)
		if schedErr != nil {
			return ExportResult{}, schedErr
		}
		source.Schedules = schedules
	}

	// Redacted Per-Agent MCP servers (never reads plaintext secrets).
	if opts.IncludeMCPServers && s.mcpServers != nil {
		mcpList, mcpErr := s.mcpServers.ListAgentServers(ctx, accountID, tenantID, agentActorID)
		if mcpErr == nil {
			rawMCPs := make([]RawMCPServer, 0, len(mcpList.Servers))
			for _, srv := range mcpList.Servers {
				rawURL := ""
				if srv.Url != nil {
					rawURL = *srv.Url
				}
				hasSecretHeaders := srv.AuthConfigured
				hasSecretEnv := false
				for _, prev := range srv.SecretPreviews {
					if prev.Kind == "env" {
						hasSecretEnv = true
					}
					if prev.Kind == "header" {
						hasSecretHeaders = true
					}
				}
				rawMCPs = append(rawMCPs, RawMCPServer{
					Name:             srv.Name,
					Transport:        string(srv.Transport),
					URL:              rawURL,
					HasSecretHeaders: hasSecretHeaders,
					HasSecretEnv:     hasSecretEnv,
				})
			}
			source.MCPServers = rawMCPs
		} else if !errors.Is(mcpErr, mcpserver.ErrNotFound) {
			return ExportResult{}, mcpErr
		}
	}

	// Collect stripped webhook names and OAuth connector slugs without reading secrets.
	webhooks, err := s.loadAgentWebhookNames(ctx, tenantID, agentActorID)
	if err != nil {
		return ExportResult{}, err
	}
	source.StrippedWebhooks = webhooks

	connectors, err := s.loadAgentConnectorKeys(ctx, tenantID, agentActorID)
	if err != nil {
		return ExportResult{}, err
	}
	source.StrippedOAuthConnectors = connectors
	source.RequiredConnectors = connectors

	return BuildArchive(source)
}

// ImportForSponsor validates a .linger-agent.zip archive and either returns a
// structured dry-run preview plan or creates a new General Agent with schedules
// disabled by default.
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

	parsed, err := ParseAndValidateArchive(archiveBytes, DefaultLimits())
	if err != nil {
		return ImportOutcome{}, err
	}
	if parsed.Blocked {
		return ImportOutcome{DryRun: opts.DryRun, Parsed: parsed}, nil
	}
	if opts.DryRun {
		return ImportOutcome{DryRun: true, Parsed: parsed}, nil
	}

	runtimeCfg, err := s.resolveImportRuntime(ctx, queries, tenantID, caller.ID, opts)
	if err != nil {
		return ImportOutcome{}, err
	}

	agentName := strings.TrimSpace(opts.NameOverride)
	if agentName == "" {
		agentName = parsed.Manifest.Agent.Name
	} else if !utf8.ValidString(agentName) || utf8.RuneCountInString(agentName) > MaxAgentNameRunes {
		return ImportOutcome{}, fmt.Errorf("%w: agent name override must be 1 to %d valid UTF-8 characters", ErrInvalidArchive, MaxAgentNameRunes)
	}
	description := parsed.Manifest.Agent.Description
	agentType := httpapi.CreatableAgentTypeGeneral
	visibility := httpapi.AgentVisibilityScopeSponsor
	if strings.TrimSpace(opts.VisibilityScope) != "" {
		parsedScope := httpapi.AgentVisibilityScope(strings.TrimSpace(opts.VisibilityScope))
		if !parsedScope.Valid() {
			return ImportOutcome{}, fmt.Errorf("%w: invalid visibility_scope", ErrInvalidArchive)
		}
		visibility = parsedScope
	}

	createReq := httpapi.TenantAgentCreateRequest{
		Name:            agentName,
		Description:     &description,
		Instructions:    parsed.SoulMarkdown,
		AgentType:       &agentType,
		VisibilityScope: &visibility,
		Runtime:         runtimeCfg,
	}
	if parsed.Manifest.Agent.AvatarKey != "" && agentregistry.ValidAgentAvatarKey(parsed.Manifest.Agent.AvatarKey) {
		avatarKey := parsed.Manifest.Agent.AvatarKey
		createReq.AvatarKey = &avatarKey
	}

	regResult, err := s.agents.ExecuteTenantAgentRegistration(ctx, accountID, tenantID, createReq, "")
	if err != nil {
		return ImportOutcome{}, err
	}
	var created httpapi.TenantAgent
	if err := json.Unmarshal(regResult.Body, &created); err != nil {
		return ImportOutcome{}, fmt.Errorf("decode created agent: %w", err)
	}

	summary := &ImportedAgentSummary{
		ActorID:     created.Actor.Id,
		Name:        created.Actor.DisplayName,
		Description: created.Description,
	}
	if created.AvatarKey != nil {
		summary.AvatarKey = *created.AvatarKey
	}

	// 1. Seed curated memory if requested and present.
	if opts.ImportMemory && s.agentRuntimeState != nil {
		combinedMemory := composeImportedMemory(parsed.MemoryMarkdown, parsed.MemoryFiles)
		if combinedMemory != "" {
			if err := s.seedImportedMemory(ctx, accountID, tenantID, created.Actor.Id, combinedMemory); err != nil {
				parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Memory import skipped: %v", err))
			} else {
				summary.MemoryImported = true
			}
		}
	}

	// 2. Upload and bind packaged Skills (best-effort; conflicts reported in warnings).
	for _, sk := range parsed.Skills {
		skillZip, zipErr := packSkillEntryZIP(sk)
		if zipErr != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Skill %q skipped: %v", sk.Name, zipErr))
			continue
		}
		skillPkg, parseErr := skill.ParseUploadedPackage(skillZip, sk.Name+".zip", skill.PackageLimits{
			MaxFiles:            config.SkillPackageMaxFiles,
			MaxFileBytes:        config.SkillPackageMaxFileBytes,
			MaxTotalBytes:       config.SkillPackageMaxTotalBytes,
			MaxCompressionRatio: 200,
		})
		if parseErr != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Skill %q skipped: %v", sk.Name, parseErr))
			continue
		}
		uploadKey := idgen.New("pkgskill")
		if _, upErr := s.agents.UploadSkillPackage(ctx, agentregistry.SponsorSkillUploadCaller(accountID), tenantID, created.Actor.Id, uploadKey, skillPkg); upErr != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Skill %q could not be bound automatically: %v", sk.Name, upErr))
			continue
		}
		summary.SkillsImported++
	}

	// 3. Register non-secret HTTP/SSE MCP server descriptors if enabled.
	if opts.ImportMCPServers && s.mcpServers != nil {
		for _, srv := range parsed.MCPServers {
			urlCopy := srv.URL
			enabled := !srv.AuthRequired
			_, mcpErr := s.mcpServers.CreateAgentServer(ctx, accountID, tenantID, created.Actor.Id, httpapi.AgentMcpServerCreateRequest{
				Name:      srv.Name,
				Transport: httpapi.AgentMcpTransport(srv.Transport),
				Url:       &urlCopy,
				Enabled:   &enabled,
			})
			if mcpErr != nil {
				parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("MCP server %q skipped: %v", srv.Name, mcpErr))
				continue
			}
			summary.MCPServersImported++
		}
	}

	// 4. Open Direct Room and import schedules strictly DISABLED (enabled=false, next_run_at=NULL).
	if len(parsed.Schedules) > 0 && s.collaboration != nil {
		directRoom, roomErr := s.collaboration.OpenDirectRoom(ctx, accountID, tenantID, created.Actor.Id)
		if roomErr != nil {
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, fmt.Sprintf("Direct Room could not be opened for disabled schedules: %v", roomErr))
		} else {
			summary.DirectRoomID = directRoom.Room.Id
			importedCount, schedWarnings := s.insertDisabledSchedules(ctx, queries, tenantID, directRoom.Room.Id, caller.ID, created.Actor.Id, parsed.Schedules)
			summary.SchedulesImported = importedCount
			parsed.Plan.Warnings = append(parsed.Plan.Warnings, schedWarnings...)
		}
	}

	return ImportOutcome{
		DryRun:        false,
		Parsed:        parsed,
		ImportedAgent: summary,
	}, nil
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

func (s *Service) resolveImportRuntime(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID string,
	opts ImportOptions,
) (httpapi.AgentRuntimeConfig, error) {
	computerID := strings.TrimSpace(opts.ComputerID)
	workspaceGrantID := strings.TrimSpace(opts.WorkspaceGrantID)
	runtimeType := strings.TrimSpace(opts.RuntimeType)
	model := strings.TrimSpace(opts.Model)
	reasoningEffort := strings.TrimSpace(opts.ReasoningEffort)

	// Fill omitted placement values from fallback calling Agent or Sponsor's active Agent.
	if computerID == "" || workspaceGrantID == "" || runtimeType == "" || model == "" {
		fallback, found, err := s.lookupSponsorFallbackPlacement(ctx, queries, tenantID, sponsorActorID, opts.FallbackAgentActorID)
		if err != nil {
			return httpapi.AgentRuntimeConfig{}, err
		}
		if found {
			if computerID == "" {
				computerID = fallback.computerID
			}
			if workspaceGrantID == "" {
				workspaceGrantID = fallback.workspaceGrantID
			}
			if runtimeType == "" {
				runtimeType = fallback.runtimeType
			}
			if model == "" {
				model = fallback.model
			}
			if reasoningEffort == "" {
				reasoningEffort = fallback.reasoningEffort
			}
		}
	}

	if computerID == "" || workspaceGrantID == "" || runtimeType == "" || model == "" {
		return httpapi.AgentRuntimeConfig{}, ErrRuntimeRequired
	}
	rt := httpapi.LocalRuntimeType(runtimeType)
	cfg := httpapi.AgentRuntimeConfig{
		Model: model,
		Placement: &httpapi.AgentRuntimePlacement{
			Type:             httpapi.Local,
			ComputerId:       &computerID,
			WorkspaceGrantId: &workspaceGrantID,
			RuntimeType:      &rt,
		},
	}
	if reasoningEffort != "" {
		eff := reasoningEffort
		cfg.ReasoningEffort = &eff
	}
	if !agentregistry.ValidAgentRuntimeConfig(cfg) {
		return httpapi.AgentRuntimeConfig{}, ErrRuntimeRequired
	}
	return cfg, nil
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
		if !binding.Enabled {
			continue
		}
		var manifestID, skillName string
		err := s.pool.QueryRow(ctx, `
			SELECT m.manifest_id, sk.name
			FROM skill_manifests m
			JOIN skills sk ON sk.skill_id = m.skill_id
			WHERE m.skill_id = $1
			  AND m.manifest_version = $2
			  AND m.package_state = 'sealed'
			  AND m.state = 'active'
			LIMIT 1
		`, binding.SkillID, binding.ManifestVersion).Scan(&manifestID, &skillName)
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
		if _, ok := files["SKILL.md"]; ok {
			out = append(out, SkillEntry{Name: skillName, Files: files})
		}
	}
	return out, nil
}

func (s *Service) loadAgentSchedules(ctx context.Context, tenantID, agentActorID string) ([]RawScheduleInput, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, name, COALESCE(cadence_kind, ''), timezone, COALESCE(cron_expression, ''),
		       hour, minute, weekdays, interval_minutes, instruction,
		       COALESCE(model_override, ''), enabled,
		       (precheck_command IS NOT NULL AND precheck_command <> '') AS has_precheck
		FROM room_reminders
		WHERE tenant_id = $1
		  AND (mention_actor_id = $2 OR template_agent_actor_id = $2)
		  AND cadence_kind IN ('daily', 'weekly', 'every_n_minutes', 'cron')
		ORDER BY created_at ASC, id ASC
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]RawScheduleInput, 0)
	for rows.Next() {
		var item RawScheduleInput
		var hour, minute, intervalMinutes pgtype.Int4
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
			&item.Instruction,
			&item.ModelOverride,
			&item.Enabled,
			&item.HasPrecheck,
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
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Service) loadAgentWebhookNames(ctx context.Context, tenantID, agentActorID string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT name FROM webhook_endpoints
		WHERE tenant_id = $1 AND target_agent_id = $2
		ORDER BY name ASC
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := make([]string, 0)
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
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

func (s *Service) seedImportedMemory(ctx context.Context, accountID, tenantID, agentActorID, memory string) error {
	state, err := s.agentRuntimeState.GetTenantAgentMemory(ctx, accountID, tenantID, agentActorID)
	expectedRev := 0
	if err == nil {
		expectedRev = state.Revision
	} else if !errors.Is(err, agentruntimestate.ErrNotFound) {
		return err
	}
	note := "Imported from .linger-agent.zip package"
	_, err = s.agentRuntimeState.UpdateTenantAgentMemory(ctx, accountID, tenantID, agentActorID, httpapi.AgentMemoryUpdateRequest{
		ExpectedRevision: expectedRev,
		Memory:           memory,
		Note:             &note,
	})
	return err
}

func (s *Service) insertDisabledSchedules(
	ctx context.Context,
	queries *store.Queries,
	tenantID, roomID, sponsorActorID, agentActorID string,
	schedules []ScheduleEntry,
) (int, []string) {
	imported := 0
	warnings := make([]string, 0)
	for _, entry := range schedules {
		params, ok := buildDisabledReminderParams(tenantID, roomID, sponsorActorID, agentActorID, entry)
		if !ok {
			warnings = append(warnings, fmt.Sprintf("Schedule %q has unsupported cadence %q and was skipped.", entry.Name, entry.CadenceKind))
			continue
		}
		if _, err := queries.CreateRoomReminder(ctx, params); err != nil {
			warnings = append(warnings, fmt.Sprintf("Schedule %q could not be created: %v", entry.Name, err))
			continue
		}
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
	default:
		return store.CreateRoomReminderParams{}, false
	}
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
