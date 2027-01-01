package workitem

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeRoomWorkItemsStore struct {
	mu sync.Mutex

	rooms        map[string]store.Room
	roomMembers  map[string]map[string]bool // roomID -> accountID -> member
	humanActors  map[string]store.Actor     // tenantID + ":" + accountID -> actor
	ownedAgents  map[string]bool            // tenantID + ":" + humanActorID + ":" + agentActorID -> owned active
	workItems    []store.WorkItem
	itemDetails  map[string]Item
	roomNames    map[string]map[string]string // accountID -> roomID -> display name
	lastListArgs store.ListWorkItemsForRoomParams
	ownedChecks  int
}

func (f *fakeRoomWorkItemsStore) GetParticipatingRoomForWorkItems(_ context.Context, arg store.GetParticipatingRoomForWorkItemsParams) (store.GetParticipatingRoomForWorkItemsRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	room, ok := f.rooms[arg.RoomID]
	if !ok || arg.AccountID == "" || !f.roomMembers[arg.RoomID][arg.AccountID] {
		return store.GetParticipatingRoomForWorkItemsRow{}, pgx.ErrNoRows
	}
	if room.DeletedAt.Valid || room.DeletionStartedAt.Valid {
		return store.GetParticipatingRoomForWorkItemsRow{}, pgx.ErrNoRows
	}
	actor, ok := f.humanActors[room.TenantID+":"+arg.AccountID]
	if !ok {
		return store.GetParticipatingRoomForWorkItemsRow{}, pgx.ErrNoRows
	}
	return store.GetParticipatingRoomForWorkItemsRow{
		ID:                 room.ID,
		TenantID:           room.TenantID,
		DirectHumanActorID: room.DirectHumanActorID,
		DirectAgentActorID: room.DirectAgentActorID,
		CallerActorID:      actor.ID,
	}, nil
}

func (f *fakeRoomWorkItemsStore) GetOwnedActiveAgentForRoomWorkItems(_ context.Context, arg store.GetOwnedActiveAgentForRoomWorkItemsParams) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ownedChecks++
	key := arg.TenantID + ":" + arg.HumanActorID + ":" + arg.AgentActorID
	if !f.ownedAgents[key] {
		return "", pgx.ErrNoRows
	}
	return arg.AgentActorID, nil
}

func (f *fakeRoomWorkItemsStore) ListWorkItemsForRoom(_ context.Context, arg store.ListWorkItemsForRoomParams) ([]store.WorkItem, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastListArgs = arg

	caller, ok := f.humanActors[arg.TenantID+":"+arg.AccountID]
	if !ok {
		return nil, nil
	}
	var matched []store.WorkItem
	for _, record := range f.workItems {
		if record.TenantID != arg.TenantID {
			continue
		}
		if !arg.IncludeArchived && record.ArchivedAt.Valid {
			continue
		}
		detail := f.itemDetails[record.ID]
		linkedToRoom := (detail.OriginRoomID != nil && *detail.OriginRoomID == arg.RoomID) ||
			(detail.WorkRoomID != nil && *detail.WorkRoomID == arg.RoomID)
		assignedToOwnedPeer := arg.PeerActorID != "" &&
			f.ownedAgents[arg.TenantID+":"+caller.ID+":"+arg.PeerActorID] &&
			itemHasAssignee(detail, arg.PeerActorID)
		if !linkedToRoom && !assignedToOwnedPeer {
			continue
		}
		if arg.HasCursor {
			rank := workItemRoomRank(record)
			if rank < arg.CursorRank {
				continue
			}
			if rank == arg.CursorRank {
				if record.UpdatedAt.Time.After(arg.CursorUpdatedAt.Time) ||
					(record.UpdatedAt.Time.Equal(arg.CursorUpdatedAt.Time) && record.ID >= arg.CursorID) {
					continue
				}
			}
		}
		matched = append(matched, record)
	}
	slices.SortFunc(matched, func(a, b store.WorkItem) int {
		ra, rb := workItemRoomRank(a), workItemRoomRank(b)
		if ra != rb {
			if ra < rb {
				return -1
			}
			return 1
		}
		if !a.UpdatedAt.Time.Equal(b.UpdatedAt.Time) {
			if a.UpdatedAt.Time.After(b.UpdatedAt.Time) {
				return -1
			}
			return 1
		}
		if a.ID > b.ID {
			return -1
		}
		if a.ID < b.ID {
			return 1
		}
		return 0
	})
	if int32(len(matched)) > arg.PageLimit {
		matched = matched[:arg.PageLimit]
	}
	return matched, nil
}

