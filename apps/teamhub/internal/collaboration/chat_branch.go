package collaboration

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// CompareSideChat reads both routes together. An unavailable anchor, revoked
// membership or a mismatched parent must never yield a partial comparison.
func (s *Service) CompareSideChat(ctx context.Context, accountID, parentID, branchID string) (httpapi.ChatBranchComparison, error) {
	rows, err := s.queries.ReadChatBranch(ctx, store.ReadChatBranchParams{
		AccountID: accountID, ParentID: parentID, BranchID: branchID,
	})
	if err != nil {
		return httpapi.ChatBranchComparison{}, err
	}
	result := httpapi.ChatBranchComparison{
		AccountId: accountID, Context: []httpapi.ChatBranchMessage{},
		Main: []httpapi.ChatBranchMessage{}, Branch: []httpapi.ChatBranchMessage{},
	}
	for _, row := range rows {
		kind := httpapi.ActorKindAgent
		if row.IsHuman {
			kind = httpapi.ActorKindHuman
		}
		message := httpapi.ChatBranchMessage{
			Id: row.ID, CreatedAt: row.CreatedAt.Time, AuthorKind: kind,
			Text: agentruntimestate.ChatBranchText(row),
		}
		switch row.Route {
		case "context":
			result.Context = append(result.Context, message)
		case "main":
			result.Main = append(result.Main, message)
		case "branch":
			result.Branch = append(result.Branch, message)
		}
	}
	if len(result.Context) == 0 {
		return httpapi.ChatBranchComparison{}, pgx.ErrNoRows
	}
	result.TenantId = rows[0].TenantID
	result.Title = agentruntimestate.SafeBranchText(rows[0].Title)
	return result, nil
}
