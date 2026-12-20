package agentregistry

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// RehearsalBaseline resolves the current binding under Sponsor write authority.
// Private identities cannot fork on publication, so their old version can be rebound.
func (s *Service) RehearsalBaseline(ctx context.Context, accountID, tenantID, agentID, skillID string) (api.SkillManifestContent, string, error) {
	var empty api.SkillManifestContent
	authority, err := s.queries.AuthorizeAgentSkillBindingWrite(ctx, store.AuthorizeAgentSkillBindingWriteParams{
		ActorID: agentID, TenantID: tenantID, AccountID: textValue(accountID),
	})
	if err != nil {
		return empty, "", err
	}
	binding, err := s.queries.GetAgentSkillBinding(ctx, store.GetAgentSkillBindingParams{
		AgentActorID: agentID, TenantID: tenantID, SkillID: skillID,
	})
	if err != nil {
		return empty, "", err
	}
	content, err := s.GetSkillManifestContent(ctx, tenantID, authority.CallerActorID, skillID, binding.ManifestVersion)
	if err != nil {
		return empty, "", err
	}
	if content.AccessScope != api.SkillManifestContentAccessScopeOwner || content.IsDefault || content.FileCount != 1 || content.Availability != api.SkillManifestAvailabilityActive {
		return empty, "", pgx.ErrNoRows
	}
	return content, authority.CallerActorID, nil
}

// ListSkillRehearsalSources returns accessible Run references for the Agent Sponsor.
func (s *Service) ListSkillRehearsalSources(ctx context.Context, accountID, tenantID, agentID, skillID string) (api.SkillRehearsalSources, error) {
	var result api.SkillRehearsalSources
	_, actorID, err := s.RehearsalBaseline(ctx, accountID, tenantID, agentID, skillID)
	if err != nil {
		return result, err
	}
	rows, err := s.queries.ListSkillRehearsalSources(ctx, store.ListSkillRehearsalSourcesParams{
		TenantID: tenantID, ActorID: actorID, AgentID: agentID,
	})
	if err != nil {
		return result, err
	}
	result.Items = make([]api.SkillRehearsalSource, 0, len(rows))
	for _, row := range rows {
		result.Items = append(result.Items, api.SkillRehearsalSource{
			RunId: row.RunID, RoomId: row.RoomID, RoomName: row.RoomName, MessageId: row.MessageID,
			CreatedAt: row.CreatedAt.Time, Status: api.SkillRehearsalSourceStatus(row.Status),
		})
	}
	return result, nil
}
