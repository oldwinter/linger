package collaboration

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ItemBoundRoom describes the Room or Side Chat deterministically owning
// conversation routing for a Work Item via work_item_room_links.
type ItemBoundRoom struct {
	WorkItemID       string
	RoomID           string
	LinkType         string
	SideChatOfRoomID string
	IsSideChat       bool
	Archived         bool
}

// ResolveItemBoundRoom resolves the canonical Room or Side Chat bound to
// workItemID within tenantID using Linger's existing work_item_room_links table.
// Priority:
//  1. Active non-archived standard Side Chat bound to the Work Item
//  2. Non-task Work Item's active non-archived work Room
//  3. Active non-archived origin Room
//  4. Archived fallback in the same order (never a hidden task work room)
func (s *Service) ResolveItemBoundRoom(ctx context.Context, tenantID, workItemID string) (ItemBoundRoom, error) {
	tenantID = strings.TrimSpace(tenantID)
	workItemID = strings.TrimSpace(workItemID)
	if tenantID == "" || workItemID == "" {
		return ItemBoundRoom{}, ErrSideChatInvalidInput
	}
	return resolveItemBoundRoomWithQueries(ctx, s.queries, tenantID, workItemID)
}

func resolveItemBoundRoomWithQueries(
	ctx context.Context,
	queries *store.Queries,
	tenantID, workItemID string,
) (ItemBoundRoom, error) {
	rows, err := queries.ListActiveWorkItemBoundRooms(ctx, store.ListActiveWorkItemBoundRoomsParams{
		TenantID:   tenantID,
		WorkItemID: workItemID,
	})
	if err != nil {
		return ItemBoundRoom{}, err
	}
	return selectItemBoundRoom(rows)
}

func selectItemBoundRoom(rows []store.ListActiveWorkItemBoundRoomsRow) (ItemBoundRoom, error) {
	bestRank := 999
	var best ItemBoundRoom
	for _, row := range rows {
		// Hidden delegated Task work rooms suppress PerRoomMetaContext and are
		// strictly internal to the AlterEgo; never route human/multi-chat
		// conversations into them.
		if row.WorkItemKind == "task" && row.LinkType == "work" {
			continue
		}
		isStandardSideChat := row.SideChatOfRoomID != "" && row.SideChatKind == "standard"
		if row.SideChatOfRoomID != "" && !isStandardSideChat {
			// Never route item conversations into stealth /btw Side Cabins.
			continue
		}
		archived := row.ArchivedAt.Valid
		rank := itemBoundRoomRank(isStandardSideChat, row.WorkItemKind, row.LinkType, archived)
		if rank < bestRank {
			bestRank = rank
			best = ItemBoundRoom{
				WorkItemID:       row.WorkItemID,
				RoomID:           row.RoomID,
				LinkType:         row.LinkType,
				SideChatOfRoomID: row.SideChatOfRoomID,
				IsSideChat:       isStandardSideChat,
				Archived:         archived,
			}
		}
	}
	if bestRank == 999 {
		return ItemBoundRoom{}, pgx.ErrNoRows
	}
	return best, nil
}

func itemBoundRoomRank(isStandardSideChat bool, workItemKind, linkType string, archived bool) int {
	base := 100
	switch {
	case isStandardSideChat:
		base = 0
	case workItemKind != "task" && linkType == "work":
		base = 10
	case linkType == "origin":
		base = 20
	}
	if archived {
		base += 50
	}
	return base
}

func bindSideChatToWorkItemInTx(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, humanActorID, sideChatRoomID, workItemID string,
) error {
	item, err := queries.GetWorkItemForRouting(ctx, store.GetWorkItemForRoutingParams{
		WorkItemID: workItemID,
		TenantID:   tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrSideChatWorkItemNotFound
	}
	if err != nil {
		return internal("load Work Item for Side Chat binding", err)
	}
	accessParams := store.CanAccountAccessWorkItemForRoutingParams{
		TenantID:   tenantID,
		WorkItemID: workItemID,
		AccountID:  accountID,
	}
	canAccess, err := queries.CanAccountAccessWorkItemForRouting(ctx, accessParams)
	if err != nil {
		return internal("authorize Work Item for Side Chat binding", err)
	}
	if !canAccess {
		return ErrSideChatWorkItemNotFound
	}

	// Non-task Work Items bind their dedicated Side Chat as link_type='work'.
	// Task Work Items already own a hidden AlterEgo work Room (which suppresses
	// PerRoomMetaContext for task+work links), so a Side Chat binds as 'origin'
	// only when no origin link exists yet.
	linkType := "work"
	if item.Kind == "task" {
		linkType = "origin"
	}
	if _, err := queries.GetWorkItemRoomLink(ctx, store.GetWorkItemRoomLinkParams{
		WorkItemID: workItemID,
		LinkType:   linkType,
	}); err == nil {
		return ErrSideChatWorkItemAlreadyBound
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return internal("check existing Work Item Room link", err)
	}

	linkParams := store.CreateWorkItemRoomLinkParams{
		WorkItemID:      workItemID,
		TenantID:        tenantID,
		LinkType:        linkType,
		RoomID:          sideChatRoomID,
		OriginMessageID: pgtype.Text{},
		LinkedByActorID: humanActorID,
	}
	if _, err := queries.CreateWorkItemRoomLink(ctx, linkParams); err != nil {
		if pgutil.IsUniqueViolation(err) {
			return ErrSideChatWorkItemAlreadyBound
		}
		return internal("bind Side Chat to Work Item", err)
	}
	return nil
}
