package vaultmirror

import (
	"context"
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

const vaultMirrorBatchChunkSize = 500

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
	db                store.DBTX
	batchChunkSize    int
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

func (b *pgAuthorityBackend) queryDB() store.DBTX {
	if b == nil {
		return nil
	}
	if b.db != nil {
		return b.db
	}
	if b.pool != nil {
		return b.pool
	}
	return nil
}

func (b *pgAuthorityBackend) chunkSize() int {
	if b != nil && b.batchChunkSize > 0 {
		return b.batchChunkSize
	}
	return vaultMirrorBatchChunkSize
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
	db := b.queryDB()
	if db == nil {
		return WorkspaceSnapshotData{}, ErrUnavailable
	}
	if err := ctx.Err(); err != nil {
		return WorkspaceSnapshotData{}, err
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
	queries := store.New(db)
	agents, err := b.loadOwnerAgents(ctx, queries, owner.TenantID, owner.OwnerActorID)
	if err != nil {
		return WorkspaceSnapshotData{}, err
	}
	out.Agents = make([]AgentWorkspaceData, 0, len(agents))
	if len(agents) == 0 {
		return out, nil
	}

	allActorIDs := make([]string, 0, len(agents))
	memoryMgmtIDs := make([]string, 0, len(agents))
	activeEligibleActorIDs := make([]string, 0, len(agents))
	for _, agent := range agents {
		allActorIDs = append(allActorIDs, agent.ActorID)
		if agent.AgentManagementID != "" {
			memoryMgmtIDs = append(memoryMgmtIDs, agent.AgentManagementID)
		}
		if isActiveReadableAgentType(agent) {
			activeEligibleActorIDs = append(activeEligibleActorIDs, agent.ActorID)
		}
	}

	var memoriesByMgmtID map[string]httpapi.AgentMemoryState
	if b.agentRuntimeState != nil && owner.AccountID != "" && len(memoryMgmtIDs) > 0 {
		loaded, memErr := b.loadAgentMemoriesBatch(ctx, queries, owner.TenantID, memoryMgmtIDs)
		if memErr != nil {
			if b.logger != nil && !errors.Is(memErr, context.Canceled) {
				b.logger.Warn("vaultmirror.load_agent_memory_failed", "tenant_id", owner.TenantID, "error", memErr)
			}
			return WorkspaceSnapshotData{}, fmt.Errorf("load agent memories batch: %w", memErr)
		}
		memoriesByMgmtID = loaded
	}

	var lookAroundByActor map[string]LookAroundMirrorDoc
	if b.lookAround != nil && owner.AccountID != "" && len(activeEligibleActorIDs) > 0 {
		loaded, laErr := b.loadLookAroundConfigsBatch(ctx, queries, owner.TenantID, activeEligibleActorIDs)
		if laErr != nil {
			if b.logger != nil && !errors.Is(laErr, context.Canceled) {
				b.logger.Warn("vaultmirror.load_look_around_failed", "tenant_id", owner.TenantID, "error", laErr)
			}
			return WorkspaceSnapshotData{}, fmt.Errorf("load look around configs batch: %w", laErr)
		}
		lookAroundByActor = loaded
	}

	routinesByActor, rErr := b.loadAgentRoutinesBatch(ctx, queries, owner.TenantID, owner.OwnerActorID, allActorIDs)
	if rErr != nil {
		if b.logger != nil && !errors.Is(rErr, context.Canceled) {
			b.logger.Warn("vaultmirror.load_routines_failed", "tenant_id", owner.TenantID, "error", rErr)
		}
		return WorkspaceSnapshotData{}, fmt.Errorf("load agent routines batch: %w", rErr)
	}

	var ownedMCPsByActor map[string][]httpapi.AgentMcpServer
	var sharedMCPs []httpapi.AgentMcpServer
	mcpLoaded := false
	if b.mcpServers != nil && owner.AccountID != "" && validMCPIdentifier(owner.AccountID) && validMCPIdentifier(owner.TenantID) && len(activeEligibleActorIDs) > 0 {
		validActorIDs := make([]string, 0, len(activeEligibleActorIDs))
		for _, id := range activeEligibleActorIDs {
			if validMCPIdentifier(id) {
				validActorIDs = append(validActorIDs, id)
			}
		}
		if len(validActorIDs) > 0 {
			owned, shared, mcpErr := b.loadMCPServersBatch(ctx, queries, owner.TenantID, validActorIDs)
			if mcpErr != nil {
				if b.logger != nil && !errors.Is(mcpErr, context.Canceled) {
					b.logger.Warn("vaultmirror.load_mcps_failed", "tenant_id", owner.TenantID, "error", mcpErr)
				}
				return WorkspaceSnapshotData{}, fmt.Errorf("load agent MCP servers batch: %w", mcpErr)
			}
			ownedMCPsByActor = owned
			sharedMCPs = shared
			mcpLoaded = true
		}
	}

	connectorsByActor, cErr := b.loadAgentConnectorKeysBatch(ctx, queries, owner.TenantID, allActorIDs)
	if cErr != nil {
		return WorkspaceSnapshotData{}, fmt.Errorf("load agent connector keys batch: %w", cErr)
	}

	webhooksByActor, hErr := b.loadAgentWebhookNamesBatch(ctx, queries, owner.TenantID, allActorIDs)
	if hErr != nil {
		return WorkspaceSnapshotData{}, fmt.Errorf("load agent webhook names batch: %w", hErr)
	}

	var skillsByActor map[string][]SkillMirrorPackage
	if b.artifacts != nil {
		loaded, sErr := b.loadBoundSkillsBatch(ctx, queries, owner.TenantID, allActorIDs)
		if sErr != nil {
			if b.logger != nil && !errors.Is(sErr, context.Canceled) {
				b.logger.Warn("vaultmirror.load_skills_failed", "tenant_id", owner.TenantID, "error", sErr)
			}
			return WorkspaceSnapshotData{}, fmt.Errorf("load bound skills batch: %w", sErr)
		}
		skillsByActor = loaded
	}
	if err := ctx.Err(); err != nil {
		return WorkspaceSnapshotData{}, err
	}

	for _, agent := range agents {
		item := AgentWorkspaceData{
			Agent:             agent,
			InheritSharedMCPs: agent.InheritSharedMCPs,
		}
		if memoriesByMgmtID != nil && agent.AgentManagementID != "" {
			if memState, ok := memoriesByMgmtID[agent.AgentManagementID]; ok {
				memState.AgentActorId = agent.ActorID
				item.HasMemory = true
				item.Memory = memState
			}
		}
		if lookAroundByActor != nil && isActiveReadableAgentType(agent) {
			if doc, ok := lookAroundByActor[agent.ActorID]; ok {
				item.HasLookAround = true
				item.LookAround = doc
			} else {
				item.HasLookAround = true
				item.LookAround = defaultLookAroundMirrorDoc()
			}
		}
		if routinesByActor != nil {
			if routines, ok := routinesByActor[agent.ActorID]; ok {
				item.Routines = routines
			} else {
				item.Routines = []RoutineMirrorItem{}
			}
		}
		if mcpLoaded && isActiveReadableAgentType(agent) && validMCPIdentifier(agent.ActorID) {
			if owned, ok := ownedMCPsByActor[agent.ActorID]; ok {
				item.MCPServers = owned
			} else {
				item.MCPServers = []httpapi.AgentMcpServer{}
			}
			item.SharedMCPServers = slices.Clone(sharedMCPs)
		}
		if connectorsByActor != nil {
			if conns, ok := connectorsByActor[agent.ActorID]; ok {
				item.ConnectedApps = conns
			} else {
				item.ConnectedApps = []string{}
			}
		}
		if webhooksByActor != nil {
			if hooks, ok := webhooksByActor[agent.ActorID]; ok {
				item.Webhooks = hooks
			} else {
				item.Webhooks = []string{}
			}
		}
		if skillsByActor != nil {
			if skills, ok := skillsByActor[agent.ActorID]; ok {
				item.Skills = skills
			} else {
				item.Skills = []SkillMirrorPackage{}
			}
		}
		out.Agents = append(out.Agents, item)
	}
	return out, nil
}

func isActiveReadableAgentType(agent AgentMirrorInput) bool {
	return agent.Status == "active" && (agent.AgentType == "general" || agent.AgentType == "anotherme")
}

func validMCPIdentifier(id string) bool {
	if id == "" || len(id) > 256 {
		return false
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func (b *pgAuthorityBackend) loadOwnerAgents(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) ([]AgentMirrorInput, error) {
	rows, err := queries.ListVaultMirrorOwnerAgents(ctx, store.ListVaultMirrorOwnerAgentsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, err
	}

	out := make([]AgentMirrorInput, 0, len(rows))
	for _, row := range rows {
		item := AgentMirrorInput{
			ActorID:               row.ActorID,
			AgentManagementID:     row.AgentManagementID,
			DisplayName:           row.DisplayName,
			Description:           row.Description,
			Instructions:          row.Instructions,
			AgentType:             row.AgentType,
			Status:                row.Status,
			HelperPurpose:         row.HelperPurpose,
			HelperRule:            row.HelperRule,
			AvatarKey:             row.AvatarKey,
			ConfigurationRevision: row.ConfigurationRevision,
			InheritSharedMCPs:     row.InheritSharedMcps,
		}
		if row.UpdatedAt.Valid {
			item.UpdatedAt = row.UpdatedAt.Time.UTC()
		}
		out = append(out, item)
	}
	return out, nil
}

type vaultMirrorMemoryFields struct {
	Summary string `json:"summary"`
	Memory  string `json:"memory"`
}

func (b *pgAuthorityBackend) loadAgentMemoriesBatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	agentManagementIDs []string,
) (map[string]httpapi.AgentMemoryState, error) {
	if len(agentManagementIDs) == 0 {
		return map[string]httpapi.AgentMemoryState{}, nil
	}
	chunkSize := b.chunkSize()
	memRowsByID := make(map[string]store.AgentMemory, len(agentManagementIDs))
	journalsByID := make(map[string][]store.AgentMemoryJournalEntry, len(agentManagementIDs))
	updatedAtByID := make(map[string]time.Time, len(agentManagementIDs))

	for start := 0; start < len(agentManagementIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := agentManagementIDs[start:min(start+chunkSize, len(agentManagementIDs))]
		memRows, err := queries.ListVaultMirrorAgentMemories(ctx, store.ListVaultMirrorAgentMemoriesParams{
			TenantID:           tenantID,
			AgentManagementIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range memRows {
			memRowsByID[row.AgentID] = row
		}

		journalRows, err := queries.ListVaultMirrorAgentMemoryJournalEntries(ctx, store.ListVaultMirrorAgentMemoryJournalEntriesParams{
			TenantID:           tenantID,
			AgentManagementIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, entry := range journalRows {
			journalsByID[entry.AgentID] = append(journalsByID[entry.AgentID], entry)
		}

		revRows, err := queries.ListVaultMirrorAgentMemoryLatestRevisionTimes(ctx, store.ListVaultMirrorAgentMemoryLatestRevisionTimesParams{
			TenantID:           tenantID,
			AgentManagementIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, rev := range revRows {
			if rev.CreatedAt.Valid {
				updatedAtByID[rev.AgentID] = rev.CreatedAt.Time.UTC()
			}
		}
	}

	out := make(map[string]httpapi.AgentMemoryState, len(agentManagementIDs))
	for _, mgmtID := range agentManagementIDs {
		var revision int
		var fields vaultMirrorMemoryFields
		if row, ok := memRowsByID[mgmtID]; ok {
			revision = int(row.Revision)
			if len(row.Document) > 0 {
				_ = json.Unmarshal(row.Document, &fields)
			}
		}
		months, _ := agentruntimestate.RenderMonthlyJournals(journalsByID[mgmtID])
		state := httpapi.AgentMemoryState{
			Revision:      revision,
			Summary:       fields.Summary,
			Memory:        fields.Memory,
			JournalMonths: months,
		}
		if ts, ok := updatedAtByID[mgmtID]; ok {
			tsCopy := ts
			state.UpdatedAt = &tsCopy
		}
		out[mgmtID] = state
	}
	return out, nil
}

func defaultLookAroundMirrorDoc() LookAroundMirrorDoc {
	return LookAroundMirrorDoc{
		Enabled:                  false,
		CadencePreset:            lookaround.DefaultCadencePreset,
		IntervalHours:            lookaround.DefaultIntervalHours,
		WeekdaysOnly:             true,
		ActiveHoursStart:         lookaround.DefaultActiveHoursStart,
		ActiveHoursEnd:           lookaround.DefaultActiveHoursEnd,
		Timezone:                 lookaround.DefaultTimezone,
		MaxDurationSec:           lookaround.DefaultMaxDurationSec,
		MaxActiveSuggestions:     lookaround.DefaultMaxActiveSuggestions,
		FeaturedSuggestionsLimit: lookaround.DefaultFeaturedSuggestionsLimit,
		ScopeRepos:               []string{},
		ScopeChannels:            []string{},
	}
}

func (b *pgAuthorityBackend) loadLookAroundConfigsBatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	agentActorIDs []string,
) (map[string]LookAroundMirrorDoc, error) {
	if len(agentActorIDs) == 0 {
		return map[string]LookAroundMirrorDoc{}, nil
	}
	chunkSize := b.chunkSize()
	out := make(map[string]LookAroundMirrorDoc, len(agentActorIDs))
	for start := 0; start < len(agentActorIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := agentActorIDs[start:min(start+chunkSize, len(agentActorIDs))]
		rows, err := queries.ListVaultMirrorAgentLookAroundConfigs(ctx, store.ListVaultMirrorAgentLookAroundConfigsParams{
			TenantID:      tenantID,
			AgentActorIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			out[row.AgentActorID] = LookAroundMirrorDoc{
				Enabled:                  row.Enabled,
				CadencePreset:            row.CadencePreset,
				IntervalHours:            int(row.IntervalHours),
				WeekdaysOnly:             row.WeekdaysOnly,
				ActiveHoursStart:         int(row.ActiveHoursStart),
				ActiveHoursEnd:           int(row.ActiveHoursEnd),
				Timezone:                 row.Timezone,
				MaxDurationSec:           int(row.MaxDurationSec),
				MaxActiveSuggestions:     int(row.MaxActiveSuggestions),
				FeaturedSuggestionsLimit: int(row.FeaturedSuggestionsLimit),
				ScopeRepos:               decodeJSONStringSlice(row.ScopeReposJson),
				ScopeChannels:            decodeJSONStringSlice(row.ScopeChannelsJson),
			}
		}
	}
	return out, nil
}

func (b *pgAuthorityBackend) loadAgentRoutinesBatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	agentActorIDs []string,
) (map[string][]RoutineMirrorItem, error) {
	if len(agentActorIDs) == 0 {
		return map[string][]RoutineMirrorItem{}, nil
	}
	chunkSize := b.chunkSize()
	out := make(map[string][]RoutineMirrorItem, len(agentActorIDs))
	for start := 0; start < len(agentActorIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := agentActorIDs[start:min(start+chunkSize, len(agentActorIDs))]
		chunkSet := make(map[string]struct{}, len(chunk))
		for _, id := range chunk {
			chunkSet[id] = struct{}{}
		}
		rows, err := queries.ListVaultMirrorAgentRoutines(ctx, store.ListVaultMirrorAgentRoutinesParams{
			OwnerActorID:  ownerActorID,
			TenantID:      tenantID,
			AgentActorIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			item := RoutineMirrorItem{
				ID:             row.ID,
				RoomID:         row.RoomID,
				Name:           row.Name,
				CadenceKind:    row.CadenceKind,
				Timezone:       row.Timezone,
				CronExpression: row.CronExpression,
				Weekdays:       row.Weekdays,
				Instruction:    row.Instruction,
				ModelOverride:  row.ModelOverride,
				Enabled:        row.Enabled,
				HasPrecheck:    row.HasPrecheck,
			}
			if row.Hour.Valid {
				v := row.Hour.Int32
				item.Hour = &v
			}
			if row.Minute.Valid {
				v := row.Minute.Int32
				item.Minute = &v
			}
			if row.IntervalMinutes.Valid {
				v := row.IntervalMinutes.Int32
				item.IntervalMinutes = &v
			}
			if _, ok := chunkSet[row.MentionActorID]; ok {
				out[row.MentionActorID] = append(out[row.MentionActorID], item)
			}
			if row.TemplateAgentActorID != "" && row.TemplateAgentActorID != row.MentionActorID {
				if _, ok := chunkSet[row.TemplateAgentActorID]; ok {
					out[row.TemplateAgentActorID] = append(out[row.TemplateAgentActorID], item)
				}
			}
		}
	}
	return out, nil
}

func (b *pgAuthorityBackend) loadMCPServersBatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	agentActorIDs []string,
) (map[string][]httpapi.AgentMcpServer, []httpapi.AgentMcpServer, error) {
	if len(agentActorIDs) == 0 {
		return map[string][]httpapi.AgentMcpServer{}, []httpapi.AgentMcpServer{}, nil
	}
	sharedRows, err := queries.ListTenantSharedMCPServers(ctx, tenantID)
	if err != nil {
		return nil, nil, err
	}
	shared := projectVaultMirrorMCPServers(sharedRows)

	chunkSize := b.chunkSize()
	ownedByActor := make(map[string][]httpapi.AgentMcpServer, len(agentActorIDs))
	for start := 0; start < len(agentActorIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		chunk := agentActorIDs[start:min(start+chunkSize, len(agentActorIDs))]
		rows, err := queries.ListVaultMirrorAgentOwnedMCPServers(ctx, store.ListVaultMirrorAgentOwnedMCPServersParams{
			TenantID:      tenantID,
			AgentActorIds: chunk,
		})
		if err != nil {
			return nil, nil, err
		}
		for _, row := range rows {
			if !row.AgentActorID.Valid {
				continue
			}
			actorID := row.AgentActorID.String
			ownedByActor[actorID] = append(ownedByActor[actorID], projectVaultMirrorMCPServer(row))
		}
	}
	return ownedByActor, shared, nil
}

func projectVaultMirrorMCPServers(rows []store.AgentMcpServer) []httpapi.AgentMcpServer {
	out := make([]httpapi.AgentMcpServer, 0, len(rows))
	for _, row := range rows {
		out = append(out, projectVaultMirrorMCPServer(row))
	}
	return out
}

func projectVaultMirrorMCPServer(row store.AgentMcpServer) httpapi.AgentMcpServer {
	var previews []mcpserver.SecretMetadata
	if len(row.SecretMetadataJson) > 0 {
		_ = json.Unmarshal(row.SecretMetadataJson, &previews)
	}
	publicPreviews := make([]httpapi.AgentMcpSecretPreview, 0, len(previews))
	for _, p := range previews {
		publicPreviews = append(publicPreviews, httpapi.AgentMcpSecretPreview{
			Key:           p.Key,
			Kind:          httpapi.AgentMcpSecretPreviewKind(p.Kind),
			MaskedPreview: p.MaskedPreview,
		})
	}
	item := httpapi.AgentMcpServer{
		McpServerId:    row.McpServerID,
		Scope:          httpapi.AgentMcpServerScope(row.Scope),
		Name:           row.Name,
		Transport:      httpapi.AgentMcpTransport(row.Transport),
		Args:           decodeJSONStringSlice(row.ArgsJson),
		AllowedTools:   decodeJSONStringSlice(row.AllowedToolsJson),
		AuthConfigured: len(row.HeadersCiphertext) > 0 || len(row.EnvCiphertext) > 0,
		SecretPreviews: publicPreviews,
		Enabled:        row.Enabled,
		CreatedAt:      row.CreatedAt.Time,
		UpdatedAt:      row.UpdatedAt.Time,
	}
	if row.AgentActorID.Valid {
		id := row.AgentActorID.String
		item.AgentActorId = &id
	}
	if row.Url.Valid {
		u := row.Url.String
		item.Url = &u
	}
	if row.Command.Valid {
		c := row.Command.String
		item.Command = &c
	}
	return item
}

func decodeJSONStringSlice(raw []byte) []string {
	var out []string
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	if out == nil {
		return []string{}
	}
	return out
}

func (b *pgAuthorityBackend) loadAgentWebhookNamesBatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	agentActorIDs []string,
) (map[string][]string, error) {
	if len(agentActorIDs) == 0 {
		return map[string][]string{}, nil
	}
	chunkSize := b.chunkSize()
	out := make(map[string][]string, len(agentActorIDs))
	for start := 0; start < len(agentActorIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := agentActorIDs[start:min(start+chunkSize, len(agentActorIDs))]
		rows, err := queries.ListVaultMirrorAgentWebhookNames(ctx, store.ListVaultMirrorAgentWebhookNamesParams{
			TenantID:      tenantID,
			AgentActorIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			out[row.AgentActorID] = append(out[row.AgentActorID], row.Name)
		}
	}
	return out, nil
}

func (b *pgAuthorityBackend) loadAgentConnectorKeysBatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	agentActorIDs []string,
) (map[string][]string, error) {
	if len(agentActorIDs) == 0 {
		return map[string][]string{}, nil
	}
	chunkSize := b.chunkSize()
	out := make(map[string][]string, len(agentActorIDs))
	for start := 0; start < len(agentActorIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := agentActorIDs[start:min(start+chunkSize, len(agentActorIDs))]
		rows, err := queries.ListVaultMirrorAgentConnectorKeys(ctx, store.ListVaultMirrorAgentConnectorKeysParams{
			TenantID:      tenantID,
			AgentActorIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if trimmed := strings.TrimSpace(row.ConnectorKey); trimmed != "" {
				out[row.AgentActorID] = append(out[row.AgentActorID], trimmed)
			}
		}
	}
	return out, nil
}

func (b *pgAuthorityBackend) loadBoundSkillsBatch(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	agentActorIDs []string,
) (map[string][]SkillMirrorPackage, error) {
	if b.artifacts == nil || len(agentActorIDs) == 0 {
		return map[string][]SkillMirrorPackage{}, nil
	}
	chunkSize := b.chunkSize()
	bindings := make([]store.ListVaultMirrorAgentBoundSkillsRow, 0)
	manifestIDSet := make(map[string]struct{})
	manifestIDs := make([]string, 0)

	for start := 0; start < len(agentActorIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := agentActorIDs[start:min(start+chunkSize, len(agentActorIDs))]
		rows, err := queries.ListVaultMirrorAgentBoundSkills(ctx, store.ListVaultMirrorAgentBoundSkillsParams{
			TenantID:      tenantID,
			AgentActorIds: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if !row.Enabled || !safeSkillDirPattern.MatchString(row.SkillName) {
				continue
			}
			bindings = append(bindings, row)
			if _, seen := manifestIDSet[row.ManifestID]; !seen {
				manifestIDSet[row.ManifestID] = struct{}{}
				manifestIDs = append(manifestIDs, row.ManifestID)
			}
		}
	}
	if len(manifestIDs) == 0 {
		return map[string][]SkillMirrorPackage{}, nil
	}

	fileRowsByManifest := make(map[string][]store.ListVaultMirrorSkillPackageFilesByManifestIDsRow, len(manifestIDs))
	for start := 0; start < len(manifestIDs); start += chunkSize {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := manifestIDs[start:min(start+chunkSize, len(manifestIDs))]
		fileRows, err := queries.ListVaultMirrorSkillPackageFilesByManifestIDs(ctx, store.ListVaultMirrorSkillPackageFilesByManifestIDsParams{
			ManifestIds: chunk,
			TenantID:    tenantID,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range fileRows {
			fileRowsByManifest[row.ManifestID] = append(fileRowsByManifest[row.ManifestID], row)
		}
	}

	filesByManifest := make(map[string]map[string][]byte, len(manifestIDs))
	for _, manifestID := range manifestIDs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		fileRows := fileRowsByManifest[manifestID]
		if len(fileRows) == 0 {
			continue
		}
		files := make(map[string][]byte, len(fileRows))
		for _, row := range fileRows {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if row.SizeBytes < 0 || row.SizeBytes > MaxSkillMirrorFileBytes {
				continue
			}
			cleanRel, pathErr := ValidateRelativePath(row.Path)
			if pathErr != nil || IsSensitiveFilename(cleanRel) {
				continue
			}
			obj, openErr := b.artifacts.Open(ctx, row.ObjectKey)
			if openErr != nil {
				if err := contextCancellationErr(ctx, openErr); err != nil {
					return nil, err
				}
				continue
			}
			data, readErr := io.ReadAll(io.LimitReader(obj, row.SizeBytes+1))
			_ = obj.Close()
			if readErr != nil {
				if err := contextCancellationErr(ctx, readErr); err != nil {
					return nil, err
				}
				continue
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if int64(len(data)) != row.SizeBytes {
				continue
			}
			if !utf8.Valid(data) {
				continue
			}
			files[cleanRel] = data
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(files) > 0 {
			filesByManifest[manifestID] = files
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	out := make(map[string][]SkillMirrorPackage, len(agentActorIDs))
	for _, binding := range bindings {
		files := filesByManifest[binding.ManifestID]
		if len(files) == 0 {
			continue
		}
		clonedFiles := make(map[string][]byte, len(files))
		for pathKey, content := range files {
			clonedFiles[pathKey] = slices.Clone(content)
		}
		out[binding.AgentActorID] = append(out[binding.AgentActorID], SkillMirrorPackage{
			SkillID:         binding.SkillID,
			Name:            binding.SkillName,
			ManifestVersion: binding.ManifestVersion,
			Enabled:         binding.Enabled,
			Files:           clonedFiles,
		})
	}
	return out, nil
}

func contextCancellationErr(ctx context.Context, err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	return nil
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
