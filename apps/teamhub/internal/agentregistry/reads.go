package agentregistry

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var internal = collaboration.Internal

// AgentIdentity resolves the identity Agent Service runs an active Agent as.
// It reports pgx.ErrNoRows for an unknown Agent.
func (s *Service) AgentIdentity(ctx context.Context, agentID string) (teamhubinternal.AgentIdentity, error) {
	registration, err := s.queries.GetAgentRegistrationForIdentityByExternalID(ctx, textValue(agentID))
	if err != nil {
		return teamhubinternal.AgentIdentity{}, err
	}
	actor, err := s.queries.GetActor(ctx, store.GetActorParams{
		ID: registration.ActorID, TenantID: registration.TenantID,
	})
	if err != nil {
		return teamhubinternal.AgentIdentity{}, err
	}
	if actor.Kind != "agent" || !registration.AgentManagementID.Valid || registration.AgentManagementID.String == "" {
		return teamhubinternal.AgentIdentity{}, internal("validate Agent identity", errors.New("active Agent registration identity is invalid"))
	}
	sponsor, err := s.queries.GetActor(ctx, store.GetActorParams{
		ID: registration.CreatedByActorID, TenantID: registration.TenantID,
	})
	if err != nil {
		return teamhubinternal.AgentIdentity{}, internal("resolve Agent sponsor identity", err)
	}
	if sponsor.Kind != "human" || !sponsor.AccountID.Valid || sponsor.AccountID.String == "" {
		return teamhubinternal.AgentIdentity{}, internal("validate Agent sponsor identity", errors.New("active Agent registration sponsor identity is invalid"))
	}
	representedHuman, err := s.agentRepresentedHumanIdentity(ctx, AgentRegistrationFromRecord(store.GetAgentRegistrationRow(registration)))
	if err != nil {
		return teamhubinternal.AgentIdentity{}, internal("resolve AnotherMe represented Human identity", err)
	}
	crewOwnerActorID := sponsor.ID
	if registration.AgentType == "anotherme" && registration.RepresentedHumanActorID.Valid && registration.RepresentedHumanActorID.String != "" {
		crewOwnerActorID = registration.RepresentedHumanActorID.String
	}
	crewContext, err := crew.BuildAgentCrewContext(ctx, s.queries, registration.TenantID, crewOwnerActorID, actor.ID, registration.AgentType)
	if err != nil {
		return teamhubinternal.AgentIdentity{}, internal("resolve Agent crew context", err)
	}
	identity := teamhubinternal.AgentIdentity{
		AgentId:   registration.AgentManagementID.String,
		AgentType: teamhubinternal.AgentType(registration.AgentType),
		Actor: teamhubinternal.AgentActorRef{
			Id:   actor.ID,
			Kind: teamhubinternal.ActorKind(actor.Kind), DisplayName: actor.DisplayName,
		},
		Sponsor: teamhubinternal.AgentSponsorRef{
			Id: sponsor.ID, DisplayName: sponsor.DisplayName,
		},
		RepresentedHuman: representedHuman,
		CrewContext:      crewContext,
	}
	if raw, ok := helperPurposeText(registration.HelperPurpose); ok {
		purpose := teamhubinternal.HelperPurpose(raw)
		identity.HelperPurpose = &purpose
	}
	if registration.HelperRule != "" {
		rule := registration.HelperRule
		identity.HelperRule = &rule
	}
	sources, err := s.queries.ListAgentKnowledgeSources(ctx, store.ListAgentKnowledgeSourcesParams{
		TenantID: registration.TenantID, AgentActorID: registration.ActorID, RowLimit: 30,
	})
	if err != nil {
		return teamhubinternal.AgentIdentity{}, internal("list Agent knowledge sources for identity", err)
	}
	if len(sources) > 0 {
		projected := make([]teamhubinternal.AgentIdentityKnowledgeSource, 0, len(sources))
		for _, source := range sources {
			item := teamhubinternal.AgentIdentityKnowledgeSource{
				Id:         source.ID,
				SourceKind: teamhubinternal.HelperKnowledgeSourceKind(source.SourceKind),
				Title:      source.Title,
			}
			if source.DocumentID.Valid && source.DocumentID.String != "" {
				docID := source.DocumentID.String
				item.DocumentId = &docID
			}
			if source.WikiPageKey.Valid && source.WikiPageKey.String != "" {
				pageKey := source.WikiPageKey.String
				item.WikiPageKey = &pageKey
			}
			if source.LocalComputerID.Valid && source.LocalComputerID.String != "" {
				compID := source.LocalComputerID.String
				item.LocalComputerId = &compID
			}
			if source.LocalVaultID.Valid && source.LocalVaultID.String != "" {
				vaultID := source.LocalVaultID.String
				item.LocalVaultId = &vaultID
			}
			if source.SourceKind == string(httpapi.HelperKnowledgeSourceKindLocalVault) && len(source.LocalVaultMeta) > 0 {
				if meta := decodeHelperLocalVaultMeta(source.LocalVaultMeta); meta != nil {
					internalMeta := teamhubinternal.HelperLocalVaultMeta{
						IsObsidianVault: meta.IsObsidianVault,
						VaultName:       meta.VaultName,
						WritableSubpath: meta.WritableSubpath,
						NoteCount:       meta.NoteCount,
						IndexedAt:       meta.IndexedAt,
					}
					if meta.AccessMode != nil {
						am := teamhubinternal.HelperLocalVaultAccessMode(*meta.AccessMode)
						internalMeta.AccessMode = &am
					}
					item.LocalVaultMeta = &internalMeta
				}
			}
			if source.ProvenanceLabel != "" {
				label := source.ProvenanceLabel
				item.ProvenanceLabel = &label
			}
			if source.SourceKind == string(httpapi.HelperKnowledgeSourceKindNote) && source.Content != "" {
				excerpt := knowledgeExcerpt(source.Content, source.ProvenanceLabel)
				item.Excerpt = &excerpt
			}
			projected = append(projected, item)
		}
		identity.KnowledgeSources = &projected
	}
	if provider := s.getZoneContextProvider(); provider != nil {
		zoneOwnerAccountID, ownerErr := s.resolveZoneOwnerAccountID(ctx, registration, sponsor)
		if ownerErr != nil {
			if s.logger != nil {
				s.logger.WarnContext(ctx, "agentregistry.zone_owner_resolve_failed",
					"tenant_id", registration.TenantID,
					"agent_actor_id", registration.ActorID,
					"error", ownerErr,
				)
			}
		} else if zoneOwnerAccountID != "" {
			zoneSources, zoneErr := provider(ctx, registration.TenantID, zoneOwnerAccountID, registration.ActorID)
			if zoneErr != nil {
				if s.logger != nil {
					s.logger.WarnContext(ctx, "agentregistry.zone_context_resolve_failed",
						"tenant_id", registration.TenantID,
						"account_id", zoneOwnerAccountID,
						"agent_actor_id", registration.ActorID,
						"error", zoneErr,
					)
				}
			} else if len(zoneSources) > 0 {
				identity.KnowledgeSources = mergeZoneKnowledgeSources(identity.KnowledgeSources, zoneSources)
			}
		}
	}
	return identity, nil
}

