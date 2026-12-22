package workitem

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeRoomEventDB struct {
	directRooms      []string
	deletingRooms    map[string]bool
	nextSeqByRoom    map[string]int64
	calls            []string
	appendedRoomIDs  []string
	invalidatedRooms []string
	lockedExtraRooms []string
	lockedOriginRoom string
}

func (f *fakeRoomEventDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "LockWorkItemDeliveryRoomsWithDirect"):
		f.calls = append(f.calls, "LockWorkItemDeliveryRoomsWithDirect")
		f.lockedOriginRoom, _ = args[1].(string)
		f.lockedExtraRooms, _ = args[2].([]string)
		return pgconn.CommandTag{}, nil
	case strings.Contains(sql, "PublishInvalidation"):
		f.calls = append(f.calls, "PublishInvalidation")
		resourceID, _ := args[2].(string)
		f.invalidatedRooms = append(f.invalidatedRooms, resourceID)
		return pgconn.CommandTag{}, nil
	default:
		return pgconn.CommandTag{}, errors.New("unexpected Exec SQL: " + sql)
	}
}

func (f *fakeRoomEventDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	if strings.Contains(sql, "ListWorkItemAssigneeDirectRooms") {
		f.calls = append(f.calls, "ListWorkItemAssigneeDirectRooms")
		return &fakeStringRows{values: f.directRooms}, nil
	}
	return nil, errors.New("unexpected Query SQL: " + sql)
}

func (f *fakeRoomEventDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "AllocateRoomSeq"):
		roomID, _ := args[0].(string)
		f.calls = append(f.calls, "AllocateRoomSeq:"+roomID)
		if f.deletingRooms[roomID] {
			return fakeErrRow{err: pgx.ErrNoRows}
		}
		if f.nextSeqByRoom == nil {
			f.nextSeqByRoom = map[string]int64{}
		}
		f.nextSeqByRoom[roomID]++
		return fakeSeqRow{seq: f.nextSeqByRoom[roomID]}
	case strings.Contains(sql, "CreateRoomEvent"):
		roomID, _ := args[2].(string)
		seq, _ := args[3].(int64)
		f.calls = append(f.calls, "CreateRoomEvent:"+roomID)
		f.appendedRoomIDs = append(f.appendedRoomIDs, roomID)
		return fakeCreatedEventRow{seq: seq}
	default:
		return fakeErrRow{err: errors.New("unexpected QueryRow SQL: " + sql)}
	}
}

type fakeStringRows struct {
	pgx.Rows
	values []string
	index  int
}

func (r *fakeStringRows) Close()                                       {}
func (r *fakeStringRows) Err() error                                   { return nil }
func (r *fakeStringRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *fakeStringRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *fakeStringRows) Next() bool {
	if r.index >= len(r.values) {
		return false
	}
	r.index++
	return true
}
func (r *fakeStringRows) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.values[r.index-1]
	return nil
}
func (r *fakeStringRows) Values() ([]any, error) { return nil, nil }
func (r *fakeStringRows) RawValues() [][]byte    { return nil }
func (r *fakeStringRows) Conn() *pgx.Conn        { return nil }

type fakeSeqRow struct{ seq int64 }

func (r fakeSeqRow) Scan(dest ...any) error {
	*(dest[0].(*int64)) = r.seq
	return nil
}

type fakeCreatedEventRow struct{ seq int64 }

func (r fakeCreatedEventRow) Scan(dest ...any) error {
	// event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at
	*(dest[3].(*int64)) = r.seq
	return nil
}

type fakeErrRow struct{ err error }

func (r fakeErrRow) Scan(_ ...any) error { return r.err }

