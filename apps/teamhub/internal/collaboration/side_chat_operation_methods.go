package collaboration

import (
	"context"
	"strings"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// UpdateSideChat updates a side chat without an operation-id override.
func (s *Service) UpdateSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest) (httpapi.SideChatSummary, error) {
	return s.updateSideChat(ctx, accountID, roomID, sideChatID, request, "")
}

// UpdateSideChatWithOperationID updates a side chat idempotently when an operation ID is provided.
func (s *Service) UpdateSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatUpdateRequest, operationID string) (httpapi.SideChatSummary, error) {
	return s.updateSideChat(ctx, accountID, roomID, sideChatID, request, strings.TrimSpace(operationID))
}

// DeleteSideChat deletes a side chat without an operation-id override.
func (s *Service) DeleteSideChat(ctx context.Context, accountID, roomID, sideChatID string) error {
	return s.deleteSideChat(ctx, accountID, roomID, sideChatID, "")
}

// DeleteSideChatWithOperationID deletes a side chat idempotently when an operation ID is provided.
func (s *Service) DeleteSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID, operationID string) error {
	return s.deleteSideChat(ctx, accountID, roomID, sideChatID, strings.TrimSpace(operationID))
}

// RecapSideChat creates a recap for a side chat without an operation-id override.
func (s *Service) RecapSideChat(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest) (httpapi.SideChatRecapResult, error) {
	return s.recapSideChat(ctx, accountID, roomID, sideChatID, request, "")
}

// RecapSideChatWithOperationID creates a side-chat recap idempotently when an operation ID is provided.
func (s *Service) RecapSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, request httpapi.SideChatRecapRequest, operationID string) (httpapi.SideChatRecapResult, error) {
	return s.recapSideChat(ctx, accountID, roomID, sideChatID, request, strings.TrimSpace(operationID))
}
