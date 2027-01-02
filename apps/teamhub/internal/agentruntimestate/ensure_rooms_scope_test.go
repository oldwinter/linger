package agentruntimestate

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

type ensureRoomsScopeFakeDB struct {
	events            []string
	candidates        []store.ListAgentPerRoomMetaContextCandidatesRow
	storedContexts    map[string]scopeContextRow
	registrationActor map[string]string
	retiredCalls      int
	queryCounts       map[string]int
	totalQueries      int
	capturedRoomIDs   [][]string
	insertZeroKeys    map[string]bool
}

func newEnsureRoomsScopeFakeDB(candidates []store.ListAgentPerRoomMetaContextCandidatesRow) *ensureRoomsScopeFakeDB {
	return &ensureRoomsScopeFakeDB{
		candidates:        candidates,
		storedContexts:    map[string]scopeContextRow{},
		registrationActor: map[string]string{},
		queryCounts:       map[string]int{},
		insertZeroKeys:    map[string]bool{},
	}
}

func (db *ensureRoomsScopeFakeDB) recordSQL(sql string) string {
	db.totalQueries++
	if db.queryCounts == nil {
		db.queryCounts = map[string]int{}
	}
	name := "unknown"
	for _, line := range strings.Split(sql, "\n") {
		if strings.HasPrefix(line, "-- name: ") {
			parts := strings.Fields(line)
			if len(parts) >= 3 {
				name = parts[2]
			}
			break
		}
	}
	db.queryCounts[name]++
	return name
}

func (db *ensureRoomsScopeFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch db.recordSQL(sql) {
	case "InsertAgentExecutionContext":
		key := args[0].(string)
		db.events = append(db.events, "insert:"+key)
		if db.insertZeroKeys[key] {
			return pgconn.NewCommandTag("INSERT 0 0"), nil
		}
		if _, exists := db.storedContexts[key]; exists {
			return pgconn.NewCommandTag("INSERT 0 0"), nil
		}
		for _, c := range db.candidates {
			wantKey, err := EncodeContextRef(ContextRef{Kind: "meta", AgentID: c.AgentManagementID.String, RoomID: c.RoomID})
			if err == nil && wantKey == key {
				db.storedContexts[key] = scopeContextRow{
					contextKey:        key,
					tenantID:          c.TenantID,
					agentActorID:      c.AgentActorID,
					agentManagementID: c.AgentManagementID.String,
					contextKind:       "meta",
					roomID:            pgtype.Text{String: c.RoomID, Valid: true},
					membershipEpochID: pgtype.Text{String: c.MembershipEpochID, Valid: true},
				}
				return pgconn.NewCommandTag("INSERT 0 1"), nil
			}
		}
		return pgconn.NewCommandTag("INSERT 0 0"), nil
	case "UpsertAgentPerRoomMetaContext":
		key := args[0].(string)
		tenantID := args[1].(string)
		agentActorID := args[2].(string)
		agentManagementID := args[3].(string)
		roomID := args[4].(string)
		epochID := args[5].(string)
		db.events = append(db.events, "upsert:"+key)
		existing, exists := db.storedContexts[key]
		if !exists {
			return pgconn.NewCommandTag("INSERT 0 0"), nil
		}
		if existing.tenantID != tenantID || existing.agentActorID != agentActorID ||
			existing.agentManagementID != agentManagementID || existing.contextKind != "meta" ||
			existing.taskID.Valid || !existing.roomID.Valid || existing.roomID.String != roomID ||
			(existing.membershipEpochID.Valid && existing.membershipEpochID.String == epochID) {
			return pgconn.NewCommandTag("INSERT 0 0"), nil
		}
		existing.membershipEpochID = pgtype.Text{String: epochID, Valid: true}
		db.storedContexts[key] = existing
		return pgconn.NewCommandTag("INSERT 0 1"), nil
	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
	}
}

