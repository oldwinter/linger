package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

type fakeConfirmationRow struct {
	err                error
	id                 string
	tenantID           string
	kind               string
	requestedByActorID string
	deciderActorID     string
	alterEgoTaskID     pgtype.Text
	status             string
	requestJSON        []byte
	viewJSON           []byte
	resultJSON         []byte
	createdAt          pgtype.Timestamptz
	decidedAt          pgtype.Timestamptz
	expiresAt          pgtype.Timestamptz
}

func (r fakeConfirmationRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	*(dest[0].(*string)) = r.id
	*(dest[1].(*string)) = r.tenantID
	*(dest[2].(*string)) = r.kind
	*(dest[3].(*string)) = r.requestedByActorID
	*(dest[4].(*string)) = r.deciderActorID
	*(dest[5].(*pgtype.Text)) = r.alterEgoTaskID
	*(dest[6].(*string)) = r.status
	*(dest[7].(*[]byte)) = r.requestJSON
	*(dest[8].(*[]byte)) = r.viewJSON
	*(dest[9].(*[]byte)) = r.resultJSON
	*(dest[10].(*pgtype.Timestamptz)) = r.createdAt
	*(dest[11].(*pgtype.Timestamptz)) = r.decidedAt
	*(dest[12].(*pgtype.Timestamptz)) = r.expiresAt
	return nil
}

type fakeConfirmationQuerier struct {
	row fakeConfirmationRow
}

func (q fakeConfirmationQuerier) QueryRow(_ context.Context, _ string, args ...any) pgx.Row {
	if q.row.err != nil {
		return q.row
	}
	if len(args) != 2 || args[0] != q.row.id || args[1] != q.row.tenantID {
		return fakeConfirmationRow{err: pgx.ErrNoRows}
	}
	return q.row
}

