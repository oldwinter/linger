package agentregistry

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

type agentDeletionLockFakeDB struct {
	events            []string
	rankByRoomID      map[string]int
	pendingRoomScans  [][]string
	pendingScanIndex  int
	deletionRoomIDs   []string
	hierarchyQueryCnt int
}

func (db *agentDeletionLockFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock ") {
		db.events = append(db.events, "advisory:"+args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	}
	return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
}

func (db *agentDeletionLockFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	switch {
	case strings.Contains(sql, "-- name: ListAgentRoomIDsForPendingDecisionCheck "):
		idx := db.pendingScanIndex
		db.pendingScanIndex++
		if idx >= len(db.pendingRoomScans) {
			return &agentLockStringRows{}, nil
		}
		return &agentLockStringRows{values: slices.Clone(db.pendingRoomScans[idx])}, nil
	case strings.Contains(sql, "-- name: ListAgentRoomIDsForDeletion "):
		return &agentLockStringRows{values: slices.Clone(db.deletionRoomIDs)}, nil
	case strings.Contains(sql, "-- name: ListRoomIDsInCanonicalLockOrder "):
		db.hierarchyQueryCnt++
		ids := slices.Clone(args[0].([]string))
		slices.SortFunc(ids, func(left, right string) int {
			lr, rr := db.rankByRoomID[left], db.rankByRoomID[right]
			if lr != rr {
				return lr - rr
			}
			return strings.Compare(left, right)
		})
		return &agentLockStringRows{values: ids}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func (db *agentDeletionLockFakeDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return agentLockErrRow{err: errors.New("unexpected QueryRow")}
}

type agentLockErrRow struct{ err error }

func (r agentLockErrRow) Scan(...any) error { return r.err }

type agentLockStringRows struct {
	pgx.Rows
	values []string
	idx    int
}

func (r *agentLockStringRows) Close()     {}
func (r *agentLockStringRows) Err() error { return nil }
func (r *agentLockStringRows) Next() bool { return r.idx < len(r.values) }
func (r *agentLockStringRows) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.values[r.idx]
	r.idx++
	return nil
}

func TestLockAgentRoomsAndAuthorityUsesCanonicalParentFirstOrder3585(t *testing.T) {
	t.Parallel()

	t.Run("parent locks before lexicographically smaller side chat then agent authority", func(t *testing.T) {
		t.Parallel()
		db := &agentDeletionLockFakeDB{
			rankByRoomID: map[string]int{
				"room_zzz_parent": 0,
				"room_000_sc":     1,
				"room_000_btw":    1,
			},
			pendingRoomScans: [][]string{
				{"room_000_btw", "room_000_sc", "room_zzz_parent"},
				{"room_zzz_parent", "room_000_btw", "room_000_sc"},
			},
		}
		roomIDs, err := lockAgentRoomsAndAuthority(t.Context(), store.New(db), "tenant_1", "actor_agent_1")
		if err != nil {
			t.Fatalf("err=%v", err)
		}
		if len(roomIDs) != 3 {
			t.Fatalf("roomIDs=%v want 3 rooms", roomIDs)
		}
		want := []string{
			"advisory:room-membership|room_zzz_parent",
			"advisory:room-membership|room_000_btw",
			"advisory:room-membership|room_000_sc",
			"advisory:agent-authority|actor_agent_1",
		}
		if !slices.Equal(db.events, want) {
			t.Fatalf("lock sequence:\ngot:  %v\nwant: %v", db.events, want)
		}
		if db.hierarchyQueryCnt != 1 {
			t.Fatalf("hierarchyQueryCnt=%d want 1", db.hierarchyQueryCnt)
		}
	})

	t.Run("lockAgentRoomMembershipsForDeletion also preserves parent-first order", func(t *testing.T) {
		t.Parallel()
		db := &agentDeletionLockFakeDB{
			rankByRoomID: map[string]int{
				"room_zzz_parent": 0,
				"room_000_sc":     1,
			},
			deletionRoomIDs: []string{"room_000_sc", "room_zzz_parent"},
		}
		if _, err := lockAgentRoomMembershipsForDeletion(t.Context(), store.New(db), "tenant_1", "actor_agent_1"); err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{
			"advisory:room-membership|room_zzz_parent",
			"advisory:room-membership|room_000_sc",
		}
		if !slices.Equal(db.events, want) {
			t.Fatalf("events=%v want %v", db.events, want)
		}
	})

	t.Run("concurrently added room after agent lock signals retry", func(t *testing.T) {
		t.Parallel()
		db := &agentDeletionLockFakeDB{
			rankByRoomID: map[string]int{
				"room_zzz_parent": 0,
				"room_000_sc":     1,
			},
			pendingRoomScans: [][]string{
				{"room_zzz_parent"},
				{"room_zzz_parent", "room_000_sc"},
			},
		}
		_, err := lockAgentRoomsAndAuthority(t.Context(), store.New(db), "tenant_1", "actor_agent_1")
		if !errors.Is(err, errAgentRoomsChanged) {
			t.Fatalf("err=%v want errAgentRoomsChanged", err)
		}
	})
}