func (db *ensureRoomsScopeFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	switch db.recordSQL(sql) {
	case "ListRetirableWorkRoomPerRoomMetaContexts":
		db.retiredCalls++
		return &scopeCandidatesRows{}, nil
	case "ListAgentPerRoomMetaContextCandidates":
		return &scopeCandidatesRows{rows: db.candidates}, nil
	case "ListAgentPerRoomMetaContextCandidatesForRooms":
		roomIDs := append([]string(nil), args[1].([]string)...)
		db.capturedRoomIDs = append(db.capturedRoomIDs, roomIDs)
		filtered := make([]store.ListAgentPerRoomMetaContextCandidatesRow, 0, len(db.candidates))
		for _, c := range db.candidates {
			if slices.Contains(roomIDs, c.RoomID) {
				filtered = append(filtered, c)
			}
		}
		return &scopeCandidatesRows{rows: filtered}, nil
	case "ListSideChatOriginsByRoomIDs", "ListRoomChannelsByIDs":
		return &scopeCandidatesRows{}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func (db *ensureRoomsScopeFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch db.recordSQL(sql) {
	case "GetAgentExecutionContext":
		key := args[0].(string)
		db.events = append(db.events, "get:"+key)
		if row, ok := db.storedContexts[key]; ok {
			return &row
		}
		return &scopeErrRow{err: pgx.ErrNoRows}
	case "GetMaterializableAgentRuntimeRegistrationByManagementID":
		mgmtID := args[0].(string)
		actorID, ok := db.registrationActor[mgmtID]
		if !ok {
			return &scopeErrRow{err: pgx.ErrNoRows}
		}
		return &scopeRegistrationRow{actorID: actorID, tenantID: "t1", agentManagementID: mgmtID}
	default:
		return &scopeErrRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

type scopeCandidatesRows struct {
	pgx.Rows
	rows []store.ListAgentPerRoomMetaContextCandidatesRow
	idx  int
}

func (r *scopeCandidatesRows) Close()     {}
func (r *scopeCandidatesRows) Err() error { return nil }
func (r *scopeCandidatesRows) Next() bool { return r.idx < len(r.rows) }
func (r *scopeCandidatesRows) Scan(dest ...any) error {
	row := r.rows[r.idx]
	*(dest[0].(*string)) = row.TenantID
	*(dest[1].(*string)) = row.AgentActorID
	*(dest[2].(*pgtype.Text)) = row.AgentManagementID
	*(dest[3].(*string)) = row.RoomID
	*(dest[4].(*string)) = row.MembershipEpochID
	*(dest[5].(*pgtype.Text)) = row.ExistingContextKey
	*(dest[6].(*pgtype.Text)) = row.ExistingTenantID
	*(dest[7].(*pgtype.Text)) = row.ExistingAgentActorID
	*(dest[8].(*pgtype.Text)) = row.ExistingAgentManagementID
	*(dest[9].(*pgtype.Text)) = row.ExistingContextKind
	*(dest[10].(*pgtype.Text)) = row.ExistingTaskID
	*(dest[11].(*pgtype.Text)) = row.ExistingRoomID
	*(dest[12].(*pgtype.Text)) = row.ExistingMembershipEpochID
	r.idx++
	return nil
}

type scopeErrRow struct{ err error }

func (r *scopeErrRow) Scan(...any) error { return r.err }

type scopeRegistrationRow struct {
	actorID           string
	tenantID          string
	agentManagementID string
}

func (r *scopeRegistrationRow) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.actorID
	*(dest[1].(*string)) = r.tenantID
	*(dest[2].(*string)) = "active"
	*(dest[3].(*pgtype.Text)) = pgtype.Text{String: r.agentManagementID, Valid: true}
	return nil
}

type scopeContextRow struct {
	contextKey        string
	tenantID          string
	agentActorID      string
	agentManagementID string
	contextKind       string
	taskID            pgtype.Text
	roomID            pgtype.Text
	membershipEpochID pgtype.Text
}

func (r *scopeContextRow) Scan(dest ...any) error {
	// GetAgentExecutionContext selects 17 columns.
	kind := r.contextKind
	if kind == "" {
		kind = "meta"
	}
	*(dest[0].(*string)) = r.contextKey
	*(dest[1].(*string)) = r.tenantID
	*(dest[2].(*string)) = r.agentActorID
	*(dest[3].(*string)) = r.agentManagementID
	*(dest[4].(*string)) = kind
	*(dest[5].(*pgtype.Text)) = r.taskID
	*(dest[6].(*string)) = "suspended"
	*(dest[8].(*int64)) = 1
	*(dest[9].(*pgtype.Text)) = r.roomID
	*(dest[10].(*pgtype.Text)) = r.membershipEpochID
	*(dest[14].(*pgtype.Text)) = pgtype.Text{String: "collaboration", Valid: true}
	return nil
}

func makeSyncedCandidateRow(
	t *testing.T,
	tenantID, actorID, mgmtID, roomID, epochID string,
) store.ListAgentPerRoomMetaContextCandidatesRow {
	t.Helper()
	key, err := EncodeContextRef(ContextRef{Kind: "meta", AgentID: mgmtID, RoomID: roomID})
	if err != nil {
		t.Fatalf("encode key: %v", err)
	}
	return store.ListAgentPerRoomMetaContextCandidatesRow{
		TenantID:                  tenantID,
		AgentActorID:              actorID,
		AgentManagementID:         pgtype.Text{String: mgmtID, Valid: true},
		RoomID:                    roomID,
		MembershipEpochID:         epochID,
		ExistingContextKey:        pgtype.Text{String: key, Valid: true},
		ExistingTenantID:          pgtype.Text{String: tenantID, Valid: true},
		ExistingAgentActorID:      pgtype.Text{String: actorID, Valid: true},
		ExistingAgentManagementID: pgtype.Text{String: mgmtID, Valid: true},
		ExistingContextKind:       pgtype.Text{String: "meta", Valid: true},
		ExistingRoomID:            pgtype.Text{String: roomID, Valid: true},
		ExistingMembershipEpochID: pgtype.Text{String: epochID, Valid: true},
	}
}

func TestEnsurePerRoomMetaContextsForRoomsScopesToRequestedRooms3585(t *testing.T) {
	t.Parallel()
	db := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{
		{
			TenantID:          "t1",
			AgentActorID:      "actor_am",
			AgentManagementID: pgtype.Text{String: "mgmt_am", Valid: true},
			RoomID:            "room_scoped_sc",
			MembershipEpochID: "ep_1",
		},
		{
			TenantID:          "t1",
			AgentActorID:      "actor_am",
			AgentManagementID: pgtype.Text{String: "mgmt_am", Valid: true},
			RoomID:            "room_unrelated",
			MembershipEpochID: "ep_2",
		},
	})

	if err := EnsurePerRoomMetaContextsForRooms(t.Context(), store.New(db), "actor_am", []string{"room_scoped_sc"}); err != nil {
		t.Fatalf("err=%v", err)
	}
	if db.retiredCalls != 0 {
		t.Fatalf("retiredCalls=%d want 0 for scoped ensure", db.retiredCalls)
	}
	wantKey, err := EncodeContextRef(ContextRef{Kind: "meta", AgentID: "mgmt_am", RoomID: "room_scoped_sc"})
	if err != nil {
		t.Fatalf("encode key: %v", err)
	}
	want := []string{"insert:" + wantKey, "get:" + wantKey}
	if !slices.Equal(db.events, want) {
		t.Fatalf("events=%v want %v", db.events, want)
	}
	if len(db.capturedRoomIDs) != 1 || !slices.Equal(db.capturedRoomIDs[0], []string{"room_scoped_sc"}) {
		t.Fatalf("capturedRoomIDs=%v want [[room_scoped_sc]]", db.capturedRoomIDs)
	}
	if db.queryCounts["ListSideChatOriginsByRoomIDs"] != 0 || db.queryCounts["ListRoomChannelsByIDs"] != 0 {
		t.Fatalf("unexpected hydration queries: %v", db.queryCounts)
	}
}

func TestEnsurePerRoomMetaContextsR50MixedQueryBudget3749(t *testing.T) {
	t.Parallel()
	const totalRooms = 50
	candidates := make([]store.ListAgentPerRoomMetaContextCandidatesRow, 0, totalRooms)
	for i := 0; i < totalRooms-1; i++ {
		candidates = append(candidates, makeSyncedCandidateRow(
			t, "t1", "actor_1", "mgmt_1", fmt.Sprintf("room_%03d", i), fmt.Sprintf("ep_%03d", i),
		))
	}
	newRoomID := fmt.Sprintf("room_%03d", totalRooms-1)
	candidates = append(candidates, store.ListAgentPerRoomMetaContextCandidatesRow{
		TenantID:          "t1",
		AgentActorID:      "actor_1",
		AgentManagementID: pgtype.Text{String: "mgmt_1", Valid: true},
		RoomID:            newRoomID,
		MembershipEpochID: "ep_new",
	})

	db := newEnsureRoomsScopeFakeDB(candidates)
	if err := EnsurePerRoomMetaContexts(t.Context(), store.New(db), "actor_1"); err != nil {
		t.Fatalf("EnsurePerRoomMetaContexts failed: %v", err)
	}
	if db.totalQueries > 5 {
		t.Fatalf("totalQueries=%d want <= 5 (breakdown=%v)", db.totalQueries, db.queryCounts)
	}
	if db.queryCounts["ListSideChatOriginsByRoomIDs"] != 0 {
		t.Fatalf("ListSideChatOriginsByRoomIDs=%d want 0", db.queryCounts["ListSideChatOriginsByRoomIDs"])
	}
	if db.queryCounts["ListRoomChannelsByIDs"] != 0 {
		t.Fatalf("ListRoomChannelsByIDs=%d want 0", db.queryCounts["ListRoomChannelsByIDs"])
	}
	if db.queryCounts["GetAgentExecutionContext"] != 1 {
		t.Fatalf("GetAgentExecutionContext=%d want 1", db.queryCounts["GetAgentExecutionContext"])
	}
	if db.queryCounts["InsertAgentExecutionContext"] != 1 {
		t.Fatalf("InsertAgentExecutionContext=%d want 1", db.queryCounts["InsertAgentExecutionContext"])
	}
	wantKey, err := EncodeContextRef(ContextRef{Kind: "meta", AgentID: "mgmt_1", RoomID: newRoomID})
	if err != nil {
		t.Fatalf("encode key: %v", err)
	}
	if !slices.Equal(db.events, []string{"insert:" + wantKey, "get:" + wantKey}) {
		t.Fatalf("events=%v want insert+get for %s", db.events, wantKey)
	}
}

func TestEnsurePerRoomMetaContextsR50AllSyncedZeroPerRoomQueries3749(t *testing.T) {
	t.Parallel()
	const totalRooms = 50
	candidates := make([]store.ListAgentPerRoomMetaContextCandidatesRow, 0, totalRooms)
	for i := 0; i < totalRooms; i++ {
		candidates = append(candidates, makeSyncedCandidateRow(
			t, "t1", "actor_1", "mgmt_1", fmt.Sprintf("room_%03d", i), fmt.Sprintf("ep_%03d", i),
		))
	}
	db := newEnsureRoomsScopeFakeDB(candidates)
	if err := EnsurePerRoomMetaContexts(t.Context(), store.New(db), "actor_1"); err != nil {
		t.Fatalf("EnsurePerRoomMetaContexts failed: %v", err)
	}
	if db.totalQueries > 3 {
		t.Fatalf("totalQueries=%d want <= 3 (breakdown=%v)", db.totalQueries, db.queryCounts)
	}
	if len(db.events) != 0 {
		t.Fatalf("expected 0 per-room writes/reads, got events=%v", db.events)
	}
	if db.queryCounts["GetAgentExecutionContext"] != 0 ||
		db.queryCounts["InsertAgentExecutionContext"] != 0 ||
		db.queryCounts["UpsertAgentPerRoomMetaContext"] != 0 ||
		db.queryCounts["ListSideChatOriginsByRoomIDs"] != 0 ||
		db.queryCounts["ListRoomChannelsByIDs"] != 0 {
		t.Fatalf("unexpected per-room queries: %v", db.queryCounts)
	}
}

func TestEnsurePerRoomMetaContextsDriftedAndCorruptRows3749(t *testing.T) {
	t.Parallel()

	t.Run("stale_membership_epoch_rebinds_and_reports_existing", func(t *testing.T) {
		t.Parallel()
		row := makeSyncedCandidateRow(t, "t1", "actor_1", "mgmt_1", "room_rejoin", "ep_new")
		row.ExistingMembershipEpochID = pgtype.Text{String: "ep_old", Valid: true}
		key := row.ExistingContextKey.String

		db := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{row})
		db.storedContexts[key] = scopeContextRow{
			contextKey:        key,
			tenantID:          "t1",
			agentActorID:      "actor_1",
			agentManagementID: "mgmt_1",
			contextKind:       "meta",
			roomID:            pgtype.Text{String: "room_rejoin", Valid: true},
			membershipEpochID: pgtype.Text{String: "ep_old", Valid: true},
		}

		ensured, err := ensurePerRoomMetaContexts(t.Context(), store.New(db), "actor_1", nil)
		if err != nil {
			t.Fatalf("ensurePerRoomMetaContexts failed: %v", err)
		}
		if len(ensured) != 1 || ensured[0].Created || ensured[0].ContextKey != key {
			t.Fatalf("ensured=%+v want single existing context %s", ensured, key)
		}
		wantEvents := []string{"insert:" + key, "upsert:" + key, "get:" + key}
		if !slices.Equal(db.events, wantEvents) {
			t.Fatalf("events=%v want %v", db.events, wantEvents)
		}
		if got := db.storedContexts[key].membershipEpochID.String; got != "ep_new" {
			t.Fatalf("rebound membershipEpochID=%q want ep_new", got)
		}
	})

	t.Run("concurrent_insert_race_is_idempotent", func(t *testing.T) {
		t.Parallel()
		key, err := EncodeContextRef(ContextRef{Kind: "meta", AgentID: "mgmt_1", RoomID: "room_race"})
		if err != nil {
			t.Fatalf("encode key: %v", err)
		}
		db := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{
			{
				TenantID:          "t1",
				AgentActorID:      "actor_1",
				AgentManagementID: pgtype.Text{String: "mgmt_1", Valid: true},
				RoomID:            "room_race",
				MembershipEpochID: "ep_1",
			},
		})
		// Simulate a concurrent transaction committing the row between List and Insert.
		db.storedContexts[key] = scopeContextRow{
			contextKey:        key,
			tenantID:          "t1",
			agentActorID:      "actor_1",
			agentManagementID: "mgmt_1",
			contextKind:       "meta",
			roomID:            pgtype.Text{String: "room_race", Valid: true},
			membershipEpochID: pgtype.Text{String: "ep_1", Valid: true},
		}

		ensured, err := ensurePerRoomMetaContexts(t.Context(), store.New(db), "actor_1", nil)
		if err != nil {
			t.Fatalf("ensurePerRoomMetaContexts failed: %v", err)
		}
		if len(ensured) != 1 || ensured[0].Created || ensured[0].ContextKey != key {
			t.Fatalf("ensured=%+v want single existing context %s", ensured, key)
		}
	})

	driftCases := []struct {
		name   string
		mutate func(*store.ListAgentPerRoomMetaContextCandidatesRow)
	}{
		{
			name: "task_id_present",
			mutate: func(r *store.ListAgentPerRoomMetaContextCandidatesRow) {
				r.ExistingTaskID = pgtype.Text{String: "task_1", Valid: true}
			},
		},
		{
			name: "tenant_id_mismatch",
			mutate: func(r *store.ListAgentPerRoomMetaContextCandidatesRow) {
				r.ExistingTenantID = pgtype.Text{String: "t_other", Valid: true}
			},
		},
		{
			name: "agent_management_id_mismatch",
			mutate: func(r *store.ListAgentPerRoomMetaContextCandidatesRow) {
				r.ExistingAgentManagementID = pgtype.Text{String: "mgmt_other", Valid: true}
			},
		},
		{
			name: "context_kind_mismatch",
			mutate: func(r *store.ListAgentPerRoomMetaContextCandidatesRow) {
				r.ExistingContextKind = pgtype.Text{String: "alter_ego", Valid: true}
			},
		},
	}
	for _, tc := range driftCases {
		t.Run("same_epoch_invariant_drift_"+tc.name, func(t *testing.T) {
			t.Parallel()
			row := makeSyncedCandidateRow(t, "t1", "actor_1", "mgmt_1", "room_corrupt", "ep_1")
			tc.mutate(&row)
			db := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{row})
			if err := EnsurePerRoomMetaContexts(t.Context(), store.New(db), "actor_1"); !errors.Is(err, ErrConflict) {
				t.Fatalf("err=%v want ErrConflict", err)
			}
			if db.queryCounts["InsertAgentExecutionContext"] != 0 || db.queryCounts["UpsertAgentPerRoomMetaContext"] != 0 {
				t.Fatalf("corrupt same-epoch row should fail without writes: %v", db.queryCounts)
			}
		})
	}
}

