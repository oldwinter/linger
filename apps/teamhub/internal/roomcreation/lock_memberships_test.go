package roomcreation

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type membershipLockFakeDB struct {
	events       []string
	rankByRoomID map[string]int
	missingIDs   map[string]bool
	queryErr     error
	queryCalls   int
}

func (db *membershipLockFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock ") {
		db.events = append(db.events, "advisory:"+args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	}
	return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
}

func (db *membershipLockFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	if !strings.Contains(sql, "-- name: ListRoomIDsInCanonicalLockOrder ") {
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
	db.queryCalls++
	if db.queryErr != nil {
		return nil, db.queryErr
	}
	input := args[0].([]string)
	present := make([]string, 0, len(input))
	for _, id := range input {
		if db.missingIDs[id] {
			continue
		}
		present = append(present, id)
	}
	slices.SortFunc(present, func(left, right string) int {
		lr, rr := db.rankByRoomID[left], db.rankByRoomID[right]
		if lr != rr {
			return lr - rr
		}
		return strings.Compare(left, right)
	})
	return &stringSliceRows{ids: present}, nil
}

func (db *membershipLockFakeDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return failedRow{}
}

type stringSliceRows struct {
	pgx.Rows
	ids []string
	idx int
}

func (r *stringSliceRows) Close()     {}
func (r *stringSliceRows) Err() error { return nil }
func (r *stringSliceRows) Next() bool { return r.idx < len(r.ids) }
func (r *stringSliceRows) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.ids[r.idx]
	r.idx++
	return nil
}

func TestLockMembershipsEnforcesCanonicalParentFirstOrder(t *testing.T) {
	t.Parallel()

	t.Run("child ID smaller than parent ID still locks parent before child", func(t *testing.T) {
		t.Parallel()
		for _, input := range [][]string{
			{"room_000_child", "room_zzz_parent"},
			{"room_zzz_parent", "room_000_child"},
			{"room_000_child", "room_zzz_parent", "room_000_child"},
		} {
			db := &membershipLockFakeDB{
				rankByRoomID: map[string]int{
					"room_zzz_parent": 0,
					"room_000_child":  1,
				},
			}
			if err := LockMemberships(t.Context(), store.New(db), input...); err != nil {
				t.Fatalf("LockMemberships(%v) err=%v", input, err)
			}
			want := []string{
				"advisory:room-membership|room_zzz_parent",
				"advisory:room-membership|room_000_child",
			}
			if !slices.Equal(db.events, want) {
				t.Fatalf("input=%v events=%v want=%v", input, db.events, want)
			}
			if db.queryCalls != 1 {
				t.Fatalf("input=%v queryCalls=%d want 1", input, db.queryCalls)
			}
		}
	})

	t.Run("three-level hierarchy locks root then side chat then thread regardless of ID order", func(t *testing.T) {
		t.Parallel()
		db := &membershipLockFakeDB{
			rankByRoomID: map[string]int{
				"room_999_root":     0,
				"room_888_root":     0,
				"room_111_sidechat": 1,
				"room_222_sidechat": 1,
				"room_000_thread":   2,
			},
		}
		err := LockMemberships(
			t.Context(),
			store.New(db),
			"room_000_thread",
			"room_222_sidechat",
			"room_999_root",
			"room_111_sidechat",
			"room_888_root",
		)
		if err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{
			"advisory:room-membership|room_888_root",
			"advisory:room-membership|room_999_root",
			"advisory:room-membership|room_111_sidechat",
			"advisory:room-membership|room_222_sidechat",
			"advisory:room-membership|room_000_thread",
		}
		if !slices.Equal(db.events, want) {
			t.Fatalf("events=%v want=%v", db.events, want)
		}
	})

	t.Run("persisted rooms lock before missing IDs which lock in sorted order", func(t *testing.T) {
		t.Parallel()
		db := &membershipLockFakeDB{
			rankByRoomID: map[string]int{
				"room_zzz_parent": 0,
				"room_bbb_child":  1,
			},
			missingIDs: map[string]bool{
				"room_aaa_missing": true,
				"room_000_missing": true,
			},
		}
		err := LockMemberships(
			t.Context(),
			store.New(db),
			"room_aaa_missing",
			"room_bbb_child",
			"room_000_missing",
			"room_zzz_parent",
		)
		if err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{
			"advisory:room-membership|room_zzz_parent",
			"advisory:room-membership|room_bbb_child",
			"advisory:room-membership|room_000_missing",
			"advisory:room-membership|room_aaa_missing",
		}
		if !slices.Equal(db.events, want) {
			t.Fatalf("events=%v want=%v", db.events, want)
		}
	})

	t.Run("single or duplicate single room takes fast path without hierarchy query", func(t *testing.T) {
		t.Parallel()
		db := &membershipLockFakeDB{}
		if err := LockMemberships(t.Context(), store.New(db), "room_only", "room_only"); err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{"advisory:room-membership|room_only"}
		if !slices.Equal(db.events, want) {
			t.Fatalf("events=%v want=%v", db.events, want)
		}
		if db.queryCalls != 0 {
			t.Fatalf("queryCalls=%d want 0 for single unique room", db.queryCalls)
		}
	})

	t.Run("empty input is no-op and blank ID fails before any query or lock", func(t *testing.T) {
		t.Parallel()
		db := &membershipLockFakeDB{}
		if err := LockMemberships(t.Context(), store.New(db)); err != nil {
			t.Fatalf("empty err=%v", err)
		}
		if len(db.events) != 0 || db.queryCalls != 0 {
			t.Fatalf("unexpected activity on empty input: events=%v calls=%d", db.events, db.queryCalls)
		}
		if err := LockMemberships(t.Context(), store.New(db), "room_a", ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("blank ID err=%v want ErrInvalid", err)
		}
		if len(db.events) != 0 || db.queryCalls != 0 {
			t.Fatalf("blank ID acquired locks or queried DB: events=%v calls=%d", db.events, db.queryCalls)
		}
	})

	t.Run("hierarchy query failure aborts before taking advisory locks", func(t *testing.T) {
		t.Parallel()
		boom := errors.New("db unavailable")
		db := &membershipLockFakeDB{queryErr: boom}
		if err := LockMemberships(t.Context(), store.New(db), "room_a", "room_b"); !errors.Is(err, boom) {
			t.Fatalf("err=%v want %v", err, boom)
		}
		if len(db.events) != 0 {
			t.Fatalf("acquired locks after query failure: %v", db.events)
		}
	})
}
