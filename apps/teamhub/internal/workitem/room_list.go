package workitem

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type roomWorkItemsStore interface {
	GetRoomForAccount(ctx context.Context, arg store.GetRoomForAccountParams) (store.Room, error)
	GetHumanActor(ctx context.Context, arg store.GetHumanActorParams) (store.Actor, error)
	GetOwnedActiveAgentForRoomWorkItems(ctx context.Context, arg store.GetOwnedActiveAgentForRoomWorkItemsParams) (string, error)
	ListWorkItemsForRoom(ctx context.Context, arg store.ListWorkItemsForRoomParams) ([]store.WorkItem, error)
	ListVisibleRoomDisplayNamesForHuman(ctx context.Context, arg store.ListVisibleRoomDisplayNamesForHumanParams) ([]store.ListVisibleRoomDisplayNamesForHumanRow, error)
	loadWorkItems(ctx context.Context, records []store.WorkItem, viewerActorID string) ([]Item, error)
}

type storeRoomWorkItemsAdapter struct {
	queries *store.Queries
}

func (a storeRoomWorkItemsAdapter) GetRoomForAccount(ctx context.Context, arg store.GetRoomForAccountParams) (store.Room, error) {
	return a.queries.GetRoomForAccount(ctx, arg)
}

func (a storeRoomWorkItemsAdapter) GetHumanActor(ctx context.Context, arg store.GetHumanActorParams) (store.Actor, error) {
	return a.queries.GetHumanActor(ctx, arg)
}

func (a storeRoomWorkItemsAdapter) GetOwnedActiveAgentForRoomWorkItems(ctx context.Context, arg store.GetOwnedActiveAgentForRoomWorkItemsParams) (string, error) {
	return a.queries.GetOwnedActiveAgentForRoomWorkItems(ctx, arg)
}

func (a storeRoomWorkItemsAdapter) ListWorkItemsForRoom(ctx context.Context, arg store.ListWorkItemsForRoomParams) ([]store.WorkItem, error) {
	return a.queries.ListWorkItemsForRoom(ctx, arg)
}

func (a storeRoomWorkItemsAdapter) ListVisibleRoomDisplayNamesForHuman(ctx context.Context, arg store.ListVisibleRoomDisplayNamesForHumanParams) ([]store.ListVisibleRoomDisplayNamesForHumanRow, error) {
	return a.queries.ListVisibleRoomDisplayNamesForHuman(ctx, arg)
}

func (a storeRoomWorkItemsAdapter) loadWorkItems(ctx context.Context, records []store.WorkItem, viewerActorID string) ([]Item, error) {
	return loadItemsForViewer(ctx, a.queries, records, viewerActorID)
}

type roomPageCursor struct {
	Rank      int32     `json:"rank"`
	UpdatedAt time.Time `json:"updated_at"`
	ID        string    `json:"id"`
}

// ListForRoom returns a page of Work Items linked to roomID, and for a Direct
// Room with an active Sponsor-owned Agent also includes visible Work Items
// assigned to that Agent across other Rooms in the same Tenant unless
// filter.IncludeAssigned is explicitly false.
func (s *Service) ListForRoom(ctx context.Context, accountID, roomID string, filter RoomListFilter) (Page, error) {
	if s == nil || s.pool == nil {
		return Page{}, ErrUnavailable
	}
	return listForRoomWithStore(ctx, storeRoomWorkItemsAdapter{queries: store.New(s.pool)}, accountID, roomID, filter)
}

