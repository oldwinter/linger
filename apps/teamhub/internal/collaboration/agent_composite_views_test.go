package collaboration

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

type fakeCompositeRows struct {
	pgx.Rows
	data   [][]any
	idx    int
	err    error
	closed bool
}

func (r *fakeCompositeRows) Close()     { r.closed = true }
func (r *fakeCompositeRows) Err() error { return r.err }
func (r *fakeCompositeRows) Next() bool {
	if r.idx >= len(r.data) {
		return false
	}
	r.idx++
	return true
}
func (r *fakeCompositeRows) Scan(dest ...any) error {
	row := r.data[r.idx-1]
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = row[i].(string)
		case *int:
			*d = row[i].(int)
		case *bool:
			*d = row[i].(bool)
		case *[]byte:
			*d = row[i].([]byte)
		case *pgtype.Timestamptz:
			*d = row[i].(pgtype.Timestamptz)
		}
	}
	return nil
}

type fakeCompositeRow struct {
	vals []any
	err  error
}

func (r fakeCompositeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = r.vals[i].(string)
		case *bool:
			*d = r.vals[i].(bool)
		}
	}
	return nil
}

type fakeCompositeQuerier struct {
	row  pgx.Row
	rows pgx.Rows
	err  error
	args []any
}

func (q *fakeCompositeQuerier) QueryRow(_ context.Context, _ string, args ...any) pgx.Row {
	q.args = args
	if q.row != nil {
		return q.row
	}
	return fakeCompositeRow{err: pgx.ErrNoRows}
}

func (q *fakeCompositeQuerier) Query(_ context.Context, _ string, args ...any) (pgx.Rows, error) {
	q.args = args
	if q.err != nil {
		return nil, q.err
	}
	return q.rows, nil
}

func TestGetAgentCatchupRoomClassifiesKindAndFailsClosed(t *testing.T) {
	t.Parallel()

	// Empty params fail closed without querying.
	if _, err := getAgentCatchupRoom(context.Background(), &fakeCompositeQuerier{}, "", "actor_1", "room_1"); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("expected pgx.ErrNoRows for empty tenant, got %v", err)
	}

	cases := []struct {
		name     string
		isDirect bool
		isThread bool
		wantKind string
	}{
		{"regular room", false, false, "room"},
		{"direct room", true, false, "direct"},
		{"thread room", false, true, "thread"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			q := &fakeCompositeQuerier{
				row: fakeCompositeRow{vals: []any{"room_1", "Engineering", tc.isDirect, tc.isThread}},
			}
			info, err := getAgentCatchupRoom(context.Background(), q, "tenant_1", "actor_1", "room_1")
			if err != nil {
				t.Fatalf("getAgentCatchupRoom error = %v", err)
			}
			if info.Kind != tc.wantKind || info.Name != "Engineering" {
				t.Fatalf("got %+v, want kind=%q", info, tc.wantKind)
			}
		})
	}
}

func TestListAgentRoomCatchupMessagesReversesToChronologicalAndFallsBackToCardTitle(t *testing.T) {
	t.Parallel()

	t1 := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 12, 27, 8, 5, 0, 0, time.UTC)

	// SQL returns DESC (newest first); listAgentRoomCatchupMessages reverses to chronological ASC.
	q := &fakeCompositeQuerier{
		rows: &fakeCompositeRows{
			data: [][]any{
				{"msg_2", "actor_2", "Bot", "agent", "conversation", "", "Card Title Fallback", pgtype.Timestamptz{Time: t2, Valid: true}, 5},
				{"msg_1", "actor_1", "Alice", "human", "conversation", "Earlier message", "", pgtype.Timestamptz{Time: t1, Valid: true}, 5},
			},
		},
	}

	page, err := listAgentRoomCatchupMessages(context.Background(), q, "tenant_1", "actor_agent", "room_1", t1.Add(-time.Hour), t2.Add(time.Hour), 2)
	if err != nil {
		t.Fatalf("listAgentRoomCatchupMessages error = %v", err)
	}
	if page.TotalCount != 5 || !page.Truncated {
		t.Fatalf("expected total=5 truncated=true, got total=%d truncated=%v", page.TotalCount, page.Truncated)
	}
	if len(page.Items) != 2 {
		t.Fatalf("expected 2 items, got %d", len(page.Items))
	}
	if page.Items[0].MessageID != "msg_1" || page.Items[0].Excerpt != "Earlier message" {
		t.Fatalf("first chronological item mismatch: %+v", page.Items[0])
	}
	if page.Items[1].MessageID != "msg_2" || page.Items[1].Excerpt != "Card Title Fallback" {
		t.Fatalf("second chronological item mismatch: %+v", page.Items[1])
	}
}

