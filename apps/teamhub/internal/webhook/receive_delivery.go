package webhook

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func lockWebhookEndpointAuthorizedForShareTx(ctx context.Context, queries *store.Queries, ep Endpoint) error {
	authorized, err := queries.LockWebhookEndpointAuthorizedForShare(ctx, store.LockWebhookEndpointAuthorizedForShareParams{
		ID:           ep.ID,
		TenantID:     ep.TenantID,
		OwnerActorID: ep.OwnerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !authorized) {
		return ErrDisabled
	}
	return err
}

func optionalTextMatchesPtr(text pgtype.Text, ptr *string) bool {
	want := ""
	if ptr != nil {
		want = strings.TrimSpace(*ptr)
	}
	got := ""
	if text.Valid {
		got = strings.TrimSpace(text.String)
	}
	return got == want
}

func (s *Service) deliverToTargetRoom(ctx context.Context, ep Endpoint, deliveryID string, parsed parsedWebhook) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	// Acquire FOR SHARE on webhook_endpoints BEFORE Room/Message/Agent locks to
	// match SettleEndpointsTx's canonical lock order and fail closed if the
	// endpoint was concurrently deleted, disabled, disconnected, or retargeted.
	if err := lockWebhookEndpointAuthorizedForShareTx(ctx, queries, ep); err != nil {
		return "", err
	}
	currentRow, err := queries.GetWebhookEndpointByID(ctx, ep.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrDisabled
	}
	if err != nil {
		return "", err
	}
	if !optionalTextMatchesPtr(currentRow.TargetRoomID, ep.TargetRoomID) ||
		!optionalTextMatchesPtr(currentRow.TargetAgentID, ep.TargetAgentID) {
		return "", ErrDisabled
	}

	if _, roomErr := queries.ValidateWebhookTargetRoom(ctx, store.ValidateWebhookTargetRoomParams{
		RoomID:       *ep.TargetRoomID,
		TenantID:     ep.TenantID,
		OwnerActorID: ep.OwnerActorID,
	}); roomErr != nil {
		return "", roomErr
	}
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: ep.OwnerActorID, TenantID: ep.TenantID})
	if err != nil {
		return "", err
	}
	segments := []messagecreation.Segment{}
	kind := "conversation"
	if ep.TargetAgentID != nil && strings.TrimSpace(*ep.TargetAgentID) != "" {
		targetAgentID := strings.TrimSpace(*ep.TargetAgentID)
		if _, memberErr := queries.ValidateWebhookTargetAgent(ctx, store.ValidateWebhookTargetAgentParams{
			AgentActorID: targetAgentID,
			TenantID:     ep.TenantID,
			RoomID:       pgtype.Text{String: *ep.TargetRoomID, Valid: true},
		}); memberErr != nil {
			return "", memberErr
		}
		agent, agentErr := queries.GetActor(ctx, store.GetActorParams{ID: targetAgentID, TenantID: ep.TenantID})
		if agentErr != nil || agent.Kind != "agent" {
			return "", ErrInvalid
		}
		segments = append(segments,
			messagecreation.Segment{Type: "reference", Content: "@" + agent.DisplayName, Target: agent.ID, TargetType: "agent"},
			messagecreation.Segment{Type: "text", Content: " [Inbound webhook event]\n" + parsed.Event.Summary},
		)
		kind = "agent_runtime"
	}
	if len(segments) == 0 {
		segments = []messagecreation.Segment{
			{Type: "text", Content: "[Inbound webhook event]\n" + parsed.Event.Summary},
		}
	}
	content, err := messagecreation.Normalize(segments)
	if err != nil {
		return "", err
	}
	created, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID:        ep.TenantID,
		RoomID:          *ep.TargetRoomID,
		Author:          author,
		Content:         content,
		Kind:            kind,
		DeliveryMode:    "queue",
		ExternalTrigger: true,
	})
	if err != nil {
		return "", err
	}
	if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "routed_room", http.StatusAccepted, ""); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return created.Message.ID, nil
}
