package collaboration

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type participationBatchDB struct {
	store.DBTX
	allowed      []string
	queryCalls   int
	queryRowCall int
	lastQuery    string
	lastArgs     []any
	err          error
}

func (db *participationBatchDB) Query(_ context.Context, query string, args ...any) (pgx.Rows, error) {
	db.queryCalls++
	db.lastQuery = query
	db.lastArgs = append([]any(nil), args...)
	if db.err != nil {
		return nil, db.err
	}
	if !strings.Contains(query, "-- name: ListParticipatingRoomsForAccount :many") {
		return nil, fmt.Errorf("unexpected batch query: %s", query)
	}
	values := make([][]any, 0, len(db.allowed))
	for _, id := range db.allowed {
		values = append(values, []any{id})
	}
	return &threadBatchRows{values: values}, nil
}

func (db *participationBatchDB) QueryRow(_ context.Context, query string, _ ...any) pgx.Row {
	db.queryRowCall++
	panic(fmt.Sprintf("unexpected single-room QueryRow call: %s", query))
}

func TestCanParticipateInRoomsBatchesSingleQuery(t *testing.T) {
	var inputRooms []string
	var wantUnique []string
	var wantAllowed []string
	for i := range 20 {
		roomID := fmt.Sprintf("room-%02d", i)
		inputRooms = append(inputRooms, roomID)
		wantUnique = append(wantUnique, roomID)
		if i%2 == 0 {
			wantAllowed = append(wantAllowed, roomID)
		}
	}
	// Mix duplicates and empty strings into the request; the batch query must
	// deduplicate and strip empty room IDs before hitting PostgreSQL.
	inputRooms = append(inputRooms, "", "room-00", "room-05", "", "room-19")

	db := &participationBatchDB{allowed: wantAllowed}
	svc := &Service{queries: store.New(db)}

	got := svc.CanParticipateInRooms(t.Context(), "acct-owner-1", inputRooms)
	if db.queryCalls != 1 {
		t.Fatalf("batch query calls = %d, want 1", db.queryCalls)
	}
	if db.queryRowCall != 0 {
		t.Fatalf("serial QueryRow calls = %d, want 0", db.queryRowCall)
	}
	if len(db.lastArgs) != 2 {
		t.Fatalf("query args len = %d, want 2", len(db.lastArgs))
	}
	wantAccount := pgtype.Text{String: "acct-owner-1", Valid: true}
	if !reflect.DeepEqual(db.lastArgs[0], wantAccount) {
		t.Fatalf("account arg = %#v, want %#v", db.lastArgs[0], wantAccount)
	}
	if !reflect.DeepEqual(db.lastArgs[1], wantUnique) {
		t.Fatalf("room_ids arg = %#v, want %#v", db.lastArgs[1], wantUnique)
	}
	if len(got) != len(wantAllowed) {
		t.Fatalf("allowed count = %d, want %d (got=%v)", len(got), len(wantAllowed), got)
	}
	for i := range 20 {
		roomID := fmt.Sprintf("room-%02d", i)
		want := i%2 == 0
		if got[roomID] != want {
			t.Fatalf("room %s visible = %v, want %v", roomID, got[roomID], want)
		}
	}
}

func TestCanParticipateInRoomsEmptyAndFailClosed(t *testing.T) {
	cases := []struct {
		name      string
		svc       func(db *participationBatchDB) *Service
		accountID string
		rooms     []string
		wantCalls int
	}{
		{
			name:      "nil room list",
			svc:       func(db *participationBatchDB) *Service { return &Service{queries: store.New(db)} },
			accountID: "acct-1",
			rooms:     nil,
			wantCalls: 0,
		},
		{
			name:      "empty room list",
			svc:       func(db *participationBatchDB) *Service { return &Service{queries: store.New(db)} },
			accountID: "acct-1",
			rooms:     []string{},
			wantCalls: 0,
		},
		{
			name:      "only empty room ids",
			svc:       func(db *participationBatchDB) *Service { return &Service{queries: store.New(db)} },
			accountID: "acct-1",
			rooms:     []string{"", ""},
			wantCalls: 0,
		},
		{
			name:      "empty account id",
			svc:       func(db *participationBatchDB) *Service { return &Service{queries: store.New(db)} },
			accountID: "",
			rooms:     []string{"room-1", "room-2"},
			wantCalls: 0,
		},
		{
			name:      "nil service",
			svc:       func(*participationBatchDB) *Service { return nil },
			accountID: "acct-1",
			rooms:     []string{"room-1"},
			wantCalls: 0,
		},
		{
			name:      "nil queries",
			svc:       func(*participationBatchDB) *Service { return &Service{} },
			accountID: "acct-1",
			rooms:     []string{"room-1"},
			wantCalls: 0,
		},
		{
			name: "db error fails closed",
			svc: func(db *participationBatchDB) *Service {
				db.err = errors.New("connection refused")
				return &Service{queries: store.New(db)}
			},
			accountID: "acct-1",
			rooms:     []string{"room-1", "room-2"},
			wantCalls: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := &participationBatchDB{allowed: []string{"room-1"}}
			got := tc.svc(db).CanParticipateInRooms(t.Context(), tc.accountID, tc.rooms)
			if db.queryCalls != tc.wantCalls {
				t.Fatalf("query calls = %d, want %d", db.queryCalls, tc.wantCalls)
			}
			if len(got) != 0 {
				t.Fatalf("expected empty allowed map, got %v", got)
			}
		})
	}
}
