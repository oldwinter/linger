package workitem

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomattention"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type workItemChangedPayload struct {
	Kind       string `json:"kind"`
	WorkItemID string `json:"work_item_id"`
	Version    int64  `json:"version"`
}

// ChangeEventContext is the stable Work Item identity needed to append its Room Event.
type ChangeEventContext struct {
	TenantID     string
	WorkItemID   string
	OriginRoomID *string
	Version      int64
	// ExtraDirectRoomIDs names any additional Direct Rooms (such as a recently
	// unassigned specialist Agent's Direct Room) that should also receive a
	// work_item.changed Room Event.
	ExtraDirectRoomIDs []string
}

// AppendChangedRoomEvent records a Work Item change in its Origin Room
// transaction and notifies Sponsor-owned assignee Direct Rooms so open
// specialist Direct Rooms refresh live. It returns the Origin Room's sequence,
// or 0 without an Origin Room.
func AppendChangedRoomEvent(ctx context.Context, queries *store.Queries, change ChangeEventContext, actorID string) (int64, error) {
	originRoomID := ""
	if change.OriginRoomID != nil {
		originRoomID = *change.OriginRoomID
	}
	extraRooms := nonNilStrings(change.ExtraDirectRoomIDs)
	// Lock the Origin Room, linked Rooms, and assignee Direct Rooms together in
	// canonical room ID order before allocating any Room Event sequence.
	if err := queries.LockWorkItemDeliveryRoomsWithDirect(ctx, store.LockWorkItemDeliveryRoomsWithDirectParams{
		TenantID: change.TenantID, OriginRoomID: originRoomID, ExtraRoomIds: extraRooms, WorkItemID: change.WorkItemID,
	}); err != nil {
		return 0, err
	}
	assigneeDirectRooms, err := queries.ListWorkItemAssigneeDirectRooms(ctx, store.ListWorkItemAssigneeDirectRoomsParams{
		WorkItemID: change.WorkItemID, TenantID: change.TenantID,
	})
	if err != nil {
		return 0, err
	}
	directRoomIDs := mergeDistinctDirectRoomIDs(originRoomID, assigneeDirectRooms, extraRooms)
	payload := workItemChangedPayload{
		Kind: "work_item.changed", WorkItemID: change.WorkItemID, Version: change.Version,
	}

	var originSeq int64
	if change.OriginRoomID != nil {
		originSeq, err = roomevent.Append(ctx, queries, roomevent.Input{
			TenantID: change.TenantID, RoomID: *change.OriginRoomID, EventType: "work_item.changed",
			ActorID: actorID, ResourceID: change.WorkItemID, Payload: payload,
		})
		if err != nil {
			return 0, err
		}
	}
	for _, directRoomID := range directRoomIDs {
		directSeq, appendErr := roomevent.Append(ctx, queries, roomevent.Input{
			TenantID: change.TenantID, RoomID: directRoomID, EventType: "work_item.changed",
			ActorID: actorID, ResourceID: change.WorkItemID, Payload: payload,
		})
		if errors.Is(appendErr, pgx.ErrNoRows) {
			continue
		}
		if appendErr != nil {
			return 0, appendErr
		}
		if err := roomattention.AppendForTenantHumans(ctx, queries, roomattention.RoomSummaryUpdate{
			TenantID: change.TenantID, RoomID: directRoomID, RoomSeq: directSeq, Reason: "work_item.changed",
		}); err != nil {
			return 0, err
		}
	}
	return originSeq, nil
}

// appendChangedEvents records the change in the Origin Room and refreshes each
// Tenant Human's summary of it; without an Origin Room the Tenant's Work Item
// list changes instead.
func appendChangedEvents(ctx context.Context, queries *store.Queries, item Item, actorID string) error {
	return appendChangedEventsWithExtraDirectRooms(ctx, queries, item, actorID, nil)
}

func appendChangedEventsWithExtraDirectRooms(
	ctx context.Context,
	queries *store.Queries,
	item Item,
	actorID string,
	extraDirectRoomIDs []string,
) error {
	roomSeq, err := AppendChangedRoomEvent(ctx, queries, ChangeEventContext{
		TenantID: item.TenantID, WorkItemID: item.ID, OriginRoomID: item.OriginRoomID,
		Version: item.Version, ExtraDirectRoomIDs: extraDirectRoomIDs,
	}, actorID)
	if err != nil {
		return err
	}
	if roomSeq == 0 {
		return account.FanoutTenantAccountDeliveries(ctx, queries, item.TenantID, "tenant.work-items.changed", map[string]string{
			"kind": "tenant.work-items.changed", "tenant_id": item.TenantID,
		})
	}
	return roomattention.AppendForTenantHumans(ctx, queries, roomattention.RoomSummaryUpdate{
		TenantID: item.TenantID, RoomID: *item.OriginRoomID, RoomSeq: roomSeq, Reason: "work_item.changed",
	})
}

func appendProjectionChangedRoomEventsForRecordWithExtraDirectRooms(
	ctx context.Context,
	queries *store.Queries,
	record store.WorkItem,
	actorID string,
	extraDirectRoomIDs []string,
) error {
	refreshed, err := queries.GetTypedCardWorkItem(ctx, record.ID)
	if err != nil {
		return err
	}
	item, err := LoadItem(ctx, queries, refreshed)
	if err != nil {
		return err
	}
	return appendChangedEventsWithExtraDirectRooms(ctx, queries, item, actorID, extraDirectRoomIDs)
}

func mergeDistinctDirectRoomIDs(excludeRoomID string, lists ...[]string) []string {
	seen := map[string]struct{}{}
	out := []string{}
	for _, list := range lists {
		for _, roomID := range list {
			if roomID == "" || roomID == excludeRoomID {
				continue
			}
			if _, exists := seen[roomID]; exists {
				continue
			}
			seen[roomID] = struct{}{}
			out = append(out, roomID)
		}
	}
	slices.Sort(out)
	return out
}

func nonNilStrings(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

func lookupAgentSponsorDirectRoom(ctx context.Context, queries *store.Queries, tenantID, agentActorID string) ([]string, error) {
	roomID, err := queries.GetAgentSponsorDirectRoom(ctx, store.GetAgentSponsorDirectRoomParams{
		TenantID: tenantID, AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return []string{roomID}, nil
}
