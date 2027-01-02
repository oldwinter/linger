package collaboration

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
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
	if managed, err := hasAnyWorkRoomLinkInBatches(ctx, s.queries, tenantID, checkRoomIDs); err != nil {
		return httpapi.Room{}, err
	} else if managed {
		return httpapi.Room{}, ErrRoomIsWorkRoom
	}
	roomMembers, err := listRoomMembersForDeletionInBatches(ctx, s.queries, tenantID, checkRoomIDs)
	if err != nil {
		return httpapi.Room{}, err
	}
	memberPairs := make([]roomDeletionMemberPair, 0, len(roomMembers))
	for _, candidate := range roomMembers {
		memberPairs = append(memberPairs, roomDeletionMemberPair{
			roomID:  candidate.RoomID,
			actorID: candidate.ActorID,
		})
	}
	if hasPendingDecision, pendingErr := hasAnyPendingTypedCardDecisionInBatches(ctx, s.queries, tenantID, memberPairs); pendingErr != nil {
		return httpapi.Room{}, pendingErr
	} else if hasPendingDecision {
		return httpapi.Room{}, ErrPendingCardDecision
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
	if managed, err := hasAnyWorkRoomLinkInBatches(ctx, queries, room.TenantID, deleteRoomIDs); err != nil {
		return err
	} else if managed {
		return ErrRoomIsWorkRoom
	}
	candidates, listErr := listRoomMembersForDeletionInBatches(ctx, queries, room.TenantID, deleteRoomIDs)
	if listErr != nil {
		return listErr
	}
	agentIDs := make([]string, 0)
	memberPairs := make([]roomDeletionMemberPair, 0, len(candidates))
	for _, candidate := range candidates {
		memberPairs = append(memberPairs, roomDeletionMemberPair{
			roomID:  candidate.RoomID,
			actorID: candidate.ActorID,
		})
		if candidate.ActorKind == "agent" {
			agentIDs = append(agentIDs, candidate.ActorID)
		}
	}
	// Take every Agent authority lock in canonical Actor order before any
	// room_members row lock so Room deletion obeys the global lock hierarchy
	// (room-membership -> agent-authority -> room_members -> contexts -> rooms).
	agentIDs = slices.Compact(slices.Sorted(slices.Values(agentIDs)))
	if err := tenantmembership.LockAgents(ctx, queries, agentIDs...); err != nil {
		return err
	}
	membersByRoom, memberIDs, lockErr := lockRoomMembersForUpdateInBatches(ctx, queries, room.TenantID, memberPairs)
	if lockErr != nil {
		return lockErr
	}
	if hasPendingDecision, pendingErr := hasAnyPendingTypedCardDecisionInBatches(ctx, queries, room.TenantID, memberPairs); pendingErr != nil {
		return pendingErr
	} else if hasPendingDecision {
		return ErrPendingCardDecision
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
	childThreadIDs, threadErr := queries.ListActiveChildThreadIDsByParentRooms(ctx, store.ListActiveChildThreadIDsByParentRoomsParams{
		TenantID:      room.TenantID,
		ParentRoomIds: deleteRoomIDs,
	})
	if threadErr != nil {
		return threadErr
	}
	deliveryRoomIDs := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(deleteRoomIDs), childThreadIDs...))))
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: room.TenantID, RoomIds: deliveryRoomIDs,
	}); err != nil {
		return err
	}
	// Acquire FOR KEY SHARE on bound Documents before advisory Document locks so
	// DeleteRoomMemberForMembershipEpoch (lock_room_member_write_scope) and
	// RecomputeRoomMemberRevocationAccess obey canonical order
	// (rooms -> documents -> lock_document_event_scopes) against concurrent
	// Trash, UpdateMetadata, and CommentService writes.
	if err := document.LockRoomScopeBoundDocuments(ctx, tx, room.TenantID, deleteRoomIDs); err != nil {
		return err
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

const roomDeletionBatchSize = 500

type roomDeletionMemberPair struct {
	roomID  string
	actorID string
}

func uniqueNonEmptyRoomIDs(roomIDs []string) []string {
	if len(roomIDs) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(roomIDs))
	out := make([]string, 0, len(roomIDs))
	for _, id := range roomIDs {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func canonicalRoomDeletionMemberPairs(pairs []roomDeletionMemberPair) []roomDeletionMemberPair {
	if len(pairs) == 0 {
		return nil
	}
	sorted := slices.Clone(pairs)
	slices.SortFunc(sorted, func(left, right roomDeletionMemberPair) int {
		if cmp := strings.Compare(left.roomID, right.roomID); cmp != 0 {
			return cmp
		}
		return strings.Compare(left.actorID, right.actorID)
	})
	return slices.Compact(sorted)
}

func hasAnyWorkRoomLinkInBatches(ctx context.Context, queries *store.Queries, tenantID string, roomIDs []string) (bool, error) {
	unique := uniqueNonEmptyRoomIDs(roomIDs)
	for start := 0; start < len(unique); start += roomDeletionBatchSize {
		end := min(start+roomDeletionBatchSize, len(unique))
		managed, err := queries.HasAnyWorkRoomLinkForRooms(ctx, store.HasAnyWorkRoomLinkForRoomsParams{
			TenantID: tenantID,
			RoomIds:  unique[start:end],
		})
		if err != nil {
			return false, err
		}
		if managed {
			return true, nil
		}
	}
	return false, nil
}

func listRoomMembersForDeletionInBatches(ctx context.Context, queries *store.Queries, tenantID string, roomIDs []string) ([]store.ListRoomMembersForDeletionByRoomsRow, error) {
	unique := uniqueNonEmptyRoomIDs(roomIDs)
	if len(unique) == 0 {
		return nil, nil
	}
	var all []store.ListRoomMembersForDeletionByRoomsRow
	for start := 0; start < len(unique); start += roomDeletionBatchSize {
		end := min(start+roomDeletionBatchSize, len(unique))
		rows, err := queries.ListRoomMembersForDeletionByRooms(ctx, store.ListRoomMembersForDeletionByRoomsParams{
			TenantID: tenantID,
			RoomIds:  unique[start:end],
		})
		if err != nil {
			return nil, err
		}
		all = append(all, rows...)
	}
	return all, nil
}

func hasAnyPendingTypedCardDecisionInBatches(ctx context.Context, queries *store.Queries, tenantID string, pairs []roomDeletionMemberPair) (bool, error) {
	canonical := canonicalRoomDeletionMemberPairs(pairs)
	for start := 0; start < len(canonical); start += roomDeletionBatchSize {
		end := min(start+roomDeletionBatchSize, len(canonical))
		chunk := canonical[start:end]
		roomIDs := make([]string, len(chunk))
		actorIDs := make([]string, len(chunk))
		for i, pair := range chunk {
			roomIDs[i] = pair.roomID
			actorIDs[i] = pair.actorID
		}
		pending, err := queries.HasAnyPendingTypedCardDecisionForRoomMembers(ctx, store.HasAnyPendingTypedCardDecisionForRoomMembersParams{
			RoomIds:  roomIDs,
			ActorIds: actorIDs,
			TenantID: tenantID,
		})
		if err != nil {
			return false, err
		}
		if pending {
			return true, nil
		}
	}
	return false, nil
}

func lockRoomMembersForUpdateInBatches(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	pairs []roomDeletionMemberPair,
) (map[string][]store.GetRoomMemberForUpdateRow, []string, error) {
	canonical := canonicalRoomDeletionMemberPairs(pairs)
	membersByRoom := make(map[string][]store.GetRoomMemberForUpdateRow)
	memberIDs := make([]string, 0, len(canonical))
	for start := 0; start < len(canonical); start += roomDeletionBatchSize {
		end := min(start+roomDeletionBatchSize, len(canonical))
		chunk := canonical[start:end]
		roomIDs := make([]string, len(chunk))
		actorIDs := make([]string, len(chunk))
		for i, pair := range chunk {
			roomIDs[i] = pair.roomID
			actorIDs[i] = pair.actorID
		}
		rows, err := queries.ListRoomMembersForUpdateByPairs(ctx, store.ListRoomMembersForUpdateByPairsParams{
			RoomIds:  roomIDs,
			ActorIds: actorIDs,
			TenantID: tenantID,
		})
		if err != nil {
			return nil, nil, err
		}
		if len(rows) != len(chunk) {
			return nil, nil, pgx.ErrNoRows
		}
		for _, row := range rows {
			member := store.GetRoomMemberForUpdateRow(row)
			membersByRoom[row.RoomID] = append(membersByRoom[row.RoomID], member)
			memberIDs = append(memberIDs, row.ActorID)
		}
	}
	return membersByRoom, memberIDs, nil
}
