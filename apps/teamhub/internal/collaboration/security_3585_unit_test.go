package collaboration

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type security3585FakeDB struct {
	events            []string
	roomsByID         map[string]store.Room
	hasLeftByRoomID   map[string]bool
	humanActor        store.Actor
	departedStateLog  []store.SetSideChatInheritedDepartedStateParams
	messageReadCalled bool
}

func (db *security3585FakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock "):
		db.events = append(db.events, "advisory:"+args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	case strings.Contains(sql, "-- name: SetSideChatInheritedDepartedState "):
		params := store.SetSideChatInheritedDepartedStateParams{
			LeftAt:  args[0].(pgtype.Timestamptz),
			RoomID:  args[1].(string),
			ActorID: args[2].(string),
		}
		db.departedStateLog = append(db.departedStateLog, params)
		db.events = append(db.events, "set_departed:"+params.RoomID+":"+params.ActorID)
		return pgconn.NewCommandTag("INSERT 0 1"), nil
	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
	}
}

func (db *security3585FakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "-- name: GetRoomByID "):
		id := args[0].(string)
		db.events = append(db.events, "get_room_by_id:"+id)
		return roomToFakeRow(db.roomsByID, id)
	case strings.Contains(sql, "-- name: GetRoomForAccount "):
		id := args[0].(string)
		db.events = append(db.events, "get_room_for_account:"+id)
		return roomToFakeRow(db.roomsByID, id)
	case strings.Contains(sql, "-- name: GetHumanActor "):
		db.events = append(db.events, "get_human_actor")
		a := db.humanActor
		return fakeRow{values: []any{a.ID, a.TenantID, a.Kind, a.DisplayName, a.AccountID, a.Handle, a.CreatedAt}}
	case strings.Contains(sql, "-- name: GetRoomParticipationForAccount "):
		id := args[0].(string)
		db.events = append(db.events, "get_participation:"+id)
		return fakeRow{values: []any{pgtype.Bool{Bool: db.hasLeftByRoomID[id], Valid: true}}}
	case strings.Contains(sql, "-- name: IsThreadRoom "):
		id := args[0].(string)
		room := db.roomsByID[id]
		return fakeRow{values: []any{room.ParentRoomID.Valid}}
	case strings.Contains(sql, "-- name: GetMessageInRoom "):
		db.messageReadCalled = true
		return fakeRow{err: errors.New("GetMessageInRoom must not run for departed member")}
	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

func (db *security3585FakeDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func roomToFakeRow(rooms map[string]store.Room, id string) pgx.Row {
	room, ok := rooms[id]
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
	row[12] = room.DirectHumanActorID
	row[13] = room.DirectAgentActorID
	row[14] = room.ParentRoomID
	row[22] = room.SideChatOfRoomID
	row[24] = room.ArchivedAt
	row[25] = room.AutoTitle
	row[27] = room.QuickAskEphemeral
	row[29] = room.SideChatKind
	row[30] = room.OwnerHumanActorID
	row[31] = room.MemoryExcluded
	row[32] = room.MuteNotifications
	row[33] = room.ChannelKind
	return fakeRow{values: row}
}

func TestRecapSideChatLocksParentBeforeSmallerChildAndChecksArchivedAfterLock3585(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Second)

	t.Run("parent lock precedes child lookup and child lock even when child ID < parent ID", func(t *testing.T) {
		t.Parallel()
		db := &security3585FakeDB{
			humanActor: store.Actor{ID: "actor_alice", TenantID: "t1", Kind: "human"},
			roomsByID: map[string]store.Room{
				"room_zzz_parent": {
					ID:           "room_zzz_parent",
					TenantID:     "t1",
					SideChatKind: "standard",
				},
				"room_000_child": {
					ID:               "room_000_child",
					TenantID:         "t1",
					SideChatOfRoomID: pgtype.Text{String: "room_zzz_parent", Valid: true},
					SideChatKind:     "standard",
				},
			},
		}
		_, _, _, _, _, err := lockAndAuthorizeSideChatRecap(
			t.Context(), store.New(db), "acct_alice", "room_zzz_parent", "room_000_child", false,
		)
		if err != nil {
			t.Fatalf("unexpected err=%v", err)
		}
		wantPrefix := []string{
			"advisory:room-membership|room_zzz_parent",
			"get_room_by_id:room_000_child",
			"advisory:room-membership|room_000_child",
			"get_room_for_account:room_zzz_parent",
		}
		if len(db.events) < len(wantPrefix) || !slices.Equal(db.events[:len(wantPrefix)], wantPrefix) {
			t.Fatalf("events=%v want prefix %v", db.events, wantPrefix)
		}
	})

	t.Run("parent archived after lock acquisition returns ErrRoomArchived", func(t *testing.T) {
		t.Parallel()
		db := &security3585FakeDB{
			humanActor: store.Actor{ID: "actor_alice", TenantID: "t1", Kind: "human"},
			roomsByID: map[string]store.Room{
				"room_zzz_parent": {
					ID:           "room_zzz_parent",
					TenantID:     "t1",
					ArchivedAt:   pgtype.Timestamptz{Time: now, Valid: true},
					SideChatKind: "standard",
				},
				"room_000_child": {
					ID:               "room_000_child",
					TenantID:         "t1",
					SideChatOfRoomID: pgtype.Text{String: "room_zzz_parent", Valid: true},
					SideChatKind:     "standard",
				},
			},
		}
		_, _, _, _, _, err := lockAndAuthorizeSideChatRecap(
			t.Context(), store.New(db), "acct_alice", "room_zzz_parent", "room_000_child", false,
		)
		if !errors.Is(err, ErrRoomArchived) {
			t.Fatalf("err=%v want ErrRoomArchived", err)
		}
	})
}

