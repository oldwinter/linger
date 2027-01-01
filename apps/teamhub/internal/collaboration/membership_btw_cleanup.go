package collaboration

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type btwSideChatCleanupPlan struct {
	ownedIDs  []string
	memberIDs []string
}

func loadBtwSideChatCleanupPlan(
	ctx context.Context,
	queries *store.Queries,
	parentRoomID, targetActorID string,
) (btwSideChatCleanupPlan, error) {
	rows, err := queries.ListActiveBtwSideChatIDsByParentRoomAndMember(ctx, store.ListActiveBtwSideChatIDsByParentRoomAndMemberParams{
		ActorID:      targetActorID,
		ParentRoomID: parentRoomID,
	})
	if err != nil {
		return btwSideChatCleanupPlan{}, err
	}
	var plan btwSideChatCleanupPlan
	for _, row := range rows {
		if row.OwnedByActor {
			plan.ownedIDs = append(plan.ownedIDs, row.ID)
		} else {
			plan.memberIDs = append(plan.memberIDs, row.ID)
		}
	}
	return plan, nil
}

func (p btwSideChatCleanupPlan) allIDs() []string {
	if len(p.ownedIDs) == 0 && len(p.memberIDs) == 0 {
		return nil
	}
	combined := make([]string, 0, len(p.ownedIDs)+len(p.memberIDs))
	combined = append(combined, p.ownedIDs...)
	combined = append(combined, p.memberIDs...)
	return slices.Compact(slices.Sorted(slices.Values(combined)))
}

// lockAndRefreshBtwSideChatCleanupPlan acquires child room-membership locks
// under the already-held parent room-membership lock, unconditionally refreshes
// the /btw cleanup plan afterward, and locks any newly discovered /btw child
// Rooms in canonical sorted order before returning the settled plan and full
// sorted child lock set.
func lockAndRefreshBtwSideChatCleanupPlan(
	ctx context.Context,
	queries *store.Queries,
	parentRoomID, targetActorID string,
	sideChatIDs []string,
) (btwSideChatCleanupPlan, []string, error) {
	btwPlan, err := loadBtwSideChatCleanupPlan(ctx, queries, parentRoomID, targetActorID)
	if err != nil {
		return btwSideChatCleanupPlan{}, nil, err
	}
	lockedChildren := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(sideChatIDs), btwPlan.allIDs()...))))
	if len(lockedChildren) > 0 {
		if err := roomcreation.LockMemberships(ctx, queries, lockedChildren...); err != nil {
			return btwSideChatCleanupPlan{}, nil, err
		}
	}
	for {
		btwPlan, err = loadBtwSideChatCleanupPlan(ctx, queries, parentRoomID, targetActorID)
		if err != nil {
			return btwSideChatCleanupPlan{}, nil, err
		}
		var missing []string
		for _, id := range btwPlan.allIDs() {
			if _, found := slices.BinarySearch(lockedChildren, id); !found {
				missing = append(missing, id)
			}
		}
		if len(missing) == 0 {
			break
		}
		if err := roomcreation.LockMemberships(ctx, queries, missing...); err != nil {
			return btwSideChatCleanupPlan{}, nil, err
		}
		lockedChildren = slices.Compact(slices.Sorted(slices.Values(append(lockedChildren, missing...))))
	}
	childLockIDs := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(sideChatIDs), btwPlan.allIDs()...))))
	return btwPlan, childLockIDs, nil
}

func loadOwnedBtwMemberPairs(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	ownedBtwIDs []string,
) ([]roomDeletionMemberPair, []string, error) {
	if len(ownedBtwIDs) == 0 {
		return nil, nil, nil
	}
	candidates, err := listRoomMembersForDeletionInBatches(ctx, queries, tenantID, ownedBtwIDs)
	if err != nil {
		return nil, nil, err
	}
	pairs := make([]roomDeletionMemberPair, 0, len(candidates))
	actorIDs := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		pairs = append(pairs, roomDeletionMemberPair{
			roomID:  candidate.RoomID,
			actorID: candidate.ActorID,
		})
		actorIDs = append(actorIDs, candidate.ActorID)
	}
	return pairs, actorIDs, nil
}

func terminateOwnedBtwSideChatsInTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	callerActorID string,
	ownedBtwIDs []string,
	membersByRoom map[string][]store.GetRoomMemberForUpdateRow,
) error {
	if len(ownedBtwIDs) == 0 {
		return nil
	}
	startedAt := time.Now().UTC()
	sortedIDs := slices.Compact(slices.Sorted(slices.Values(ownedBtwIDs)))
	for _, btwID := range sortedIDs {
		if _, err := queries.BeginRoomDeletion(ctx, store.BeginRoomDeletionParams{
			DeletionStartedAt:        pgtype.Timestamptz{Time: startedAt, Valid: true},
			DeletionStartedByActorID: callerActorID,
			RoomID:                   btwID,
		}); err != nil {
			return err
		}
		for _, member := range membersByRoom[btwID] {
			if err := revokeRoomMemberForDeletedRoom(ctx, tx, queries, member, callerActorID); err != nil {
				return err
			}
		}
		finalized, err := roomcreation.FinalizeDeletion(ctx, tx, btwID, startedAt)
		if err != nil {
			return err
		}
		if !finalized {
			return errors.New("btw side-chat deletion did not finalize")
		}
	}
	return nil
}
