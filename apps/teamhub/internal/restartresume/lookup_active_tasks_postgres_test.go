package restartresume

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

func setupIsolatedLookupPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; run against PostgreSQL to execute lookupActiveTasks integration tests")
	}

	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "restartresume_lookup_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	parsed, err := url.Parse(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	parsed.Path = "/" + dbName
	testDBURL := parsed.String()

	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrations.Up(%s): %v", dbName, err)
	}

	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

type lookupTenantFixture struct {
	tenantID    string
	accountID   string
	humanID     string
	agentID     string
	agentMgmtID string
	computerID  string
	roomID      string
	documentID  string
}

func seedLookupTenant(t *testing.T, pool *pgxpool.Pool, suffix string) lookupTenantFixture {
	t.Helper()
	ctx := t.Context()
	f := lookupTenantFixture{
		tenantID:    "tenant_lat_" + suffix,
		accountID:   "acct_lat_" + suffix,
		humanID:     "actor_human_lat_" + suffix,
		agentID:     "actor_agent_lat_" + suffix,
		agentMgmtID: "mgmt_lat_" + suffix,
		computerID:  "comp_lat_" + suffix,
		roomID:      "room_lat_" + suffix,
		documentID:  "doc_lat_" + suffix,
	}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %s: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'hash')`, f.accountID, f.accountID+"@example.test")
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Owner', $3)`, f.humanID, f.tenantID, f.accountID)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', 'Agent', $3)`, f.agentID, f.tenantID, "agent_lat_"+suffix)
	mustExec(`INSERT INTO local_computers (computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at) VALUES ($1, 'Host', 'online', $2, $3, clock_timestamp())`, f.computerID, f.tenantID, f.humanID)
	mustExec(`INSERT INTO agent_registrations (actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id) VALUES ($1, $2, $3, 'active', 'Help.', 'gpt-5.3-codex', $4, $5, 'codex', 'grant_1')`,
		f.agentID, f.tenantID, f.agentMgmtID, f.humanID, f.computerID)
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Room', $3)`, f.roomID, f.tenantID, f.humanID)
	mustExec(`INSERT INTO documents (id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status) VALUES ($1, $2, 'Doc', 'markdown', $3, 'human', $3, 'human', 'active')`,
		f.documentID, f.tenantID, f.humanID)
	return f
}

func seedWorkItemWithTaskStatus(t *testing.T, pool *pgxpool.Pool, f lookupTenantFixture, id string, number int64, kind, taskStatus string, archived bool) {
	t.Helper()
	ctx := t.Context()
	var archivedAt any
	if archived {
		archivedAt = time.Now().UTC()
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.work_items (id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id, archived_at)
		VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
	`, id, f.tenantID, number, kind, "Item "+id, f.humanID, archivedAt); err != nil {
		t.Fatalf("insert work_item %s: %v", id, err)
	}
	if taskStatus == "" {
		return
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx for task %s: %v", id, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `
		INSERT INTO public.task_execution_generations (task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash)
		VALUES ($1, $2, 1, $3, '{}'::jsonb, sha256('task'::bytea))
	`, id, f.tenantID, f.agentID); err != nil {
		t.Fatalf("insert task_execution_generation %s: %v", id, err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO public.task_execution_participants (task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref)
		VALUES ($1, $2, 1, $3, $4, '{}'::jsonb)
	`, id, f.tenantID, f.agentID, f.agentMgmtID); err != nil {
		t.Fatalf("insert task_execution_participant %s: %v", id, err)
	}
	now := time.Now().UTC()
	if _, err := tx.Exec(ctx, `
		UPDATE public.work_items
		SET state = 'in_progress',
		    task_execution_generation = 1,
		    task_execution_status = $3,
		    task_execution_revision = 1,
		    task_desired_control = 'run',
		    task_control_revision = 0,
		    task_control_settled_revision = 0,
		    task_execution_updated_at = $4,
		    task_next_reconcile_at = $4,
		    task_lease_generation = 0
		WHERE id = $1 AND tenant_id = $2
	`, id, f.tenantID, taskStatus, now); err != nil {
		t.Fatalf("update task work_item %s: %v", id, err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit task %s: %v", id, err)
	}
}

func seedAlterEgoContextAndRun(t *testing.T, pool *pgxpool.Pool, f lookupTenantFixture, contextKey, taskID, runID, runStatus string) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, task_id, target_residency
		)
		VALUES ($1, $2, $3, $4, 'alter_ego', $5, 'active')
	`, contextKey, f.tenantID, f.agentID, f.agentMgmtID, taskID); err != nil {
		t.Fatalf("insert alter_ego context %s: %v", contextKey, err)
	}
	seedLocalRun(t, pool, contextKey, runID, runStatus)
}

func seedLocalRun(t *testing.T, pool *pgxpool.Pool, contextKey, runID, runStatus string) {
	t.Helper()
	ctx := t.Context()
	now := time.Now().UTC()
	var startedAt, finishedAt, terminal any
	switch runStatus {
	case "queued":
	case "running":
		startedAt = now
	default:
		startedAt = now.Add(-time.Minute)
		finishedAt = now
		terminal = `{"type":"succeeded"}`
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at)
		VALUES ($1, $2, $3, $4::jsonb, $5, $5, $6, $7)
	`, runID, contextKey, runStatus, terminal, now, startedAt, finishedAt); err != nil {
		t.Fatalf("insert agent_local_run %s (%s): %v", runID, runStatus, err)
	}
}