func listForRoomWithStore(
	ctx context.Context,
	reader roomWorkItemsStore,
	accountID, roomID string,
	filter RoomListFilter,
) (Page, error) {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" || strings.TrimSpace(accountID) == "" || filter.Limit < 1 || filter.Limit > 200 || len(filter.Cursor) > 512 {
		return Page{}, ErrInvalid
	}
	cursorRank, cursorTime, cursorID, err := decodeRoomPageCursor(filter.Cursor)
	if err != nil {
		return Page{}, ErrInvalid
	}
	account := pgtype.Text{String: accountID, Valid: true}
	room, err := reader.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: roomID, AccountID: account,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Page{}, ErrNotFound
	}
	if err != nil {
		return Page{}, err
	}
	caller, err := reader.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: room.TenantID, AccountID: account,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Page{}, ErrNotFound
	}
	if err != nil {
		return Page{}, err
	}

	isDirect := room.DirectAgentActorID.Valid && room.DirectHumanActorID.Valid &&
		room.DirectAgentActorID.String != "" && room.DirectHumanActorID.String != ""
	includeAssigned := isDirect
	if filter.IncludeAssigned != nil {
		includeAssigned = *filter.IncludeAssigned && isDirect
	}

	peerActorID := ""
	if includeAssigned && room.DirectHumanActorID.String == caller.ID {
		ownedPeerID, peerErr := reader.GetOwnedActiveAgentForRoomWorkItems(ctx, store.GetOwnedActiveAgentForRoomWorkItemsParams{
			TenantID:     room.TenantID,
			AgentActorID: room.DirectAgentActorID.String,
			HumanActorID: caller.ID,
		})
		if peerErr != nil && !errors.Is(peerErr, pgx.ErrNoRows) {
			return Page{}, peerErr
		}
		if peerErr == nil {
			peerActorID = ownedPeerID
		}
	}

	records, err := reader.ListWorkItemsForRoom(ctx, store.ListWorkItemsForRoomParams{
		TenantID:        room.TenantID,
		IncludeArchived: filter.IncludeArchived,
		AccountID:       accountID,
		RoomID:          roomID,
		PeerActorID:     peerActorID,
		HasCursor:       filter.Cursor != "",
		CursorRank:      cursorRank,
		CursorUpdatedAt: pgtype.Timestamptz{Time: cursorTime, Valid: filter.Cursor != ""},
		CursorID:        cursorID,
		PageLimit:       filter.Limit + 1,
	})
	if err != nil {
		return Page{}, err
	}

	hasMore := len(records) > int(filter.Limit)
	if hasMore {
		records = records[:filter.Limit]
	}
	items, err := reader.loadWorkItems(ctx, records, caller.ID)
	if err != nil {
		return Page{}, err
	}

	if err := annotateRoomWorkItems(ctx, reader, accountID, room.TenantID, roomID, peerActorID, items); err != nil {
		return Page{}, err
	}

	page := Page{Items: items, HasMore: hasMore}
	if hasMore && len(records) > 0 {
		page.NextCursor = encodeRoomPageCursor(records[len(records)-1])
	}
	return page, nil
}

func annotateRoomWorkItems(
	ctx context.Context,
	reader roomWorkItemsStore,
	accountID, tenantID, roomID, peerActorID string,
	items []Item,
) error {
	if len(items) == 0 {
		return nil
	}
	originRoomIDSet := make(map[string]struct{}, len(items))
	for _, item := range items {
		if item.OriginRoomID != nil && *item.OriginRoomID != "" {
			originRoomIDSet[*item.OriginRoomID] = struct{}{}
		}
	}
	roomNames := map[string]string{}
	if len(originRoomIDSet) > 0 {
		originRoomIDs := make([]string, 0, len(originRoomIDSet))
		for id := range originRoomIDSet {
			originRoomIDs = append(originRoomIDs, id)
		}
		slices.Sort(originRoomIDs)
		rows, err := reader.ListVisibleRoomDisplayNamesForHuman(ctx, store.ListVisibleRoomDisplayNamesForHumanParams{
			AccountID: accountID,
			TenantID:  tenantID,
			RoomIds:   originRoomIDs,
		})
		if err != nil {
			return err
		}
		for _, row := range rows {
			trimmed := strings.TrimSpace(row.DisplayName)
			if trimmed != "" {
				roomNames[row.ID] = trimmed
			}
		}
	}

	for index := range items {
		if items[index].OriginRoomID != nil {
			if name, ok := roomNames[*items[index].OriginRoomID]; ok {
				resolvedName := name
				items[index].OriginRoomName = &resolvedName
			}
		}
		assignedExternally := peerActorID != "" &&
			items[index].OriginRoomID != nil &&
			*items[index].OriginRoomID != "" &&
			*items[index].OriginRoomID != roomID &&
			(items[index].WorkRoomID == nil || *items[index].WorkRoomID != roomID) &&
			itemHasAssignee(items[index], peerActorID)
		items[index].AssignedExternally = &assignedExternally
	}
	return nil
}

func itemHasAssignee(item Item, actorID string) bool {
	for _, assignment := range item.Assignees {
		if assignment.Actor.ID == actorID {
			return true
		}
	}
	return false
}

func workItemRoomRank(record store.WorkItem) int32 {
	if record.TaskExecutionStatus.Valid &&
		(record.TaskExecutionStatus.String == "running" || record.TaskExecutionStatus.String == "waiting_for_approval") {
		return 0
	}
	switch record.State {
	case "in_progress", "waiting":
		return 1
	case "open":
		return 2
	default:
		return 3
	}
}

func encodeRoomPageCursor(record store.WorkItem) string {
	encoded, err := json.Marshal(roomPageCursor{
		Rank:      workItemRoomRank(record),
		UpdatedAt: record.UpdatedAt.Time,
		ID:        record.ID,
	})
	if err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(encoded)
}

func decodeRoomPageCursor(value string) (int32, time.Time, string, error) {
	if value == "" {
		return 0, time.Time{}, "", nil
	}
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return 0, time.Time{}, "", err
	}
	var cursor roomPageCursor
	if err := json.Unmarshal(decoded, &cursor); err != nil ||
		cursor.Rank < 0 || cursor.Rank > 3 || cursor.ID == "" || cursor.UpdatedAt.IsZero() {
		return 0, time.Time{}, "", ErrInvalid
	}
	return cursor.Rank, cursor.UpdatedAt, cursor.ID, nil
}
