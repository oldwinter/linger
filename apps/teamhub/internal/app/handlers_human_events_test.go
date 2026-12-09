package app

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

func TestParseRoomCursors(t *testing.T) {
	cursors, ok := parseRoomCursors([]string{"room_a:7", "room_b:0", "room_a:3"})
	if !ok || !reflect.DeepEqual(cursors, map[string]int64{"room_a": 3, "room_b": 0}) {
		t.Fatalf("cursors=%v ok=%t", cursors, ok)
	}
	tooMany := make([]string, maxEventStreamRoomCursors+1)
	for index := range tooMany {
		tooMany[index] = "room_a:1"
	}
	for _, values := range [][]string{
		{"room_a"}, {"room_a:-1"}, {":4"}, {"room:a:4"}, {"room_a:99999999999999999999"},
		{strings.Repeat("r", 65) + ":1"}, tooMany,
	} {
		if _, ok := parseRoomCursors(values); ok {
			t.Fatalf("accepted %v", values[0])
		}
	}
}

func TestClassifyHumanWakes(t *testing.T) {
	cursors := map[string]int64{"room_active": 5}
	burst := classifyHumanWakes([]realtime.Event{
		{Topic: "room:room_active", Kind: "room.event", ResourceID: "e1", Sequence: 5},
		{Topic: "room:room_other", Kind: "room.event", ResourceID: "e2", Sequence: 2},
		{Topic: "room:room_active", Kind: "room.event", ResourceID: "e3", Sequence: 6},
		{Topic: "room:room_active", Kind: "room.event", ResourceID: "e4", Sequence: 7},
		{Topic: "room:room_other", Kind: "room.event", ResourceID: "e5", Sequence: 4},
		{Topic: "tenant:tenant_1", Kind: "invalidate.room", ResourceID: "room_x", Sequence: 2},
		{Topic: "tenant:tenant_1", Kind: "invalidate.room", ResourceID: "room_x", Sequence: 3},
		{Topic: "tenant:tenant_1", Kind: "invalidate.document", ResourceID: "document_1"},
		{Topic: "tenant:tenant_1", Kind: "invalidate.document", ResourceID: "document_1"},
	}, cursors)
	if burst.reconcile || !reflect.DeepEqual(burst.cursorRooms, []string{"room_active"}) ||
		!reflect.DeepEqual(burst.otherRooms, map[string]int64{"room_other": 4}) {
		t.Fatalf("burst=%+v", burst)
	}
	wantHints := []realtime.Invalidation{
		{TenantID: "tenant_1", Resource: realtime.InvalidateRoom, ID: "room_x", RoomSeq: 3},
		{TenantID: "tenant_1", Resource: realtime.InvalidateDocument, ID: "document_1"},
	}
	if !reflect.DeepEqual(burst.hints, wantHints) {
		t.Fatalf("hints=%+v", burst.hints)
	}
	if stale := classifyHumanWakes([]realtime.Event{{Topic: "room:room_active", Kind: "room.event", Sequence: 4}}, cursors); len(stale.cursorRooms) != 0 {
		t.Fatalf("an applied room_seq reread the Room: %+v", stale)
	}
	if reconcile := classifyHumanWakes([]realtime.Event{{Topic: realtime.HumanEventsTopic, Kind: realtime.ReconcileKind}}, cursors); !reconcile.reconcile {
		t.Fatal("reconcile was not reported")
	}
}

func TestClassifyHumanWakesIsolatesTenantsWithSameResourceAndID(t *testing.T) {
	burst := classifyHumanWakes([]realtime.Event{
		{Topic: "tenant:tenant_a", Kind: "invalidate.room", ResourceID: "shared_id", Sequence: 9},
		{Topic: "tenant:tenant_b", Kind: "invalidate.room", ResourceID: "shared_id", Sequence: 2},
		{Topic: "tenant:tenant_a", Kind: "invalidate.local-models", ResourceID: "computer_1"},
		{Topic: "tenant:tenant_b", Kind: "invalidate.local-models", ResourceID: "computer_1"},
	}, nil)
	want := []realtime.Invalidation{
		{TenantID: "tenant_a", Resource: realtime.InvalidateRoom, ID: "shared_id", RoomSeq: 9},
		{TenantID: "tenant_b", Resource: realtime.InvalidateRoom, ID: "shared_id", RoomSeq: 2},
		{TenantID: "tenant_a", Resource: realtime.InvalidateLocalModels, ID: "computer_1"},
		{TenantID: "tenant_b", Resource: realtime.InvalidateLocalModels, ID: "computer_1"},
	}
	if !reflect.DeepEqual(burst.hints, want) {
		t.Fatalf("cross-tenant invalidation hints collided: got=%+v want=%+v", burst.hints, want)
	}
}

func TestHumanEventStreamFilterBurstIsolatesBtwCabins(t *testing.T) {
	app := &App{}
	app.roomTenants.visibilities = map[string]collaboration.RoomRealtimeVisibility{
		"room_group": {TenantID: "tenant_a", IsBtw: false},
		"room_btw_a": {TenantID: "tenant_a", IsBtw: true, BtwOwnerAccountID: "account_alice"},
	}

	burst := classifyHumanWakes([]realtime.Event{
		{Topic: "room:room_group", Kind: "room.event", ResourceID: "e1", Sequence: 2},
		{Topic: "room:room_btw_a", Kind: "room.event", ResourceID: "e2", Sequence: 5},
		{Topic: "tenant:tenant_a", Kind: "invalidate.room", ResourceID: "room_btw_a", Sequence: 5},
		{Topic: "tenant:tenant_a", Kind: "invalidate.room-run-status", ResourceID: "room_btw_a"},
		{Topic: "tenant:tenant_a", Kind: "invalidate.room", ResourceID: "room_group", Sequence: 2},
		{Topic: "tenant:tenant_a", Kind: "invalidate.document", ResourceID: "doc_1"},
	}, nil)

	aliceStream := &humanEventStream{
		app:       app,
		ctx:       context.Background(),
		accountID: "account_alice",
		tenantID:  "tenant_a",
	}
	aliceFiltered, ok := aliceStream.filterBurst(burst)
	if !ok {
		t.Fatal("alice filterBurst returned false")
	}
	if len(aliceFiltered.otherRooms) != 2 || len(aliceFiltered.hints) != 4 {
		t.Fatalf("owner should see own /btw room wakes and hints: otherRooms=%+v hints=%+v", aliceFiltered.otherRooms, aliceFiltered.hints)
	}

	bobStream := &humanEventStream{
		app:       app,
		ctx:       context.Background(),
		accountID: "account_bob",
		tenantID:  "tenant_a",
	}
	bobFiltered, ok := bobStream.filterBurst(burst)
	if !ok {
		t.Fatal("bob filterBurst returned false")
	}
	for _, hint := range bobFiltered.otherRooms {
		if hint.ID == "room_btw_a" {
			t.Fatalf("peer Human received /btw otherRooms wake: %+v", bobFiltered.otherRooms)
		}
	}
	for _, hint := range bobFiltered.hints {
		if hint.ID == "room_btw_a" {
			t.Fatalf("peer Human received /btw invalidation hint: %+v", bobFiltered.hints)
		}
	}
	if len(bobFiltered.otherRooms) != 1 || bobFiltered.otherRooms[0].ID != "room_group" {
		t.Fatalf("peer Human should still receive shared group room wake: %+v", bobFiltered.otherRooms)
	}
	if len(bobFiltered.hints) != 2 {
		t.Fatalf("peer Human should still receive non-/btw hints: %+v", bobFiltered.hints)
	}
}
