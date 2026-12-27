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
	*(dest[9].(*string)) = row.DecisionID
	*(dest[10].(*string)) = row.DecisionKind
	*(dest[11].(*string)) = row.DecisionStatus
	*(dest[12].(*string)) = row.DecisionAction
	*(dest[13].(*string)) = row.DecisionSummary
	*(dest[14].(*string)) = row.DecisionOutcomeCode
	if row.DecisionExpiresAt != nil {
		*(dest[15].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: *row.DecisionExpiresAt, Valid: true}
	} else {
		*(dest[15].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
	}
	*(dest[16].(*string)) = row.WorkItemState
	*(dest[17].(*string)) = row.WorkItemTaskExecutionStatus
	*(dest[18].(*string)) = row.WorkItemTitle
	return nil
}

type fakeAgentBaselineRow struct {
	roomID        string
	parentRoomID  string
	watermark     int64
	memberJoinSeq int64
}

type fakeAgentBaselineRows struct {
	pgx.Rows
	rows  []fakeAgentBaselineRow
	index int
	err   error
}

func (r *fakeAgentBaselineRows) Close()                                       {}
func (r *fakeAgentBaselineRows) Err() error                                   { return r.err }
func (r *fakeAgentBaselineRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *fakeAgentBaselineRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *fakeAgentBaselineRows) RawValues() [][]byte                          { return nil }
func (r *fakeAgentBaselineRows) Conn() *pgx.Conn                              { return nil }
func (r *fakeAgentBaselineRows) Values() ([]any, error)                       { return nil, nil }
func (r *fakeAgentBaselineRows) Next() bool {
	if r.index >= len(r.rows) {
		return false
	}
	r.index++
	return true
}

func (r *fakeAgentBaselineRows) Scan(dest ...any) error {
	row := r.rows[r.index-1]
	*(dest[0].(*string)) = row.roomID
	*(dest[1].(*string)) = row.parentRoomID
	*(dest[2].(*int64)) = row.watermark
	*(dest[3].(*int64)) = row.memberJoinSeq
	return nil
}

type fakeAgentEventQuerier struct {
	lastSQL      string
	lastArgs     []any
	rowResult    fakeAgentEventRow
	rows         []AgentStreamRoomEvent
	baselineRows []fakeAgentBaselineRow
}

func (q *fakeAgentEventQuerier) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	q.lastSQL = sql
	q.lastArgs = args
	return q.rowResult
}

