package collaboration

import (
	"context"
	"errors"
	"slices"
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
		if room.SideChatOfRoomID.Valid {
			direct, err := s.queries.IsDirectRoom(ctx, roomID)
			if err != nil {
				return httpapi.Room{}, err
			}
			if !direct {
				return httpapi.Room{}, ErrDirectRoomImmutable
			}
			peerNotRevoked, peerErr := s.queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
			if peerErr != nil {
				return httpapi.Room{}, peerErr
			}
			if peerNotRevoked {
				return httpapi.Room{}, ErrDirectRoomImmutable
			}
		} else {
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
	}
	checkRoomIDs := []string{roomID}
	if !room.SideChatOfRoomID.Valid {
		childSideChatIDs, childErr := s.queries.ListLiveChildSideChatIDsByParentRoom(ctx, roomID)
		if childErr != nil {
			return httpapi.Room{}, childErr
		}
		checkRoomIDs = append(checkRoomIDs, childSideChatIDs...)
	}
	for _, checkRoomID := range checkRoomIDs {
		if managed, err := s.queries.HasWorkRoomLink(ctx, checkRoomID); err != nil {
			return httpapi.Room{}, err
		} else if managed {
			return httpapi.Room{}, ErrRoomIsWorkRoom
		}
		roomMembers, err := s.queries.ListRoomMembersForDeletion(ctx, checkRoomID)
		if err != nil {
			return httpapi.Room{}, err
		}
		for _, candidate := range roomMembers {
			hasPendingDecision, pendingErr := s.queries.HasPendingTypedCardDecisionForMember(ctx, store.HasPendingTypedCardDecisionForMemberParams{
				RoomID: checkRoomID, ActorID: candidate.ActorID,
			})
			if pendingErr != nil {
				return httpapi.Room{}, pendingErr
			}
			if hasPendingDecision {
				return httpapi.Room{}, ErrPendingCardDecision
			}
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
	// Channel Rooms, and standard Side Chats stay immutable (Group Side Chats
	// are archived rather than directly deleted, and cascade when their parent
	// Group Room is deleted).
	if room.SideChatKind != "btw" {
		if room.SideChatOfRoomID.Valid {
			direct, err := queries.IsDirectRoom(ctx, roomID)
			if err != nil {
				return err
			}
			if !direct {
				return ErrDirectRoomImmutable
			}
			peerNotRevoked, peerErr := queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
			if peerErr != nil {
				return peerErr
			}
			if peerNotRevoked {
				return ErrDirectRoomImmutable
			}
		} else {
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
	}
	var childSideChatIDs []string
	if !room.SideChatOfRoomID.Valid {
		childSideChatIDs, err = queries.ListLiveChildSideChatIDsByParentRoom(ctx, roomID)
		if err != nil {
			return err
		}
		if len(childSideChatIDs) > 0 {
			if err := roomcreation.LockMemberships(ctx, queries, childSideChatIDs...); err != nil {
				return err
			}
		}
	}
	deleteRoomIDs := append([]string{roomID}, childSideChatIDs...)
	roomCandidates := make(map[string][]store.ListRoomMembersForDeletionRow, len(deleteRoomIDs))
	agentIDs := make([]string, 0)
	for _, deleteRoomID := range deleteRoomIDs {
		if managed, err := queries.HasWorkRoomLink(ctx, deleteRoomID); err != nil {
			return err
		} else if managed {
			return ErrRoomIsWorkRoom
		}
		candidates, listErr := queries.ListRoomMembersForDeletion(ctx, deleteRoomID)
		if listErr != nil {
			return listErr
		}
		roomCandidates[deleteRoomID] = candidates
		for _, candidate := range candidates {
			if candidate.ActorKind == "agent" {
				agentIDs = append(agentIDs, candidate.ActorID)
			}
		}
	}
	// Take every Agent authority lock in canonical Actor order before any
	// room_members row lock so Room deletion obeys the global lock hierarchy
	// (room-membership -> agent-authority -> room_members -> contexts -> rooms).
	agentIDs = slices.Compact(slices.Sorted(slices.Values(agentIDs)))
	if err := tenantmembership.LockAgents(ctx, queries, agentIDs...); err != nil {
		return err
	}
	membersByRoom := make(map[string][]store.GetRoomMemberForUpdateRow, len(deleteRoomIDs))
	memberIDs := make([]string, 0)
	for _, deleteRoomID := range deleteRoomIDs {
		candidates := roomCandidates[deleteRoomID]
		members := make([]store.GetRoomMemberForUpdateRow, 0, len(candidates))
		for _, candidate := range candidates {
			member, lockErr := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
				RoomID: deleteRoomID, ActorID: candidate.ActorID,
			})
			if lockErr != nil {
				return lockErr
			}
			hasPendingDecision, pendingErr := queries.HasPendingTypedCardDecisionForMember(ctx, store.HasPendingTypedCardDecisionForMemberParams{
				RoomID: deleteRoomID, ActorID: candidate.ActorID,
			})
			if pendingErr != nil {
				return pendingErr
			}
			if hasPendingDecision {
				return ErrPendingCardDecision
			}
			members = append(members, member)
			memberIDs = append(memberIDs, member.ActorID)
		}
		membersByRoom[deleteRoomID] = members
	}
	// The members' meta Contexts that revocation terminates lock before
	// BeginRoomDeletion updates the rooms row.
	memberIDs = slices.Compact(slices.Sorted(slices.Values(memberIDs)))
	if err := agentruntimestate.LockRoomMembershipContexts(ctx, queries, memberIDs, deleteRoomIDs); err != nil {
		return err
	}
	// The exclusive room-mutation fence is the final commit gate that writers
	// take in shared mode after their own row locks, so it stays right before
	// the rooms write rather than with the leading advisory locks.
	sortedMutationIDs := slices.Clone(deleteRoomIDs)
	slices.Sort(sortedMutationIDs)
	for _, deleteRoomID := range sortedMutationIDs {
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-mutation|"+deleteRoomID); err != nil {
			return err
		}
	}
	if len(deleteRoomIDs) > 1 {
		if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
			TenantID: room.TenantID, RoomIds: deleteRoomIDs,
		}); err != nil {
			return err
		}
	}
	startedAt := time.Now().UTC()
	// Delete child Side Chats before finalizing the parent Room so no live
	// orphan Side Chat can remain once the parent Room is marked deleted.
	executionOrder := append(slices.Clone(childSideChatIDs), roomID)
	for _, deleteRoomID := range executionOrder {
		if _, err := queries.BeginRoomDeletion(ctx, store.BeginRoomDeletionParams{
			DeletionStartedAt:        pgtype.Timestamptz{Time: startedAt, Valid: true},
			DeletionStartedByActorID: authority.CallerActorID,
			RoomID:                   deleteRoomID,
		}); err != nil {
			return err
		}
		for _, member := range membersByRoom[deleteRoomID] {
			if err := revokeRoomMemberForDeletedRoom(ctx, tx, queries, member, authority.CallerActorID); err != nil {
				return err
			}
		}
		finalized, err := roomcreation.FinalizeDeletion(ctx, tx, deleteRoomID, startedAt)
		if err != nil {
			return err
		}
		if !finalized {
			return errors.New("Room deletion did not finalize")
		}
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