func resolveZoneOwnerActorID(registration store.GetAgentRegistrationForIdentityByExternalIDRow) string {
	// AgentIdentity has no per-request initiating caller account, so only a
	// strictly single-human-exclusive sponsor-scoped agent may project its
	// owner's personal Project Context Zone knowledge sources.
	if strings.TrimSpace(registration.VisibilityScope) != "sponsor" {
		return ""
	}
	sponsorID := strings.TrimSpace(registration.CreatedByActorID)
	if sponsorID == "" {
		return ""
	}
	var ownerID string
	if registration.AgentType == "anotherme" {
		if registration.UserArtifactOwnerActorID.Valid {
			ownerID = strings.TrimSpace(registration.UserArtifactOwnerActorID.String)
		}
		if ownerID == "" && registration.RepresentedHumanActorID.Valid {
			ownerID = strings.TrimSpace(registration.RepresentedHumanActorID.String)
		}
		if registration.RepresentedHumanActorID.Valid {
			if repID := strings.TrimSpace(registration.RepresentedHumanActorID.String); repID != "" && repID != ownerID {
				return ""
			}
		}
	} else if registration.UserArtifactOwnerActorID.Valid {
		ownerID = strings.TrimSpace(registration.UserArtifactOwnerActorID.String)
	}
	if ownerID == "" || ownerID != sponsorID {
		// When created_by_actor_id differs from the owner, the sponsor can still
		// reach the agent (for example via Direct Room), so fail closed.
		return ""
	}
	return ownerID
}

