package collaboration

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// RoomQueuedMessages lists unclaimed queued Human conversation Messages waiting
// for an Agent in the Room or Thread, oldest first, aggregated across target
// Agents. It reports pgx.ErrNoRows when the Account cannot access the Room.
func (s *Service) RoomQueuedMessages(ctx context.Context, accountID, roomID string) ([]httpapi.RoomQueuedMessage, error) {
	if _, err := s.AuthorizedRoom(ctx, accountID, roomID); err != nil {
		return nil, err
	}
	rows, err := s.queries.ListRoomQueuedMessagesForAccount(ctx, store.ListRoomQueuedMessagesForAccountParams{
		AccountID: accountID,
		RoomID:    roomID,
	})
	if err != nil {
		return nil, internal("load Room queued Messages", err)
	}
	items := make([]httpapi.RoomQueuedMessage, 0, len(rows))
	indexByMessage := make(map[string]int, len(rows))
	for _, row := range rows {
		idx, exists := indexByMessage[row.MessageID]
		if !exists {
			idx = len(items)
			indexByMessage[row.MessageID] = idx
			var target *string
			if row.TargetComputerID != "" {
				target = &row.TargetComputerID
			}
			items = append(items, httpapi.RoomQueuedMessage{
				MessageId:        row.MessageID,
				TargetComputerId: target,
				RoomId:           row.RoomID,
				RawMessage:       row.RawMessage,
				Author: httpapi.ActorRef{
					Id:          row.AuthorID,
					TenantId:    row.TenantID,
					Kind:        httpapi.ActorKind(row.AuthorKind),
					DisplayName: row.AuthorDisplayName,
				},
				TargetAgents: []httpapi.ActorRef{},
				RunIds:       []string{},
				CanSteer:     false,
				CreatedAt:    row.CreatedAt.Time,
			})
		}
		item := &items[idx]
		if !slices.ContainsFunc(item.TargetAgents, func(agent httpapi.ActorRef) bool {
			return agent.Id == row.AgentID
		}) {
			item.TargetAgents = append(item.TargetAgents, httpapi.ActorRef{
				Id:          row.AgentID,
				TenantId:    row.TenantID,
				Kind:        httpapi.ActorKind(row.AgentKind),
				DisplayName: row.AgentDisplayName,
			})
		}
		if !slices.Contains(item.RunIds, row.RunID) {
			item.RunIds = append(item.RunIds, row.RunID)
		}
		if row.HasRunningRun {
			item.CanSteer = true
		}
	}
	return items, nil
}

// RoomQueuedMessageAuthority resolves whether the Account can see and control
// (author or Room owner) the named Human conversation Message in the Room or
// Thread. It reports pgx.ErrNoRows when the Room or Message is not accessible.
func (s *Service) RoomQueuedMessageAuthority(ctx context.Context, accountID, roomID, messageID string) (store.GetRoomQueuedMessageControlAuthorityRow, error) {
	row, err := s.queries.GetRoomQueuedMessageControlAuthority(ctx, store.GetRoomQueuedMessageControlAuthorityParams{
		AccountID: accountID,
		MessageID: messageID,
		RoomID:    roomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.GetRoomQueuedMessageControlAuthorityRow{}, err
	}
	if err != nil {
		return store.GetRoomQueuedMessageControlAuthorityRow{}, internal("authorize Room queued Message control", err)
	}
	return row, nil
}