func (q *fakeAgentEventQuerier) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	q.lastSQL = sql
	q.lastArgs = args
	if strings.Contains(sql, "WITH authorized_rooms AS") {
		return &fakeAgentBaselineRows{rows: q.baselineRows}, nil
	}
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
	expires := now.Add(10 * time.Minute)
	q.rows = []AgentStreamRoomEvent{
		{
			EventID:             "ev_1",
			TenantID:            "tenant_1",
			RoomID:              "room_1",
			RoomSeq:             43,
			EventType:           "card.changed",
			ActorID:             "actor_sponsor_1",
			ResourceID:          "msg_card_1",
			Payload:             json.RawMessage(`{"kind":"card.changed","message_id":"msg_card_1","version":2}`),
			OccurredAt:          now,
			DecisionID:          "dec_1",
			DecisionKind:        "cli_action_confirmation",
			DecisionStatus:      "succeeded",
			DecisionAction:      "room.delete",
			DecisionSummary:     "Approved room delete",
			DecisionOutcomeCode: "executed",
			DecisionExpiresAt:   &expires,
		},
		{
			EventID:                     "ev_2",
			TenantID:                    "tenant_1",
			RoomID:                      "room_1",
			RoomSeq:                     44,
			EventType:                   "work_item.changed",
			ActorID:                     "actor_human_1",
			ResourceID:                  "wi_1",
			Payload:                     json.RawMessage(`{"kind":"work_item.changed","work_item_id":"wi_1","version":3}`),
			OccurredAt:                  now,
			WorkItemState:               "waiting",
			WorkItemTaskExecutionStatus: "running",
			WorkItemTitle:               "Ship Wave 4",
		},
	}
	scope := AgentRoomEventScope{
		TenantID:       "tenant_1",
		AgentActorID:   "actor_1",
		SponsorActorID: "actor_sponsor_1",
		AlterEgoTaskID: "task_1",
	}
	events, err := readAgentRoomEventsThrough(context.Background(), q, scope, "room_1", 42, 44, 999)
	if err != nil {
		t.Fatalf("readAgentRoomEventsThrough error = %v", err)
	}
	if len(events) != 2 || events[0].DecisionID != "dec_1" || events[0].DecisionExpiresAt == nil || events[1].WorkItemTitle != "Ship Wave 4" {
		t.Fatalf("unexpected enriched events: %+v", events)
	}
	if limitArg, ok := q.lastArgs[5].(int32); !ok || limitArg != 500 {
		t.Fatalf("expected limit clamped to 500, got %#v", q.lastArgs[5])
	}
	if sponsorArg, ok := q.lastArgs[6].(string); !ok || sponsorArg != "actor_sponsor_1" {
		t.Fatalf("expected sponsor arg actor_sponsor_1, got %#v", q.lastArgs[6])
	}
	if taskArg, ok := q.lastArgs[7].(string); !ok || taskArg != "task_1" {
		t.Fatalf("expected task arg task_1, got %#v", q.lastArgs[7])
	}
	for _, requiredClause := range []string{
		"r.side_chat_kind <> 'btw'",
		"e.tenant_id = $1",
		"LEFT JOIN decisions d",
		"d.message_id = e.resource_id",
		"d.requested_by_actor_id = $2",
		"d.decider_actor_id = $7",
		"coalesce(d.alter_ego_task_id, '') = $8",
		"coalesce(d.request->>'sponsor_actor_id', '') = $7",
		"LEFT JOIN work_items wi",
		"wi.id = e.resource_id",
		"wi.tenant_id = e.tenant_id",
	} {
		if !strings.Contains(q.lastSQL, requiredClause) {
			t.Fatalf("read SQL missing %q:\n%s", requiredClause, q.lastSQL)
		}
	}
	for _, forbiddenFragment := range []string{"request->'params'", "request->>'params'", "d.answer", "d.screenshot"} {
		if strings.Contains(q.lastSQL, forbiddenFragment) {
			t.Fatalf("read SQL must never select sensitive field %q:\n%s", forbiddenFragment, q.lastSQL)
		}
	}

	// Authorized batch watermarks fail closed on empty inputs and scope by tenant,
	// active membership, live rooms, and /btw exclusion.
	qEmpty := &fakeAgentEventQuerier{}
	emptyBaselines, err := agentAuthorizedRoomEventWatermarks(context.Background(), qEmpty, "", "actor_1")
	if err != nil || len(emptyBaselines) != 0 || qEmpty.lastSQL != "" {
		t.Fatalf("empty tenant watermarks should fail closed: baselines=%v err=%v sql=%q", emptyBaselines, err, qEmpty.lastSQL)
	}

	q.baselineRows = []fakeAgentBaselineRow{
		{roomID: "room_1", parentRoomID: "", watermark: 10, memberJoinSeq: 2},
		{roomID: "thread_1", parentRoomID: "room_1", watermark: 4, memberJoinSeq: 0},
	}
	baselines, err := agentAuthorizedRoomEventWatermarks(context.Background(), q, "tenant_1", "actor_1")
	if err != nil {
		t.Fatalf("agentAuthorizedRoomEventWatermarks error = %v", err)
	}
	if len(baselines) != 2 ||
		baselines["room_1"] != (AgentRoomEventBaseline{Watermark: 10, MemberJoinSeq: 2}) ||
		baselines["thread_1"] != (AgentRoomEventBaseline{Watermark: 4, ParentRoomID: "room_1"}) {
		t.Fatalf("unexpected baselines: %+v", baselines)
	}
	for _, requiredClause := range []string{
		"active_room_members membership",
		"membership.tenant_id = $1",
		"membership.actor_id = $2",
		"r.deleted_at IS NULL",
		"r.deletion_started_at IS NULL",
		"child.side_chat_kind <> 'btw'",
		"e.event_type = 'room.member.added'",
		"e.resource_id = $2",
	} {
		if !strings.Contains(q.lastSQL, requiredClause) {
			t.Fatalf("batch watermarks SQL missing %q:\n%s", requiredClause, q.lastSQL)
		}
	}
}