func (s *Service) resolveZoneOwnerAccountID(
	ctx context.Context,
	registration store.GetAgentRegistrationForIdentityByExternalIDRow,
	sponsor store.Actor,
) (string, error) {
	ownerActorID := resolveZoneOwnerActorID(registration)
	if ownerActorID == "" {
		// Workspace-shared or ownerless agent: fail closed with no personal zone context.
		return "", nil
	}
	if ownerActorID != sponsor.ID || sponsor.Kind != "human" || !sponsor.AccountID.Valid {
		return "", nil
	}
	ownerAccountID := strings.TrimSpace(sponsor.AccountID.String)
	if ownerAccountID == "" {
		return "", nil
	}
	// Even a sponsor-scoped agent becomes multi-account accessible once it shares
	// an active room with another human actor; fail closed unless strictly exclusive.
	shared, err := s.agentHasOtherHumanRoomMember(ctx, registration.TenantID, registration.ActorID, ownerActorID)
	if err != nil {
		return "", err
	}
	if shared {
		return "", nil
	}
	return ownerAccountID, nil
}

func (s *Service) agentHasOtherHumanRoomMember(ctx context.Context, tenantID, agentActorID, ownerActorID string) (bool, error) {
	if s == nil {
		return true, nil
	}
	if s.agentSharedRoomCheck != nil {
		return s.agentSharedRoomCheck(ctx, tenantID, agentActorID, ownerActorID)
	}
	if s.pool == nil {
		return true, nil
	}
	var shared bool
	err := s.pool.QueryRow(ctx, `
SELECT (
	EXISTS (
		SELECT 1
		FROM active_room_members agent_m
		JOIN active_room_members other_m
		  ON other_m.room_id = agent_m.room_id
		 AND other_m.tenant_id = agent_m.tenant_id
		JOIN actors other_actor
		  ON other_actor.id = other_m.actor_id
		 AND other_actor.tenant_id = other_m.tenant_id
		 AND other_actor.kind = 'human'
		WHERE agent_m.tenant_id = $1
		  AND agent_m.actor_id = $2
		  AND other_actor.id <> $3
	)
	OR EXISTS (
		SELECT 1
		FROM rooms dr
		WHERE dr.tenant_id = $1
		  AND dr.direct_agent_actor_id = $2
		  AND dr.deleted_at IS NULL
		  AND dr.direct_human_actor_id IS NOT NULL
		  AND dr.direct_human_actor_id <> $3
	)
)`, tenantID, agentActorID, ownerActorID).Scan(&shared)
	if err != nil {
		return true, err
	}
	return shared, nil
}

func mergeZoneKnowledgeSources(
	existing *[]teamhubinternal.AgentIdentityKnowledgeSource,
	zoneSources []ZoneKnowledgeSource,
) *[]teamhubinternal.AgentIdentityKnowledgeSource {
	const maxIdentityKnowledgeSources = 50
	var projected []teamhubinternal.AgentIdentityKnowledgeSource
	if existing != nil {
		projected = append(projected, (*existing)...)
	}
	for _, zs := range zoneSources {
		if len(projected) >= maxIdentityKnowledgeSources {
			break
		}
		if strings.TrimSpace(zs.ID) == "" || strings.TrimSpace(zs.Title) == "" {
			continue
		}
		kind := teamhubinternal.HelperKnowledgeSourceKind(zs.SourceKind)
		if kind != teamhubinternal.HelperKnowledgeSourceKindDocument && kind != teamhubinternal.HelperKnowledgeSourceKindWikiPage {
			continue
		}
		item := teamhubinternal.AgentIdentityKnowledgeSource{
			Id:         zs.ID,
			SourceKind: kind,
			Title:      truncateKnowledgeExcerpt(zs.Title, 200),
		}
		if zs.DocumentID != "" {
			docID := zs.DocumentID
			item.DocumentId = &docID
		}
		if zs.WikiPageKey != "" {
			pageKey := zs.WikiPageKey
			item.WikiPageKey = &pageKey
		}
		if zs.ProvenanceLabel != "" {
			label := truncateKnowledgeExcerpt(zs.ProvenanceLabel, 200)
			item.ProvenanceLabel = &label
		}
		if zs.Excerpt != "" {
			excerpt := truncateKnowledgeExcerpt(zs.Excerpt, 1200)
			item.Excerpt = &excerpt
		}
		projected = append(projected, item)
	}
	if len(projected) == 0 {
		return existing
	}
	return &projected
}

