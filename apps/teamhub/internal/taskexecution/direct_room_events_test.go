package taskexecution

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

type fakeExecEventDB struct {
	directRooms          []string
	deletingRooms        map[string]bool
	nextSeqByRoom        map[string]int64
	lockedRoomIDs        []string
	appendedRooms        []string
	invalidatedRooms     []string
	invalidatedWorkItems []string
}

func (f *fakeExecEventDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "LockTenantDeliveryAccountsForRooms"):
		f.lockedRoomIDs, _ = args[1].([]string)
		return pgconn.CommandTag{}, nil
	case strings.Contains(sql, "PublishInvalidation"):
		kind, _ := args[1].(string)
		resourceID, _ := args[2].(string)
		if kind == "invalidate.work-items" {
			f.invalidatedWorkItems = append(f.invalidatedWorkItems, resourceID)
		} else {
			f.invalidatedRooms = append(f.invalidatedRooms, resourceID)
		}
		return pgconn.CommandTag{}, nil
	default:
		return pgconn.CommandTag{}, errors.New("unexpected Exec SQL: " + sql)
	}
}

func (f *fakeExecEventDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	if strings.Contains(sql, "ListWorkItemAssigneeDirectRooms") {
		return &fakeExecStringRows{values: f.directRooms}, nil
	}
	return nil, errors.New("unexpected Query SQL: " + sql)
}

func (f *fakeExecEventDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "AllocateRoomSeq"):
		roomID, _ := args[0].(string)
		if f.deletingRooms[roomID] {
			return fakeExecErrRow{err: pgx.ErrNoRows}
		}
		if f.nextSeqByRoom == nil {
			f.nextSeqByRoom = map[string]int64{}
		}
		f.nextSeqByRoom[roomID]++
		return fakeExecSeqRow{seq: f.nextSeqByRoom[roomID]}
	case strings.Contains(sql, "CreateRoomEvent"):
		roomID, _ := args[2].(string)
		seq, _ := args[3].(int64)
		f.appendedRooms = append(f.appendedRooms, roomID)
		return fakeExecEventRow{seq: seq}
	default:
		return fakeExecErrRow{err: errors.New("unexpected QueryRow SQL: " + sql)}
	}
}

type fakeExecStringRows struct {
	pgx.Rows
	values []string
	index  int
}

func (r *fakeExecStringRows) Close()                                       {}
func (r *fakeExecStringRows) Err() error                                   { return nil }
func (r *fakeExecStringRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *fakeExecStringRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *fakeExecStringRows) Next() bool {
	if r.index >= len(r.values) {
		return false
	}
	r.index++
	return true
}
func (r *fakeExecStringRows) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.values[r.index-1]
	return nil
}
func (r *fakeExecStringRows) Values() ([]any, error) { return nil, nil }
func (r *fakeExecStringRows) RawValues() [][]byte    { return nil }
func (r *fakeExecStringRows) Conn() *pgx.Conn        { return nil }

type fakeExecSeqRow struct{ seq int64 }

func (r fakeExecSeqRow) Scan(dest ...any) error {
	*(dest[0].(*int64)) = r.seq
	return nil
}

type fakeExecEventRow struct{ seq int64 }

func (r fakeExecEventRow) Scan(dest ...any) error {
	*(dest[3].(*int64)) = r.seq
	return nil
}

type fakeExecErrRow struct{ err error }

func (r fakeExecErrRow) Scan(_ ...any) error { return r.err }

func TestAppendExecutionEventsForRoomsNotifiesSpecialistDirectRoom(t *testing.T) {
	db := &fakeExecEventDB{
		directRooms:   []string{"room_a_direct_deleting", "room_b_direct_live", "room_z_work"},
		deletingRooms: map[string]bool{"room_a_direct_deleting": true},
	}

	err := appendExecutionEventsForRooms(
		context.Background(),
		store.New(db),
		"tenant_a",
		[]string{"room_z_work", "room_m_origin"},
		"task_1",
		"actor_specialist",
		2,
		5,
		"idle",
		true,
	)
	if err != nil {
		t.Fatalf("appendExecutionEventsForRooms failed: %v", err)
	}
	// All rooms must be locked in sorted canonical ID order in a single call.
	wantLocked := []string{"room_a_direct_deleting", "room_b_direct_live", "room_m_origin", "room_z_work"}
	if !slices.Equal(db.lockedRoomIDs, wantLocked) {
		t.Fatalf("lockedRoomIDs=%v want %v", db.lockedRoomIDs, wantLocked)
	}
	wantAppended := []string{"room_z_work", "room_m_origin", "room_b_direct_live"}
	if !slices.Equal(db.appendedRooms, wantAppended) {
		t.Fatalf("appendedRooms=%v want %v", db.appendedRooms, wantAppended)
	}
	if !slices.Equal(db.invalidatedRooms, wantAppended) {
		t.Fatalf("invalidatedRooms=%v want %v", db.invalidatedRooms, wantAppended)
	}
	if !slices.Equal(db.invalidatedWorkItems, []string{"tenant_a"}) {
		t.Fatalf("invalidatedWorkItems=%v want [tenant_a]", db.invalidatedWorkItems)
	}
}