func TestEnsurePerRoomMetaContextsForRoomsSQLFilterAndEmptyInput3749(t *testing.T) {
	t.Parallel()

	t.Run("trims_dedupes_sorts_and_filters_in_sql", func(t *testing.T) {
		t.Parallel()
		db := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{
			makeSyncedCandidateRow(t, "t1", "actor_1", "mgmt_1", "room_a", "ep_a"),
			{
				TenantID:          "t1",
				AgentActorID:      "actor_1",
				AgentManagementID: pgtype.Text{String: "mgmt_1", Valid: true},
				RoomID:            "room_b",
				MembershipEpochID: "ep_b",
			},
			{
				TenantID:          "t1",
				AgentActorID:      "actor_1",
				AgentManagementID: pgtype.Text{String: "mgmt_1", Valid: true},
				RoomID:            "room_unrelated",
				MembershipEpochID: "ep_u",
			},
		})
		err := EnsurePerRoomMetaContextsForRooms(
			t.Context(), store.New(db), "actor_1",
			[]string{" room_b ", "room_a", "", "   ", "room_b"},
		)
		if err != nil {
			t.Fatalf("EnsurePerRoomMetaContextsForRooms failed: %v", err)
		}
		if len(db.capturedRoomIDs) != 1 || !slices.Equal(db.capturedRoomIDs[0], []string{"room_a", "room_b"}) {
			t.Fatalf("capturedRoomIDs=%v want [[room_a room_b]]", db.capturedRoomIDs)
		}
		if db.queryCounts["ListAgentPerRoomMetaContextCandidates"] != 0 {
			t.Fatalf("unscoped candidate query must not be called: %v", db.queryCounts)
		}
		if db.queryCounts["ListRetirableWorkRoomPerRoomMetaContexts"] != 0 {
			t.Fatalf("retire query must not be called for scoped ensure: %v", db.queryCounts)
		}
		wantKeyB, err := EncodeContextRef(ContextRef{Kind: "meta", AgentID: "mgmt_1", RoomID: "room_b"})
		if err != nil {
			t.Fatalf("encode key: %v", err)
		}
		if !slices.Equal(db.events, []string{"insert:" + wantKeyB, "get:" + wantKeyB}) {
			t.Fatalf("events=%v want insert+get for room_b only", db.events)
		}
	})

	t.Run("empty_or_whitespace_room_ids_executes_zero_queries", func(t *testing.T) {
		t.Parallel()
		for _, input := range [][]string{nil, {}, {"", "   "}} {
			db := newEnsureRoomsScopeFakeDB(nil)
			if err := EnsurePerRoomMetaContextsForRooms(t.Context(), store.New(db), "actor_1", input); err != nil {
				t.Fatalf("input=%v err=%v", input, err)
			}
			if db.totalQueries != 0 {
				t.Fatalf("input=%v totalQueries=%d want 0", input, db.totalQueries)
			}
		}
	})
}

