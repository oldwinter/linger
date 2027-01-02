package collaboration

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrRoomParticipationLeft reports a Human who left the Room.
var ErrRoomParticipationLeft = errors.New("rejoin the Room before sending messages")

// SetRoomParticipation leaves or rejoins an ordinary Room. Repeating the
// current status changes nothing. Leaving atomically isolates the caller's
// AnotherMe Agents in the Room and its active child Side Chats; rejoining
// clears left_at, advances membership event floors so departure-gap events
// never backfill to AnotherMe, and reactivates suspended Meta Contexts.
func (s *Service) SetRoomParticipation(ctx context.Context, accountID, roomID string, input httpapi.RoomParticipationRequest) (httpapi.Room, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.Room{}, err
	}
	defer tx.Rollback(ctx)
	model, err := s.setRoomParticipationTx(ctx, tx, accountID, roomID, input)
	if err != nil {
		return httpapi.Room{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.Room{}, err
	}
	return model, nil
}

func (s *Service) setRoomParticipationTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, roomID string,
	input httpapi.RoomParticipationRequest,
) (httpapi.Room, error) {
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
		if err := applyRoomParticipationChangeTx(ctx, tx, queries, room, caller, input.Status, nextLeft); err != nil {
			return httpapi.Room{}, err
		}
	}
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: room.CreatedByActorID, TenantID: room.TenantID})
	if err != nil {
		return httpapi.Room{}, err
	}
	model := roomModel(room, creator)
	model.Participation = &input.Status
	return model, nil
}

func applyRoomParticipationChangeTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	room store.Room,
	caller store.Actor,
	status httpapi.RoomParticipationStatus,
	nextLeft bool,
) error {
	childSideChatIDs, err := queries.ListActiveSideChatIDsForParticipation(ctx, store.ListActiveSideChatIDsForParticipationParams{
		ParentRoomID: room.ID,
		HumanActorID: caller.ID,
	})
	if err != nil {
		return err
	}
	if len(childSideChatIDs) > 0 {
		if err := roomcreation.LockMemberships(ctx, queries, childSideChatIDs...); err != nil {
			return err
		}
	}
	anotherMeIDs, err := queries.ListHumanAnotherMeActorIDs(ctx, store.ListHumanAnotherMeActorIDsParams{
		TenantID:     room.TenantID,
		HumanActorID: caller.ID,
	})
	if err != nil {
		return err
	}
	anotherMeIDs = slices.Compact(slices.Sorted(slices.Values(anotherMeIDs)))
	if len(anotherMeIDs) > 0 {
		if err := tenantmembership.LockAgents(ctx, queries, anotherMeIDs...); err != nil {
			return err
		}
	}
	allScopeRoomIDs := slices.Compact(slices.Sorted(slices.Values(append([]string{room.ID}, childSideChatIDs...))))
	lockedByAgent := make(map[string][]store.GetRoomMemberForUpdateRow, len(anotherMeIDs))
	if len(anotherMeIDs) > 0 {
		for _, rID := range allScopeRoomIDs {
			for _, agentID := range anotherMeIDs {
				locked, lockErr := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
					RoomID: rID, ActorID: agentID,
				})
				if errors.Is(lockErr, pgx.ErrNoRows) {
					continue
				}
				if lockErr != nil {
					return lockErr
				}
				lockedByAgent[agentID] = append(lockedByAgent[agentID], locked)
			}
		}
		if err := agentruntimestate.LockRoomMembershipContexts(ctx, queries, anotherMeIDs, allScopeRoomIDs); err != nil {
			return err
		}
	}
	// Acquire delivery Room row locks unconditionally before Document locks so
	// both leave and rejoin paths preserve canonical lock order
	// (rooms FOR NO KEY UPDATE -> documents -> lock_document_event_scopes).
	childThreads, threadErr := queries.ListActiveChildThreadIDsByParentRooms(ctx, store.ListActiveChildThreadIDsByParentRoomsParams{
		TenantID:      room.TenantID,
		ParentRoomIds: allScopeRoomIDs,
	})
	if threadErr != nil {
		return threadErr
	}
	lockDeliveryIDs := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(allScopeRoomIDs), childThreads...))))
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: room.TenantID,
		RoomIds:  lockDeliveryIDs,
	}); err != nil {
		return err
	}
	if err := document.LockRoomScopeBoundDocuments(ctx, tx, room.TenantID, allScopeRoomIDs); err != nil {
		return err
	}
	seq, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID: room.TenantID, RoomID: room.ID, EventType: "room.participation.changed",
		ActorID: caller.ID, ResourceID: caller.ID,
		Payload: map[string]any{"kind": "room.participation.changed", "actor_id": caller.ID, "status": status},
	})
	if err != nil {
		return err
	}
	if err := setActorParticipationStates(ctx, queries, room.ID, caller.ID, caller.ID, seq, nextLeft, true); err != nil {
		return err
	}
	if !nextLeft {
		if err := queries.RefreshRoomMemberJoinedAtForParticipation(ctx, store.RefreshRoomMemberJoinedAtForParticipationParams{
			RoomID:       room.ID,
			ActorID:      caller.ID,
			HumanActorID: caller.ID,
		}); err != nil {
			return err
		}
		if err := queries.AdvanceRoomParticipationEventFloors(ctx, store.AdvanceRoomParticipationEventFloorsParams{
			RoomID:       room.ID,
			RoomSeq:      seq,
			ActorID:      caller.ID,
			HumanActorID: caller.ID,
		}); err != nil {
			return err
		}
	}
	for _, agentID := range anotherMeIDs {
		memberships := lockedByAgent[agentID]
		inParent := false
		memberRoomIDs := make([]string, 0, len(memberships))
		for _, m := range memberships {
			memberRoomIDs = append(memberRoomIDs, m.RoomID)
			if m.RoomID == room.ID {
				inParent = true
			}
		}
		if err := setActorParticipationStates(ctx, queries, room.ID, agentID, caller.ID, seq, nextLeft, inParent); err != nil {
			return err
		}
		if nextLeft {
			for _, m := range memberships {
				if err := agentruntimestate.SuspendRoomContextsForMembershipRevocation(ctx, queries, agentID, m.RoomID, m.MembershipEpochID); err != nil {
					return err
				}
			}
			continue
		}
		if len(memberRoomIDs) == 0 {
			continue
		}
		if err := queries.RefreshRoomMemberJoinedAtForParticipation(ctx, store.RefreshRoomMemberJoinedAtForParticipationParams{
			RoomID:       room.ID,
			ActorID:      agentID,
			HumanActorID: caller.ID,
		}); err != nil {
			return err
		}
		if err := queries.AdvanceRoomParticipationEventFloors(ctx, store.AdvanceRoomParticipationEventFloorsParams{
			RoomID:       room.ID,
			RoomSeq:      seq,
			ActorID:      agentID,
			HumanActorID: caller.ID,
		}); err != nil {
			return err
		}
		if err := queries.ReactivateSuspendedMetaContextsForParticipation(ctx, store.ReactivateSuspendedMetaContextsForParticipationParams{
			AgentActorID: agentID,
			RoomIds:      memberRoomIDs,
		}); err != nil {
			return err
		}
	}
	if err := recomputeParticipationDocumentAccessTx(
		ctx, tx, room.TenantID, caller.ID, allScopeRoomIDs, anotherMeIDs, lockedByAgent, nextLeft,
	); err != nil {
		return err
	}
	return nil
}

func recomputeParticipationDocumentAccessTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, callerID string,
	allScopeRoomIDs, anotherMeIDs []string,
	lockedByAgent map[string][]store.GetRoomMemberForUpdateRow,
	nextLeft bool,
) error {
	recompute := document.RecomputeRoomMemberAdmissionAccess
	if nextLeft {
		recompute = document.RecomputeRoomMemberRevocationAccess
	}
	for _, scopeRoomID := range allScopeRoomIDs {
		if err := recompute(ctx, tx, tenantID, scopeRoomID, callerID, callerID); err != nil {
			return err
		}
	}
	for _, agentID := range anotherMeIDs {
		for _, m := range lockedByAgent[agentID] {
			if err := recompute(ctx, tx, tenantID, m.RoomID, agentID, callerID); err != nil {
				return err
			}
		}
	}
	return nil
}

func setActorParticipationStates(
	ctx context.Context,
	queries *store.Queries,
	roomID, actorID, humanActorID string,
	roomSeq int64,
	hasLeft, inParentRoom bool,
) error {
	if inParentRoom {
		if err := queries.SetRoomParticipation(ctx, store.SetRoomParticipationParams{
			RoomID: roomID, ActorID: actorID, RoomSeq: roomSeq, HasLeft: hasLeft,
		}); err != nil {
			return err
		}
		if err := queries.SetThreadParticipationReadStates(ctx, store.SetThreadParticipationReadStatesParams{
			RoomID: roomID, ActorID: actorID, HasLeft: hasLeft,
		}); err != nil {
			return err
		}
	}
	if err := queries.SetSideChatParticipationReadStates(ctx, store.SetSideChatParticipationReadStatesParams{
		RoomID: roomID, ActorID: actorID, HasLeft: hasLeft,
	}); err != nil {
		return err
	}
	return queries.SetBtwSideChatParticipationReadStates(ctx, store.SetBtwSideChatParticipationReadStatesParams{
		ActorID: actorID, HasLeft: hasLeft, RoomID: roomID, HumanActorID: humanActorID,
	})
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
