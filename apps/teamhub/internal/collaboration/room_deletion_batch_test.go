package collaboration

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type roomDeletionBatchFakeDB struct {
	pgx.Tx
	mu              sync.Mutex
	queryCounts     map[string]int
	chunkSizes      map[string][]int
	childSideChats  []string
	workRooms       map[string]bool
	membersByRoom   map[string][]store.ListRoomMembersForDeletionRow
	missingLocked   map[string]bool // key: roomID+"|"+actorID
	pendingByPair   map[string]bool // key: roomID+"|"+actorID
	failOnQuery     string
	failOnCall      int
	failErr         error
	lockOrderEvents []string
}

func (db *roomDeletionBatchFakeDB) record(sql string, chunkLen int) (string, error) {
	name := "unknown"
	if after, ok := strings.CutPrefix(sql, "-- name: "); ok {
		name, _, _ = strings.Cut(after, " ")
	}
	db.mu.Lock()
	defer db.mu.Unlock()
	if db.queryCounts == nil {
		db.queryCounts = make(map[string]int)
	}
	if db.chunkSizes == nil {
		db.chunkSizes = make(map[string][]int)
	}
	db.queryCounts[name]++
	if chunkLen >= 0 {
		db.chunkSizes[name] = append(db.chunkSizes[name], chunkLen)
	}
	if db.failOnQuery == name && db.failErr != nil && (db.failOnCall == 0 || db.queryCounts[name] == db.failOnCall) {
		return name, db.failErr
	}
	return name, nil
}

func (db *roomDeletionBatchFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	name, err := db.record(sql, -1)
	if err != nil {
		return pgconn.CommandTag{}, err
	}
	if name == "AcquireAdvisoryTransactionLock" {
		db.mu.Lock()
		db.lockOrderEvents = append(db.lockOrderEvents, "advisory:"+args[0].(string))
		db.mu.Unlock()
		return pgconn.NewCommandTag("SELECT 1"), nil
	}
	return pgconn.NewCommandTag("SELECT 0"), nil
}

func (db *roomDeletionBatchFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	chunkLen := -1
	if strings.Contains(sql, "-- name: HasAnyWorkRoomLinkForRooms ") ||
		strings.Contains(sql, "-- name: HasAnyPendingTypedCardDecisionForRoomMembers ") {
		chunkLen = len(args[0].([]string))
	}
	name, err := db.record(sql, chunkLen)
	if err != nil {
		return fakeRow{err: err}
	}
	switch name {
	case "GetRoomForAccount":
		row := make([]any, 36)
		row[0] = args[0].(string)
		row[1] = "tenant_1"
		row[2] = "Room"
		row[4] = "actor_owner"
		row[5] = int64(1)
		row[25] = false
		row[27] = false
		row[29] = "standard"
		row[31] = false
		row[32] = false
		return fakeRow{values: row}
	case "IsThreadRoom", "IsDirectRoom", "IsChannelRoom":
		return fakeRow{values: []any{false}}
	case "GetRoomOwnerAuthority":
		return fakeRow{values: []any{"tenant_1", "actor_owner", "owner"}}
	case "HasAnyWorkRoomLinkForRooms":
		for _, id := range args[0].([]string) {
			if db.workRooms[id] {
				return fakeRow{values: []any{true}}
			}
		}
		return fakeRow{values: []any{false}}
	case "HasAnyPendingTypedCardDecisionForRoomMembers":
		roomIDs := args[0].([]string)
		actorIDs := args[1].([]string)
		for i := range roomIDs {
			if db.pendingByPair[roomIDs[i]+"|"+actorIDs[i]] {
				return fakeRow{values: []any{true}}
			}
		}
		return fakeRow{values: []any{false}}
	case "GetRoomByID":
		return fakeRow{err: pgx.ErrNoRows}
	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow %q", name)}
	}
}