func TestExtractAgentRunSummaryPrefersFailureDetailThenFallbacks(t *testing.T) {
	t.Parallel()

	if got := extractAgentRunSummary("failed", []byte(`{"type":"failed","failure":{"code":"provider_timeout","detail":"Upstream timed out"}}`), "Vis"); got != "Upstream timed out" {
		t.Fatalf("got %q, want Upstream timed out", got)
	}
	if got := extractAgentRunSummary("failed", []byte(`{"error":"connection reset"}`), "Vis"); got != "connection reset" {
		t.Fatalf("got %q, want connection reset", got)
	}
	if got := extractAgentRunSummary("running", nil, "Analyzing diff"); got != "Analyzing diff" {
		t.Fatalf("got %q, want Analyzing diff", got)
	}
	if got := extractAgentRunSummary("completed", nil, ""); got != "completed" {
		t.Fatalf("got %q, want completed", got)
	}
}

type timeFilteringRunsQuerier struct {
	briefRows   [][]any
	catchupRows [][]any
	lastSQL     string
	lastArgs    []any
}

func (q *timeFilteringRunsQuerier) QueryRow(_ context.Context, _ string, _ ...any) pgx.Row {
	return fakeCompositeRow{err: pgx.ErrNoRows}
}

func (q *timeFilteringRunsQuerier) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	q.lastSQL = sql
	q.lastArgs = args
	if len(q.briefRows) > 0 {
		since := args[2].(time.Time)
		until := args[3].(time.Time)
		hasUpper := strings.Contains(sql, "coalesce(run.finished_at, run.updated_at) <= $4")
		var matched [][]any
		for _, row := range q.briefRows {
			ts := row[5].(pgtype.Timestamptz).Time
			if ts.Before(since) {
				continue
			}
			if hasUpper && ts.After(until) {
				continue
			}
			matched = append(matched, row)
		}
		out := make([][]any, 0, len(matched))
		for _, row := range matched {
			cloned := append([]any(nil), row...)
			cloned[6] = len(matched)
			out = append(out, cloned)
		}
		return &fakeCompositeRows{data: out}, nil
	}
	since := args[3].(time.Time)
	until := args[4].(time.Time)
	hasUpper := strings.Contains(sql, "coalesce(run.finished_at, run.updated_at) <= $5")
	var matched [][]any
	for _, row := range q.catchupRows {
		ts := row[5].(pgtype.Timestamptz).Time
		if ts.Before(since) {
			continue
		}
		if hasUpper && ts.After(until) {
			continue
		}
		matched = append(matched, row)
	}
	return &fakeCompositeRows{data: matched}, nil
}

func TestListAgentBriefFailedRunsAndCatchupRunsEnforceUpperTimeBound(t *testing.T) {
	t.Parallel()

	since := time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC)
	until := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)

	briefQ := &timeFilteringRunsQuerier{
		briefRows: [][]any{
			{"run_after_cutoff", "room_1", "failed", []byte(`{"error":"late"}`), "", pgtype.Timestamptz{Time: until.Add(time.Second), Valid: true}, 0},
			{"run_at_cutoff", "room_1", "failed", []byte(`{"error":"in window"}`), "", pgtype.Timestamptz{Time: until, Valid: true}, 0},
		},
	}
	briefPage, err := listAgentBriefFailedRuns(context.Background(), briefQ, AgentBriefScope{
		TenantID:     "tenant_1",
		AgentActorID: "actor_1",
	}, since, until, 10)
	if err != nil {
		t.Fatalf("listAgentBriefFailedRuns error = %v", err)
	}
	if !strings.Contains(briefQ.lastSQL, "coalesce(run.finished_at, run.updated_at) <= $4") {
		t.Fatalf("brief failed runs SQL missing upper time bound <= $4: %s", briefQ.lastSQL)
	}
	if briefPage.TotalCount != 1 || len(briefPage.Items) != 1 || briefPage.Items[0].RunID != "run_at_cutoff" {
		t.Fatalf("expected only run_at_cutoff within [since, until], got %+v", briefPage)
	}

	catchupQ := &timeFilteringRunsQuerier{
		catchupRows: [][]any{
			{"run_future", "actor_1", "completed", []byte(nil), "Future run", pgtype.Timestamptz{Time: until.Add(2 * time.Second), Valid: true}},
			{"run_inside", "actor_1", "completed", []byte(nil), "In-window run", pgtype.Timestamptz{Time: until.Add(-time.Minute), Valid: true}},
		},
	}
	catchupRuns, err := listAgentRoomCatchupRuns(context.Background(), catchupQ, "tenant_1", "actor_1", "room_1", since, until, 10)
	if err != nil {
		t.Fatalf("listAgentRoomCatchupRuns error = %v", err)
	}
	if !strings.Contains(catchupQ.lastSQL, "coalesce(run.finished_at, run.updated_at) <= $5") {
		t.Fatalf("room catchup runs SQL missing upper time bound <= $5: %s", catchupQ.lastSQL)
	}
	if len(catchupRuns) != 1 || catchupRuns[0].RunID != "run_inside" {
		t.Fatalf("expected only run_inside within [since, until], got %+v", catchupRuns)
	}
}
