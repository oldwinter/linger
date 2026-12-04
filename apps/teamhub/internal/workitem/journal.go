package workitem

import (
	"context"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func appendCompletionJournalInTx(ctx context.Context, queries *store.Queries, record store.WorkItem, actor store.Actor) error {
	resolution := ""
	if record.Resolution.Valid {
		resolution = strings.TrimSpace(record.Resolution.String)
	}
	externalLinkRef := ""
	for _, link := range DecodeExternalLinks(record.ExternalLinks) {
		if link.Kind == "pr" && strings.TrimSpace(link.Label) != "" {
			externalLinkRef = strings.TrimSpace(link.Label)
			break
		}
		if externalLinkRef == "" && strings.TrimSpace(link.Label) != "" {
			externalLinkRef = strings.TrimSpace(link.Label)
		}
	}
	occurredAt := record.UpdatedAt.Time.UTC()
	if !record.UpdatedAt.Valid || occurredAt.IsZero() {
		occurredAt = time.Now().UTC()
	}
	return agentruntimestate.AppendWorkItemCompletionJournalInTx(ctx, queries, agentruntimestate.WorkItemJournalParams{
		TenantID:         record.TenantID,
		WorkItemID:       record.ID,
		Number:           record.Number,
		Title:            record.Title,
		Resolution:       resolution,
		ActorDisplayName: actor.DisplayName,
		ExternalLinkRef:  externalLinkRef,
		OccurredAt:       occurredAt,
	})
}