func knowledgeExcerpt(content, label string) string {
	limit := 800
	switch strings.ToLower(strings.TrimSpace(label)) {
	case "style-profile.md":
		limit = 3600
	case backgroundCardLabel:
		limit = backgroundCardLimit
	}
	return truncateKnowledgeExcerpt(content, limit)
}

func truncateKnowledgeExcerpt(content string, maxRunes int) string {
	runes := []rune(content)
	if len(runes) <= maxRunes {
		return content
	}
	return string(runes[:maxRunes-3]) + "..."
}

// ErrInvalidAgentCursor reports a directory cursor that names no listed Agent.
var ErrInvalidAgentCursor = errors.New("Agent directory cursor is invalid")

// DirectoryPage is one cursor page of the Tenant Agent directory.
type DirectoryPage struct {
	Cursor  string
	Limit   int32
	Status  string
	Purpose string
	Query   string
}

func (s *Service) tenantAgentDirectoryPage(ctx context.Context, accountID, tenantID, action string, page DirectoryPage) ([]store.ListTenantAgentsForAccountRow, bool, error) {
	statusFilter := page.Status
	if statusFilter == "" {
		statusFilter = "active"
	}
	if page.Cursor != "" {
		exists, err := s.queries.AgentRegistrationCursorExists(ctx, store.AgentRegistrationCursorExistsParams{
			ActorID: page.Cursor, TenantID: tenantID, AccountID: accountID,
			StatusFilter: statusFilter, PurposeFilter: page.Purpose, SearchQuery: page.Query,
		})
		if err != nil {
			return nil, false, internal("validate Tenant Agent directory cursor", err)
		}
		if !exists {
			return nil, false, ErrInvalidAgentCursor
		}
	}
	rows, err := s.queries.ListTenantAgentsForAccount(ctx, store.ListTenantAgentsForAccountParams{
		TenantID: tenantID, AccountID: accountID, Cursor: page.Cursor, PageLimit: page.Limit + 1,
		StatusFilter: statusFilter, PurposeFilter: page.Purpose, SearchQuery: page.Query,
	})
	if err != nil {
		return nil, false, internal(action, err)
	}
	hasMore := len(rows) > int(page.Limit)
	if hasMore {
		rows = rows[:page.Limit]
	}
	return rows, hasMore, nil
}

func directoryPageMeta(hasMore bool, rows []store.ListTenantAgentsForAccountRow) httpapi.PageMeta {
	meta := httpapi.PageMeta{HasMore: hasMore}
	if hasMore && len(rows) > 0 {
		cursor := rows[len(rows)-1].ActorID
		meta.NextCursor = &cursor
	}
	return meta
}

// TenantAgentAttribution holds TeamHub's authoritative Actor identity,
// Computer placement, and current display name for one Agent management ID
// inside a Tenant.
type TenantAgentAttribution struct {
	AgentID     string
	ActorID     string
	DisplayName string
	ComputerID  string
}

