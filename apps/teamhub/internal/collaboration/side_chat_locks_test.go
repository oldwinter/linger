package collaboration

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type sideChatLockFakeTx struct {
	pgx.Tx
	events      []string
	roomsByID   map[string]store.Room
	btwPlans    [][]store.ListActiveBtwSideChatIDsByParentRoomAndMemberRow
	btwPlanCall int
}

func (tx *sideChatLockFakeTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock ") {
		tx.events = append(tx.events, "advisory:"+args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	}
	return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
}

func (tx *sideChatLockFakeTx) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "-- name: GetRoomByID "):
		id := args[0].(string)
		tx.events = append(tx.events, "get_room_by_id:"+id)
		room, ok := tx.roomsByID[id]
		if !ok {
			return fakeRow{err: pgx.ErrNoRows}
		}
		row := make([]any, 36)
		row[0] = room.ID
		row[1] = room.TenantID
		row[2] = room.Name
		row[4] = room.CreatedByActorID
		row[5] = room.NextRoomSeq
		row[8] = room.DeletionStartedAt
		row[10] = room.DeletedAt
		row[22] = room.SideChatOfRoomID
		row[25] = room.AutoTitle
		row[27] = room.QuickAskEphemeral
		row[29] = room.SideChatKind
		row[31] = room.MemoryExcluded
		row[32] = room.MuteNotifications
		return fakeRow{values: row}
	case strings.Contains(sql, "-- name: IsDirectRoom "),
		strings.Contains(sql, "-- name: IsSideChatRoom "),
		strings.Contains(sql, "-- name: IsChannelRoom "),
		strings.Contains(sql, "-- name: IsThreadRoom "):
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: GetRoomOwnerAuthority "):
		tx.events = append(tx.events, "get_room_owner_authority:"+args[0].(string))
		return fakeRow{err: ErrRoomOwnerRequired}
	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

func (tx *sideChatLockFakeTx) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	switch {
	case strings.Contains(sql, "-- name: ListActiveStandardSideChatIDsByParentRoom "):
		return &fakeRows{}, nil
	case strings.Contains(sql, "-- name: ListActiveBtwSideChatIDsByParentRoomAndMember "):
		tx.events = append(tx.events, fmt.Sprintf("list_btw:%d", tx.btwPlanCall))
		idx := tx.btwPlanCall
		tx.btwPlanCall++
		if idx >= len(tx.btwPlans) {
			return &fakeRows{}, nil
		}
		rows := make([][]any, 0, len(tx.btwPlans[idx]))
		for _, item := range tx.btwPlans[idx] {
			rows = append(rows, []any{item.ID, item.OwnedByActor})
		}
		return &fakeRows{values: rows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func TestLockSideChatParentRoomEnforcesNonEmptyAndAdvisoryLock(t *testing.T) {
	t.Parallel()
	tx := &sideChatLockFakeTx{}
	if err := lockSideChatParentRoom(t.Context(), store.New(tx), "  "); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("empty roomID err=%v, want pgx.ErrNoRows", err)
	}
	if len(tx.events) != 0 {
		t.Fatalf("empty roomID acquired unexpected locks: %v", tx.events)
	}
	if err := lockSideChatParentRoom(t.Context(), store.New(tx), "room_parent"); err != nil {
		t.Fatalf("lockSideChatParentRoom err=%v", err)
	}
	want := []string{"advisory:room-membership|room_parent"}
	if !slices.Equal(tx.events, want) {
		t.Fatalf("events=%v want %v", tx.events, want)
	}
}

func TestLockSideChatParentAndChildRoomsEnforcesVerifiedParentBeforeChild(t *testing.T) {
	t.Parallel()
	t.Run("verified child locks parent then child", func(t *testing.T) {
		tx := &sideChatLockFakeTx{
			roomsByID: map[string]store.Room{
				"room_child": {
					ID:               "room_child",
					TenantID:         "tenant_1",
					SideChatOfRoomID: pgtype.Text{String: "room_parent", Valid: true},
					SideChatKind:     "btw",
				},
			},
		}
		if err := lockSideChatParentAndChildRooms(t.Context(), store.New(tx), "room_parent", "room_child"); err != nil {
			t.Fatalf("err=%v", err)
		}
		want := []string{
			"advisory:room-membership|room_parent",
			"get_room_by_id:room_child",
			"advisory:room-membership|room_child",
		}
		if !slices.Equal(tx.events, want) {
			t.Fatalf("events=%v want %v", tx.events, want)
		}
	})

	t.Run("swapped parent and child fails closed before locking child", func(t *testing.T) {
		tx := &sideChatLockFakeTx{
			roomsByID: map[string]store.Room{
				"room_parent": {
					ID:           "room_parent",
					TenantID:     "tenant_1",
					SideChatKind: "standard",
				},
			},
		}
		err := lockSideChatParentAndChildRooms(t.Context(), store.New(tx), "room_child", "room_parent")
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("err=%v want pgx.ErrNoRows", err)
		}
		want := []string{
			"advisory:room-membership|room_child",
			"get_room_by_id:room_parent",
		}
		if !slices.Equal(tx.events, want) {
			t.Fatalf("events=%v want %v", tx.events, want)
		}
	})
}

func TestDeleteRoomMemberTxRefreshesBtwPlanAfterLockingChildren(t *testing.T) {
	t.Parallel()
	tx := &sideChatLockFakeTx{
		btwPlans: [][]store.ListActiveBtwSideChatIDsByParentRoomAndMemberRow{
			{{ID: "btw_vanished", OwnedByActor: true}},
			nil,
		},
	}
	svc := &Service{queries: store.New(tx)}
	_, err := svc.deleteRoomMemberTx(t.Context(), tx, "acct_owner", "room_parent", "actor_bob")
	if !errors.Is(err, ErrRoomOwnerRequired) {
		t.Fatalf("err=%v want ErrRoomOwnerRequired", err)
	}
	want := []string{
		"advisory:room-membership|room_parent",
		"list_btw:0",
		"advisory:room-membership|btw_vanished",
		"list_btw:1",
		"get_room_owner_authority:room_parent",
	}
	if !slices.Equal(tx.events, want) {
		t.Fatalf("events=%v want %v", tx.events, want)
	}
}