func TestLookupActiveTasksMatchesSameTenantAlterEgoRunsAndExcludesNonAlterEgoOrArchived(t *testing.T) {
	t.Parallel()

	pool := setupIsolatedLookupPool(t)
	ctx := t.Context()
	tenantA := seedLookupTenant(t, pool, "a")
	tenantB := seedLookupTenant(t, pool, "b")

	// Tenant A tasks:
	// 1. Idle work_item with a running same-tenant alter_ego run -> active.
	seedWorkItemWithTaskStatus(t, pool, tenantA, "task_a_running_run", 1, "task", "idle", false)
	seedAlterEgoContextAndRun(t, pool, tenantA, "ctx_a_running", "task_a_running_run", "run_a_running", "running")

	// 2. Idle work_item with a queued same-tenant alter_ego run -> active.
	seedWorkItemWithTaskStatus(t, pool, tenantA, "task_a_queued_run", 2, "task", "idle", false)
	seedAlterEgoContextAndRun(t, pool, tenantA, "ctx_a_queued", "task_a_queued_run", "run_a_queued", "queued")

	// 3. Running task_execution_status without any alter_ego runs -> active.
	seedWorkItemWithTaskStatus(t, pool, tenantA, "task_a_status_running", 3, "task", "running", false)

	// 4. Idle work_item whose alter_ego context only has terminal runs -> NOT active,
	// even though the same agent has running non-alter_ego (meta & document) contexts.
	seedWorkItemWithTaskStatus(t, pool, tenantA, "task_a_idle_terminal", 4, "task", "idle", false)
	seedAlterEgoContextAndRun(t, pool, tenantA, "ctx_a_terminal", "task_a_idle_terminal", "run_a_terminal", "succeeded")

	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind
		)
		VALUES ('ctx_a_meta', $1, $2, $3, 'meta', 'active', $4, 'ep_a', 'collaboration')
	`, tenantA.tenantID, tenantA.agentID, tenantA.agentMgmtID, tenantA.roomID); err != nil {
		t.Fatalf("insert meta context: %v", err)
	}
	seedLocalRun(t, pool, "ctx_a_meta", "run_a_meta_running", "running")

	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, document_id
		)
		VALUES ('ctx_a_doc', $1, $2, $3, 'document', 'active', $4)
	`, tenantA.tenantID, tenantA.agentID, tenantA.agentMgmtID, tenantA.documentID); err != nil {
		t.Fatalf("insert document context: %v", err)
	}
	seedLocalRun(t, pool, "ctx_a_doc", "run_a_doc_running", "running")

	// 5. Archived task with a running alter_ego run -> NOT active.
	seedWorkItemWithTaskStatus(t, pool, tenantA, "task_a_archived", 5, "task", "idle", true)
	seedAlterEgoContextAndRun(t, pool, tenantA, "ctx_a_archived", "task_a_archived", "run_a_archived", "running")

	// 6. Non-task issue work_item -> NOT active.
	seedWorkItemWithTaskStatus(t, pool, tenantA, "issue_a_non_task", 6, "issue", "", false)

	// Tenant B task with running alter_ego run -> active only for Tenant B's own task.
	seedWorkItemWithTaskStatus(t, pool, tenantB, "task_b_running_run", 1, "task", "idle", false)
	seedAlterEgoContextAndRun(t, pool, tenantB, "ctx_b_running", "task_b_running_run", "run_b_running", "running")

	svc := New(pool, Options{SettleWindow: -1, StaggerMin: -1, StaggerMax: -1})
	defer svc.Close()

	allCandidateIDs := []string{
		"task_a_running_run",
		"task_a_queued_run",
		"task_a_status_running",
		"task_a_idle_terminal",
		"task_a_archived",
		"issue_a_non_task",
		"task_b_running_run",
	}

	active, ok := svc.lookupActiveTasks(ctx, allCandidateIDs)
	if !ok {
		t.Fatal("lookupActiveTasks returned ok=false")
	}

	wantActive := map[string]bool{
		"task_a_running_run":    true,
		"task_a_queued_run":     true,
		"task_a_status_running": true,
		"task_b_running_run":    true,
	}
	for _, id := range allCandidateIDs {
		if got, want := active[id], wantActive[id]; got != want {
			t.Errorf("lookupActiveTasks[%q] = %v, want %v (full result: %v)", id, got, want, active)
		}
	}

	// Verify reconcileTrackedTaskDispatches retains active leases and releases inactive ones.
	now := time.Now().UTC()
	for _, id := range allCandidateIDs {
		tenantID := tenantA.tenantID
		compID := tenantA.computerID
		agentID := tenantA.agentID
		if strings.HasPrefix(id, "task_b_") {
			tenantID = tenantB.tenantID
			compID = tenantB.computerID
			agentID = tenantB.agentID
		}
		svc.NoteTaskDispatched(taskexecution.InterruptTaskDispatchRecord{
			TaskID:       id,
			TenantID:     tenantID,
			ComputerID:   compID,
			AgentActorID: agentID,
			DispatchedAt: now,
		})
	}
	svc.reconcileTrackedTaskDispatches(ctx, now.Add(time.Minute), nil)

	svc.mu.Lock()
	defer svc.mu.Unlock()
	for _, id := range allCandidateIDs {
		_, stillTracked := svc.activeTaskDispatches[id]
		if want := wantActive[id]; stillTracked != want {
			t.Errorf("activeTaskDispatches[%q] present=%v, want %v", id, stillTracked, want)
		}
	}
}