// ListTenantAgentAttributions returns TeamHub's authoritative Agent management
// ID -> Actor ID + ComputerID + current DisplayName entries visible to
// accountID in tenantID.
func (s *Service) ListTenantAgentAttributions(ctx context.Context, accountID, tenantID string) ([]TenantAgentAttribution, error) {
	if s == nil || s.queries == nil || accountID == "" || tenantID == "" {
		return nil, nil
	}
	const pageLimit int32 = 200
	const maxPages = 10
	var out []TenantAgentAttribution
	cursor := ""
	for range maxPages {
		rows, hasMore, err := s.tenantAgentDirectoryPage(
			ctx,
			accountID,
			tenantID,
			"list Tenant Agent attributions",
			DirectoryPage{Cursor: cursor, Limit: pageLimit},
		)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if !row.AgentManagementID.Valid || row.AgentManagementID.String == "" || row.ActorID == "" {
				continue
			}
			computerID := ""
			if row.ComputerID.Valid {
				computerID = row.ComputerID.String
			}
			out = append(out, TenantAgentAttribution{
				AgentID:     row.AgentManagementID.String,
				ActorID:     row.ActorID,
				DisplayName: row.AgentDisplayName,
				ComputerID:  computerID,
			})
		}
		if !hasMore || len(rows) == 0 {
			break
		}
		cursor = rows[len(rows)-1].ActorID
	}
	return out, nil
}

// ListTenantAgents lists the Tenant's Agents the Account can see, with their
// Skill bindings and avatar image versions.
func (s *Service) ListTenantAgents(ctx context.Context, accountID, tenantID string, page DirectoryPage) (httpapi.TenantAgentPage, error) {
	rows, hasMore, err := s.tenantAgentDirectoryPage(ctx, accountID, tenantID, "list Tenant Agents", page)
	if err != nil {
		return httpapi.TenantAgentPage{}, err
	}
	actorIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		actorIDs = append(actorIDs, row.ActorID)
	}
	skillBindings, err := listAgentRegistrationBindings(ctx, s.queries, actorIDs)
	if err != nil {
		return httpapi.TenantAgentPage{}, internal("list Tenant Agent bindings", err)
	}
	images, err := AgentAvatarImageVersions(ctx, s.queries, tenantID, actorIDs)
	if err != nil {
		return httpapi.TenantAgentPage{}, internal("list Tenant Agent avatar images", err)
	}
	items := make([]httpapi.TenantAgent, 0, len(rows))
	for _, row := range rows {
		items = append(items, withAgentAvatarImage(listedTenantAgentModel(row, skillBindings[row.ActorID]), images))
	}
	return httpapi.TenantAgentPage{Items: items, Page: directoryPageMeta(hasMore, rows)}, nil
}

// ListTenantAgentAvailability lists the availability of the Tenant's Agents
// the Account can see, from the Local Computer observations TeamHub stored.
func (s *Service) ListTenantAgentAvailability(ctx context.Context, accountID, tenantID string, page DirectoryPage) (httpapi.TenantAgentAvailabilityPage, error) {
	page.Status = "active"
	page.Purpose = ""
	page.Query = ""
	rows, hasMore, err := s.tenantAgentDirectoryPage(ctx, accountID, tenantID, "list Tenant Agent availability", page)
	if err != nil {
		return httpapi.TenantAgentAvailabilityPage{}, err
	}
	localRuntimeStatuses := s.persistedLocalAgentRuntimeStatuses(ctx, tenantID, rows)
	items := make([]httpapi.TenantAgentAvailabilitySnapshot, 0, len(rows))
	for _, row := range rows {
		status, found := localRuntimeStatuses[row.ActorID]
		if !found {
			status = unavailableLocalAgentRuntimeStatus(row)
		}
		runtimeStatus := localAgentRuntimeStatusModel(status)
		items = append(items, httpapi.TenantAgentAvailabilitySnapshot{
			ActorId:            row.ActorID,
			Availability:       availabilityWithLocalRuntimeStatus(listedTenantAgentAvailability(row), status),
			LocalRuntimeStatus: &runtimeStatus,
		})
	}
	return httpapi.TenantAgentAvailabilityPage{Items: items, Page: directoryPageMeta(hasMore, rows)}, nil
}

// AvatarImage is an uploaded Agent avatar with its immutable version.
type AvatarImage struct {
	ContentType string
	Body        []byte
	Version     string
}

// ErrAvatarImageNotFound reports an Agent without a visible uploaded avatar.
var ErrAvatarImageNotFound = errors.New("Agent avatar image was not found")