func TestGetAgentConfirmationStatusMappingsAndSanitization(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 6, 0, 0, 0, time.UTC)
	created := now.Add(-2 * time.Minute)
	decided := now.Add(-30 * time.Second)
	futureExpiry := now.Add(8 * time.Minute)
	pastExpiry := now.Add(-1 * time.Second)

	reqJSON, err := json.Marshal(CliActionConfirmationRequest{
		ActionCode:     "room.delete",
		Domain:         "room",
		SponsorActorID: "actor_sponsor_1",
		Params:         json.RawMessage(`{"secret_token":"th_agent_raw_param_secret_123456","path":"/Users/alice/.ssh/id_rsa"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	viewJSON, err := json.Marshal(CliActionConfirmationView{
		ActionCode:    "room.delete",
		Domain:        "room",
		RiskLevel:     "critical",
		TargetSummary: "Delete room /Users/alice/private-project",
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name            string
		rawStatus       string
		resultJSON      []byte
		expiresAt       pgtype.Timestamptz
		decidedAt       pgtype.Timestamptz
		wantStatus      string
		wantExecStatus  string
		wantSummaryPart string
	}{
		{
			name:            "pending unexpired",
			rawStatus:       "pending",
			expiresAt:       pgtype.Timestamptz{Time: futureExpiry, Valid: true},
			wantStatus:      "pending",
			wantExecStatus:  "pending",
			wantSummaryPart: "[redacted-path]",
		},
		{
			name:           "pending past expires_at projects expired",
			rawStatus:      "pending",
			expiresAt:      pgtype.Timestamptz{Time: pastExpiry, Valid: true},
			wantStatus:     "expired",
			wantExecStatus: "",
		},
		{
			name:           "approved awaiting executor",
			rawStatus:      "approved",
			decidedAt:      pgtype.Timestamptz{Time: decided, Valid: true},
			expiresAt:      pgtype.Timestamptz{Time: futureExpiry, Valid: true},
			wantStatus:     "approved",
			wantExecStatus: "pending",
		},
		{
			name:           "executing",
			rawStatus:      "executing",
			decidedAt:      pgtype.Timestamptz{Time: decided, Valid: true},
			wantStatus:     "approved",
			wantExecStatus: "executing",
		},
		{
			name:            "succeeded with outcome",
			rawStatus:       "succeeded",
			decidedAt:       pgtype.Timestamptz{Time: decided, Valid: true},
			resultJSON:      []byte(`{"outcome":"Deleted room cleanly at /Users/alice/work"}`),
			wantStatus:      "approved",
			wantExecStatus:  "succeeded",
			wantSummaryPart: "Deleted room cleanly at [redacted-path]",
		},
		{
			name:           "failed execution",
			rawStatus:      "failed",
			decidedAt:      pgtype.Timestamptz{Time: decided, Valid: true},
			resultJSON:     []byte(`{"outcome":"state_conflict"}`),
			wantStatus:     "approved",
			wantExecStatus: "failed",
		},
		{
			name:           "denied projects rejected",
			rawStatus:      "denied",
			decidedAt:      pgtype.Timestamptz{Time: decided, Valid: true},
			wantStatus:     "rejected",
			wantExecStatus: "",
		},
		{
			name:           "withdrawn_by_agent projects cancelled",
			rawStatus:      "expired",
			resultJSON:     []byte(`{"outcome_code":"withdrawn_by_agent","outcome":"Withdrawn"}`),
			wantStatus:     "cancelled",
			wantExecStatus: "",
		},
		{
			name:           "stopped_by_user projects cancelled",
			rawStatus:      "expired",
			resultJSON:     []byte(`{"outcome_code":"stopped_by_user"}`),
			wantStatus:     "cancelled",
			wantExecStatus: "",
		},
		{
			name:           "expired naturally",
			rawStatus:      "expired",
			expiresAt:      pgtype.Timestamptz{Time: pastExpiry, Valid: true},
			wantStatus:     "expired",
			wantExecStatus: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			q := fakeConfirmationQuerier{
				row: fakeConfirmationRow{
					id:                 "dec_status_1",
					tenantID:           "tenant_1",
					kind:               DecisionKindCliActionConfirmation,
					requestedByActorID: "actor_agent_1",
					deciderActorID:     "actor_sponsor_1",
					status:             tc.rawStatus,
					requestJSON:        reqJSON,
					viewJSON:           viewJSON,
					resultJSON:         tc.resultJSON,
					createdAt:          pgtype.Timestamptz{Time: created, Valid: true},
					decidedAt:          tc.decidedAt,
					expiresAt:          tc.expiresAt,
				},
			}
			got, err := getAgentConfirmationStatus(context.Background(), q, now, AgentConfirmationLookup{
				TenantID:       "tenant_1",
				AgentActorID:   "actor_agent_1",
				SponsorActorID: "actor_sponsor_1",
				DecisionID:     "dec_status_1",
			})
			if err != nil {
				t.Fatalf("getAgentConfirmationStatus error = %v", err)
			}
			if got.RequestID != "dec_status_1" || got.Action != "room.delete" {
				t.Fatalf("unexpected identity/action: %+v", got)
			}
			if got.Status != tc.wantStatus || got.ExecutionStatus != tc.wantExecStatus {
				t.Fatalf("status=%q exec=%q, want status=%q exec=%q", got.Status, got.ExecutionStatus, tc.wantStatus, tc.wantExecStatus)
			}
			if strings.Contains(got.Summary, "th_agent_raw_param_secret") || strings.Contains(got.Summary, "/Users/alice") {
				t.Fatalf("leaked sensitive data in summary: %q", got.Summary)
			}
			if tc.wantSummaryPart != "" && !strings.Contains(got.Summary, tc.wantSummaryPart) {
				t.Fatalf("summary=%q, want substring %q", got.Summary, tc.wantSummaryPart)
			}
		})
	}
}

func TestGetAgentConfirmationStatusCallerIsolationFailsClosed(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 6, 0, 0, 0, time.UTC)
	reqJSON, _ := json.Marshal(CliActionConfirmationRequest{
		ActionCode:     "room.delete",
		Domain:         "room",
		SponsorActorID: "actor_sponsor_1",
		Params:         json.RawMessage(`{}`),
	})
	baseRow := fakeConfirmationRow{
		id:                 "dec_iso_1",
		tenantID:           "tenant_1",
		kind:               DecisionKindCliActionConfirmation,
		requestedByActorID: "actor_agent_1",
		deciderActorID:     "actor_sponsor_1",
		alterEgoTaskID:     pgtype.Text{String: "task_alpha", Valid: true},
		status:             "pending",
		requestJSON:        reqJSON,
		viewJSON:           []byte(`{"action_code":"room.delete"}`),
		createdAt:          pgtype.Timestamptz{Time: now, Valid: true},
	}
	q := fakeConfirmationQuerier{row: baseRow}

	for _, tc := range []struct {
		name   string
		lookup AgentConfirmationLookup
	}{
		{
			name: "cross tenant",
			lookup: AgentConfirmationLookup{
				TenantID: "tenant_2", AgentActorID: "actor_agent_1", SponsorActorID: "actor_sponsor_1", AlterEgoTaskID: "task_alpha", DecisionID: "dec_iso_1",
			},
		},
		{
			name: "other agent in same tenant",
			lookup: AgentConfirmationLookup{
				TenantID: "tenant_1", AgentActorID: "actor_agent_2", SponsorActorID: "actor_sponsor_1", AlterEgoTaskID: "task_alpha", DecisionID: "dec_iso_1",
			},
		},
		{
			name: "wrong sponsor",
			lookup: AgentConfirmationLookup{
				TenantID: "tenant_1", AgentActorID: "actor_agent_1", SponsorActorID: "actor_sponsor_2", AlterEgoTaskID: "task_alpha", DecisionID: "dec_iso_1",
			},
		},
		{
			name: "missing sponsor",
			lookup: AgentConfirmationLookup{
				TenantID: "tenant_1", AgentActorID: "actor_agent_1", SponsorActorID: "", AlterEgoTaskID: "task_alpha", DecisionID: "dec_iso_1",
			},
		},
		{
			name: "task context mismatch",
			lookup: AgentConfirmationLookup{
				TenantID: "tenant_1", AgentActorID: "actor_agent_1", SponsorActorID: "actor_sponsor_1", AlterEgoTaskID: "", DecisionID: "dec_iso_1",
			},
		},
		{
			name: "different task context",
			lookup: AgentConfirmationLookup{
				TenantID: "tenant_1", AgentActorID: "actor_agent_1", SponsorActorID: "actor_sponsor_1", AlterEgoTaskID: "task_beta", DecisionID: "dec_iso_1",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := getAgentConfirmationStatus(context.Background(), q, now, tc.lookup)
			if !errors.Is(err, ErrNotFound) {
				t.Fatalf("expected ErrNotFound for %s, got %v", tc.name, err)
			}
		})
	}
}

type fakePendingConfirmationRows struct {
	pgx.Rows
	data [][]any
	idx  int
	err  error
}

func (r *fakePendingConfirmationRows) Close()     {}
func (r *fakePendingConfirmationRows) Err() error { return r.err }
func (r *fakePendingConfirmationRows) Next() bool {
	if r.idx >= len(r.data) {
		return false
	}
	r.idx++
	return true
}
func (r *fakePendingConfirmationRows) Scan(dest ...any) error {
	row := r.data[r.idx-1]
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = row[i].(string)
		case *[]byte:
			*d = row[i].([]byte)
		case *pgtype.Timestamptz:
			*d = row[i].(pgtype.Timestamptz)
		case *int:
			*d = row[i].(int)
		}
	}
	return nil
}

type fakePendingConfirmationsQuerier struct {
	rows pgx.Rows
	err  error
	sql  string
	args []any
}

func (q *fakePendingConfirmationsQuerier) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	q.sql = sql
	q.args = args
	if q.err != nil {
		return nil, q.err
	}
	return q.rows, nil
}

func TestListAgentPendingConfirmationsFiltersAndSanitizes(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	future := now.Add(10 * time.Minute)
	past := now.Add(-1 * time.Minute)
	ownReq, _ := json.Marshal(CliActionConfirmationRequest{
		ActionCode:     "room.delete",
		Domain:         "room",
		SponsorActorID: "actor_sponsor_1",
		Params:         json.RawMessage(`{"token":"th_agent_secret_raw"}`),
	})
	otherSponsorReq, _ := json.Marshal(CliActionConfirmationRequest{
		ActionCode:     "room.delete",
		Domain:         "room",
		SponsorActorID: "actor_sponsor_other",
		Params:         json.RawMessage(`{}`),
	})
	viewJSON, _ := json.Marshal(CliActionConfirmationView{
		ActionCode:    "room.delete",
		Domain:        "room",
		RiskLevel:     "high",
		TargetSummary: "Delete /Users/alice/secret-room",
	})

	// Missing sponsor fails closed without querying.
	emptyPage, err := listAgentPendingConfirmations(context.Background(), &fakePendingConfirmationsQuerier{}, now, AgentPendingConfirmationsFilter{
		TenantID:     "tenant_1",
		AgentActorID: "actor_agent_1",
	})
	if err != nil || len(emptyPage.Items) != 0 || emptyPage.TotalCount != 0 {
		t.Fatalf("missing sponsor expected empty fail-closed page, got %+v err=%v", emptyPage, err)
	}

	q := &fakePendingConfirmationsQuerier{
		rows: &fakePendingConfirmationRows{
			data: [][]any{
				{"dec_own_1", "room_1", DecisionKindCliActionConfirmation, "pending", ownReq, viewJSON, []byte(nil), pgtype.Timestamptz{Time: now, Valid: true}, pgtype.Timestamptz{Time: future, Valid: true}, 4},
				{"dec_wrong_sponsor", "room_1", DecisionKindCliActionConfirmation, "pending", otherSponsorReq, viewJSON, []byte(nil), pgtype.Timestamptz{Time: now, Valid: true}, pgtype.Timestamptz{Time: future, Valid: true}, 4},
				{"dec_expired", "room_1", DecisionKindCliActionConfirmation, "pending", ownReq, viewJSON, []byte(nil), pgtype.Timestamptz{Time: now, Valid: true}, pgtype.Timestamptz{Time: past, Valid: true}, 4},
			},
		},
	}

	page, err := listAgentPendingConfirmations(context.Background(), q, now, AgentPendingConfirmationsFilter{
		TenantID:       "tenant_1",
		AgentActorID:   "actor_agent_1",
		SponsorActorID: "actor_sponsor_1",
		RoomID:         "room_1",
		Limit:          10,
	})
	if err != nil {
		t.Fatalf("listAgentPendingConfirmations error = %v", err)
	}
	if len(page.Items) != 1 || page.Items[0].RequestID != "dec_own_1" {
		t.Fatalf("expected only dec_own_1, got %+v", page.Items)
	}
	if page.TotalCount != 4 || !page.Truncated {
		t.Fatalf("expected total=4 truncated=true, got %+v", page)
	}
	if strings.Contains(page.Items[0].Summary, "/Users/alice") || strings.Contains(page.Items[0].Summary, "th_agent_secret_raw") {
		t.Fatalf("leaked sensitive text in summary: %q", page.Items[0].Summary)
	}
}

type sqlFilteringDecisionStore struct {
	rows    [][]any
	lastSQL string
}

func (s *sqlFilteringDecisionStore) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	s.lastSQL = sql
	limit := args[6].(int)
	filterByConfirmationKind := strings.Contains(sql, "kind IN ('cli_action_confirmation', 'connector_write', 'agent_change')")
	var matched [][]any
	for _, row := range s.rows {
		kind := row[2].(string)
		if filterByConfirmationKind && !decisionRuns(kind) {
			continue
		}
		matched = append(matched, row)
	}
	total := len(matched)
	if len(matched) > limit {
		matched = matched[:limit]
	}
	out := make([][]any, 0, len(matched))
	for _, row := range matched {
		cloned := append([]any(nil), row...)
		cloned[9] = total
		out = append(out, cloned)
	}
	return &fakePendingConfirmationRows{data: out}, nil
}

func TestListAgentPendingConfirmationsExcludesQuestionCardsBeforeCountAndLimit(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	future := now.Add(10 * time.Minute)
	confirmReq, _ := json.Marshal(CliActionConfirmationRequest{
		ActionCode:     "room.delete",
		Domain:         "room",
		SponsorActorID: "actor_sponsor_1",
		Params:         json.RawMessage(`{}`),
	})
	confirmView, _ := json.Marshal(CliActionConfirmationView{
		ActionCode:    "room.delete",
		Domain:        "room",
		RiskLevel:     "high",
		TargetSummary: "Delete room_1",
	})

	// Seed a newer regular human question card ahead of the Tier C confirmation
	// card with Limit=1. The SQL WHERE clause must exclude question cards BEFORE
	// COUNT(*) OVER() and LIMIT so the confirmation card is neither shadowed nor
	// overcounted.
	store := &sqlFilteringDecisionStore{
		rows: [][]any{
			{"dec_question_1", "room_1", DecisionKindQuestion, "pending", []byte(`{}`), []byte(`{"prompt":"Which branch?"}`), []byte(nil), pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true}, pgtype.Timestamptz{Time: future, Valid: true}, 0},
			{"dec_tier_c_1", "room_1", DecisionKindCliActionConfirmation, "pending", confirmReq, confirmView, []byte(nil), pgtype.Timestamptz{Time: now.Add(-30 * time.Second), Valid: true}, pgtype.Timestamptz{Time: future, Valid: true}, 0},
		},
	}

	page, err := listAgentPendingConfirmations(context.Background(), store, now, AgentPendingConfirmationsFilter{
		TenantID:       "tenant_1",
		AgentActorID:   "actor_agent_1",
		SponsorActorID: "actor_sponsor_1",
		RoomID:         "room_1",
		Limit:          1,
	})
	if err != nil {
		t.Fatalf("listAgentPendingConfirmations error = %v", err)
	}
	if !strings.Contains(store.lastSQL, "kind IN ('cli_action_confirmation', 'connector_write', 'agent_change')") {
		t.Fatalf("SQL must filter confirmation kinds before COUNT/LIMIT: %s", store.lastSQL)
	}
	if page.TotalCount != 1 || page.Truncated {
		t.Fatalf("expected TotalCount=1 Truncated=false (excluding question card), got %+v", page)
	}
	if len(page.Items) != 1 || page.Items[0].RequestID != "dec_tier_c_1" {
		t.Fatalf("expected only Tier C confirmation dec_tier_c_1, got %+v", page.Items)
	}

	// Go post-scan guard must also drop non-confirmation kinds fail-closed.
	rawQ := &fakePendingConfirmationsQuerier{
		rows: &fakePendingConfirmationRows{
			data: [][]any{
				{"dec_question_raw", "room_1", DecisionKindQuestion, "pending", []byte(`{}`), []byte(`{"prompt":"Ignore me"}`), []byte(nil), pgtype.Timestamptz{Time: now, Valid: true}, pgtype.Timestamptz{Time: future, Valid: true}, 1},
			},
		},
	}
	rawPage, err := listAgentPendingConfirmations(context.Background(), rawQ, now, AgentPendingConfirmationsFilter{
		TenantID:       "tenant_1",
		AgentActorID:   "actor_agent_1",
		SponsorActorID: "actor_sponsor_1",
		Limit:          5,
	})
	if err != nil {
		t.Fatalf("post-scan guard error = %v", err)
	}
	if len(rawPage.Items) != 0 {
		t.Fatalf("expected Go post-scan guard to drop question card, got %+v", rawPage.Items)
	}
}