func TestDepartedMemberBlockedFromUpdateDeleteSideChatAndCreateThread3585(t *testing.T) {
	t.Parallel()

	t.Run("updateSideChat rejects departed member with ErrRoomParticipationLeft", func(t *testing.T) {
		t.Parallel()
		db := &security3585FakeDB{
			humanActor: store.Actor{ID: "actor_bob", TenantID: "t1", Kind: "human"},
			roomsByID: map[string]store.Room{
				"room_parent": {ID: "room_parent", TenantID: "t1", SideChatKind: "standard"},
				"room_sc": {
					ID:               "room_sc",
					TenantID:         "t1",
					SideChatOfRoomID: pgtype.Text{String: "room_parent", Valid: true},
					SideChatKind:     "standard",
				},
			},
			hasLeftByRoomID: map[string]bool{"room_parent": true},
		}
		_, _, _, err := lockAndAuthorizeSideChatUpdate(
			t.Context(), store.New(db), "acct_bob", "room_parent", "room_sc", false, false, false,
		)
		if !errors.Is(err, ErrRoomParticipationLeft) {
			t.Fatalf("err=%v want ErrRoomParticipationLeft", err)
		}
	})

	t.Run("deleteSideChat rejects departed member with ErrRoomParticipationLeft", func(t *testing.T) {
		t.Parallel()
		db := &security3585FakeDB{
			humanActor: store.Actor{ID: "actor_bob", TenantID: "t1", Kind: "human"},
			roomsByID: map[string]store.Room{
				"room_parent": {ID: "room_parent", TenantID: "t1", SideChatKind: "standard"},
				"room_btw": {
					ID:                "room_btw",
					TenantID:          "t1",
					SideChatOfRoomID:  pgtype.Text{String: "room_parent", Valid: true},
					SideChatKind:      "btw",
					OwnerHumanActorID: pgtype.Text{String: "actor_bob", Valid: true},
				},
			},
			hasLeftByRoomID: map[string]bool{"room_parent": true},
		}
		_, err := lockAndAuthorizeSideChatDelete(t.Context(), store.New(db), "acct_bob", "room_parent", "room_btw")
		if !errors.Is(err, ErrRoomParticipationLeft) {
			t.Fatalf("err=%v want ErrRoomParticipationLeft", err)
		}
	})

	t.Run("recapSideChat rejects departed member with ErrRoomParticipationLeft", func(t *testing.T) {
		t.Parallel()
		db := &security3585FakeDB{
			humanActor: store.Actor{ID: "actor_bob", TenantID: "t1", Kind: "human"},
			roomsByID: map[string]store.Room{
				"room_parent": {ID: "room_parent", TenantID: "t1", SideChatKind: "standard"},
				"room_sc": {
					ID:               "room_sc",
					TenantID:         "t1",
					SideChatOfRoomID: pgtype.Text{String: "room_parent", Valid: true},
					SideChatKind:     "standard",
				},
			},
			hasLeftByRoomID: map[string]bool{"room_parent": true},
		}
		_, _, _, _, _, err := lockAndAuthorizeSideChatRecap(t.Context(), store.New(db), "acct_bob", "room_parent", "room_sc", false)
		if !errors.Is(err, ErrRoomParticipationLeft) {
			t.Fatalf("err=%v want ErrRoomParticipationLeft", err)
		}
	})

	t.Run("CreateOrGetMessageThread rejects departed parent member before reading root message", func(t *testing.T) {
		t.Parallel()
		db := &security3585FakeDB{
			roomsByID: map[string]store.Room{
				"room_parent": {ID: "room_parent", TenantID: "t1", SideChatKind: "standard"},
			},
			hasLeftByRoomID: map[string]bool{"room_parent": true},
		}
		_, _, err := createOrGetMessageThreadTx(t.Context(), store.New(db), "acct_bob", "room_parent", "msg_after_leave")
		if !errors.Is(err, ErrRoomParticipationLeft) {
			t.Fatalf("err=%v want ErrRoomParticipationLeft", err)
		}
		if db.messageReadCalled {
			t.Fatal("GetMessageInRoom was called for a departed member")
		}
	})

	t.Run("CreateOrGetMessageThread rejects side chat thread when root parent is departed", func(t *testing.T) {
		t.Parallel()
		db := &security3585FakeDB{
			roomsByID: map[string]store.Room{
				"room_sc": {
					ID:               "room_sc",
					TenantID:         "t1",
					SideChatOfRoomID: pgtype.Text{String: "room_parent", Valid: true},
					SideChatKind:     "standard",
				},
			},
			hasLeftByRoomID: map[string]bool{
				"room_sc":     false,
				"room_parent": true,
			},
		}
		_, _, err := createOrGetMessageThreadTx(t.Context(), store.New(db), "acct_bob", "room_sc", "msg_1")
		if !errors.Is(err, ErrRoomParticipationLeft) {
			t.Fatalf("err=%v want ErrRoomParticipationLeft", err)
		}
		if db.messageReadCalled {
			t.Fatal("GetMessageInRoom was called when root parent was departed")
		}
	})
}