func (f *fakeRoomWorkItemsStore) ListVisibleRoomDisplayNamesForHuman(_ context.Context, arg store.ListVisibleRoomDisplayNamesForHumanParams) ([]store.ListVisibleRoomDisplayNamesForHumanRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	namesByRoom := f.roomNames[arg.AccountID]
	var rows []store.ListVisibleRoomDisplayNamesForHumanRow
	for _, id := range arg.RoomIds {
		if name, ok := namesByRoom[id]; ok {
			rows = append(rows, store.ListVisibleRoomDisplayNamesForHumanRow{ID: id, DisplayName: name})
		}
	}
	return rows, nil
}

func (f *fakeRoomWorkItemsStore) loadWorkItems(_ context.Context, records []store.WorkItem, _ string) ([]Item, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	items := make([]Item, 0, len(records))
	for _, record := range records {
		item := f.itemDetails[record.ID]
		items = append(items, item)
	}
	return items, nil
}

func strPtr(v string) *string { return &v }

func newRoomWorkItemFixture() *fakeRoomWorkItemsStore {
	now := time.Date(2026, 12, 5, 4, 0, 0, 0, time.UTC)
	specialist := Actor{ID: "actor_specialist", TenantID: "tenant_a", Kind: "agent", DisplayName: "Release Bot"}
	coordinator := Actor{ID: "actor_anotherme", TenantID: "tenant_a", Kind: "agent", DisplayName: "Another Me"}
	alice := Actor{ID: "actor_alice", TenantID: "tenant_a", Kind: "human", DisplayName: "Alice"}

	makeItem := func(id string, num int64, state, execStatus string, originRoomID *string, updatedAt time.Time, assignees ...Actor) (store.WorkItem, Item) {
		rec := store.WorkItem{
			ID:        id,
			TenantID:  "tenant_a",
			Number:    num,
			Kind:      "task",
			Title:     "Task " + id,
			Priority:  "medium",
			State:     state,
			Version:   1,
			UpdatedAt: pgtype.Timestamptz{Time: updatedAt, Valid: true},
			CreatedAt: pgtype.Timestamptz{Time: updatedAt.Add(-time.Minute), Valid: true},
		}
		item := Item{
			ID:           id,
			TenantID:     "tenant_a",
			Number:       num,
			Kind:         "task",
			Title:        "Task " + id,
			Priority:     "medium",
			State:        state,
			Version:      1,
			CreatedBy:    coordinator,
			UpdatedBy:    coordinator,
			OriginRoomID: originRoomID,
			CreatedAt:    updatedAt.Add(-time.Minute),
			UpdatedAt:    updatedAt,
		}
		if execStatus != "" {
			rec.TaskExecutionStatus = pgtype.Text{String: execStatus, Valid: true}
			item.TaskExecution = &TaskExecutionSummary{
				Generation:         1,
				Status:             execStatus,
				ExecutionRevision:  1,
				DesiredControl:     "run",
				ExecutionUpdatedAt: updatedAt,
			}
		}
		for _, a := range assignees {
			item.Assignees = append(item.Assignees, Assignment{Actor: a, AssignedBy: alice, AssignedAt: updatedAt})
		}
		return rec, item
	}

	recRunningExt, itemRunningExt := makeItem("wi_running_ext", 1, "in_progress", "running", strPtr("room_origin"), now.Add(-10*time.Minute), specialist)
	recWaitingExt, itemWaitingExt := makeItem("wi_waiting_ext", 2, "waiting", "waiting_for_approval", strPtr("room_dm_anotherme"), now.Add(-5*time.Minute), specialist)
	recLocalBoth, itemLocalBoth := makeItem("wi_local_both", 3, "in_progress", "", strPtr("room_dm_alice_specialist"), now.Add(-2*time.Minute), specialist)
	recResolvedExt, itemResolvedExt := makeItem("wi_resolved_ext", 4, "resolved", "idle", strPtr("room_private_other"), now.Add(-1*time.Minute), specialist)
	recOtherTenant := store.WorkItem{
		ID: "wi_tenant_b", TenantID: "tenant_b", Number: 1, Kind: "task", Title: "Tenant B Task", State: "in_progress",
		TaskExecutionStatus: pgtype.Text{String: "running", Valid: true},
		UpdatedAt:           pgtype.Timestamptz{Time: now, Valid: true},
	}

	return &fakeRoomWorkItemsStore{
		rooms: map[string]store.Room{
			"room_dm_alice_specialist": {
				ID:                 "room_dm_alice_specialist",
				TenantID:           "tenant_a",
				Name:               "Release Bot",
				DirectHumanActorID: pgtype.Text{String: "actor_alice", Valid: true},
				DirectAgentActorID: pgtype.Text{String: "actor_specialist", Valid: true},
			},
			"room_dm_bob_specialist": {
				ID:                 "room_dm_bob_specialist",
				TenantID:           "tenant_a",
				Name:               "Release Bot",
				DirectHumanActorID: pgtype.Text{String: "actor_bob", Valid: true},
				DirectAgentActorID: pgtype.Text{String: "actor_specialist", Valid: true},
			},
			"room_group": {
				ID:       "room_group",
				TenantID: "tenant_a",
				Name:     "Engineering",
			},
		},
		roomMembers: map[string]map[string]bool{
			"room_dm_alice_specialist": {"acc_alice": true},
			"room_dm_bob_specialist":   {"acc_bob": true},
			"room_group":               {"acc_alice": true},
		},
		humanActors: map[string]store.Actor{
			"tenant_a:acc_alice": {ID: "actor_alice", TenantID: "tenant_a", Kind: "human", DisplayName: "Alice"},
			"tenant_a:acc_bob":   {ID: "actor_bob", TenantID: "tenant_a", Kind: "human", DisplayName: "Bob"},
			"tenant_b:acc_carol": {ID: "actor_carol", TenantID: "tenant_b", Kind: "human", DisplayName: "Carol"},
		},
		ownedAgents: map[string]bool{
			"tenant_a:actor_alice:actor_specialist": true,
		},
		workItems: []store.WorkItem{recResolvedExt, recLocalBoth, recRunningExt, recWaitingExt, recOtherTenant},
		itemDetails: map[string]Item{
			"wi_running_ext":  itemRunningExt,
			"wi_waiting_ext":  itemWaitingExt,
			"wi_local_both":   itemLocalBoth,
			"wi_resolved_ext": itemResolvedExt,
			"wi_tenant_b":     {ID: "wi_tenant_b", TenantID: "tenant_b", Assignees: []Assignment{{Actor: specialist}}},
		},
		roomNames: map[string]map[string]string{
			"acc_alice": {
				"room_origin":              "Release War Room",
				"room_dm_anotherme":        "Another Me",
				"room_dm_alice_specialist": "Release Bot",
				// room_private_other intentionally omitted: invisible to Alice
			},
		},
	}
}

