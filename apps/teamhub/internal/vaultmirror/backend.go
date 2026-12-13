package vaultmirror

import (
	"context"
	"errors"
	"fmt"
	"io"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var safeSkillDirPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

// OwnerIdentity identifies the Human owner of a Vault Mirror and Recovery Store.
type OwnerIdentity struct {
	TenantID     string
	OwnerActorID string
	AccountID    string
}

// SkillMirrorPackage is one sealed bound Skill with its filtered UTF-8 text files.
type SkillMirrorPackage struct {
	SkillID         string
	Name            string
	ManifestVersion string
	Enabled         bool
	Files           map[string][]byte
}

// AgentWorkspaceData aggregates all authoritative non-secret state for one Agent.
type AgentWorkspaceData struct {
	Agent             AgentMirrorInput
	HasMemory         bool
	Memory            httpapi.AgentMemoryState
	HasLookAround     bool
	LookAround        LookAroundMirrorDoc
	Routines          []RoutineMirrorItem
	InheritSharedMCPs bool
	MCPServers        []httpapi.AgentMcpServer
	SharedMCPServers  []httpapi.AgentMcpServer
	ConnectedApps     []string
	Webhooks          []string
	Skills            []SkillMirrorPackage
}

// WorkspaceSnapshotData holds the full owner-scoped authoritative workspace state.
type WorkspaceSnapshotData struct {
	Owner             OwnerIdentity
	HasProfile        bool
	ProfileRevisionID string
	ProfileMarkdown   string
	ProfileUpdatedAt  time.Time
	RulesVersion      int
	Rules             []proactive.Rule
	DeletedRules      []proactive.DeletedRule
	Agents            []AgentWorkspaceData
}

// authorityBackend abstracts TeamHub's authoritative domain services so both
// PostgreSQL-backed production code and race-tested unit tests share one engine.
type authorityBackend interface {
	ResolveOwner(ctx context.Context, accountID, tenantID string) (OwnerIdentity, error)
	ResolveOwnerByActorID(ctx context.Context, tenantID, ownerActorID string) (OwnerIdentity, error)
	ResolveOwnerByAgentManagementID(ctx context.Context, agentManagementID string) (OwnerIdentity, string, error)
	ResolveRoutineTarget(ctx context.Context, accountID, routineID string) (OwnerIdentity, string, error)
	CollectWorkspace(ctx context.Context, owner OwnerIdentity) (WorkspaceSnapshotData, error)
	UpdateAgentSoul(ctx context.Context, owner OwnerIdentity, agent AgentMirrorInput, parsed ParsedAgentSoul) error
	UpdateAgentMemory(ctx context.Context, owner OwnerIdentity, agent AgentMirrorInput, expectedRevision int, memory string, summary *string, note string) error
	UpdateUserProfile(ctx context.Context, owner OwnerIdentity, baseRevisionID, markdown string) error
	UpdateRules(ctx context.Context, owner OwnerIdentity, rules []proactive.Rule, deleted []proactive.DeletedRule, note string) error
	UpdateLookAround(ctx context.Context, owner OwnerIdentity, agentActorID string, doc LookAroundMirrorDoc) error
	RestoreRoutines(ctx context.Context, owner OwnerIdentity, agentActorID string, desired []RoutineMirrorItem) []RestoreSkippedItem
	RestoreMCPs(ctx context.Context, owner OwnerIdentity, agentActorID string, doc MCPsMirrorDoc) []RestoreSkippedItem
	NotifyAgentsChanged(ctx context.Context, agentManagementIDs []string)
}

type pgAuthorityBackend struct {
	pool              *pgxpool.Pool
	artifacts         artifact.ObjectStore
	agentRegistry     *agentregistry.Service
	agentRuntimeState *agentruntimestate.Service
	personalProfile   *personalprofile.Service
	proactive         *proactive.Service
	mcpServers        *mcpserver.Service
	lookAround        *lookaround.Service
	reminders         *reminder.Service
	logger            *slog.Logger
}

func (b *pgAuthorityBackend) ResolveOwner(ctx context.Context, accountID, tenantID string) (OwnerIdentity, error) {
	if b == nil || b.pool == nil {
		return OwnerIdentity{}, ErrUnavailable
	}
	if strings.TrimSpace(accountID) == "" || strings.TrimSpace(tenantID) == "" {
		return OwnerIdentity{}, ErrNotFound
	}
	actor, err := store.New(b.pool).GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: pgtype.Text{String: accountID, Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return OwnerIdentity{}, ErrNotFound
	}
	if err != nil {
		return OwnerIdentity{}, err
	}
	return OwnerIdentity{
		TenantID:     tenantID,
		OwnerActorID: actor.ID,
		AccountID:    accountID,
	}, nil
}

func (b *pgAuthorityBackend) ResolveOwnerByActorID(ctx context.Context, tenantID, ownerActorID string) (OwnerIdentity, error) {
	if b == nil || b.pool == nil {
		return OwnerIdentity{}, ErrUnavailable
	}
	var accountID pgtype.Text
	err := b.pool.QueryRow(ctx, `
		SELECT account_id
		FROM actors
		WHERE tenant_id = $1 AND id = $2 AND kind = 'human'
		LIMIT 1
	`, tenantID, ownerActorID).Scan(&accountID)
	if errors.Is(err, pgx.ErrNoRows) {
		return OwnerIdentity{}, ErrNotFound
	}
	if err != nil {
		return OwnerIdentity{}, err
	}
	return OwnerIdentity{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		AccountID:    accountID.String,
	}, nil
}

func (b *pgAuthorityBackend) ResolveOwnerByAgentManagementID(ctx context.Context, agentManagementID string) (OwnerIdentity, string, error) {
	if b == nil || b.pool == nil || strings.TrimSpace(agentManagementID) == "" {
		return OwnerIdentity{}, "", ErrNotFound
	}
	var tenantID, ownerActorID, agentActorID string
	var accountID pgtype.Text
	err := b.pool.QueryRow(ctx, `
		SELECT ar.tenant_id,
		       CASE WHEN ar.agent_type = 'anotherme' AND ar.represented_human_actor_id IS NOT NULL
		            THEN ar.represented_human_actor_id
		            ELSE ar.created_by_actor_id END AS owner_actor_id,
		       ar.actor_id,
		       human.account_id
		FROM agent_registrations ar
		JOIN actors human
		  ON human.id = CASE WHEN ar.agent_type = 'anotherme' AND ar.represented_human_actor_id IS NOT NULL
		                     THEN ar.represented_human_actor_id
		                     ELSE ar.created_by_actor_id END
		 AND human.tenant_id = ar.tenant_id
		WHERE ar.agent_management_id = $1
		LIMIT 1
	`, agentManagementID).Scan(&tenantID, &ownerActorID, &agentActorID, &accountID)
	if errors.Is(err, pgx.ErrNoRows) {
		return OwnerIdentity{}, "", ErrNotFound
	}
	if err != nil {
		return OwnerIdentity{}, "", err
	}
	return OwnerIdentity{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		AccountID:    accountID.String,
	}, agentActorID, nil
}

func (b *pgAuthorityBackend) ResolveRoutineTarget(ctx context.Context, accountID, routineID string) (OwnerIdentity, string, error) {
	if b == nil || b.pool == nil || strings.TrimSpace(accountID) == "" || strings.TrimSpace(routineID) == "" {
		return OwnerIdentity{}, "", ErrNotFound
	}
	var tenantID, ownerActorID string
	var targetAgent pgtype.Text
	err := b.pool.QueryRow(ctx, `
		SELECT rr.tenant_id,
		       arm.actor_id,
		       COALESCE(rr.mention_actor_id, rr.template_agent_actor_id, '')
		FROM room_reminders rr
		JOIN rooms rm ON rm.id = rr.room_id AND rm.tenant_id = rr.tenant_id AND rm.deleted_at IS NULL
		JOIN active_room_members arm ON arm.room_id = rr.room_id AND arm.tenant_id = rr.tenant_id
		JOIN actors human ON human.id = arm.actor_id AND human.tenant_id = rr.tenant_id
		WHERE rr.id = $1
		  AND human.account_id = $2
		  AND human.kind = 'human'
		  AND human.deleted_at IS NULL
		LIMIT 1
	`, routineID, accountID).Scan(&tenantID, &ownerActorID, &targetAgent)
	if errors.Is(err, pgx.ErrNoRows) {
		return OwnerIdentity{}, "", ErrNotFound
	}
	if err != nil {
		return OwnerIdentity{}, "", err
	}
	return OwnerIdentity{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		AccountID:    accountID,
	}, strings.TrimSpace(targetAgent.String), nil
}

func (b *pgAuthorityBackend) CollectWorkspace(ctx context.Context, owner OwnerIdentity) (WorkspaceSnapshotData, error) {
	if b == nil || b.pool == nil {
		return WorkspaceSnapshotData{}, ErrUnavailable
	}
	out := WorkspaceSnapshotData{Owner: owner}

	// 1. Personal L1 Profile.
	if b.personalProfile != nil {
		prof, err := b.personalProfile.ProfileForActor(ctx, owner.TenantID, owner.OwnerActorID)
		if err != nil && !errors.Is(err, personalprofile.ErrNotFound) {
			return WorkspaceSnapshotData{}, err
		}
		if prof.Current != nil {
			out.HasProfile = true
			out.ProfileRevisionID = prof.Current.ID
			out.ProfileMarkdown = prof.Current.Markdown
			out.ProfileUpdatedAt = prof.Current.CreatedAt.UTC()
		}
	}

	// 2. Proactive Rules ("My Rules").
	if b.proactive != nil {
		version, rules, deleted, err := b.proactive.RuleSnapshot(ctx, proactive.Owner{
			TenantID: owner.TenantID,
			ActorID:  owner.OwnerActorID,
		})
		if err != nil {
			return WorkspaceSnapshotData{}, err
		}
		out.RulesVersion = version
		out.Rules = rules
		out.DeletedRules = deleted
	}

	// 3. Sponsor-owned Agents (active + archived, Another Me first).
	agents, err := b.loadOwnerAgents(ctx, owner.TenantID, owner.OwnerActorID)
	if err != nil {
		return WorkspaceSnapshotData{}, err
	}
	queries := store.New(b.pool)
	out.Agents = make([]AgentWorkspaceData, 0, len(agents))
	for _, agent := range agents {
		item := AgentWorkspaceData{
			Agent:             agent,
			InheritSharedMCPs: agent.InheritSharedMCPs,
		}
		if b.agentRuntimeState != nil && owner.AccountID != "" {
			memState, memErr := b.agentRuntimeState.GetTenantAgentMemory(ctx, owner.AccountID, owner.TenantID, agent.ActorID)
			if memErr == nil {
				item.HasMemory = true
				item.Memory = memState
			} else if !errors.Is(memErr, agentruntimestate.ErrNotFound) && b.logger != nil {
				b.logger.Warn("vaultmirror.load_agent_memory_failed", "agent_actor_id", agent.ActorID, "error", memErr)
			}
		}
		if b.lookAround != nil && owner.AccountID != "" {
			laCfg, laErr := b.lookAround.GetConfig(ctx, owner.AccountID, owner.TenantID, agent.ActorID)
			if laErr == nil {
				item.HasLookAround = true
				item.LookAround = LookAroundMirrorDoc{
					Enabled:                  laCfg.Enabled,
					CadencePreset:            string(laCfg.CadencePreset),
					IntervalHours:            laCfg.IntervalHours,
					WeekdaysOnly:             laCfg.WeekdaysOnly,
					ActiveHoursStart:         laCfg.ActiveHoursStart,
					ActiveHoursEnd:           laCfg.ActiveHoursEnd,
					Timezone:                 laCfg.Timezone,
					MaxDurationSec:           laCfg.MaxDurationSec,
					MaxActiveSuggestions:     laCfg.MaxActiveSuggestions,
					FeaturedSuggestionsLimit: laCfg.FeaturedSuggestionsLimit,
					ScopeRepos:               laCfg.ScopeRepos,
					ScopeChannels:            laCfg.ScopeChannels,
				}
			} else if !errors.Is(laErr, lookaround.ErrNotFound) && b.logger != nil {
				b.logger.Warn("vaultmirror.load_look_around_failed", "agent_actor_id", agent.ActorID, "error", laErr)
			}
		}
		if routines, rErr := b.loadAgentRoutines(ctx, owner.TenantID, owner.OwnerActorID, agent.ActorID); rErr == nil {
			item.Routines = routines
		} else if b.logger != nil {
			b.logger.Warn("vaultmirror.load_routines_failed", "agent_actor_id", agent.ActorID, "error", rErr)
		}
		if b.mcpServers != nil && owner.AccountID != "" {
			mcpList, mcpErr := b.mcpServers.ListAgentServers(ctx, owner.AccountID, owner.TenantID, agent.ActorID)
			if mcpErr == nil {
				item.InheritSharedMCPs = mcpList.InheritSharedMcps
				item.MCPServers = mcpList.Servers
				item.SharedMCPServers = mcpList.SharedServers
			} else if !errors.Is(mcpErr, mcpserver.ErrNotFound) && b.logger != nil {
				b.logger.Warn("vaultmirror.load_mcps_failed", "agent_actor_id", agent.ActorID, "error", mcpErr)
			}
		}
		if conns, cErr := b.loadAgentConnectorKeys(ctx, owner.TenantID, agent.ActorID); cErr == nil {
			item.ConnectedApps = conns
		}
		if hooks, hErr := b.loadAgentWebhookNames(ctx, owner.TenantID, agent.ActorID); hErr == nil {
			item.Webhooks = hooks
		}
		if skills, sErr := b.loadBoundSkills(ctx, queries, owner.TenantID, agent.ActorID); sErr == nil {
			item.Skills = skills
		} else if b.logger != nil {
			b.logger.Warn("vaultmirror.load_skills_failed", "agent_actor_id", agent.ActorID, "error", sErr)
		}
		out.Agents = append(out.Agents, item)
	}
	return out, nil
}

func (b *pgAuthorityBackend) loadOwnerAgents(ctx context.Context, tenantID, ownerActorID string) ([]AgentMirrorInput, error) {
	rows, err := b.pool.Query(ctx, `
		SELECT ar.actor_id,
		       COALESCE(ar.agent_management_id, ''),
		       a.display_name,
		       ar.description,
		       ar.instructions,
		       ar.agent_type,
		       ar.status,
		       COALESCE(ar.helper_purpose, ''),
		       ar.helper_rule,
		       COALESCE(ar.avatar_key, ''),
		       ar.configuration_revision,
		       ar.inherit_shared_mcps,
		       ar.updated_at
		FROM agent_registrations ar
		JOIN actors a ON a.id = ar.actor_id AND a.tenant_id = ar.tenant_id
		WHERE ar.tenant_id = $1
		  AND (ar.created_by_actor_id = $2 OR (ar.agent_type = 'anotherme' AND ar.represented_human_actor_id = $2))
		  AND ar.status IN ('active', 'archived')
		ORDER BY CASE WHEN ar.agent_type = 'anotherme' THEN 0 ELSE 1 END,
		         a.created_at ASC,
		         ar.actor_id ASC
	`, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]AgentMirrorInput, 0)
	for rows.Next() {
		var item AgentMirrorInput
		var updatedAt pgtype.Timestamptz
		if scanErr := rows.Scan(
			&item.ActorID,
			&item.AgentManagementID,
			&item.DisplayName,
			&item.Description,
			&item.Instructions,
			&item.AgentType,
			&item.Status,
			&item.HelperPurpose,
			&item.HelperRule,
			&item.AvatarKey,
			&item.ConfigurationRevision,
			&item.InheritSharedMCPs,
			&updatedAt,
		); scanErr != nil {
			return nil, scanErr
		}
		if updatedAt.Valid {
			item.UpdatedAt = updatedAt.Time.UTC()
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (b *pgAuthorityBackend) loadAgentRoutines(ctx context.Context, tenantID, ownerActorID, agentActorID string) ([]RoutineMirrorItem, error) {
	rows, err := b.pool.Query(ctx, `
		SELECT rr.id, rr.room_id, rr.name, COALESCE(rr.cadence_kind, ''), rr.timezone, COALESCE(rr.cron_expression, ''),
		       rr.hour, rr.minute, rr.weekdays, rr.interval_minutes, rr.instruction,
		       COALESCE(rr.model_override, ''), rr.enabled,
		       (rr.precheck_command IS NOT NULL AND rr.precheck_command <> '') AS has_precheck
		FROM room_reminders rr
		JOIN rooms rm ON rm.id = rr.room_id AND rm.tenant_id = rr.tenant_id AND rm.deleted_at IS NULL
		JOIN active_room_members arm ON arm.room_id = rr.room_id AND arm.tenant_id = rr.tenant_id AND arm.actor_id = $3
		WHERE rr.tenant_id = $1
		  AND (rr.mention_actor_id = $2 OR rr.template_agent_actor_id = $2)
		  AND rr.cadence_kind IN ('daily', 'weekly', 'every_n_minutes', 'cron')
		ORDER BY rr.created_at ASC, rr.id ASC
	`, tenantID, agentActorID, ownerActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]RoutineMirrorItem, 0)
	for rows.Next() {
		var item RoutineMirrorItem
		var hour, minute, intervalMinutes pgtype.Int4
		if scanErr := rows.Scan(
			&item.ID,
			&item.RoomID,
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

func (b *pgAuthorityBackend) loadAgentWebhookNames(ctx context.Context, tenantID, agentActorID string) ([]string, error) {
	rows, err := b.pool.Query(ctx, `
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

func (b *pgAuthorityBackend) loadAgentConnectorKeys(ctx context.Context, tenantID, agentActorID string) ([]string, error) {
	rows, err := b.pool.Query(ctx, `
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
		if trimmed := strings.TrimSpace(key); trimmed != "" {
			keys = append(keys, trimmed)
		}
	}
	return keys, rows.Err()
}

func (b *pgAuthorityBackend) loadBoundSkills(ctx context.Context, queries *store.Queries, tenantID, agentActorID string) ([]SkillMirrorPackage, error) {
	if b.artifacts == nil {
		return nil, nil
	}
	skillBindingQuery := store.ListAgentSkillBindingsParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
	}
	bindings, err := queries.ListAgentSkillBindings(ctx, skillBindingQuery)
	if err != nil {
		return nil, err
	}
	out := make([]SkillMirrorPackage, 0, len(bindings))
	for _, binding := range bindings {
		if !binding.Enabled {
			continue
		}
		var manifestID, skillName string
		err := b.pool.QueryRow(ctx, `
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
			if row.SizeBytes < 0 || row.SizeBytes > MaxSkillMirrorFileBytes {
				continue
			}
			cleanRel, pathErr := ValidateRelativePath(row.Path)
			if pathErr != nil || IsSensitiveFilename(cleanRel) {
				continue
			}
			obj, openErr := b.artifacts.Open(ctx, row.ObjectKey)
			if openErr != nil {
				continue
			}
			data, readErr := io.ReadAll(io.LimitReader(obj, row.SizeBytes+1))
			_ = obj.Close()
			if readErr != nil || int64(len(data)) != row.SizeBytes {
				continue
			}
			if !utf8.Valid(data) {
				continue
			}
			files[cleanRel] = data
		}
		if len(files) > 0 {
			out = append(out, SkillMirrorPackage{
				SkillID:         binding.SkillID,
				Name:            skillName,
				ManifestVersion: binding.ManifestVersion,
				Enabled:         binding.Enabled,
				Files:           files,
			})
		}
	}
	return out, nil
}

func (b *pgAuthorityBackend) UpdateAgentSoul(ctx context.Context, owner OwnerIdentity, agent AgentMirrorInput, parsed ParsedAgentSoul) error {
	if b.agentRegistry == nil {
		return ErrUnavailable
	}
	req := httpapi.TenantAgentUpdateRequest{
		ExpectedConfigurationRevision: agent.ConfigurationRevision,
		Instructions:                  &parsed.Instructions,
	}
	if parsed.HasName && parsed.Name != agent.DisplayName {
		name := parsed.Name
		req.Name = &name
	}
	if parsed.HasDescription && parsed.Description != agent.Description {
		desc := parsed.Description
		req.Description = &desc
	}
	if parsed.HasHelperPurpose && parsed.HelperPurpose != agent.HelperPurpose {
		hp := httpapi.HelperPurpose(parsed.HelperPurpose)
		req.HelperPurpose = &hp
	}
	if parsed.HasHelperRule && parsed.HelperRule != agent.HelperRule {
		hr := parsed.HelperRule
		req.HelperRule = &hr
	}
	_, err := b.agentRegistry.ExecuteTenantAgentProfileUpdate(ctx, owner.AccountID, owner.TenantID, agent.ActorID, req)
	if err != nil {
		switch {
		case errors.Is(err, agentregistry.ErrAgentConfigurationConflict):
			return ErrConflict
		case errors.Is(err, agentregistry.ErrAgentUpdateUnavailable):
			return ErrReadOnly
		case errors.Is(err, collaboration.ErrAgentSponsorRequired):
			return ErrForbidden
		default:
			return err
		}
	}
	return nil
}

func (b *pgAuthorityBackend) UpdateAgentMemory(
	ctx context.Context,
	owner OwnerIdentity,
	agent AgentMirrorInput,
	expectedRevision int,
	memory string,
	summary *string,
	note string,
) error {
	if b.agentRuntimeState == nil {
		return ErrUnavailable
	}
	noteVal := note
	_, err := b.agentRuntimeState.UpdateTenantAgentMemory(ctx, owner.AccountID, owner.TenantID, agent.ActorID, httpapi.AgentMemoryUpdateRequest{
		ExpectedRevision: expectedRevision,
		Memory:           memory,
		Summary:          summary,
		Note:             &noteVal,
	})
	if err != nil {
		switch {
		case errors.Is(err, agentruntimestate.ErrConflict):
			return ErrConflict
		case errors.Is(err, agentruntimestate.ErrMemoryForbidden):
			return ErrForbidden
		case errors.Is(err, agentruntimestate.ErrInvalid):
			return ErrInvalid
		default:
			return err
		}
	}
	return nil
}

func (b *pgAuthorityBackend) UpdateUserProfile(ctx context.Context, owner OwnerIdentity, baseRevisionID, markdown string) error {
	if b.personalProfile == nil {
		return ErrUnavailable
	}
	_, err := b.personalProfile.ReplaceRevision(ctx, owner.AccountID, owner.TenantID, baseRevisionID, markdown)
	if err != nil {
		switch {
		case errors.Is(err, personalprofile.ErrConflict):
			return ErrConflict
		case errors.Is(err, personalprofile.ErrInvalid):
			return ErrInvalid
		case errors.Is(err, personalprofile.ErrNotFound):
			return ErrNotFound
		default:
			return err
		}
	}
	return nil
}

func (b *pgAuthorityBackend) UpdateRules(ctx context.Context, owner OwnerIdentity, rules []proactive.Rule, deleted []proactive.DeletedRule, note string) error {
	if b.proactive == nil {
		return ErrUnavailable
	}
	_, err := b.proactive.ApplyRuleSnapshot(ctx, proactive.Owner{
		TenantID: owner.TenantID,
		ActorID:  owner.OwnerActorID,
	}, rules, deleted, note)
	if err != nil {
		if errors.Is(err, proactive.ErrInvalidRule) || errors.Is(err, proactive.ErrRuleLimitReached) {
			return fmt.Errorf("%w: %w", ErrInvalid, err)
		}
		return err
	}
	return nil
}

func (b *pgAuthorityBackend) UpdateLookAround(ctx context.Context, owner OwnerIdentity, agentActorID string, doc LookAroundMirrorDoc) error {
	if b.lookAround == nil {
		return ErrUnavailable
	}
	preset := httpapi.LookAroundCadencePreset(doc.CadencePreset)
	repos := doc.ScopeRepos
	if repos == nil {
		repos = []string{}
	}
	channels := doc.ScopeChannels
	if channels == nil {
		channels = []string{}
	}
	_, err := b.lookAround.UpdateConfig(ctx, owner.AccountID, owner.TenantID, agentActorID, httpapi.AgentLookAroundConfigUpdateRequest{
		Enabled:                  &doc.Enabled,
		CadencePreset:            &preset,
		IntervalHours:            &doc.IntervalHours,
		WeekdaysOnly:             &doc.WeekdaysOnly,
		ActiveHoursStart:         &doc.ActiveHoursStart,
		ActiveHoursEnd:           &doc.ActiveHoursEnd,
		Timezone:                 &doc.Timezone,
		MaxDurationSec:           &doc.MaxDurationSec,
		MaxActiveSuggestions:     &doc.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: &doc.FeaturedSuggestionsLimit,
		ScopeRepos:               &repos,
		ScopeChannels:            &channels,
	})
	return err
}

func (b *pgAuthorityBackend) RestoreRoutines(ctx context.Context, owner OwnerIdentity, agentActorID string, desired []RoutineMirrorItem) []RestoreSkippedItem {
	if b.reminders == nil {
		return []RestoreSkippedItem{{RelativePath: "routines.yaml", Reason: "reminder_service_unavailable"}}
	}
	caller := reminder.HumanCaller(owner.AccountID)
	var skipped []RestoreSkippedItem
	for _, item := range desired {
		if item.ID == "" {
			continue
		}
		name := item.Name
		instruction := item.Instruction
		enabled := item.Enabled
		cadence := reminder.Cadence{
			Kind:           item.CadenceKind,
			Timezone:       item.Timezone,
			CronExpression: item.CronExpression,
			Weekdays:       item.Weekdays,
		}
		if item.Hour != nil {
			h := int(*item.Hour)
			cadence.Hour = &h
		}
		if item.Minute != nil {
			m := int(*item.Minute)
			cadence.Minute = &m
		}
		if item.IntervalMinutes != nil {
			iv := int(*item.IntervalMinutes)
			cadence.IntervalMinutes = &iv
		}
		input := reminder.UpdateInput{
			ExpectedRevision: 0,
			Name:             &name,
			Instruction:      &instruction,
			Cadence:          &cadence,
			Enabled:          &enabled,
		}
		if item.ModelOverride != "" {
			mo := item.ModelOverride
			moPtr := &mo
			input.ModelOverride = &moPtr
		} else {
			var clearPtr *string
			input.ModelOverride = &clearPtr
		}
		if _, err := b.reminders.Update(ctx, caller, item.ID, "", nil, input); err != nil {
			skipped = append(skipped, RestoreSkippedItem{
				RelativePath: fmt.Sprintf("routines.yaml#%s", item.ID),
				Reason:       "routine_restore_skipped",
			})
		}
	}
	return skipped
}

func (b *pgAuthorityBackend) RestoreMCPs(ctx context.Context, owner OwnerIdentity, agentActorID string, doc MCPsMirrorDoc) []RestoreSkippedItem {
	if b.mcpServers == nil {
		return []RestoreSkippedItem{{RelativePath: "mcps.yaml", Reason: "mcp_service_unavailable"}}
	}
	var skipped []RestoreSkippedItem
	if _, err := b.mcpServers.SetAgentInheritShared(ctx, owner.AccountID, owner.TenantID, agentActorID, doc.InheritSharedMCPs); err != nil {
		skipped = append(skipped, RestoreSkippedItem{
			RelativePath: "mcps.yaml#inherit_shared_mcps",
			Reason:       "mcp_inherit_update_failed",
		})
	}
	for _, srv := range doc.Servers {
		if srv.ID == "" || srv.Scope != "agent" {
			continue
		}
		name := srv.Name
		enabled := srv.Enabled
		allowed := srv.AllowedTools
		if allowed == nil {
			allowed = []string{}
		}
		req := httpapi.AgentMcpServerUpdateRequest{
			Name:         &name,
			Enabled:      &enabled,
			AllowedTools: &allowed,
		}
		// Never overwrite encrypted secret headers/env on rollback; omit Headers/Env so existing secrets remain intact.
		if _, err := b.mcpServers.UpdateAgentServer(ctx, owner.AccountID, owner.TenantID, agentActorID, srv.ID, req); err != nil {
			skipped = append(skipped, RestoreSkippedItem{
				RelativePath: fmt.Sprintf("mcps.yaml#%s", srv.Name),
				Reason:       "mcp_server_missing_or_secret_protected",
			})
		}
	}
	return skipped
}

func (b *pgAuthorityBackend) NotifyAgentsChanged(ctx context.Context, agentManagementIDs []string) {
	if b.agentRegistry == nil || len(agentManagementIDs) == 0 {
		return
	}
	b.agentRegistry.NotifyAgentRegistrationsChanged(ctx, agentManagementIDs)
}