func (db *roomDeletionBatchFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	chunkLen := -1
	if strings.Contains(sql, "-- name: ListRoomMembersForDeletionByRooms ") ||
		strings.Contains(sql, "-- name: ListRoomMembersForUpdateByPairs ") {
		chunkLen = len(args[0].([]string))
	}
	name, err := db.record(sql, chunkLen)
	if err != nil {
		return nil, err
	}
	switch name {
	case "ListLiveChildSideChatIDsByParentRoom":
		rows := make([][]any, 0, len(db.childSideChats))
		for _, id := range db.childSideChats {
			rows = append(rows, []any{id})
		}
		return &fakeRows{values: rows}, nil
	case "ListRoomMembersForDeletionByRooms":
		roomIDs := args[0].([]string)
		rows := make([][]any, 0)
		for _, roomID := range roomIDs {
			for _, m := range db.membersByRoom[roomID] {
				rows = append(rows, []any{roomID, m.ActorID, m.ActorKind})
			}
		}
		return &fakeRows{values: rows}, nil
	case "ListRoomMembersForUpdateByPairs":
		roomIDs := args[0].([]string)
		actorIDs := args[1].([]string)
		rows := make([][]any, 0, len(roomIDs))
		for i := range roomIDs {
			roomID, actorID := roomIDs[i], actorIDs[i]
			if db.missingLocked[roomID+"|"+actorID] {
				continue
			}
			db.mu.Lock()
			db.lockOrderEvents = append(db.lockOrderEvents, "lock_member:"+roomID+":"+actorID)
			db.mu.Unlock()
			kind := "human"
			for _, m := range db.membersByRoom[roomID] {
				if m.ActorID == actorID {
					kind = m.ActorKind
					break
				}
			}
			rows = append(rows, []any{
				roomID, "tenant_1", actorID, "member", "actor_owner",
				pgtype.Timestamptz{}, pgtype.Timestamptz{}, "epoch_" + actorID,
				kind, actorID, "human", "Owner",
			})
		}
		return &fakeRows{values: rows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query %q", name)
	}
}

func TestPreflightDeleteRoomBatchesQueriesAndPreservesPairExactness(t *testing.T) {
	t.Parallel()
	childIDs := make([]string, 10)
	membersByRoom := map[string][]store.ListRoomMembersForDeletionRow{
		"room_parent": {
			{ActorID: "actor_owner", ActorKind: "human"},
			{ActorID: "actor_a", ActorKind: "agent"},
		},
	}
	for i := range childIDs {
		childID := fmt.Sprintf("room_child_%02d", i)
		childIDs[i] = childID
		membersByRoom[childID] = []store.ListRoomMembersForDeletionRow{
			{ActorID: "actor_owner", ActorKind: "human"},
			{ActorID: fmt.Sprintf("actor_child_%02d", i), ActorKind: "agent"},
		}
	}

	t.Run("cross-room non-member pending decision does not trigger false positive", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			childSideChats: childIDs,
			membersByRoom:  membersByRoom,
			// actor_child_00 is NOT a member of room_parent; pair-wise matching must ignore this.
			pendingByPair: map[string]bool{
				"room_parent|actor_child_00": true,
			},
		}
		svc := &Service{queries: store.New(db)}
		// Preflight reaches GetRoom at the end, which returns ErrNoRows in this focused fake.
		_, err := svc.PreflightDeleteRoom(t.Context(), "acc_owner", "tenant_1", "room_parent")
		if errors.Is(err, ErrPendingCardDecision) {
			t.Fatalf("cross-room non-member decision triggered false positive ErrPendingCardDecision")
		}
		if db.queryCounts["HasAnyWorkRoomLinkForRooms"] != 1 {
			t.Fatalf("HasAnyWorkRoomLinkForRooms calls = %d, want 1", db.queryCounts["HasAnyWorkRoomLinkForRooms"])
		}
		if db.queryCounts["ListRoomMembersForDeletionByRooms"] != 1 {
			t.Fatalf("ListRoomMembersForDeletionByRooms calls = %d, want 1", db.queryCounts["ListRoomMembersForDeletionByRooms"])
		}
		if db.queryCounts["HasAnyPendingTypedCardDecisionForRoomMembers"] != 1 {
			t.Fatalf("HasAnyPendingTypedCardDecisionForRoomMembers calls = %d, want 1", db.queryCounts["HasAnyPendingTypedCardDecisionForRoomMembers"])
		}
		if db.queryCounts["HasWorkRoomLink"] != 0 || db.queryCounts["ListRoomMembersForDeletion"] != 0 || db.queryCounts["HasPendingTypedCardDecisionForMember"] != 0 {
			t.Fatalf("unexpected legacy N+1 query calls: %+v", db.queryCounts)
		}
	})

	t.Run("matching room-member pair returns ErrPendingCardDecision in O(1) queries", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			childSideChats: childIDs,
			membersByRoom:  membersByRoom,
			pendingByPair: map[string]bool{
				"room_child_07|actor_child_07": true,
			},
		}
		svc := &Service{queries: store.New(db)}
		_, err := svc.PreflightDeleteRoom(t.Context(), "acc_owner", "tenant_1", "room_parent")
		if !errors.Is(err, ErrPendingCardDecision) {
			t.Fatalf("err = %v, want ErrPendingCardDecision", err)
		}
		if db.queryCounts["HasAnyWorkRoomLinkForRooms"] != 1 ||
			db.queryCounts["ListRoomMembersForDeletionByRooms"] != 1 ||
			db.queryCounts["HasAnyPendingTypedCardDecisionForRoomMembers"] != 1 {
			t.Fatalf("unexpected batch query counts: %+v", db.queryCounts)
		}
	})

	t.Run("work room link on child returns ErrRoomIsWorkRoom before listing members", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			childSideChats: childIDs,
			membersByRoom:  membersByRoom,
			workRooms:      map[string]bool{"room_child_04": true},
		}
		svc := &Service{queries: store.New(db)}
		_, err := svc.PreflightDeleteRoom(t.Context(), "acc_owner", "tenant_1", "room_parent")
		if !errors.Is(err, ErrRoomIsWorkRoom) {
			t.Fatalf("err = %v, want ErrRoomIsWorkRoom", err)
		}
		if db.queryCounts["HasAnyWorkRoomLinkForRooms"] != 1 || db.queryCounts["ListRoomMembersForDeletionByRooms"] != 0 {
			t.Fatalf("unexpected query counts: %+v", db.queryCounts)
		}
	})
}