func TestListForRoomDirectRoomIncludesExternallyAssignedItemsAndOrdersActiveFirst(t *testing.T) {
	fx := newRoomWorkItemFixture()

	page1, err := listForRoomWithStore(context.Background(), fx, "acc_alice", "room_dm_alice_specialist", RoomListFilter{Limit: 2})
	if err != nil {
		t.Fatalf("page1 failed: %v", err)
	}
	if !page1.HasMore || page1.NextCursor == "" {
		t.Fatalf("expected HasMore=true and cursor, got %+v", page1)
	}
	if len(page1.Items) != 2 {
		t.Fatalf("len(page1.Items)=%d want 2", len(page1.Items))
	}
	// Both rank 0 items sorted by updated_at DESC: wi_waiting_ext (-5m) then wi_running_ext (-10m).
	if page1.Items[0].ID != "wi_waiting_ext" || page1.Items[1].ID != "wi_running_ext" {
		t.Fatalf("unexpected page1 order: %q, %q", page1.Items[0].ID, page1.Items[1].ID)
	}
	if page1.Items[0].OriginRoomName == nil || *page1.Items[0].OriginRoomName != "Another Me" {
		t.Fatalf("expected OriginRoomName 'Another Me', got %v", page1.Items[0].OriginRoomName)
	}
	if page1.Items[0].AssignedExternally == nil || !*page1.Items[0].AssignedExternally {
		t.Fatalf("expected wi_waiting_ext AssignedExternally=true, got %v", page1.Items[0].AssignedExternally)
	}
	if page1.Items[1].OriginRoomName == nil || *page1.Items[1].OriginRoomName != "Release War Room" {
		t.Fatalf("expected OriginRoomName 'Release War Room', got %v", page1.Items[1].OriginRoomName)
	}
	if page1.Items[1].AssignedExternally == nil || !*page1.Items[1].AssignedExternally {
		t.Fatalf("expected wi_running_ext AssignedExternally=true, got %v", page1.Items[1].AssignedExternally)
	}

	page2, err := listForRoomWithStore(context.Background(), fx, "acc_alice", "room_dm_alice_specialist", RoomListFilter{
		Limit:  10,
		Cursor: page1.NextCursor,
	})
	if err != nil {
		t.Fatalf("page2 failed: %v", err)
	}
	if page2.HasMore || len(page2.Items) != 2 {
		t.Fatalf("unexpected page2: hasMore=%v len=%d", page2.HasMore, len(page2.Items))
	}
	// Rank 1 (wi_local_both) before Rank 3 (wi_resolved_ext), even though wi_resolved_ext is newer.
	if page2.Items[0].ID != "wi_local_both" || page2.Items[1].ID != "wi_resolved_ext" {
		t.Fatalf("unexpected page2 order: %q, %q", page2.Items[0].ID, page2.Items[1].ID)
	}
	// Deduplicated item originating in the Direct Room itself must report AssignedExternally=false.
	if page2.Items[0].AssignedExternally == nil || *page2.Items[0].AssignedExternally {
		t.Fatalf("expected wi_local_both AssignedExternally=false, got %v", page2.Items[0].AssignedExternally)
	}
	// Invisible origin room must not leak a room name.
	if page2.Items[1].OriginRoomName != nil {
		t.Fatalf("expected invisible origin room name to be nil, got %q", *page2.Items[1].OriginRoomName)
	}
	if page2.Items[1].AssignedExternally == nil || !*page2.Items[1].AssignedExternally {
		t.Fatalf("expected wi_resolved_ext AssignedExternally=true, got %v", page2.Items[1].AssignedExternally)
	}
}

