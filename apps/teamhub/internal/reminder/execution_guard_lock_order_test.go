package reminder

import (
	"context"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type executionGuardLockFakeDB struct {
	events     []string
	roomsByID  map[string]store.Room
	queryCalls int
}

func (db *executionGuardLockFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock "):
		db.events = append(db.events, "advisory:"+args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	case strings.Contains(sql, "-- name: AcquireRoomMutationFence "):
		db.events = append(db.events, "mutation_fence:"+args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
	}
}

func (db *executionGuardLockFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	if !strings.Contains(sql, "-- name: GetRoomByID ") {
		return execGuardFakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
	id := args[0].(string)
	room, ok := db.roomsByID[id]
	if !ok {
		return execGuardFakeRow{err: pgx.ErrNoRows}
	}
	row := make([]any, 36)
	row[0] = room.ID
	row[1] = room.TenantID
	row[2] = room.Name
	row[4] = room.CreatedByActorID
	row[14] = room.ParentRoomID
	row[22] = room.SideChatOfRoomID
	row[29] = room.SideChatKind
	return execGuardFakeRow{values: row}
}

func (db *executionGuardLockFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	if !strings.Contains(sql, "-- name: ListRoomIDsInCanonicalLockOrder ") {
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
	db.queryCalls++
	ids := slices.Clone(args[0].([]string))
	slices.SortFunc(ids, func(left, right string) int {
		lr := execGuardRoomRank(db.roomsByID[left])
		rr := execGuardRoomRank(db.roomsByID[right])
		if lr != rr {
			return lr - rr
		}
		return strings.Compare(left, right)
	})
	return &execGuardStringRows{ids: ids}, nil
}

func execGuardRoomRank(room store.Room) int {
	if room.ParentRoomID.Valid {
		return 2
	}
	if room.SideChatOfRoomID.Valid {
		return 1
	}
	return 0
}

type execGuardFakeRow struct {
	values []any
	err    error
}

func (r execGuardFakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	for i, val := range r.values {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	return nil
}

type execGuardStringRows struct {
	pgx.Rows
	ids []string
	idx int
}

func (r *execGuardStringRows) Close()     {}
func (r *execGuardStringRows) Err() error { return nil }
func (r *execGuardStringRows) Next() bool { return r.idx < len(r.ids) }
func (r *execGuardStringRows) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.ids[r.idx]
	r.idx++
	return nil
}

func TestLockExecutionRoomEnforcesCanonicalParentFirstOrder3585(t *testing.T) {
	t.Parallel()

	t.Run("side chat with ID smaller than parent locks parent first", func(t *testing.T) {
		t.Parallel()
		db := &executionGuardLockFakeDB{
			roomsByID: map[string]store.Room{
				"room_zzz_parent": {ID: "room_zzz_parent", TenantID: "t1"},
				"room_000_sc": {
					ID:               "room_000_sc",
					TenantID:         "t1",
					SideChatOfRoomID: pgtype.Text{String: "room_zzz_parent", Valid: true},
					SideChatKind:     "standard",
				},
			},
		}
		if err := lockExecutionRoom(t.Context(), store.New(db), "room_000_sc"); err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{
			"advisory:room-membership|room_zzz_parent",
			"advisory:room-membership|room_000_sc",
			"mutation_fence:room_000_sc",
		}
		if !slices.Equal(db.events, want) {
			t.Fatalf("events=%v want %v", db.events, want)
		}
	})

	t.Run("thread inside side chat locks root then side chat then thread", func(t *testing.T) {
		t.Parallel()
		db := &executionGuardLockFakeDB{
			roomsByID: map[string]store.Room{
				"room_999_root": {ID: "room_999_root", TenantID: "t1"},
				"room_111_sc": {
					ID:               "room_111_sc",
					TenantID:         "t1",
					SideChatOfRoomID: pgtype.Text{String: "room_999_root", Valid: true},
					SideChatKind:     "standard",
				},
				"room_000_thread": {
					ID:           "room_000_thread",
					TenantID:     "t1",
					ParentRoomID: pgtype.Text{String: "room_111_sc", Valid: true},
				},
			},
		}
		if err := lockExecutionRoom(t.Context(), store.New(db), "room_000_thread"); err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{
			"advisory:room-membership|room_999_root",
			"advisory:room-membership|room_111_sc",
			"advisory:room-membership|room_000_thread",
			"mutation_fence:room_000_thread",
		}
		if !slices.Equal(db.events, want) {
			t.Fatalf("events=%v want %v", db.events, want)
		}
	})

	t.Run("top-level room takes fast path with single lock", func(t *testing.T) {
		t.Parallel()
		db := &executionGuardLockFakeDB{
			roomsByID: map[string]store.Room{
				"room_top": {ID: "room_top", TenantID: "t1"},
			},
		}
		if err := lockExecutionRoom(t.Context(), store.New(db), "room_top"); err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{
			"advisory:room-membership|room_top",
			"mutation_fence:room_top",
		}
		if !slices.Equal(db.events, want) {
			t.Fatalf("events=%v want %v", db.events, want)
		}
		if db.queryCalls != 0 {
			t.Fatalf("queryCalls=%d want 0 for single top-level room", db.queryCalls)
		}
	})
}
