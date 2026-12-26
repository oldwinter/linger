package collaboration

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// CreateSideChat creates a lightweight parallel Side Chat (Direct or Group Rooms)
// or a stealth, owner-isolated /btw Side Cabin with zero approval cards and an
// independent Meta Execution Context.
func (s *Service) CreateSideChat(ctx context.Context, accountID, roomID string, request httpapi.SideChatCreateRequest) (httpapi.SideChatSummary, error) {
	return s.createSideChat(ctx, accountID, "", roomID, request, "")
}

// CreateSideChatWithOperationID creates a Side Chat idempotently when an operation ID is provided.
func (s *Service) CreateSideChatWithOperationID(ctx context.Context, accountID, roomID string, request httpapi.SideChatCreateRequest, operationID string) (httpapi.SideChatSummary, error) {
	return s.createSideChat(ctx, accountID, "", roomID, request, strings.TrimSpace(operationID))
}

// CreateSideChatByAgentWithOperationID creates a Side Chat on behalf of the
// Sponsor while recording the calling Agent as rooms.created_by_actor_id so
// sub-session notification provenance distinguishes agent-spawned Side Chats
// from human-opened Side Chats.
func (s *Service) CreateSideChatByAgentWithOperationID(ctx context.Context, accountID, creatorAgentActorID, roomID string, request httpapi.SideChatCreateRequest, operationID string) (httpapi.SideChatSummary, error) {
	return s.createSideChat(ctx, accountID, strings.TrimSpace(creatorAgentActorID), roomID, request, strings.TrimSpace(operationID))
}

func lookupSideChatCreateOperationReplay(ctx context.Context, tx pgx.Tx, key idempotency.Key, hash []byte) (httpapi.SideChatSummary, bool, error) {
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return httpapi.SideChatSummary{}, false, err
	}
	replay, found, err := idempotency.Lookup(ctx, tx, key, hash)
	if err != nil || !found {
		return httpapi.SideChatSummary{}, false, err
	}
	var summary httpapi.SideChatSummary
	if err := json.Unmarshal(replay.Body, &summary); err != nil {
		return httpapi.SideChatSummary{}, false, internal("decode Side Chat create replay", err)
	}
	return summary, true, nil
}

func saveSideChatCreateOperationReplay(ctx context.Context, tx pgx.Tx, key idempotency.Key, hash []byte, summary httpapi.SideChatSummary) error {
	if key.Key == "" {
		return nil
	}
	replayBody, err := json.Marshal(summary)
	if err != nil {
		return internal("encode Side Chat create replay", err)
	}
	return idempotency.Save(ctx, tx, key, hash, idempotency.Record{
		ResourceID: summary.Id,
		Status:     http.StatusCreated,
		Body:       replayBody,
	})
}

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