// AgentAvatarImage reads the uploaded avatar of an Agent the Account can see.
func (s *Service) AgentAvatarImage(ctx context.Context, accountID, tenantID, actorID string) (AvatarImage, error) {
	row, err := s.queries.GetVisibleAgentAvatarImage(ctx, store.GetVisibleAgentAvatarImageParams{
		AccountID: accountID, TenantID: tenantID, ActorID: actorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return AvatarImage{}, ErrAvatarImageNotFound
	}
	if err != nil {
		return AvatarImage{}, internal("read Agent avatar image", err)
	}
	contentType, body, ok := decodeAgentAvatarImage(row.AvatarImage)
	if !ok {
		return AvatarImage{}, internal("decode Agent avatar image", errors.New("stored avatar image is not a valid data URL"))
	}
	return AvatarImage{ContentType: contentType, Body: body, Version: agentAvatarImageVersion(row.UpdatedAt)}, nil
}

// ErrAgentResourceForbidden reports an Agent whose identity cannot read its
// resources.
var ErrAgentResourceForbidden = errors.New("Agent resource identity is invalid")

func authorizeAgentResourceRead(ctx context.Context, q *store.Queries, agentID string) (store.GetAgentRegistrationForIdentityByExternalIDRow, error) {
	registration, err := q.GetAgentRegistrationForIdentityByExternalID(ctx, textValue(agentID))
	if err != nil {
		return registration, err
	}
	actor, err := q.GetActor(ctx, store.GetActorParams{ID: registration.ActorID, TenantID: registration.TenantID})
	if err != nil {
		return registration, err
	}
	effectiveOwnerID := EffectiveRegistrationOwner(
		registration.UserArtifactOwnerActorID,
		registration.RepresentedHumanActorID,
		registration.CreatedByActorID,
	)
	sponsor, err := q.GetActor(ctx, store.GetActorParams{ID: effectiveOwnerID, TenantID: registration.TenantID})
	if err != nil {
		return registration, err
	}
	if actor.Kind != "agent" || sponsor.Kind != "human" || !sponsor.AccountID.Valid {
		return registration, ErrAgentResourceForbidden
	}
	return registration, nil
}

// ConnectedAppKeysFunc lists the keys of the apps with an account granted to
// the Agent, read in the caller's transaction.
type ConnectedAppKeysFunc func(ctx context.Context, tx pgx.Tx, agentActorID, tenantID string) ([]string, error)

// EffectiveResources resolves the Skills and Connected Apps an active Agent
// runs with, including the keys of the apps it holds an account for. Skill set
// conflicts report skill.ErrConflict or skill.ErrDependency.
func (s *Service) EffectiveResources(ctx context.Context, agentID string, connectedApps bool, appKeys ConnectedAppKeysFunc, webSearchBackends ...string) (teamhubinternal.AgentEffectiveResources, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return teamhubinternal.AgentEffectiveResources{}, internal("begin Agent resource read", err)
	}
	defer tx.Rollback(ctx)
	registration, err := authorizeAgentResourceRead(ctx, store.New(tx), agentID)
	if err != nil {
		return teamhubinternal.AgentEffectiveResources{}, err
	}
	items, digest, err := skill.ResolveEffectiveInTx(ctx, tx, skill.Identity{
		AgentID: agentID, AgentActorID: registration.ActorID, TenantID: registration.TenantID, AgentType: registration.AgentType,
	})
	if errors.Is(err, skill.ErrConflict) || errors.Is(err, skill.ErrDependency) {
		return teamhubinternal.AgentEffectiveResources{}, err
	}
	if err != nil {
		return teamhubinternal.AgentEffectiveResources{}, internal("resolve Agent Skill configuration", err)
	}
	keys := []string{}
	if connectedApps && appKeys != nil {
		listed, err := appKeys(ctx, tx, registration.ActorID, registration.TenantID)
		if err != nil {
			return teamhubinternal.AgentEffectiveResources{}, internal("list Agent connected apps", err)
		}
		slices.Sort(listed)
		keys = slices.Compact(listed)
	}
	searchBackends := append([]string(nil), webSearchBackends...)
	slices.Sort(searchBackends)
	searchBackends = slices.Compact(searchBackends)
	runtimeDigest := RuntimeResourcesDigest(digest, connectedApps)
	result := teamhubinternal.AgentEffectiveResources{
		EffectiveSha256:        EffectiveResourcesDigest(digest, connectedApps, keys, searchBackends...),
		RuntimeEffectiveSha256: &runtimeDigest,
		ConnectedApps:          connectedApps,
		ConnectedAppKeys:       keys,
		Skills:                 make([]teamhubinternal.AgentEffectiveSkill, 0, len(items)),
	}
	if len(searchBackends) > 0 {
		typed := make([]teamhubinternal.WebSearchKeyBackend, len(searchBackends))
		for i, backend := range searchBackends {
			typed[i] = teamhubinternal.WebSearchKeyBackend(backend)
		}
		result.WebSearchKeyBackends = &typed
	}
	for _, item := range items {
		result.Skills = append(result.Skills, teamhubinternal.AgentEffectiveSkill{SkillId: item.SkillID, ManifestId: item.ManifestID, ManifestVersion: item.ManifestVersion, Name: item.Name, PackageSha256: item.PackageSHA256, Source: teamhubinternal.AgentEffectiveSkillSource(item.Source), Config: item.Config})
	}
	return result, nil
}

