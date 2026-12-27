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
	seenTenants     map[string][]string
	childSideChats  []string
	workRooms       map[string]bool                                  // key: tenantID+"|"+roomID
	membersByRoom   map[string][]store.ListRoomMembersForDeletionRow // key: tenantID+"|"+roomID
	missingLocked   map[string]bool                                  // key: tenantID+"|"+roomID+"|"+actorID
	pendingByPair   map[string]bool                                  // key: tenantID+"|"+roomID+"|"+actorID
	failOnQuery     string
	failOnCall      int
	failErr         error
	lockOrderEvents []string
}

func (db *roomDeletionBatchFakeDB) record(sql string, tenantID string, chunkLen int) (string, error) {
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
	if db.seenTenants == nil {
		db.seenTenants = make(map[string][]string)
	}
	db.queryCounts[name]++
	if tenantID != "" {
		db.seenTenants[name] = append(db.seenTenants[name], tenantID)
	}
	if chunkLen >= 0 {
		db.chunkSizes[name] = append(db.chunkSizes[name], chunkLen)
	}
	if db.failOnQuery == name && db.failErr != nil && (db.failOnCall == 0 || db.queryCounts[name] == db.failOnCall) {
		return name, db.failErr
	}
	return name, nil
}

func (db *roomDeletionBatchFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	name, err := db.record(sql, "", -1)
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
	tenantID := ""
	chunkLen := -1
	switch {
	case strings.Contains(sql, "-- name: HasAnyWorkRoomLinkForRooms "):
		tenantID = args[0].(string)
		chunkLen = len(args[1].([]string))
	case strings.Contains(sql, "-- name: HasAnyPendingTypedCardDecisionForRoomMembers "):
		chunkLen = len(args[0].([]string))
		tenantID = args[2].(string)
	}
	name, err := db.record(sql, tenantID, chunkLen)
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
		for _, id := range args[1].([]string) {
			if db.workRooms[tenantID+"|"+id] {
				return fakeRow{values: []any{true}}
			}
		}
		return fakeRow{values: []any{false}}
	case "HasAnyPendingTypedCardDecisionForRoomMembers":
		roomIDs := args[0].([]string)
		actorIDs := args[1].([]string)
		for i := range roomIDs {
			if db.pendingByPair[tenantID+"|"+roomIDs[i]+"|"+actorIDs[i]] {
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
	tenantID := ""
	chunkLen := -1
	switch {
	case strings.Contains(sql, "-- name: ListRoomMembersForDeletionByRooms "):
		tenantID = args[0].(string)
		chunkLen = len(args[1].([]string))
	case strings.Contains(sql, "-- name: ListRoomMembersForUpdateByPairs "):
		chunkLen = len(args[0].([]string))
		tenantID = args[2].(string)
	}
	name, err := db.record(sql, tenantID, chunkLen)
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
		roomIDs := args[1].([]string)
		rows := make([][]any, 0)
		for _, roomID := range roomIDs {
			for _, m := range db.membersByRoom[tenantID+"|"+roomID] {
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
			if db.missingLocked[tenantID+"|"+roomID+"|"+actorID] {
				continue
			}
			members := db.membersByRoom[tenantID+"|"+roomID]
			found := false
			kind := "human"
			for _, m := range members {
				if m.ActorID == actorID {
					found = true
					kind = m.ActorKind
					break
				}
			}
			if !found {
				continue
			}
			db.mu.Lock()
			db.lockOrderEvents = append(db.lockOrderEvents, "lock_member:"+roomID+":"+actorID)
			db.mu.Unlock()
			rows = append(rows, []any{
				roomID, tenantID, actorID, "member", "actor_owner",
				pgtype.Timestamptz{}, pgtype.Timestamptz{}, "epoch_" + actorID,
				kind, actorID, "human", "Owner",
			})
		}
		return &fakeRows{values: rows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query %q", name)
	}
}

func TestPreflightDeleteRoomBatchesQueriesAndEnforcesTenantAndPairExactness(t *testing.T) {
	t.Parallel()
	childIDs := make([]string, 10)
	membersByRoom := map[string][]store.ListRoomMembersForDeletionRow{
		"tenant_1|room_parent": {
			{ActorID: "actor_owner", ActorKind: "human"},
			{ActorID: "actor_a", ActorKind: "agent"},
		},
	}
	for i := range childIDs {
		childID := fmt.Sprintf("room_child_%02d", i)
		childIDs[i] = childID
		membersByRoom["tenant_1|"+childID] = []store.ListRoomMembersForDeletionRow{
			{ActorID: "actor_owner", ActorKind: "human"},
			{ActorID: fmt.Sprintf("actor_child_%02d", i), ActorKind: "agent"},
		}
	}

	t.Run("cross-room non-member and cross-tenant rows do not trigger false positives", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			childSideChats: childIDs,
			membersByRoom:  membersByRoom,
			// Cross-tenant work room link must be ignored by tenant_id filter.
			workRooms: map[string]bool{
				"tenant_other|room_parent": true,
			},
			// actor_child_00 is NOT a member of room_parent; tenant_other decision must also be ignored.
			pendingByPair: map[string]bool{
				"tenant_1|room_parent|actor_child_00":    true,
				"tenant_other|room_parent|actor_owner":   true,
				"tenant_other|room_child_00|actor_owner": true,
			},
		}
		svc := &Service{queries: store.New(db)}
		// Preflight reaches GetRoom at the end, which returns ErrNoRows in this focused fake.
		_, err := svc.PreflightDeleteRoom(t.Context(), "acc_owner", "tenant_1", "room_parent")
		if errors.Is(err, ErrRoomIsWorkRoom) {
			t.Fatalf("cross-tenant work room link triggered false positive ErrRoomIsWorkRoom")
		}
		if errors.Is(err, ErrPendingCardDecision) {
			t.Fatalf("cross-room or cross-tenant decision triggered false positive ErrPendingCardDecision")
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
		for _, qname := range []string{
			"HasAnyWorkRoomLinkForRooms",
			"ListRoomMembersForDeletionByRooms",
			"HasAnyPendingTypedCardDecisionForRoomMembers",
		} {
			if !slices.Equal(db.seenTenants[qname], []string{"tenant_1"}) {
				t.Fatalf("%s seenTenants = %v, want [tenant_1]", qname, db.seenTenants[qname])
			}
		}
		if db.queryCounts["HasWorkRoomLink"] != 0 || db.queryCounts["ListRoomMembersForDeletion"] != 0 || db.queryCounts["HasPendingTypedCardDecisionForMember"] != 0 {
			t.Fatalf("unexpected legacy N+1 query calls: %+v", db.queryCounts)
		}
	})

	t.Run("matching tenant room-member pair returns ErrPendingCardDecision in O(1) queries", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			childSideChats: childIDs,
			membersByRoom:  membersByRoom,
			pendingByPair: map[string]bool{
				"tenant_1|room_child_07|actor_child_07": true,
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
			workRooms:      map[string]bool{"tenant_1|room_child_04": true},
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

func TestRoomDeletionBatchChunkingTenantIsolationAndChunk2Errors(t *testing.T) {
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
		membersByRoom["tenant_1|"+rid] = []store.ListRoomMembersForDeletionRow{{ActorID: aid, ActorKind: "human"}}
	}
	wantChunks := []int{roomDeletionBatchSize, 5}
	chunk2Err := errors.New("chunk 2 failure")

	t.Run("HasAnyWorkRoomLinkForRooms enforces tenant_id, chunks, and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			workRooms: map[string]bool{"tenant_other|room_0001": true},
		}
		managed, err := hasAnyWorkRoomLinkInBatches(t.Context(), store.New(db), "tenant_1", roomIDs)
		if err != nil || managed {
			t.Fatalf("managed=%v err=%v, want false nil", managed, err)
		}
		if !slices.Equal(db.chunkSizes["HasAnyWorkRoomLinkForRooms"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["HasAnyWorkRoomLinkForRooms"], wantChunks)
		}
		if !slices.Equal(db.seenTenants["HasAnyWorkRoomLinkForRooms"], []string{"tenant_1", "tenant_1"}) {
			t.Fatalf("seenTenants=%v", db.seenTenants["HasAnyWorkRoomLinkForRooms"])
		}

		dbErr := &roomDeletionBatchFakeDB{failOnQuery: "HasAnyWorkRoomLinkForRooms", failOnCall: 2, failErr: chunk2Err}
		if _, err := hasAnyWorkRoomLinkInBatches(t.Context(), store.New(dbErr), "tenant_1", roomIDs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})

	t.Run("ListRoomMembersForDeletionByRooms enforces tenant_id, chunks, and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom}
		rows, err := listRoomMembersForDeletionInBatches(t.Context(), store.New(db), "tenant_1", roomIDs)
		if err != nil || len(rows) != total {
			t.Fatalf("len=%d err=%v, want %d nil", len(rows), err, total)
		}
		if !slices.Equal(db.chunkSizes["ListRoomMembersForDeletionByRooms"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["ListRoomMembersForDeletionByRooms"], wantChunks)
		}
		otherRows, err := listRoomMembersForDeletionInBatches(t.Context(), store.New(db), "tenant_other", roomIDs)
		if err != nil || len(otherRows) != 0 {
			t.Fatalf("cross-tenant rows=%d err=%v, want 0 nil", len(otherRows), err)
		}

		dbErr := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom, failOnQuery: "ListRoomMembersForDeletionByRooms", failOnCall: 2, failErr: chunk2Err}
		if _, err := listRoomMembersForDeletionInBatches(t.Context(), store.New(dbErr), "tenant_1", roomIDs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})

	t.Run("ListRoomMembersForUpdateByPairs enforces tenant_id, chunks, fails closed on missing row, and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom}
		byRoom, memberIDs, err := lockRoomMembersForUpdateInBatches(t.Context(), store.New(db), "tenant_1", pairs)
		if err != nil || len(byRoom) != total || len(memberIDs) != total {
			t.Fatalf("byRoom=%d memberIDs=%d err=%v", len(byRoom), len(memberIDs), err)
		}
		if !slices.Equal(db.chunkSizes["ListRoomMembersForUpdateByPairs"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["ListRoomMembersForUpdateByPairs"], wantChunks)
		}
		if _, _, err := lockRoomMembersForUpdateInBatches(t.Context(), store.New(db), "tenant_other", pairs[:1]); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("cross-tenant lock err=%v want pgx.ErrNoRows", err)
		}

		dbMissing := &roomDeletionBatchFakeDB{
			membersByRoom: membersByRoom,
			missingLocked: map[string]bool{"tenant_1|room_0502|actor_0502": true},
		}
		if _, _, err := lockRoomMembersForUpdateInBatches(t.Context(), store.New(dbMissing), "tenant_1", pairs); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("missing row err=%v want pgx.ErrNoRows", err)
		}

		dbErr := &roomDeletionBatchFakeDB{membersByRoom: membersByRoom, failOnQuery: "ListRoomMembersForUpdateByPairs", failOnCall: 2, failErr: chunk2Err}
		if _, _, err := lockRoomMembersForUpdateInBatches(t.Context(), store.New(dbErr), "tenant_1", pairs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})

	t.Run("HasAnyPendingTypedCardDecisionForRoomMembers enforces tenant_id, chunks, and propagates chunk-2 error", func(t *testing.T) {
		db := &roomDeletionBatchFakeDB{
			pendingByPair: map[string]bool{
				"tenant_other|room_0001|actor_0001": true,
				"tenant_1|room_0504|actor_0504":     true,
			},
		}
		pending, err := hasAnyPendingTypedCardDecisionInBatches(t.Context(), store.New(db), "tenant_1", pairs)
		if err != nil || !pending {
			t.Fatalf("pending=%v err=%v, want true nil", pending, err)
		}
		if !slices.Equal(db.chunkSizes["HasAnyPendingTypedCardDecisionForRoomMembers"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["HasAnyPendingTypedCardDecisionForRoomMembers"], wantChunks)
		}
		otherPending, err := hasAnyPendingTypedCardDecisionInBatches(t.Context(), store.New(db), "tenant_1", pairs[:5])
		if err != nil || otherPending {
			t.Fatalf("cross-tenant pending=%v err=%v, want false nil", otherPending, err)
		}

		dbErr := &roomDeletionBatchFakeDB{failOnQuery: "HasAnyPendingTypedCardDecisionForRoomMembers", failOnCall: 2, failErr: chunk2Err}
		if _, err := hasAnyPendingTypedCardDecisionInBatches(t.Context(), store.New(dbErr), "tenant_1", pairs); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})
}
