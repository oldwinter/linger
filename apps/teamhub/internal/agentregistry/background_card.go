package agentregistry

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const backgroundCardLabel = "background-context-card.md"
const backgroundCardLimit = 2400

// GetAgentBackgroundCard projects only the shared note. The other knowledge
// sources, including personal Wiki references, remain Sponsor-only.
func (s *Service) GetAgentBackgroundCard(ctx context.Context, accountID, tenantID, callerID, agentID string) (httpapi.AgentBackgroundCard, error) {
	tx, q, err := s.beginReadOnlyHelperTx(ctx)
	if err != nil {
		return httpapi.AgentBackgroundCard{}, err
	}
	defer tx.Rollback(ctx)
	reg, err := loadAgentRegistrationRow(ctx, q, tenantID, agentID)
	if err != nil {
		return httpapi.AgentBackgroundCard{}, err
	}
	if reg.Status == "revoked" {
		return httpapi.AgentBackgroundCard{}, ErrHelperNotFound
	}
	sponsor := EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID) == callerID
	if !sponsor {
		room, err := findDirectRoom(ctx, q, tenantID, callerID, agentID)
		if err != nil {
			return httpapi.AgentBackgroundCard{}, err
		}
		if room == nil {
			return httpapi.AgentBackgroundCard{}, ErrHelperNotFound
		}
		left, err := q.GetRoomParticipationForAccount(ctx, store.GetRoomParticipationForAccountParams{ID: *room, AccountID: textValue(accountID)})
		if err != nil {
			return httpapi.AgentBackgroundCard{}, err
		}
		if !left.Valid || left.Bool {
			return httpapi.AgentBackgroundCard{}, ErrHelperNotFound
		}
	}
	return backgroundCard(ctx, q, tenantID, agentID, sponsor && reg.Status == "active")
}

func backgroundCard(ctx context.Context, q *store.Queries, tenantID, agentID string, canEdit bool) (httpapi.AgentBackgroundCard, error) {
	// The pinned card sorts first, even after more than 30 newer notes.
	rows, err := q.ListAgentKnowledgeSources(ctx, store.ListAgentKnowledgeSourcesParams{TenantID: tenantID, AgentActorID: agentID, RowLimit: 1})
	if err != nil {
		return httpapi.AgentBackgroundCard{}, err
	}
	card := httpapi.AgentBackgroundCard{CanEdit: canEdit}
	if len(rows) > 0 && rows[0].SourceKind == "note" && rows[0].ProvenanceLabel == backgroundCardLabel {
		card.Content = rows[0].Content
		card.SourceId = rows[0].ID
	}
	return card, nil
}

// PutAgentBackgroundCard serializes replacements on the Agent and compares the
// source ID before changing anything. Clearing a card removes only that note.
func (s *Service) PutAgentBackgroundCard(ctx context.Context, tenantID, callerID, agentID string, request httpapi.AgentBackgroundCardUpdate) (httpapi.AgentBackgroundCard, error) {
	var empty httpapi.AgentBackgroundCard
	content := strings.TrimSpace(request.Content)
	if !utf8.ValidString(content) || utf8.RuneCountInString(content) > backgroundCardLimit {
		return empty, ErrHelperInvalidInput
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return empty, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	reg, err := lockAgentRegistrationRow(ctx, q, tenantID, agentID)
	if err != nil {
		return empty, err
	}
	if reg.Status == "revoked" {
		return empty, ErrHelperNotFound
	}
	if EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID) != callerID {
		return empty, collaboration.ErrAgentSponsorRequired
	}
	if reg.Status != "active" {
		return empty, ErrAgentUpdateUnavailable
	}
	current, err := backgroundCard(ctx, q, tenantID, agentID, true)
	if err != nil {
		return empty, err
	}
	if current.SourceId != request.ExpectedSourceId {
		return empty, ErrAgentConfigurationConflict
	}
	if current.SourceId != "" {
		n, err := q.DeleteAgentKnowledgeSource(ctx, store.DeleteAgentKnowledgeSourceParams{TenantID: tenantID, AgentActorID: agentID, ID: current.SourceId})
		if err != nil {
			return empty, err
		}
		if n != 1 {
			return empty, ErrAgentConfigurationConflict
		}
	}
	card := httpapi.AgentBackgroundCard{CanEdit: true, Content: content}
	if content != "" {
		source, err := insertKnowledgeSource(ctx, q, store.CreateAgentKnowledgeSourceParams{
			ID:               idgen.New("aks"),
			TenantID:         tenantID,
			AgentActorID:     agentID,
			SourceKind:       "note",
			Title:            "Background",
			Content:          content,
			ProvenanceLabel:  backgroundCardLabel,
			CreatedByActorID: callerID,
		})
		if err != nil {
			return empty, err
		}
		card.SourceId = source.ID
	}
	return card, tx.Commit(ctx)
}