func TestEnsureRegistrationMetaContextsMetadataForReconcile3749(t *testing.T) {
	t.Parallel()
	db := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{
		makeSyncedCandidateRow(t, "t1", "actor_1", "mgmt_1", "room_1", "ep_1"),
		makeSyncedCandidateRow(t, "t1", "actor_1", "mgmt_1", "room_2", "ep_2"),
		{
			TenantID:          "t1",
			AgentActorID:      "actor_1",
			AgentManagementID: pgtype.Text{String: "mgmt_1", Valid: true},
			RoomID:            "room_3",
			MembershipEpochID: "ep_3",
		},
		{
			TenantID:          "t1",
			AgentActorID:      "actor_1",
			AgentManagementID: pgtype.Text{String: "mgmt_1", Valid: true},
			RoomID:            "room_4",
			MembershipEpochID: "ep_4",
		},
	})
	db.registrationActor["mgmt_1"] = "actor_1"

	ensured, err := ensureRegistrationMetaContexts(t.Context(), store.New(db), "mgmt_1")
	if err != nil {
		t.Fatalf("ensureRegistrationMetaContexts failed: %v", err)
	}
	if len(ensured) != 4 {
		t.Fatalf("len(ensured)=%d want 4", len(ensured))
	}
	var createdKeys []string
	var existingCount int
	for _, item := range ensured {
		if item.Created {
			createdKeys = append(createdKeys, item.ContextKey)
		} else {
			existingCount++
		}
	}
	wantKey3, _ := EncodeContextRef(ContextRef{Kind: "meta", AgentID: "mgmt_1", RoomID: "room_3"})
	wantKey4, _ := EncodeContextRef(ContextRef{Kind: "meta", AgentID: "mgmt_1", RoomID: "room_4"})
	if existingCount != 2 || !slices.Equal(createdKeys, []string{wantKey3, wantKey4}) {
		t.Fatalf("existing=%d createdKeys=%v want 2 and [%s %s]", existingCount, createdKeys, wantKey3, wantKey4)
	}
	if db.queryCounts["ListSideChatOriginsByRoomIDs"] != 0 || db.queryCounts["ListRoomChannelsByIDs"] != 0 {
		t.Fatalf("unexpected hydration queries: %v", db.queryCounts)
	}
	// 1 reg lookup + 1 retire + 1 candidates + 2 inserts + 2 gets = 7.
	if db.totalQueries != 7 {
		t.Fatalf("totalQueries=%d want 7 (breakdown=%v)", db.totalQueries, db.queryCounts)
	}
}

