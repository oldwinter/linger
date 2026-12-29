package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// Use the production route table, handlers, scheduler worker and database.
// Use an isolated Room Run and control only the clock and source responses.
func TestTrackingGoalAgentHTTPPostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	tenant, room, human, bot, item := ids.New("ten"), ids.New("room"), ids.New("human"), ids.New("bot"), ids.New("ti")
	runID := ids.New("run")
	contextKey := fmt.Sprintf(`["meta","%s","room","%s"]`, bot, room)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(context.Background(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		exec("DELETE FROM river_job WHERE args->>'reminder_id' IN (SELECT id FROM room_reminders WHERE tenant_id=$1)", tenant)
		exec("DELETE FROM command_replays WHERE scope=$1", "agent:"+bot)
		exec("DELETE FROM agent_run_tokens WHERE run_id=$1", runID)
		exec("DELETE FROM agent_local_runs WHERE run_id=$1", runID)
		exec("DELETE FROM agent_execution_contexts WHERE context_key=$1", contextKey)
		exec("DELETE FROM room_member_states WHERE room_id=$1", room)
		for _, table := range []string{"routine_runs", "room_reminders", "memory_index.tracking_items", "room_events", "room_members", "rooms", "agent_registrations", "actors"} {
			exec("DELETE FROM "+table+" WHERE tenant_id=$1", tenant)
		}
		exec("DELETE FROM accounts WHERE id=$1", human)
	}()
	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')`, human)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
 ($1,$3,'human','Owner',$1,NULL),($2,$3,'agent','Assistant',NULL,'helper-'||$2)`, human, bot, tenant)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
 agent_type,represented_human_actor_id,user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id)
 VALUES($1,$2,$1,'active','Test','test-model',$3,'anotherme',$3,$3,'comp_test','codex','grant_test')`, bot, tenant, human)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Scheduled checks',$3)`, room, tenant, human)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
 ($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, room, tenant, human, bot)
	exec(`INSERT INTO memory_index.tracking_items(id,tenant_id,owner_actor_id,kind,content,source_ref,source_timezone)
 VALUES ($1,$2,$3,'todo','Check release','reports/release.json','UTC')`, item, tenant, human)
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind)
 SELECT $1,tenant_id,actor_id,actor_id,'meta','active',room_id,membership_epoch_id,'collaboration' FROM room_members WHERE room_id=$2 AND actor_id=$3`, contextKey, room, bot)
	if _, err := store.New(pool).CreateAgentLocalRun(ctx, store.CreateAgentLocalRunParams{RunID: runID, ContextKey: contextKey}); err != nil {
		t.Fatal(err)
	}
	exec("UPDATE agent_local_runs SET status='running',started_at=clock_timestamp() WHERE run_id=$1", runID)
	key := []byte(ids.New("test"))
	issued, err := agentcredential.NewWithSigningKey(pool, key).IssueRunToken(ctx, agentcredential.IssueRunTokenInput{AgentID: bot, RunID: runID, ContextKind: "room", ContextID: room, PolicyMode: agentcredential.PolicyModeDefault})
	if err != nil {
		t.Fatal(err)
	}
	auth := agentauth.New(pool)
	auth.SetSigningKey(key)
	svc := reminder.New(pool)
	application := &App{agentAuth: auth, reminders: svc}
	now := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return now })
	checks := 0
	svc.SetPrecheckRunner(func(context.Context, reminder.Reminder) (reminder.PrecheckResult, error) {
		checks++
		if checks == 3 {
			return reminder.PrecheckResult{Passed: true}, nil
		}
		return reminder.PrecheckResult{ExitCode: 1}, nil
	})
	const base = "/api/agent/v1/routines"
	router := gin.New()
	for _, route := range application.agentAPIRoutes() {
		if strings.HasPrefix(route.path, base) {
			router.Handle(route.method, route.path, route.handlers...)
		}
	}
	post := func(path string, body map[string]any) teamhubagentapi.AgentRoutine {
		t.Helper()
		if path == "" || path == "/updates" {
			body["invocation_id"] = agentauth.IdempotencyKey(path, ids.New("inv"))
		}
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, base+path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("POST %s: %d %s", path, rec.Code, rec.Body)
		}
		if path == "/query" {
			var list teamhubagentapi.AgentListRoutinesResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil || len(list.Routines) != 1 {
				t.Fatalf("list: %s %v", rec.Body, err)
			}
			return list.Routines[0]
		}
		var response teamhubagentapi.AgentRoutineResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		return response.Routine
	}
	created := post("", map[string]any{"name": "Release check", "instruction": "Check release", "tracking_item_id": item,
		"tracking_purpose": `{"stop_when":"precheck_passed","source_ref":"reports/release.json"}`,
		"precheck_command": "test -f reports/release.json", "schedule": map[string]any{"kind": "every_n_minutes", "interval_minutes": 10}})
	if !created.Enabled || created.NextRunAt == nil || created.TrackingItemId == nil || *created.TrackingItemId != item {
		t.Fatalf("creation: %+v", created)
	}
	worker := reminder.NewFireWorker(svc, nil, nil)
	var paused teamhubagentapi.AgentRoutine
	for tick := 1; tick <= 4; tick++ {
		now = created.NextRunAt.Add(time.Duration(tick-1) * 10 * time.Minute)
		if err := worker.Work(ctx, &river.Job[reminder.FireArgs]{Args: reminder.FireArgs{ReminderID: created.Id, DueAt: now}}); err != nil {
			t.Fatal(err)
		}
		current := post("/get", map[string]any{"routine_id": created.Id})
		if checks != min(tick, 3) || current.Enabled != (tick < 3) || current.Enabled != (current.NextRunAt != nil) {
			t.Fatalf("tick=%d checks=%d routine=%+v", tick, checks, current)
		}
		if tick == 3 {
			paused = current
		}
		if tick == 4 && current.Revision != paused.Revision {
			t.Fatal("paused tick changed revision")
		}
	}
	listed := post("/query", map[string]any{})
	for _, r := range []teamhubagentapi.AgentRoutine{paused, listed} {
		var receipt struct {
			GoalMet   bool      `json:"goal_met"`
			SourceRef string    `json:"source_ref"`
			MatchedAt time.Time `json:"matched_at"`
			Summary   string    `json:"summary"`
		}
		if r.Id != created.Id || r.Enabled || r.NextRunAt != nil || r.LastFireStatus == nil || *r.LastFireStatus != "fired" || r.LastFireDetail == nil ||
			json.Unmarshal([]byte(*r.LastFireDetail), &receipt) != nil || !receipt.GoalMet || receipt.SourceRef != "reports/release.json" || !receipt.MatchedAt.Equal(created.NextRunAt.Add(20*time.Minute)) || receipt.Summary == "" {
			t.Fatalf("receipt missing: %+v", r)
		}
	}
	resumed := post("/updates", map[string]any{"routine_id": created.Id, "enabled": true, "expected_revision": paused.Revision})
	if !resumed.Enabled || resumed.NextRunAt == nil || !resumed.NextRunAt.After(now) {
		t.Fatalf("resume: %+v", resumed)
	}
	t.Logf("POST create checks=%d fourth_tick=0 get_and_query_enabled=false receipt=%s updates_enabled=true next=%s", checks, *paused.LastFireDetail, resumed.NextRunAt)
}