// SkillPackageDownload is one immutable Skill package as a ZIP archive.
type SkillPackageDownload struct {
	Name        string
	ContentHash []byte
	Archive     []byte
}

// ErrSkillPackageForbidden reports a Skill package the Agent may not read.
var ErrSkillPackageForbidden = errors.New("the Agent cannot download this Skill package")

// AgentSkillManifestPackage builds one immutable Skill package the Agent may
// read, for the Agent's Computer under the Agent credential it holds.
func (s *Service) AgentSkillManifestPackage(ctx context.Context, agentID, manifestID string) (SkillPackageDownload, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return SkillPackageDownload{}, internal("begin Agent Skill package read", err)
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	registration, err := authorizeAgentResourceRead(ctx, q, agentID)
	if err != nil {
		return SkillPackageDownload{}, err
	}
	manifest, err := q.GetAgentSkillPackageManifest(ctx, manifestID)
	if err != nil {
		return SkillPackageDownload{}, err
	}
	effectiveOwnerID := EffectiveRegistrationOwner(
		registration.UserArtifactOwnerActorID,
		registration.RepresentedHumanActorID,
		registration.CreatedByActorID,
	)
	visible := manifest.OwnerKind == "platform" && !manifest.TenantID.Valid || manifest.OwnerKind == "tenant" && manifest.TenantID.String == registration.TenantID && (manifest.AccessScope == "tenant" || manifest.OwnerActorID.String == effectiveOwnerID)
	if !visible || manifest.PackageState != "sealed" || manifest.State == "revoked" {
		return SkillPackageDownload{}, ErrSkillPackageForbidden
	}
	rows, err := q.ListAgentSkillPackageFiles(ctx, manifest.ManifestID)
	if err != nil {
		return SkillPackageDownload{}, internal("read immutable Skill package files", err)
	}
	if len(rows) == 0 || len(manifest.ContentHash) != 32 {
		return SkillPackageDownload{}, internal("validate Skill package metadata", errors.New("sealed package metadata is incomplete"))
	}
	// No mutable policy is written or retained while package objects are read.
	if err := tx.Commit(ctx); err != nil {
		return SkillPackageDownload{}, internal("finish Skill package authorization", err)
	}
	files := make([]skill.PackageFile, 0, len(rows))
	for _, row := range rows {
		content, err := s.readSkillPackageObject(ctx, row.ObjectKey, row.SizeBytes, row.Sha256)
		if err != nil {
			return SkillPackageDownload{}, internal("read Agent Skill package object", err)
		}
		files = append(files, skill.PackageFile{Path: row.Path, MediaType: row.MediaType, SizeBytes: row.SizeBytes, Content: content})
	}
	var output bytes.Buffer
	if err := writeSkillPackageZIP(&output, manifest.Name, files); err != nil {
		return SkillPackageDownload{}, internal("build Agent Skill package", err)
	}
	return SkillPackageDownload{Name: manifest.Name, ContentHash: manifest.ContentHash, Archive: output.Bytes()}, nil
}
