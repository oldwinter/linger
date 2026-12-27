package collaboration

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrRoomParticipationLeft reports a Human who left the Room.
var ErrRoomParticipationLeft = errors.New("rejoin the Room before sending messages")

// SetRoomParticipation leaves or rejoins an ordinary Room. Repeating the
// current status changes nothing.
func (s *Service) SetRoomParticipation(ctx context.Context, accountID, roomID string, input httpapi.RoomParticipationRequest) (httpapi.Room, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.Room{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if err := roomcreation.LockMembership(ctx, queries, roomID); err != nil {
		return httpapi.Room{}, err
	}
	room, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		return httpapi.Room{}, err
	}
	if room.DeletionStartedAt.Valid {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	if err := rejectImmutableRoomSubtype(ctx, queries, roomID); err != nil {
		return httpapi.Room{}, err
	}
	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{TenantID: room.TenantID, AccountID: textValue(accountID)})
	if err != nil {
		return httpapi.Room{}, err
	}
	hasLeft, err := queries.GetRoomParticipationForAccount(ctx, store.GetRoomParticipationForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		return httpapi.Room{}, err
	}
	nextLeft := input.Status == "left"
	if hasLeft.Bool != nextLeft {
		seq, err := roomevent.Append(ctx, queries, roomevent.Input{
			TenantID: room.TenantID, RoomID: roomID, EventType: "room.participation.changed",
			ActorID: caller.ID, ResourceID: caller.ID,
			Payload: map[string]any{"kind": "room.participation.changed", "actor_id": caller.ID, "status": input.Status},
		})
		if err != nil {
			return httpapi.Room{}, err
		}
		if err := queries.SetRoomParticipation(ctx, store.SetRoomParticipationParams{RoomID: roomID, ActorID: caller.ID, RoomSeq: seq, HasLeft: nextLeft}); err != nil {
			return httpapi.Room{}, err
		}
		if err := queries.SetThreadParticipationReadStates(ctx, store.SetThreadParticipationReadStatesParams{RoomID: roomID, ActorID: caller.ID, HasLeft: nextLeft}); err != nil {
			return httpapi.Room{}, err
		}
		if err := queries.SetSideChatParticipationReadStates(ctx, store.SetSideChatParticipationReadStatesParams{RoomID: roomID, ActorID: caller.ID, HasLeft: nextLeft}); err != nil {
			return httpapi.Room{}, err
		}
	}
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: room.CreatedByActorID, TenantID: room.TenantID})
	if err != nil {
		return httpapi.Room{}, err
	}
	model := roomModel(room, creator)
	model.Participation = &input.Status
	if err := tx.Commit(ctx); err != nil {
		return httpapi.Room{}, err
	}
	return model, nil
}

// CanParticipateInRoom rechecks active membership before exposing local
// observations or accepting a pending decision for that Room.
func (s *Service) CanParticipateInRoom(ctx context.Context, accountID, roomID string) bool {
	return roomParticipationAllowed(ctx, s.queries, accountID, roomID)
}

// CanParticipateInRooms rechecks active membership across a batch of Rooms in
// a single query and returns the subset of Room IDs the Account may observe.
func (s *Service) CanParticipateInRooms(ctx context.Context, accountID string, roomIDs []string) map[string]bool {
	if s == nil || s.queries == nil || accountID == "" || len(roomIDs) == 0 {
		return map[string]bool{}
	}
	unique := make([]string, 0, len(roomIDs))
	seen := make(map[string]struct{}, len(roomIDs))
	for _, roomID := range roomIDs {
		if roomID == "" {
			continue
		}
		if _, dup := seen[roomID]; dup {
			continue
		}
		seen[roomID] = struct{}{}
		unique = append(unique, roomID)
	}
	if len(unique) == 0 {
		return map[string]bool{}
	}
	rows, err := s.queries.ListParticipatingRoomsForAccount(ctx, store.ListParticipatingRoomsForAccountParams{
		AccountID: textValue(accountID),
		RoomIds:   unique,
	})
	if err != nil {
		return map[string]bool{}
	}
	allowed := make(map[string]bool, len(rows))
	for _, roomID := range rows {
		allowed[roomID] = true
	}
	return allowed
}

func roomParticipationAllowed(ctx context.Context, queries *store.Queries, accountID, roomID string) bool {
	left, err := queries.GetRoomParticipationForAccount(ctx, store.GetRoomParticipationForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	return err == nil && left.Valid && !left.Bool
}
