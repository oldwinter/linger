package agentruntimestate

import (
	"context"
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
	events       []string
	candidates   []store.ListAgentPerRoomMetaContextCandidatesRow
	retiredCalls int
}

func (db *ensureRoomsScopeFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if strings.Contains(sql, "-- name: InsertAgentExecutionContext ") {
		db.events = append(db.events, "insert:"+args[0].(string))
		return pgconn.NewCommandTag("INSERT 0 1"), nil
	}
	return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
}

func (db *ensureRoomsScopeFakeDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	switch {
	case strings.Contains(sql, "-- name: ListRetirableWorkRoomPerRoomMetaContexts "):
		db.retiredCalls++
		return &scopeCandidatesRows{}, nil
	case strings.Contains(sql, "-- name: ListAgentPerRoomMetaContextCandidates "):
		return &scopeCandidatesRows{rows: db.candidates}, nil
	case strings.Contains(sql, "-- name: ListSideChatOriginsByRoomIDs "),
		strings.Contains(sql, "-- name: ListRoomChannelsByIDs "):
		return &scopeCandidatesRows{}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func (db *ensureRoomsScopeFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	if strings.Contains(sql, "-- name: GetAgentExecutionContext ") {
		key := args[0].(string)
		db.events = append(db.events, "get:"+key)
		for _, c := range db.candidates {
			wantKey, _ := EncodeContextRef(ContextRef{Kind: "meta", AgentID: c.AgentManagementID.String, RoomID: c.RoomID})
			if key == wantKey {
				if slices.Contains(db.events, "insert:"+key) {
					return &scopeContextRow{
						contextKey:        key,
						tenantID:          c.TenantID,
						agentActorID:      c.AgentActorID,
						agentManagementID: c.AgentManagementID.String,
						roomID:            c.RoomID,
						membershipEpochID: c.MembershipEpochID,
					}
				}
				return &scopeErrRow{err: pgx.ErrNoRows}
			}
		}
		return &scopeErrRow{err: pgx.ErrNoRows}
	}
	return &scopeErrRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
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
	r.idx++
	return nil
}

type scopeErrRow struct{ err error }

func (r *scopeErrRow) Scan(...any) error { return r.err }

type scopeContextRow struct {
	contextKey        string
	tenantID          string
	agentActorID      string
	agentManagementID string
	roomID            string
	membershipEpochID string
}

func (r *scopeContextRow) Scan(dest ...any) error {
	// GetAgentExecutionContext selects 17 columns.
	*(dest[0].(*string)) = r.contextKey
	*(dest[1].(*string)) = r.tenantID
	*(dest[2].(*string)) = r.agentActorID
	*(dest[3].(*string)) = r.agentManagementID
	*(dest[4].(*string)) = "meta"
	*(dest[6].(*string)) = "suspended"
	*(dest[8].(*int64)) = 1
	*(dest[9].(*pgtype.Text)) = pgtype.Text{String: r.roomID, Valid: true}
	*(dest[10].(*pgtype.Text)) = pgtype.Text{String: r.membershipEpochID, Valid: true}
	*(dest[14].(*pgtype.Text)) = pgtype.Text{String: "collaboration", Valid: true}
	return nil
}

func TestEnsurePerRoomMetaContextsForRoomsScopesToRequestedRooms3585(t *testing.T) {
	t.Parallel()
	db := &ensureRoomsScopeFakeDB{
		candidates: []store.ListAgentPerRoomMetaContextCandidatesRow{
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
		},
	}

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
	want := []string{"get:" + wantKey, "insert:" + wantKey, "get:" + wantKey}
	if !slices.Equal(db.events, want) {
		t.Fatalf("events=%v want %v", db.events, want)
	}
}
