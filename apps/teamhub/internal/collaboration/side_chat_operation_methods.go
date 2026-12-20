package collaboration

import (
	"context"
	"strings"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (s *Service) UpdateSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest) (httpapi.SideChatSummary, error) {
	return s.updateSideChat(ctx, accountID, roomID, sideChatID, request, "")
}

func (s *Service) UpdateSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest, operationID string) (httpapi.SideChatSummary, error) {
	return s.updateSideChat(ctx, accountID, roomID, sideChatID, request, strings.TrimSpace(operationID))
}

func (s *Service) DeleteSideChat(ctx context.Context, accountID, roomID, sideChatID string) error {
	return s.deleteSideChat(ctx, accountID, roomID, sideChatID, "")
}

func (s *Service) DeleteSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID, operationID string) error {
	return s.deleteSideChat(ctx, accountID, roomID, sideChatID, strings.TrimSpace(operationID))
}

func (s *Service) RecapSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest) (httpapi.SideChatRecapResult, error) {
	return s.recapSideChat(ctx, accountID, roomID, sideChatID, request, "")
}

func (s *Service) RecapSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest, operationID string) (httpapi.SideChatRecapResult, error) {
	return s.recapSideChat(ctx, accountID, roomID, sideChatID, request, strings.TrimSpace(operationID))
}
