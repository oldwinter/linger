package collaboration

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrRoomIsWorkRoom reports a Room a Work Item manages.
var ErrRoomIsWorkRoom = errors.New("room is managed by a Work Item")

// PreflightDeleteRoom verifies without mutating state that accountID owns
// roomID inside tenantID and that roomID satisfies every structural deletion
// precondition (not deleting, not a Thread, not a Work Room, not an active
// Direct/Channel Room, and no pending room_creation card decisions).
func (s *Service) PreflightDeleteRoom(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error) {
	room, err := s.queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.Room{}, err
	}
	if room.TenantID != tenantID || room.DeletionStartedAt.Valid {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	if thread, err := s.queries.IsThreadRoom(ctx, roomID); err != nil {
		return httpapi.Room{}, err
	} else if thread {
		return httpapi.Room{}, ErrThreadImmutable
	}
	authority, err := s.queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.Room{}, err
	}
	if authority.Role != string(httpapi.Owner) {
		return httpapi.Room{}, ErrRoomOwnerRequired
	}
	if room.SideChatKind != "btw" {
		direct, err := s.queries.IsDirectRoom(ctx, roomID)
		if err != nil {
			return httpapi.Room{}, err
		}
		channel := false
		if !direct {
			channel, err = s.queries.IsChannelRoom(ctx, roomID)
			if err != nil {
				return httpapi.Room{}, err
			}
		}
		if direct || channel {
			peerNotRevoked, peerErr := s.queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
			if peerErr != nil {
				return httpapi.Room{}, peerErr
			}
			if peerNotRevoked {
				return httpapi.Room{}, ErrDirectRoomImmutable
			}
		}
	}
	if managed, err := s.queries.HasWorkRoomLink(ctx, roomID); err != nil {
		return httpapi.Room{}, err
	} else if managed {
		return httpapi.Room{}, ErrRoomIsWorkRoom
	}
	roomMembers, err := s.queries.ListRoomMembersForDeletion(ctx, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	for _, candidate := range roomMembers {
		hasPendingDecision, pendingErr := s.queries.HasPendingTypedCardDecisionForMember(ctx, store.HasPendingTypedCardDecisionForMemberParams{
			RoomID: roomID, ActorID: candidate.ActorID,
		})
		if pendingErr != nil {
			return httpapi.Room{}, pendingErr
		}
		if hasPendingDecision {
			return httpapi.Room{}, ErrPendingCardDecision
		}
	}
	return s.GetRoom(ctx, accountID, roomID)
}

// DeleteRoom deletes a Room for its owner in its own transaction. A Room
// already deleted is not found.
func (s *Service) DeleteRoom(ctx context.Context, accountID, roomID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := s.DeleteRoomInTx(ctx, tx, accountID, roomID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// DeleteRoomInTx deletes a Room for its owner in the caller's transaction.
func (s *Service) DeleteRoomInTx(ctx context.Context, tx pgx.Tx, accountID, roomID string) error {
	queries := s.queries.WithTx(tx)
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+roomID); err != nil {
		return err
	}
	room, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		return err
	}
	if thread, err := queries.IsThreadRoom(ctx, roomID); err != nil {
		return err
	} else if thread {
		return ErrThreadImmutable
	}
	authority, err := queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return err
	}
	if authority.Role != string(httpapi.Owner) {
		return ErrRoomOwnerRequired
	}
	// Stealth /btw cabins are owner-disposable; active 1:1 Direct Rooms,
	// Channel Rooms, and standard Side Chats stay immutable until their peer
	// Agent is retired.
	if room.SideChatKind != "btw" {
		direct, err := queries.IsDirectRoom(ctx, roomID)
		if err != nil {
			return err
		}
		channel := false
		if !direct {
			channel, err = queries.IsChannelRoom(ctx, roomID)
			if err != nil {
				return err
			}
		}
		if direct || channel {
			// A Direct or Channel Room is immutable while its peer Agent is active or
			// archived (restorable). Once its peer Agent is permanently revoked the
			// Room can never carry another message, so its owner may retire it. A
			// live or archived peer, and a Direct Room between two Humans, stay
			// immutable.
			peerNotRevoked, peerErr := queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
			if peerErr != nil {
				return peerErr
			}
			if peerNotRevoked {
				return ErrDirectRoomImmutable
			}
		}
	}
	if managed, err := queries.HasWorkRoomLink(ctx, roomID); err != nil {
		return err
	} else if managed {
		return ErrRoomIsWorkRoom
	}
	roomMembers, err := queries.ListRoomMembersForDeletion(ctx, roomID)
	if err != nil {
		return err
	}
	// Take every Agent authority lock in canonical Actor order before any
	// room_members row lock so Room deletion obeys the global lock hierarchy
	// (room-membership -> agent-authority -> room_members -> contexts -> rooms).
	agentIDs := make([]string, 0, len(roomMembers))
	for _, candidate := range roomMembers {
		if candidate.ActorKind == "agent" {
			agentIDs = append(agentIDs, candidate.ActorID)
		}
	}
	if err := tenantmembership.LockAgents(ctx, queries, agentIDs...); err != nil {
		return err
	}
	members := make([]store.GetRoomMemberForUpdateRow, 0, len(roomMembers))
	for _, candidate := range roomMembers {
		member, lockErr := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
			RoomID: roomID, ActorID: candidate.ActorID,
		})
		if lockErr != nil {
			return lockErr
		}
		hasPendingDecision, pendingErr := queries.HasPendingTypedCardDecisionForMember(ctx, store.HasPendingTypedCardDecisionForMemberParams{
			RoomID: roomID, ActorID: candidate.ActorID,
		})
		if pendingErr != nil {
			return pendingErr
		}
		if hasPendingDecision {
			return ErrPendingCardDecision
		}
		members = append(members, member)
	}
	// The members' meta Contexts that revocation terminates lock before
	// BeginRoomDeletion updates the rooms row.
	memberIDs := make([]string, 0, len(members))
	for _, member := range members {
		memberIDs = append(memberIDs, member.ActorID)
	}
	if err := agentruntimestate.LockRoomMembershipContexts(ctx, queries, memberIDs, []string{roomID}); err != nil {
		return err
	}
	// The exclusive room-mutation fence is the final commit gate that writers
	// take in shared mode after their own row locks, so it stays right before
	// the rooms write rather than with the leading advisory locks.
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-mutation|"+roomID); err != nil {
		return err
	}
	startedAt := time.Now().UTC()
	if _, err := queries.BeginRoomDeletion(ctx, store.BeginRoomDeletionParams{
		DeletionStartedAt:        pgtype.Timestamptz{Time: startedAt, Valid: true},
		DeletionStartedByActorID: authority.CallerActorID,
		RoomID:                   roomID,
	}); err != nil {
		return err
	}
	for _, member := range members {
		if err := revokeRoomMemberForDeletedRoom(ctx, tx, queries, member, authority.CallerActorID); err != nil {
			return err
		}
	}
	finalized, err := roomcreation.FinalizeDeletion(ctx, tx, roomID, startedAt)
	if err != nil {
		return err
	}
	if !finalized {
		return errors.New("Room deletion did not finalize")
	}
	return nil
}

func revokeRoomMemberForDeletedRoom(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	member store.GetRoomMemberForUpdateRow,
	initiatedByActorID string,
) error {
	return revokeRoomMembership(
		ctx, tx, queries, member, initiatedByActorID,
		agentruntimestate.TerminateRoomContextsForRoomDeletion,
	)
}