func TestAppendChangedRoomEventNotifiesOriginAndSpecialistDirectRooms(t *testing.T) {
	db := &fakeRoomEventDB{
		directRooms: []string{"room_dm_specialist", "room_origin"},
	}
	origin := "room_origin"
	seq, err := AppendChangedRoomEvent(context.Background(), store.New(db), ChangeEventContext{
		TenantID:           "tenant_a",
		WorkItemID:         "wi_1",
		OriginRoomID:       &origin,
		Version:            3,
		ExtraDirectRoomIDs: []string{"room_dm_previous"},
	}, "actor_coordinator")
	if err != nil {
		t.Fatalf("AppendChangedRoomEvent failed: %v", err)
	}
	if seq != 1 {
		t.Fatalf("origin seq=%d want 1", seq)
	}
	if len(db.calls) == 0 || db.calls[0] != "LockWorkItemDeliveryRoomsWithDirect" {
		t.Fatalf("expected LockWorkItemDeliveryRoomsWithDirect first, got calls=%v", db.calls)
	}
	if db.lockedOriginRoom != "room_origin" || !slices.Equal(db.lockedExtraRooms, []string{"room_dm_previous"}) {
		t.Fatalf("unexpected lock args: origin=%q extra=%v", db.lockedOriginRoom, db.lockedExtraRooms)
	}
	// room_origin must only be emitted once (not duplicated via directRooms).
	wantAppended := []string{"room_origin", "room_dm_previous", "room_dm_specialist"}
	if !slices.Equal(db.appendedRoomIDs, wantAppended) {
		t.Fatalf("appended rooms=%v want %v", db.appendedRoomIDs, wantAppended)
	}
	wantInvalidated := []string{"room_dm_previous", "room_dm_specialist"}
	if !slices.Equal(db.invalidatedRooms, wantInvalidated) {
		t.Fatalf("invalidated direct rooms=%v want %v", db.invalidatedRooms, wantInvalidated)
	}
}

func TestAppendChangedRoomEventSkipsDeletingDirectRoomGracefully(t *testing.T) {
	db := &fakeRoomEventDB{
		directRooms:   []string{"room_dm_deleting", "room_dm_live"},
		deletingRooms: map[string]bool{"room_dm_deleting": true},
	}
	origin := "room_origin"
	seq, err := AppendChangedRoomEvent(context.Background(), store.New(db), ChangeEventContext{
		TenantID:     "tenant_a",
		WorkItemID:   "wi_2",
		OriginRoomID: &origin,
		Version:      2,
	}, "actor_alice")
	if err != nil {
		t.Fatalf("expected deleting direct room to be skipped cleanly, got %v", err)
	}
	if seq != 1 {
		t.Fatalf("origin seq=%d want 1", seq)
	}
	wantAppended := []string{"room_origin", "room_dm_live"}
	if !slices.Equal(db.appendedRoomIDs, wantAppended) {
		t.Fatalf("appended rooms=%v want %v", db.appendedRoomIDs, wantAppended)
	}
}

func TestAppendChangedEventsHandlesOriginRoomAndRoomlessItems(t *testing.T) {
	t.Run("with origin room emits room event and room attention", func(t *testing.T) {
		db := &fakeRoomEventDB{}
		origin := "room_origin"
		err := appendChangedEvents(context.Background(), store.New(db), Item{
			ID:           "wi_comment_origin",
			TenantID:     "tenant_a",
			OriginRoomID: &origin,
			Version:      4,
		}, "actor_alice")
		if err != nil {
			t.Fatalf("appendChangedEvents(origin) failed: %v", err)
		}
		if !slices.Equal(db.appendedRoomIDs, []string{"room_origin"}) {
			t.Fatalf("appended rooms=%v want [room_origin]", db.appendedRoomIDs)
		}
		if !slices.Equal(db.invalidatedRooms, []string{"room_origin"}) {
			t.Fatalf("invalidated rooms=%v want [room_origin]", db.invalidatedRooms)
		}
	})

	t.Run("without origin room emits tenant work-items invalidation", func(t *testing.T) {
		db := &fakeRoomEventDB{}
		err := appendChangedEvents(context.Background(), store.New(db), Item{
			ID:       "wi_comment_roomless",
			TenantID: "tenant_a",
			Version:  2,
		}, "actor_alice")
		if err != nil {
			t.Fatalf("appendChangedEvents(roomless) failed: %v", err)
		}
		if len(db.appendedRoomIDs) != 0 {
			t.Fatalf("expected zero room events for roomless item, got %v", db.appendedRoomIDs)
		}
		if !slices.Equal(db.invalidatedRooms, []string{"tenant_a"}) {
			t.Fatalf("invalidated resources=%v want [tenant_a]", db.invalidatedRooms)
		}
	})
}
