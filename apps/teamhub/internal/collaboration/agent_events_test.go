package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
)

type fakeAgentEventRow struct {
	err    error
	values []any
}

func (r fakeAgentEventRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	for i, v := range r.values {
		switch target := dest[i].(type) {
		case *bool:
			*target = v.(bool)
		case *int64:
			*target = v.(int64)
		default:
			return errors.New("unexpected scan target")
		}
	}
	return nil
}

type fakeAgentEventRows struct {
	pgx.Rows
	rows  []AgentStreamRoomEvent
	index int
	err   error
}

func (r *fakeAgentEventRows) Close()                                       {}
func (r *fakeAgentEventRows) Err() error                                   { return r.err }
func (r *fakeAgentEventRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *fakeAgentEventRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *fakeAgentEventRows) RawValues() [][]byte                          { return nil }
func (r *fakeAgentEventRows) Conn() *pgx.Conn                              { return nil }
func (r *fakeAgentEventRows) Values() ([]any, error)                       { return nil, nil }
func (r *fakeAgentEventRows) Next() bool {
	if r.index >= len(r.rows) {
		return false
	}
	r.index++
	return true
}

func (r *fakeAgentEventRows) Scan(dest ...any) error {
	row := r.rows[r.index-1]
	*(dest[0].(*string)) = row.EventID
	*(dest[1].(*string)) = row.TenantID
	*(dest[2].(*string)) = row.RoomID
	*(dest[3].(*int64)) = row.RoomSeq
	*(dest[4].(*string)) = row.EventType
	*(dest[5].(*string)) = row.ActorID
	*(dest[6].(*string)) = row.ResourceID
	*(dest[7].(*[]byte)) = []byte(row.Payload)
	*(dest[8].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: row.OccurredAt, Valid: !row.OccurredAt.IsZero()}
	return nil
}

type fakeAgentEventQuerier struct {
	lastSQL   string
	lastArgs  []any
	rowResult fakeAgentEventRow
	rows      []AgentStreamRoomEvent
}

func (q *fakeAgentEventQuerier) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	q.lastSQL = sql
	q.lastArgs = args
	return q.rowResult
}

func (q *fakeAgentEventQuerier) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	q.lastSQL = sql
	q.lastArgs = args
	return &fakeAgentEventRows{rows: q.rows}, nil
}

func TestAgentEventRoomAuthorizationAndReadGuards(t *testing.T) {
	t.Parallel()

	// Empty inputs fail closed without touching the database.
	q := &fakeAgentEventQuerier{}
	allowed, err := isAgentAuthorizedEventRoom(context.Background(), q, "", "actor_1", "room_1")
	if err != nil || allowed || q.lastSQL != "" {
		t.Fatalf("empty tenant should fail closed: allowed=%v err=%v sql=%q", allowed, err, q.lastSQL)
	}

	q.rowResult = fakeAgentEventRow{values: []any{true}}
	allowed, err = isAgentAuthorizedEventRoom(context.Background(), q, "tenant_1", "actor_1", "room_1")
	if err != nil || !allowed {
		t.Fatalf("authorized room check failed: allowed=%v err=%v", allowed, err)
	}
	for _, requiredClause := range []string{
		"active_room_members",
		"r.tenant_id = $1",
		"r.deleted_at IS NULL",
		"r.deletion_started_at IS NULL",
		"r.side_chat_kind <> 'btw'",
	} {
		if !strings.Contains(q.lastSQL, requiredClause) {
			t.Fatalf("authorization SQL missing %q:\n%s", requiredClause, q.lastSQL)
		}
	}

	q.rowResult = fakeAgentEventRow{values: []any{int64(42)}}
	wm, err := agentRoomEventWatermark(context.Background(), q, "tenant_1", "actor_1", "room_1")
	if err != nil || wm != 42 {
		t.Fatalf("watermark = %d err = %v, want 42", wm, err)
	}

	now := time.Date(2026, 12, 27, 6, 10, 0, 0, time.UTC)
	q.rows = []AgentStreamRoomEvent{
		{
			EventID:    "ev_1",
			TenantID:   "tenant_1",
			RoomID:     "room_1",
			RoomSeq:    43,
			EventType:  "message.created",
			ActorID:    "actor_human_1",
			ResourceID: "msg_1",
			Payload:    json.RawMessage(`{"body":"hello"}`),
			OccurredAt: now,
		},
	}
	events, err := readAgentRoomEventsThrough(context.Background(), q, "tenant_1", "actor_1", "room_1", 42, 43, 999)
	if err != nil {
		t.Fatalf("readAgentRoomEventsThrough error = %v", err)
	}
	if len(events) != 1 || events[0].EventID != "ev_1" || events[0].RoomSeq != 43 {
		t.Fatalf("unexpected events: %+v", events)
	}
	if limitArg, ok := q.lastArgs[5].(int32); !ok || limitArg != 500 {
		t.Fatalf("expected limit clamped to 500, got %#v", q.lastArgs[5])
	}
	if !strings.Contains(q.lastSQL, "r.side_chat_kind <> 'btw'") || !strings.Contains(q.lastSQL, "e.tenant_id = $1") {
		t.Fatalf("read SQL missing tenant or /btw isolation:\n%s", q.lastSQL)
	}
}
