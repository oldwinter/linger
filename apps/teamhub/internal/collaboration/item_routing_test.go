package collaboration

import (
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSelectItemBoundRoomDeterministicPriority(t *testing.T) {
	t.Parallel()
	archivedAt := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}

	t.Run("prefers active standard Side Chat over origin and non-task work rooms", func(t *testing.T) {
		got, err := selectItemBoundRoom([]store.ListActiveWorkItemBoundRoomsRow{
			{WorkItemID: "wi_1", LinkType: "origin", RoomID: "room_origin", WorkItemKind: "issue"},
			{WorkItemID: "wi_1", LinkType: "work", RoomID: "room_side_chat", WorkItemKind: "issue", SideChatOfRoomID: "room_direct", SideChatKind: "standard"},
		})
		if err != nil {
			t.Fatalf("selectItemBoundRoom: %v", err)
		}
		if got.RoomID != "room_side_chat" || !got.IsSideChat || got.SideChatOfRoomID != "room_direct" {
			t.Fatalf("got %#v, want dedicated standard Side Chat room_side_chat", got)
		}
	})

	t.Run("skips hidden delegated Task work room and stealth btw Side Cabin", func(t *testing.T) {
		got, err := selectItemBoundRoom([]store.ListActiveWorkItemBoundRoomsRow{
			{WorkItemID: "task_1", LinkType: "work", RoomID: "room_hidden_task", WorkItemKind: "task"},
			{WorkItemID: "task_1", LinkType: "origin", RoomID: "room_btw", WorkItemKind: "task", SideChatOfRoomID: "room_direct", SideChatKind: "btw"},
			{WorkItemID: "task_1", LinkType: "origin", RoomID: "room_origin", WorkItemKind: "task"},
		})
		if err != nil {
			t.Fatalf("selectItemBoundRoom: %v", err)
		}
		if got.RoomID != "room_origin" || got.IsSideChat {
			t.Fatalf("got %#v, want room_origin (skipping hidden task work room and btw cabin)", got)
		}
	})

	t.Run("prefers active origin over archived Side Chat, and returns ErrNoRows when none eligible", func(t *testing.T) {
		got, err := selectItemBoundRoom([]store.ListActiveWorkItemBoundRoomsRow{
			{WorkItemID: "wi_2", LinkType: "work", RoomID: "room_sc_archived", WorkItemKind: "issue", SideChatOfRoomID: "room_direct", SideChatKind: "standard", ArchivedAt: archivedAt},
			{WorkItemID: "wi_2", LinkType: "origin", RoomID: "room_origin_active", WorkItemKind: "issue"},
		})
		if err != nil {
			t.Fatalf("selectItemBoundRoom: %v", err)
		}
		if got.RoomID != "room_origin_active" {
			t.Fatalf("got %#v, want active origin room_origin_active over archived side chat", got)
		}

		_, err = selectItemBoundRoom([]store.ListActiveWorkItemBoundRoomsRow{
			{WorkItemID: "task_only_hidden", LinkType: "work", RoomID: "room_hidden", WorkItemKind: "task"},
		})
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("got err %v, want pgx.ErrNoRows when only hidden task work room exists", err)
		}
	})
}
