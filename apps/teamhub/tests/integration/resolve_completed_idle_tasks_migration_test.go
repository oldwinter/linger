//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// Migration 00935 resolves historical delegated Tasks stuck in in_progress with
// task_execution_status='idle' and task_execution_reason_code='run_succeeded'
// when they have no pending approval card, while leaving waiting, running,
// failed, canceled, and pending-approval Tasks untouched.
func TestResolveCompletedIdleTasksMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "resolve_completed_idle_tasks")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 934); err != nil {
		t.Fatal(err)
	}
	insertUnifiedDocumentIdentityFixture(t, ctx, db)

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		INSERT INTO rooms(id,tenant_id,name,created_by_actor_id)
		VALUES('room_task_mig','tenant_document_a','Direct','actor_human_a');
	`); err != nil {
		t.Fatal(err)
	}

	type seedTask struct {
		id, state, execStatus, reason, waitReason, wakeSource string
		number                                                int
	}
	seeds := []seedTask{
		{id: "wi_idle_done", number: 1, state: "in_progress", execStatus: "idle", reason: "run_succeeded"},
		{id: "wi_idle_pending_approval", number: 2, state: "in_progress", execStatus: "idle", reason: "run_succeeded"},
		{id: "wi_idle_conn_card", number: 3, state: "in_progress", execStatus: "idle", reason: "run_succeeded"},
		{id: "wi_waiting_quota", number: 4, state: "waiting", execStatus: "idle", reason: "quota_rate_limited", waitReason: "Quota reached", wakeSource: "quota_reset"},
		{id: "wi_waiting_succeeded", number: 5, state: "waiting", execStatus: "idle", reason: "run_succeeded", waitReason: "Waiting on CI", wakeSource: "github:pr#1"},
		{id: "wi_running", number: 6, state: "in_progress", execStatus: "running"},
		{id: "wi_failed", number: 7, state: "in_progress", execStatus: "failed", reason: "agent_run_failed"},
		{id: "wi_canceled", number: 8, state: "in_progress", execStatus: "canceled", reason: "stopped"},
	}

	for _, s := range seeds {
		var reasonArg, waitReasonArg, wakeSourceArg any
		if s.reason != "" {
			reasonArg = s.reason
		}
		if s.waitReason != "" {
			waitReasonArg = s.waitReason
		}
		if s.wakeSource != "" {
			wakeSourceArg = s.wakeSource
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO work_items(
				id, tenant_id, number, kind, title, description, priority, state, version,
				created_by_actor_id, updated_by_actor_id,
				task_execution_generation, task_execution_status, task_execution_revision,
				task_execution_reason_code, task_desired_control,
				task_control_revision, task_control_settled_revision,
				task_execution_updated_at, task_next_reconcile_at, task_lease_generation,
				wait_reason, wake_source
			) VALUES (
				$1, 'tenant_document_a', $2, 'task', $1, 'seed', 'medium', $3, 1,
				'actor_human_a', 'actor_human_a',
				1, $4, 1,
				$5, 'run',
				0, 0,
				now(), now(), 0,
				$6, $7
			);
		`, s.id, s.number, s.state, s.execStatus, reasonArg, waitReasonArg, wakeSourceArg); err != nil {
			t.Fatalf("seed %s: %v", s.id, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO task_execution_generations(
				task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash
			) VALUES (
				$1, 'tenant_document_a', 1, 'actor_agent_a', '{}'::jsonb, decode(repeat('ab', 32), 'hex')
			);
		`, s.id); err != nil {
			t.Fatalf("seed %s generation: %v", s.id, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO task_execution_participants(
				task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref
			) VALUES (
				$1, 'tenant_document_a', 1, 'actor_agent_a', 'agent_document_a', '{}'::jsonb
			);
		`, s.id); err != nil {
			t.Fatalf("seed %s participant: %v", s.id, err)
		}
	}

	// Add a blocking pending runtime_permission decision on wi_idle_pending_approval,
	// and a non-blocking pending browser_connection card on wi_idle_conn_card.
	if _, err := tx.Exec(ctx, `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments)
		VALUES
			('msg_dec_approval','tenant_document_a','room_task_mig','actor_agent_a','Approve?','[{"type":"text","content":"Approve?"}]'),
			('msg_dec_browser','tenant_document_a','room_task_mig','actor_agent_a','Connect?','[{"type":"text","content":"Connect?"}]');
		INSERT INTO message_cards(message_id,tenant_id,room_id,decision_owner_actor_id,card_type,intent)
		VALUES
			('msg_dec_approval','tenant_document_a','room_task_mig','actor_human_a','personal_notice','decision_requested'),
			('msg_dec_browser','tenant_document_a','room_task_mig','actor_human_a','personal_notice','decision_requested');
		INSERT INTO decisions(id,tenant_id,room_id,message_id,kind,requested_by_actor_id,decider_actor_id,alter_ego_task_id,request,view,expires_at)
		VALUES
			('dec_approval','tenant_document_a','room_task_mig','msg_dec_approval','runtime_permission','actor_agent_a','actor_human_a','wi_idle_pending_approval','{}'::jsonb,'{}'::jsonb,now()+interval '10 minutes'),
			('dec_browser','tenant_document_a','room_task_mig','msg_dec_browser','browser_connection','actor_agent_a','actor_human_a','wi_idle_conn_card','{}'::jsonb,'{}'::jsonb,now()+interval '10 minutes');
	`); err != nil {
		t.Fatal(err)
	}

	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("provider.Up: %v", err)
	}

	want := map[string]struct {
		state      string
		resolution string
		version    int
	}{
		"wi_idle_done":             {state: "resolved", resolution: "completed", version: 2},
		"wi_idle_pending_approval": {state: "in_progress", resolution: "", version: 1},
		"wi_idle_conn_card":        {state: "resolved", resolution: "completed", version: 2},
		"wi_waiting_quota":         {state: "waiting", resolution: "", version: 1},
		"wi_waiting_succeeded":     {state: "waiting", resolution: "", version: 1},
		"wi_running":               {state: "in_progress", resolution: "", version: 1},
		"wi_failed":                {state: "in_progress", resolution: "", version: 1},
		"wi_canceled":              {state: "in_progress", resolution: "", version: 1},
	}

	for id, expected := range want {
		var state, resolution string
		var version int
		if err := pool.QueryRow(ctx, `SELECT state, COALESCE(resolution,''), version FROM work_items WHERE id=$1`, id).Scan(&state, &resolution, &version); err != nil {
			t.Fatalf("query %s: %v", id, err)
		}
		if state != expected.state || resolution != expected.resolution || version != expected.version {
			t.Fatalf("%s: got state=%q resolution=%q version=%d, want %+v", id, state, resolution, version, expected)
		}
	}

	// Verify Down + Up round-trip cleanly and leave the same idempotent result.
	if _, err := provider.Down(ctx); err != nil {
		t.Fatalf("provider.Down: %v", err)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("second provider.Up: %v", err)
	}
	var finalState, finalResolution string
	if err := pool.QueryRow(ctx, `SELECT state, COALESCE(resolution,'') FROM work_items WHERE id='wi_idle_done'`).Scan(&finalState, &finalResolution); err != nil {
		t.Fatal(err)
	}
	if finalState != "resolved" || finalResolution != "completed" {
		t.Fatalf("after Down+Up wi_idle_done got %q/%q want resolved/completed", finalState, finalResolution)
	}
}