func TestApplyInheritedDepartedSideChatStatesDeterministicOrder3585(t *testing.T) {
	t.Parallel()
	t1 := pgtype.Timestamptz{Time: time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC), Valid: true}
	t2 := pgtype.Timestamptz{Time: time.Date(2027, 1, 2, 4, 5, 6, 0, time.UTC), Valid: true}
	db := &security3585FakeDB{}

	err := applyInheritedDepartedSideChatStates(t.Context(), store.New(db), "sc_new", map[string]pgtype.Timestamptz{
		"actor_bob":    t1,
		"actor_bob_am": t2,
	})
	if err != nil {
		t.Fatalf("err=%v", err)
	}
	wantEvents := []string{
		"set_departed:sc_new:actor_bob",
		"set_departed:sc_new:actor_bob_am",
	}
	if !slices.Equal(db.events, wantEvents) {
		t.Fatalf("events=%v want %v", db.events, wantEvents)
	}
	if !db.departedStateLog[0].LeftAt.Time.Equal(t1.Time) || !db.departedStateLog[1].LeftAt.Time.Equal(t2.Time) {
		t.Fatalf("timestamps=%+v want %v, %v", db.departedStateLog, t1.Time, t2.Time)
	}
}

func TestAgentActiveParticipationSQLIncludesParentSideChatDefense3585(t *testing.T) {
	t.Parallel()
	for _, snippet := range []string{
		"sc_room.side_chat_of_room_id",
		"parent_dep.left_at IS NOT NULL",
		"parent_owner_dep.left_at IS NOT NULL",
	} {
		if !strings.Contains(agentActiveParticipationSQL, snippet) {
			t.Fatalf("agentActiveParticipationSQL missing defense-in-depth clause %q", snippet)
		}
	}
}