func TestRoomDeletionBatchChunkingAndChunk2Errors(t *testing.T) {
	t.Parallel()
	const total = roomDeletionBatchSize + 5
	roomIDs := make([]string, total)
	pairs := make([]roomDeletionMemberPair, total)
	membersByRoom := make(map[string][]store.ListRoomMembersForDeletionRow, total)
	for i := range total {
		rid := fmt.Sprintf("room_%04d", i)
		aid := fmt.Sprintf("actor_%04d", i)
		roomIDs[i] = rid
		pairs[i] = roomDeletionMemberPair{roomID: rid, actorID: aid}
		membersByRoom[rid] = []store.ListRoomMembersForDeletionRow{{ActorID: aid, ActorKind: "human"}}
	}
	wantChunks := []int{roomDeletionBatchSize, 5}
	chunk2Err := errors.New("chunk 2 failure")

	t.Run("HasAnyWorkRoomLinkForRooms chunks and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{}
		managed, err := hasAnyWorkRoomLinkInBatches(t.Context(), store.New(db), roomIDs)
		if err != nil || managed {
			t.Fatalf("managed=%v err=%v, want false nil", managed, err)
		}
		if !slices.Equal(db.chunkSizes["HasAnyWorkRoomLinkForRooms"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["HasAnyWorkRoomLinkForRooms"], wantChunks)
		}

		dbErr := &roomDeletionBatchFakeDB{failOnQuery: "HasAnyWorkRoomLinkForRooms", failOnCall: 2, failErr: chunk2Err}
		if _, err := hasAnyWorkRoomLinkInBatches(t.Context(), store.New(dbErr), roomIDs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})

	t.Run("ListRoomMembersForDeletionByRooms chunks and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom}
		rows, err := listRoomMembersForDeletionInBatches(t.Context(), store.New(db), roomIDs)
		if err != nil || len(rows) != total {
			t.Fatalf("len=%d err=%v, want %d nil", len(rows), err, total)
		}
		if !slices.Equal(db.chunkSizes["ListRoomMembersForDeletionByRooms"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["ListRoomMembersForDeletionByRooms"], wantChunks)
		}

		dbErr := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom, failOnQuery: "ListRoomMembersForDeletionByRooms", failOnCall: 2, failErr: chunk2Err}
		if _, err := listRoomMembersForDeletionInBatches(t.Context(), store.New(dbErr), roomIDs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})

	t.Run("ListRoomMembersForUpdateByPairs chunks, fails closed on missing row, and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom}
		byRoom, memberIDs, err := lockRoomMembersForUpdateInBatches(t.Context(), store.New(db), pairs)
		if err != nil || len(byRoom) != total || len(memberIDs) != total {
			t.Fatalf("byRoom=%d memberIDs=%d err=%v", len(byRoom), len(memberIDs), err)
		}
		if !slices.Equal(db.chunkSizes["ListRoomMembersForUpdateByPairs"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["ListRoomMembersForUpdateByPairs"], wantChunks)
		}

		dbMissing := &roomDeletionBatchFakeDB{
			membersByRoom: membersByRoom,
			missingLocked: map[string]bool{"room_0502|actor_0502": true},
		}
		if _, _, err := lockRoomMembersForUpdateInBatches(t.Context(), store.New(dbMissing), pairs); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("missing row err=%v want pgx.ErrNoRows", err)
		}

		dbErr := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom, failOnQuery: "ListRoomMembersForUpdateByPairs", failOnCall: 2, failErr: chunk2Err}
		if _, _, err := lockRoomMembersForUpdateInBatches(t.Context(), store.New(dbErr), pairs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})

	t.Run("HasAnyPendingTypedCardDecisionForRoomMembers chunks and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			pendingByPair: map[string]bool{"room_0504|actor_0504": true},
		}
		pending, err := hasAnyPendingTypedCardDecisionInBatches(t.Context(), store.New(db), pairs)
		if err != nil || !pending {
			t.Fatalf("pending=%v err=%v, want true nil", pending, err)
		}
		if !slices.Equal(db.chunkSizes["HasAnyPendingTypedCardDecisionForRoomMembers"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["HasAnyPendingTypedCardDecisionForRoomMembers"], wantChunks)
		}

		dbErr := &roomDeletionBatchFakeDB{failOnQuery: "HasAnyPendingTypedCardDecisionForRoomMembers", failOnCall: 2, failErr: chunk2Err}
		if _, err := hasAnyPendingTypedCardDecisionInBatches(t.Context(), store.New(dbErr), pairs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})
}