type explainPlanNode struct {
	NodeType     string            `json:"Node Type"`
	RelationName string            `json:"Relation Name"`
	IndexName    string            `json:"Index Name"`
	Plans        []explainPlanNode `json:"Plans"`
}

func walkExplainNodes(node explainPlanNode, visit func(explainPlanNode)) {
	visit(node)
	for _, child := range node.Plans {
		walkExplainNodes(child, visit)
	}
}

func TestLookupActiveTasksUsesAlterEgoCompositeIndexOnPG17(t *testing.T) {
	t.Parallel()

	pool := setupIsolatedLookupPool(t)
	ctx := t.Context()
	tenantA := seedLookupTenant(t, pool, "plan_a")
	tenantB := seedLookupTenant(t, pool, "plan_b")

	// Seed enough work_items and agent_execution_contexts across both tenants
	// (including non-alter_ego meta contexts) so PostgreSQL 17's cost model
	// strongly distinguishes a Seq Scan from the composite partial index
	// agent_execution_contexts_budget_task(tenant_id, task_id) WHERE context_kind = 'alter_ego'.
	const perTenantContexts = 800
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
		SELECT 'room_bulk_a_' || g, $1, 'Bulk Room ' || g, $2
		FROM generate_series(1, $3) g
	`, tenantA.tenantID, tenantA.humanID, perTenantContexts); err != nil {
		t.Fatalf("bulk seed rooms: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind
		)
		SELECT 'ctx_bulk_meta_a_' || g, $1, $2, $3, 'meta', 'active', 'room_bulk_a_' || g, 'ep_' || g, 'collaboration'
		FROM generate_series(1, $4) g
	`, tenantA.tenantID, tenantA.agentID, tenantA.agentMgmtID, perTenantContexts); err != nil {
		t.Fatalf("bulk seed meta contexts: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.work_items (id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id)
		SELECT 'task_bulk_a_' || g, $1, g, 'task', 'Task A ' || g, $2, $2
		FROM generate_series(1, $3) g
	`, tenantA.tenantID, tenantA.humanID, perTenantContexts); err != nil {
		t.Fatalf("bulk seed tenant A tasks: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, task_id, target_residency
		)
		SELECT 'ctx_bulk_ae_a_' || g, $1, $2, $3, 'alter_ego', 'task_bulk_a_' || g, 'active'
		FROM generate_series(1, $4) g
	`, tenantA.tenantID, tenantA.agentID, tenantA.agentMgmtID, perTenantContexts); err != nil {
		t.Fatalf("bulk seed tenant A alter_ego contexts: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.work_items (id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id)
		SELECT 'task_bulk_b_' || g, $1, g, 'task', 'Task B ' || g, $2, $2
		FROM generate_series(1, $3) g
	`, tenantB.tenantID, tenantB.humanID, perTenantContexts); err != nil {
		t.Fatalf("bulk seed tenant B tasks: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, task_id, target_residency
		)
		SELECT 'ctx_bulk_ae_b_' || g, $1, $2, $3, 'alter_ego', 'task_bulk_b_' || g, 'active'
		FROM generate_series(1, $4) g
	`, tenantB.tenantID, tenantB.agentID, tenantB.agentMgmtID, perTenantContexts); err != nil {
		t.Fatalf("bulk seed tenant B alter_ego contexts: %v", err)
	}

	// Seed realistic historical runs across contexts plus active runs on
	// unrelated meta/alter_ego contexts so PG17 probes agent_execution_contexts
	// from work_items via agent_execution_contexts_budget_task rather than
	// scanning a tiny agent_local_runs table.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at)
		SELECT 'run_hist_meta_' || g || '_' || n, 'ctx_bulk_meta_a_' || g, 'succeeded', '{"type":"succeeded"}'::jsonb,
		       clock_timestamp() - interval '1 hour', clock_timestamp() - interval '30 minutes',
		       clock_timestamp() - interval '1 hour', clock_timestamp() - interval '30 minutes'
		FROM generate_series(1, $1) g, generate_series(1, 2) n
	`, perTenantContexts); err != nil {
		t.Fatalf("bulk seed historical meta runs: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at)
		SELECT 'run_hist_ae_a_' || g, 'ctx_bulk_ae_a_' || g, 'succeeded', '{"type":"succeeded"}'::jsonb,
		       clock_timestamp() - interval '1 hour', clock_timestamp() - interval '30 minutes',
		       clock_timestamp() - interval '1 hour', clock_timestamp() - interval '30 minutes'
		FROM generate_series(1, $1) g
	`, perTenantContexts); err != nil {
		t.Fatalf("bulk seed historical alter_ego runs: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_local_runs (run_id, context_key, status, created_at, updated_at, started_at)
		SELECT 'run_live_meta_' || g, 'ctx_bulk_meta_a_' || g, 'running',
		       clock_timestamp() - interval '1 minute', clock_timestamp(), clock_timestamp() - interval '1 minute'
		FROM generate_series(1, 250) g
	`); err != nil {
		t.Fatalf("bulk seed active meta runs: %v", err)
	}

	// Mark two queried tasks active via queued/running runs so the EXISTS join
	// exercises both matching and non-matching probe rows.
	seedLocalRun(t, pool, "ctx_bulk_ae_a_10", "run_bulk_a_10", "running")
	seedLocalRun(t, pool, "ctx_bulk_ae_b_20", "run_bulk_b_20", "queued")
	seedLocalRun(t, pool, "ctx_bulk_ae_a_30", "run_bulk_a_30", "succeeded")

	if _, err := pool.Exec(ctx, `ANALYZE public.work_items, public.agent_execution_contexts, public.agent_local_runs`); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}

	probeIDs := []string{
		"task_bulk_a_10",
		"task_bulk_b_20",
		"task_bulk_a_30",
		"task_bulk_a_40",
		"task_bulk_b_50",
	}

	svc := New(pool, Options{SettleWindow: -1, StaggerMin: -1, StaggerMax: -1})
	defer svc.Close()

	active, ok := svc.lookupActiveTasks(ctx, probeIDs)
	if !ok {
		t.Fatal("lookupActiveTasks returned ok=false")
	}
	if len(active) != 2 || !active["task_bulk_a_10"] || !active["task_bulk_b_20"] {
		t.Fatalf("lookupActiveTasks(%v) = %v, want task_bulk_a_10 and task_bulk_b_20 only", probeIDs, active)
	}

	var planJSON []byte
	if err := pool.QueryRow(ctx, "EXPLAIN (ANALYZE, FORMAT JSON) "+lookupActiveTasksSQL, probeIDs).Scan(&planJSON); err != nil {
		t.Fatalf("EXPLAIN lookupActiveTasksSQL: %v", err)
	}

	var envelope []struct {
		Plan explainPlanNode `json:"Plan"`
	}
	if err := json.Unmarshal(planJSON, &envelope); err != nil || len(envelope) != 1 {
		t.Fatalf("unmarshal EXPLAIN JSON: err=%v raw=%s", err, string(planJSON))
	}

	var sawContextSeqScan bool
	var sawBudgetTaskIndex bool
	var contextNodes []string
	walkExplainNodes(envelope[0].Plan, func(n explainPlanNode) {
		if n.RelationName != "agent_execution_contexts" {
			return
		}
		contextNodes = append(contextNodes, fmt.Sprintf("%s(index=%s)", n.NodeType, n.IndexName))
		if n.NodeType == "Seq Scan" {
			sawContextSeqScan = true
		}
		if n.IndexName == "agent_execution_contexts_budget_task" {
			sawBudgetTaskIndex = true
		}
	})

	if sawContextSeqScan {
		t.Fatalf("lookupActiveTasksSQL still performed Seq Scan on agent_execution_contexts: nodes=%v plan=%s", contextNodes, string(planJSON))
	}
	if !sawBudgetTaskIndex {
		t.Fatalf("lookupActiveTasksSQL did not use agent_execution_contexts_budget_task: nodes=%v plan=%s", contextNodes, string(planJSON))
	}
	t.Logf("PG17 agent_execution_contexts scan nodes: %v", contextNodes)
}