func TestListForRoomCrossSponsorIsolation(t *testing.T) {
	fx := newRoomWorkItemFixture()

	// Bob has a Direct Room with Alice's specialist Agent, but Bob does NOT own the specialist.
	page, err := listForRoomWithStore(context.Background(), fx, "acc_bob", "room_dm_bob_specialist", RoomListFilter{Limit: 50})
	if err != nil {
		t.Fatalf("unexpected error for Bob's own direct room: %v", err)
	}
	if fx.lastListArgs.PeerActorID != "" {
		t.Fatalf("expected PeerActorID to be empty for non-sponsor Bob, got %q", fx.lastListArgs.PeerActorID)
	}
	if len(page.Items) != 0 {
		t.Fatalf("Bob leaked %d of Alice's specialist Work Items", len(page.Items))
	}

	// Bob attempting to read Alice's Direct Room directly must receive ErrNotFound.
	if _, err := listForRoomWithStore(context.Background(), fx, "acc_bob", "room_dm_alice_specialist", RoomListFilter{Limit: 50}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for Bob reading Alice's DM, got %v", err)
	}
}

func TestListForRoomCrossTenantIsolation(t *testing.T) {
	fx := newRoomWorkItemFixture()
	if _, err := listForRoomWithStore(context.Background(), fx, "acc_carol", "room_dm_alice_specialist", RoomListFilter{Limit: 50}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for cross-tenant caller, got %v", err)
	}
}

func TestListForRoomNonDirectAndIncludeAssignedFalse(t *testing.T) {
	fx := newRoomWorkItemFixture()

	includeTrue := true
	if _, err := listForRoomWithStore(context.Background(), fx, "acc_alice", "room_group", RoomListFilter{
		Limit:           50,
		IncludeAssigned: &includeTrue,
	}); err != nil {
		t.Fatalf("group room query failed: %v", err)
	}
	if fx.ownedChecks != 0 || fx.lastListArgs.PeerActorID != "" {
		t.Fatalf("non-direct room must never resolve specialist peer (checks=%d peer=%q)", fx.ownedChecks, fx.lastListArgs.PeerActorID)
	}

	includeFalse := false
	page, err := listForRoomWithStore(context.Background(), fx, "acc_alice", "room_dm_alice_specialist", RoomListFilter{
		Limit:           50,
		IncludeAssigned: &includeFalse,
	})
	if err != nil {
		t.Fatalf("include_assigned=false query failed: %v", err)
	}
	if fx.lastListArgs.PeerActorID != "" {
		t.Fatalf("expected empty peer when include_assigned=false, got %q", fx.lastListArgs.PeerActorID)
	}
	if len(page.Items) != 1 || page.Items[0].ID != "wi_local_both" {
		t.Fatalf("expected only locally linked item when include_assigned=false, got %+v", page.Items)
	}
}

func TestListForRoomValidationAndConcurrentReads(t *testing.T) {
	fx := newRoomWorkItemFixture()
	for _, tc := range []struct {
		name      string
		accountID string
		roomID    string
		filter    RoomListFilter
	}{
		{"zero limit", "acc_alice", "room_dm_alice_specialist", RoomListFilter{Limit: 0}},
		{"excess limit", "acc_alice", "room_dm_alice_specialist", RoomListFilter{Limit: 201}},
		{"empty room", "acc_alice", "  ", RoomListFilter{Limit: 10}},
		{"bad cursor", "acc_alice", "room_dm_alice_specialist", RoomListFilter{Limit: 10, Cursor: "not-valid-cursor"}},
	} {
		if _, err := listForRoomWithStore(context.Background(), fx, tc.accountID, tc.roomID, tc.filter); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%s: expected ErrInvalid, got %v", tc.name, err)
		}
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			page, err := listForRoomWithStore(context.Background(), fx, "acc_alice", "room_dm_alice_specialist", RoomListFilter{Limit: 10})
			if err != nil || len(page.Items) != 4 {
				t.Errorf("concurrent read failed: err=%v len=%d", err, len(page.Items))
			}
		}()
	}
	wg.Wait()
}
