package externalchannel

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSelectAgentItemBoundRoomParallelItemIsolation(t *testing.T) {
	t.Parallel()
	archivedAt := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}

	// Work Item A is bound to dedicated Side Chat A while originating from shared Direct Room.
	roomA, okA, err := selectAgentItemBoundRoom([]store.ListActiveWorkItemBoundRoomsForAgentRow{
		{WorkItemID: "wi_alpha", LinkType: "origin", RoomID: "room_shared_direct", WorkItemKind: "issue"},
		{WorkItemID: "wi_alpha", LinkType: "work", RoomID: "room_side_alpha", WorkItemKind: "issue", SideChatOfRoomID: "room_shared_direct", SideChatKind: "standard"},
	})
	if err != nil || !okA || roomA != "room_side_alpha" {
		t.Fatalf("wi_alpha routed to (%q, %v, %v), want room_side_alpha", roomA, okA, err)
	}

	// Work Item B is bound to dedicated Side Chat B from the same parent Direct Room — zero cross-talk!
	roomB, okB, err := selectAgentItemBoundRoom([]store.ListActiveWorkItemBoundRoomsForAgentRow{
		{WorkItemID: "wi_beta", LinkType: "origin", RoomID: "room_shared_direct", WorkItemKind: "issue"},
		{WorkItemID: "wi_beta", LinkType: "work", RoomID: "room_side_beta", WorkItemKind: "issue", SideChatOfRoomID: "room_shared_direct", SideChatKind: "standard"},
	})
	if err != nil || !okB || roomB != "room_side_beta" {
		t.Fatalf("wi_beta routed to (%q, %v, %v), want room_side_beta", roomB, okB, err)
	}
	if roomA == roomB {
		t.Fatalf("parallel Work Items cross-talked into the same Room %q", roomA)
	}

	// Hidden delegated task work rooms and stealth /btw cabins are never selected.
	roomTask, okTask, err := selectAgentItemBoundRoom([]store.ListActiveWorkItemBoundRoomsForAgentRow{
		{WorkItemID: "task_1", LinkType: "work", RoomID: "room_hidden_task", WorkItemKind: "task"},
		{WorkItemID: "task_1", LinkType: "origin", RoomID: "room_btw", WorkItemKind: "task", SideChatOfRoomID: "room_shared_direct", SideChatKind: "btw"},
		{WorkItemID: "task_1", LinkType: "origin", RoomID: "room_origin_chat", WorkItemKind: "task"},
	})
	if err != nil || !okTask || roomTask != "room_origin_chat" {
		t.Fatalf("task_1 routed to (%q, %v, %v), want room_origin_chat", roomTask, okTask, err)
	}

	// Archived Side Chat still beats nothing when no active room exists.
	roomArchived, okArchived, err := selectAgentItemBoundRoom([]store.ListActiveWorkItemBoundRoomsForAgentRow{
		{WorkItemID: "wi_archived", LinkType: "work", RoomID: "room_sc_old", WorkItemKind: "issue", SideChatOfRoomID: "room_shared_direct", SideChatKind: "standard", ArchivedAt: archivedAt},
	})
	if err != nil || !okArchived || roomArchived != "room_sc_old" {
		t.Fatalf("archived fallback routed to (%q, %v, %v), want room_sc_old", roomArchived, okArchived, err)
	}
}