func TestPerRoomMetaContextKeyMatchParity3749(t *testing.T) {
	t.Parallel()
	// Verify EncodeContextRef canonical matching for ASCII, HTML-escaped (<>&),
	// quotes/backslashes, and Unicode IDs; non-canonical SQL-like spacing must
	// never falsely trigger the 0-query fast path.
	cases := []struct {
		name   string
		mgmtID string
		roomID string
	}{
		{name: "standard_ids", mgmtID: "mgmt_01", roomID: "room_01"},
		{name: "html_and_quote_chars", mgmtID: `mgmt_<a&b>"\`, roomID: `room_c>d`},
		{name: "unicode_ids", mgmtID: "mgmt_alpha_π", roomID: "room_beta_Ω"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			synced := makeSyncedCandidateRow(t, "t1", "actor_1", tc.mgmtID, tc.roomID, "ep_1")
			db := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{synced})
			if err := EnsurePerRoomMetaContexts(t.Context(), store.New(db), "actor_1"); err != nil {
				t.Fatalf("synced special key failed: %v", err)
			}
			if len(db.events) != 0 {
				t.Fatalf("canonical key should take 0-query fast path, got events=%v", db.events)
			}

			// Non-canonical spacing (e.g. Postgres json_build_array output) must NOT
			// match the fast path; it falls through to slow path conflict/repair.
			nonCanonical := synced
			nonCanonical.ExistingContextKey = pgtype.Text{
				String: fmt.Sprintf(`["meta", %q, "room", %q]`, tc.mgmtID, tc.roomID),
				Valid:  true,
			}
			dbMismatch := newEnsureRoomsScopeFakeDB([]store.ListAgentPerRoomMetaContextCandidatesRow{nonCanonical})
			dbMismatch.insertZeroKeys[synced.ExistingContextKey.String] = true
			if err := EnsurePerRoomMetaContexts(t.Context(), store.New(dbMismatch), "actor_1"); !errors.Is(err, ErrNotFound) {
				t.Fatalf("non-canonical key should take slow path, got err=%v", err)
			}
			if dbMismatch.queryCounts["InsertAgentExecutionContext"] != 1 {
				t.Fatalf("expected slow-path insert attempt on non-canonical key: %v", dbMismatch.queryCounts)
			}
		})
	}
}
