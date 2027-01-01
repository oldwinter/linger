package store_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type explain3300Node struct {
	NodeType          string            `json:"Node Type"`
	RelationName      string            `json:"Relation Name"`
	Alias             string            `json:"Alias"`
	CTEName           string            `json:"CTE Name"`
	SubplanName       string            `json:"Subplan Name"`
	ActualLoops       float64           `json:"Actual Loops"`
	ActualRows        float64           `json:"Actual Rows"`
	SharedHitBlocks   int64             `json:"Shared Hit Blocks"`
	SharedReadBlocks  int64             `json:"Shared Read Blocks"`
	TempReadBlocks    int64             `json:"Temp Read Blocks"`
	TempWrittenBlocks int64             `json:"Temp Written Blocks"`
	Plans             []explain3300Node `json:"Plans"`
}

type explain3300Envelope struct {
	Plan          explain3300Node `json:"Plan"`
	ExecutionTime float64         `json:"Execution Time"`
}

func walkExplain3300(node explain3300Node, fn func(explain3300Node)) {
	fn(node)
	for _, child := range node.Plans {
		walkExplain3300(child, fn)
	}
}

func TestWorkItemInbox3300SQLInvariants(t *testing.T) {
	t.Parallel()

	readSQL := func(name string) string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join("queries", name))
		if err != nil {
			t.Fatalf("read queries/%s: %v", name, err)
		}
		return string(raw)
	}

	inboxSQL := readSQL("needs_you_inbox.sql")
	for _, want := range []string{
		"owned_agents AS MATERIALIZED",
		"origin_room.deleted_at IS NULL",
		"origin_room.deletion_started_at IS NULL",
		"access_room.parent_room_id IS NULL",
		"room_actor_participating(access_room.id, caller.id)",
		"em.status IN ('suspended', 'offboarded')",
	} {
		if !strings.Contains(inboxSQL, want) {
			t.Fatalf("needs_you_inbox.sql missing %q", want)
		}
	}
	if strings.Count(inboxSQL, "owned_agents AS MATERIALIZED") < 3 {
		t.Fatalf("expected owned_agents AS MATERIALIZED in ListWaiting, CountNeedsYou, and CheckInboxWorkItemAccess, got %d",
			strings.Count(inboxSQL, "owned_agents AS MATERIALIZED"))
	}

	roomSQL := readSQL("work_item_room.sql")
	if !strings.Contains(roomSQL, "-- name: GetParticipatingRoomForWorkItems :one") ||
		!strings.Contains(roomSQL, "room_actor_participating(access_room.id, caller.id)") {
		t.Fatalf("work_item_room.sql missing GetParticipatingRoomForWorkItems guard")
	}

	commentSQL := readSQL("work_item_comment.sql")
	if !strings.Contains(commentSQL, "FROM work_items parent_wi") {
		t.Fatalf("work_item_comment.sql missing parent_wi visibility guard")
	}

	proactiveSQL := readSQL("proactive.sql")
	for _, want := range []string{
		"wi.kind <> 'task'",
		"room_actor_participating(task_access_room.id, caller.id)",
		"COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = caller.id",
	} {
		if !strings.Contains(proactiveSQL, want) {
			t.Fatalf("proactive.sql missing %q", want)
		}
	}
}

func TestNeedsYouInbox3300PG17ExplainPlan(t *testing.T) {
	pool := zm6SetupIsolatedPool(t, "inbox_3300_explain")
	ctx := t.Context()

	// Seed 200 agents, 1,500 work items, 500 assignments, and rooms to match the
	// Chaos QA #3300 PG17 planner scale workload.
	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash)
SELECT 'acct_' || g, 'u' || g || '@3300.invalid', 'h' FROM generate_series(1, 30) g;
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'h_' || g, 't_1', 'human', 'Human ' || g, 'acct_' || g, NULL FROM generate_series(1, 30) g
UNION ALL
SELECT 'ag_' || g, 't_1', 'agent', 'Agent ' || g, NULL, 'ag_' || g FROM generate_series(1, 200) g;
INSERT INTO local_computers(computer_id, owner_tenant_id, owner_actor_id, display_name, status)
SELECT 'comp_' || g, 't_1', 'h_' || ((g - 1) % 30 + 1), 'Comp ' || g, 'online' FROM generate_series(1, 30) g;
INSERT INTO agent_registrations(
    actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
    agent_type, created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id,
    computer_id, local_runtime_type, workspace_grant_id
)
SELECT 'ag_' || g, 't_1', 'mgmt_' || g, 'active', 'inst', 'm1',
       CASE WHEN g <= 30 THEN 'anotherme' ELSE 'general' END,
       'h_1',
       CASE WHEN g <= 30 THEN 'h_' || g ELSE NULL END,
       CASE WHEN g <= 30 THEN 'h_' || g ELSE 'h_' || ((g - 1) % 30 + 1) END,
       'comp_' || ((g - 1) % 30 + 1), 'pi', 'wg_1'
FROM generate_series(1, 200) g;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'r_' || g, 't_1', 'Room ' || g, 'h_' || ((g - 1) % 30 + 1) FROM generate_series(1, 40) g;
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'r_' || g, 't_1', 'h_2', 'member', 'h_1', 'ep_h2_' || g FROM generate_series(1, 10) g
UNION ALL
SELECT 'r_' || g, 't_1', 'h_1', 'owner', 'h_1', 'ep_h1_' || g FROM generate_series(1, 40) g;
INSERT INTO work_items(
    id, tenant_id, number, kind, title, description, priority, state,
    created_by_actor_id, updated_by_actor_id, created_at, updated_at,
    task_execution_generation, task_execution_status, task_execution_revision,
    task_desired_control, task_control_revision, task_control_settled_revision,
    task_execution_updated_at, task_next_reconcile_at, task_lease_generation
)
SELECT 'wi_' || g, 't_1', g,
       CASE WHEN g % 2 = 0 THEN 'task' ELSE 'issue' END,
       'Work Item ' || g, 'desc', 'medium',
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 'in_progress'
            WHEN g % 3 = 0 THEN 'waiting'
            WHEN g % 3 = 1 THEN 'in_progress'
            ELSE 'open' END,
       'ag_' || ((g - 1) % 200 + 1),
       'ag_' || ((g - 1) % 200 + 1),
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds'),
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds'),
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 1 ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 'waiting_for_approval' ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 1 ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 'run' ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 0 ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 0 ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds') ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds') ELSE NULL END,
       CASE WHEN g % 2 = 0 AND g % 5 = 0 THEN 0 ELSE NULL END
FROM generate_series(1, 1500) g;
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
SELECT 'wi_' || g, 't_1', 'origin', 'r_' || ((g - 1) % 40 + 1), 'h_1'
FROM generate_series(1, 1200) g;
INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id)
SELECT 'wi_' || (g * 3), 't_1', 'ag_' || ((g - 1) % 200 + 1), 'h_1'
FROM generate_series(1, 500) g;
COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed 3300 scale db: %v", err)
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	now := pgtype.Timestamptz{Time: time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC), Valid: true}
	dueBefore := pgtype.Timestamptz{Time: now.Time.Add(24 * time.Hour), Valid: true}

	listSQL, listArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.ListWaitingWorkItemsForHuman(ctx, store.ListWaitingWorkItemsForHumanParams{
			CallerActorID:  "h_2",
			TenantID:       "t_1",
			IncludeSnoozed: false,
			Now:            now,
			PageLimit:      100,
		})
	})
	countSQL, countArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.CountNeedsYouInboxForHuman(ctx, store.CountNeedsYouInboxForHumanParams{
			CallerActorID: "h_2",
			TenantID:      "t_1",
			Now:           now,
			DueBefore:     dueBefore,
		})
	})
	accessSQL, accessArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.CheckInboxWorkItemAccess(ctx, store.CheckInboxWorkItemAccessParams{
			WorkItemID:    "wi_1",
			CallerActorID: "h_2",
			TenantID:      "t_1",
		})
	})

	type explainTarget struct {
		name        string
		stmtPrefix  string
		paramTypes  []string
		sqlText     string
		args        []any
		callerParam string
	}
	targets := []explainTarget{
		{
			name:        "ListWaitingWorkItemsForHuman",
			stmtPrefix:  "inbox3300_list",
			paramTypes:  []string{"boolean", "timestamptz", "int", "text", "text"},
			sqlText:     listSQL,
			args:        listArgs,
			callerParam: "$4",
		},
		{
			name:        "CountNeedsYouInboxForHuman",
			stmtPrefix:  "inbox3300_count",
			paramTypes:  []string{"text", "text", "timestamptz", "timestamptz"},
			sqlText:     countSQL,
			args:        countArgs,
			callerParam: "$1",
		},
		{
			name:        "CheckInboxWorkItemAccess",
			stmtPrefix:  "inbox3300_access",
			paramTypes:  []string{"text", "text", "text"},
			sqlText:     accessSQL,
			args:        accessArgs,
			callerParam: "$2",
		},
	}

	type planModeCase struct {
		mode   string
		warmup int
	}
	modes := []planModeCase{
		{mode: "force_custom_plan", warmup: 0},
		{mode: "force_generic_plan", warmup: 0},
		{mode: "auto", warmup: 6},
	}

	runPreparedExplain := func(tc explainTarget, pm planModeCase) {
		t.Helper()
		stmtName := fmt.Sprintf("%s_%s", tc.stmtPrefix, pm.mode)
		var raw []byte
		genPlans, custPlans, err := zm6WithPrepared(
			ctx, conn, pm.mode, stmtName, tc.paramTypes, tc.sqlText, tc.args, pm.warmup,
			func(execSQL string) error {
				return conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw)
			},
		)
		if err != nil {
			t.Fatalf("%s(%s) prepared EXPLAIN: %v", tc.name, pm.mode, err)
		}
		var env []explain3300Envelope
		if err := json.Unmarshal(raw, &env); err != nil || len(env) != 1 {
			t.Fatalf("%s(%s) decode explain: err=%v raw=%s", tc.name, pm.mode, err, string(raw))
		}
		planJSON := string(raw)
		switch pm.mode {
		case "force_custom_plan":
			if custPlans < 1 || genPlans != 0 {
				t.Fatalf("%s(%s): expected custom plan counts (cust>=1, gen==0), got gen=%d cust=%d",
					tc.name, pm.mode, genPlans, custPlans)
			}
			if !strings.Contains(planJSON, "'h_2'") {
				t.Fatalf("%s(%s): expected custom plan to bind literal 'h_2':\n%s",
					tc.name, pm.mode, planJSON)
			}
		case "force_generic_plan":
			if genPlans < 1 || custPlans != 0 {
				t.Fatalf("%s(%s): expected generic plan counts (gen>=1, cust==0), got gen=%d cust=%d",
					tc.name, pm.mode, genPlans, custPlans)
			}
			if !strings.Contains(planJSON, "$1") || !strings.Contains(planJSON, tc.callerParam) {
				t.Fatalf("%s(%s): generic plan missing parameterized placeholders ($1 / %s):\n%s",
					tc.name, pm.mode, tc.callerParam, planJSON)
			}
			if strings.Contains(planJSON, "'h_2'") {
				t.Fatalf("%s(%s): generic plan unexpectedly inlined literal 'h_2':\n%s",
					tc.name, pm.mode, planJSON)
			}
		case "auto":
			if custPlans+genPlans < int64(pm.warmup+1) || genPlans < 1 {
				t.Fatalf("%s(%s): expected warmed auto to evaluate generic plan (total>=%d, gen>=1), got gen=%d cust=%d",
					tc.name, pm.mode, pm.warmup+1, genPlans, custPlans)
			}
			if !strings.Contains(planJSON, "$1") || !strings.Contains(planJSON, tc.callerParam) || strings.Contains(planJSON, "'h_2'") {
				t.Fatalf("%s(%s): warmed auto generic plan mismatch (gen=%d cust=%d):\n%s",
					tc.name, pm.mode, genPlans, custPlans, planJSON)
			}
		}
		root := env[0].Plan
		var agentRegNodes int
		var maxAgentRegLoops float64
		var totalTempRead, totalTempWritten int64
		walkExplain3300(root, func(n explain3300Node) {
			totalTempRead += n.TempReadBlocks
			totalTempWritten += n.TempWrittenBlocks
			if n.RelationName == "agent_registrations" && n.ActualLoops > 0 {
				agentRegNodes++
				if n.ActualLoops > maxAgentRegLoops {
					maxAgentRegLoops = n.ActualLoops
				}
			}
		})
		if totalTempRead != 0 || totalTempWritten != 0 {
			t.Fatalf("%s(%s) temp spill detected: read=%d written=%d\n%s",
				tc.name, pm.mode, totalTempRead, totalTempWritten, planJSON)
		}
		if agentRegNodes == 0 || maxAgentRegLoops != 1 {
			t.Fatalf("%s(%s) agent_registrations regression: nodes=%d maxLoops=%.0f (want nodes>=1, maxLoops==1)\n%s",
				tc.name, pm.mode, agentRegNodes, maxAgentRegLoops, planJSON)
		}
		t.Logf("PG17 EXPLAIN %s [%s]: exec=%.3fms shared_hit=%d shared_read=%d gen_plans=%d cust_plans=%d has_dollar1=%v has_caller_param=%v has_literal_h2=%v agent_registrations_loops=%.0f temp_spills=0",
			tc.name, pm.mode, env[0].ExecutionTime, root.SharedHitBlocks, root.SharedReadBlocks,
			genPlans, custPlans, strings.Contains(planJSON, "$1"), strings.Contains(planJSON, tc.callerParam),
			strings.Contains(planJSON, "'h_2'"), maxAgentRegLoops)
	}

	for _, pm := range modes {
		for _, tc := range targets {
			runPreparedExplain(tc, pm)
		}
	}

	// Verify actual sqlc execution returns consistent waiting rows, counts, and access.
	q := store.New(pool)
	rows, err := q.ListWaitingWorkItemsForHuman(ctx, store.ListWaitingWorkItemsForHumanParams{
		CallerActorID:  "h_2",
		TenantID:       "t_1",
		IncludeSnoozed: false,
		Now:            now,
		PageLimit:      100,
	})
	if err != nil {
		t.Fatalf("ListWaitingWorkItemsForHuman: %v", err)
	}
	counts, err := q.CountNeedsYouInboxForHuman(ctx, store.CountNeedsYouInboxForHumanParams{
		CallerActorID: "h_2",
		TenantID:      "t_1",
		Now:           now,
		DueBefore:     dueBefore,
	})
	if err != nil {
		t.Fatalf("CountNeedsYouInboxForHuman: %v", err)
	}
	gotID, err := q.CheckInboxWorkItemAccess(ctx, store.CheckInboxWorkItemAccessParams{
		WorkItemID:    "wi_1",
		CallerActorID: "h_2",
		TenantID:      "t_1",
	})
	if err != nil || gotID != "wi_1" {
		t.Fatalf("CheckInboxWorkItemAccess(wi_1) = %q err=%v, want wi_1", gotID, err)
	}
	if len(rows) == 0 || counts.ActiveWorkItems == 0 {
		t.Fatalf("expected non-empty waiting items for h_2, got rows=%d active=%d", len(rows), counts.ActiveWorkItems)
	}
}

func TestNeedsYouInboxAndRoomQueries3300PG17Isolation(t *testing.T) {
	pool := zm6SetupIsolatedPool(t, "inbox_3300_iso")
	ctx := t.Context()

	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash) VALUES
  ('acct_alice', 'alice@3300.invalid', 'h'),
  ('acct_bob', 'bob@3300.invalid', 'h'),
  ('acct_susp', 'susp@3300.invalid', 'h');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_alice', 't_1', 'human', 'Alice', 'acct_alice', NULL),
  ('actor_bob', 't_1', 'human', 'Bob', 'acct_bob', NULL),
  ('actor_susp', 't_1', 'human', 'Suspended', 'acct_susp', NULL),
  ('actor_bob_am', 't_1', 'agent', 'Bob AnotherMe', NULL, 'bob_am'),
  ('actor_agent', 't_1', 'agent', 'Worker Agent', NULL, 'worker');
INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name) VALUES
  ('org_1', 't_1', 'org-1', 'Org 1');
INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES
  ('em_alice', 'org_1', 't_1', 'acct_alice', 'actor_alice', 'owner', 'active', true),
  ('em_bob', 'org_1', 't_1', 'acct_bob', 'actor_bob', 'member', 'active', true),
  ('em_susp', 'org_1', 't_1', 'acct_susp', NULL, 'member', 'suspended', false);
INSERT INTO agent_registrations(
    actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
    agent_type, created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id,
    computer_id, local_runtime_type, workspace_grant_id
) VALUES
  ('actor_bob_am', 't_1', 'mgmt_bob_am', 'active', 'inst', 'm1', 'anotherme', 'actor_alice', 'actor_bob', 'actor_bob', 'comp_1', 'pi', 'wg_1'),
  ('actor_agent', 't_1', 'mgmt_worker', 'active', 'inst', 'm1', 'general', 'actor_alice', NULL, 'actor_alice', 'comp_1', 'pi', 'wg_1');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, deleted_at, deletion_started_at, deleted_by_actor_id, deletion_started_by_actor_id) VALUES
  ('r_active', 't_1', 'Active Shared Room', 'actor_alice', NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_departed', 't_1', 'Departed Room', 'actor_alice', NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_deleting', 't_1', 'Deleting Room', 'actor_alice', NULL, NULL, NULL, timestamptz '2026-12-29T00:00:00Z', NULL, 'actor_alice'),
  ('r_del_parent', 't_1', 'Deleted Parent', 'actor_alice', NULL, NULL, timestamptz '2026-12-29T00:00:00Z', timestamptz '2026-12-29T00:00:00Z', 'actor_alice', 'actor_alice'),
  ('r_orphan_thread', 't_1', 'Orphan Thread', 'actor_alice', 'r_del_parent', 'msg_root_1', NULL, NULL, NULL, NULL),
  ('r_alice_priv', 't_1', 'ALICE_PRIVATE_WAR_ROOM_3300', 'actor_alice', NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('r_active', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_a_act'),
  ('r_active', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_b_act'),
  ('r_active', 't_1', 'actor_susp', 'member', 'actor_alice', 'ep_s_act'),
  ('r_departed', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_a_dep'),
  ('r_departed', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_b_dep'),
  ('r_deleting', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_a_del'),
  ('r_deleting', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_b_del'),
  ('r_del_parent', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_a_dp'),
  ('r_del_parent', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_b_dp'),
  -- Deliberately place a stale direct membership on the thread row to prove
  -- queries NEVER fall back to origin_room.id when parent_room is deleted!
  ('r_orphan_thread', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_b_th'),
  ('r_alice_priv', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_a_priv');
INSERT INTO room_member_states(room_id, actor_id, left_at, left_room_seq, participation_epoch_id) VALUES
  ('r_departed', 'actor_bob', timestamptz '2026-12-28T00:00:00Z', 1, 'ep_b_dep');
INSERT INTO work_items(id, tenant_id, number, kind, title, description, priority, state, created_by_actor_id, updated_by_actor_id, parent_work_item_id) VALUES
  ('wi_active', 't_1', 1, 'task', 'Active Task', 'ok', 'medium', 'waiting', 'actor_alice', 'actor_alice', NULL),
  ('wi_departed', 't_1', 2, 'task', 'Departed Secret', 'secret', 'high', 'waiting', 'actor_alice', 'actor_alice', NULL),
  ('wi_deleting', 't_1', 3, 'task', 'Deleting Secret', 'secret', 'high', 'waiting', 'actor_alice', 'actor_alice', NULL),
  ('wi_orphan_thread', 't_1', 4, 'task', 'Orphan Thread Secret', 'secret', 'high', 'waiting', 'actor_alice', 'actor_alice', NULL),
  ('wi_priv_assigned', 't_1', 5, 'issue', 'Assigned From Private Room', 'body', 'medium', 'waiting', 'actor_alice', 'actor_alice', NULL),
  ('wi_bob_am', 't_1', 6, 'task', 'Bob AnotherMe Task', 'private', 'high', 'waiting', 'actor_bob_am', 'actor_bob_am', NULL),
  ('wi_priv_parent', 't_1', 7, 'task', 'Agent Hidden Parent', 'secret', 'high', 'open', 'actor_alice', 'actor_alice', NULL),
  ('wi_auth_parent', 't_1', 8, 'task', 'Agent Visible Parent', 'ok', 'medium', 'open', 'actor_alice', 'actor_alice', NULL),
  ('wi_child_of_priv', 't_1', 9, 'issue', 'Child Under Hidden Parent', 'ok', 'medium', 'open', 'actor_alice', 'actor_alice', 'wi_priv_parent'),
  ('wi_child_of_auth', 't_1', 10, 'issue', 'Child Under Visible Parent', 'ok', 'medium', 'open', 'actor_alice', 'actor_alice', 'wi_auth_parent');
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id) VALUES
  ('wi_active', 't_1', 'origin', 'r_active', 'actor_alice'),
  ('wi_departed', 't_1', 'origin', 'r_departed', 'actor_alice'),
  ('wi_deleting', 't_1', 'origin', 'r_deleting', 'actor_alice'),
  ('wi_orphan_thread', 't_1', 'origin', 'r_orphan_thread', 'actor_alice'),
  ('wi_priv_assigned', 't_1', 'origin', 'r_alice_priv', 'actor_alice');
INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id) VALUES
  ('wi_priv_assigned', 't_1', 'actor_bob', 'actor_alice'),
  ('wi_auth_parent', 't_1', 'actor_agent', 'actor_alice'),
  ('wi_child_of_priv', 't_1', 'actor_agent', 'actor_alice'),
  ('wi_child_of_auth', 't_1', 'actor_agent', 'actor_alice');
COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed 3300 isolation db: %v", err)
	}

	q := store.New(pool)
	now := pgtype.Timestamptz{Time: time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC), Valid: true}
	dueBefore := pgtype.Timestamptz{Time: now.Time.Add(24 * time.Hour), Valid: true}

	// Finding 1: Bob inbox excludes departed/deleting/orphan-thread tasks, includes active + assigned + own AnotherMe.
	bobWaiting, err := q.ListWaitingWorkItemsForHuman(ctx, store.ListWaitingWorkItemsForHumanParams{
		CallerActorID: "actor_bob", TenantID: "t_1", IncludeSnoozed: true, Now: now, PageLimit: 50,
	})
	if err != nil {
		t.Fatalf("ListWaitingWorkItemsForHuman(bob): %v", err)
	}
	bobIDs := map[string]bool{}
	for _, w := range bobWaiting {
		bobIDs[w.ID] = true
	}
	for _, forbidden := range []string{"wi_departed", "wi_deleting", "wi_orphan_thread"} {
		if bobIDs[forbidden] {
			t.Fatalf("Bob ListWaitingWorkItemsForHuman leaked %s", forbidden)
		}
		if _, err := q.CheckInboxWorkItemAccess(ctx, store.CheckInboxWorkItemAccessParams{
			CallerActorID: "actor_bob", TenantID: "t_1", WorkItemID: forbidden,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob CheckInboxWorkItemAccess(%s) err=%v, want ErrNoRows", forbidden, err)
		}
	}
	for _, want := range []string{"wi_active", "wi_priv_assigned", "wi_bob_am"} {
		if !bobIDs[want] {
			t.Fatalf("Bob ListWaitingWorkItemsForHuman missing %s (got %v)", want, bobIDs)
		}
	}
	bobCounts, err := q.CountNeedsYouInboxForHuman(ctx, store.CountNeedsYouInboxForHumanParams{
		CallerActorID: "actor_bob", TenantID: "t_1", Now: now, DueBefore: dueBefore,
	})
	if err != nil || bobCounts.ActiveWorkItems != 3 {
		t.Fatalf("Bob CountNeedsYouInboxForHuman active=%d err=%v, want 3", bobCounts.ActiveWorkItems, err)
	}

	// Suspended enterprise member (with actor_id=NULL in enterprise_memberships) gets 0 items and ErrNoRows.
	suspWaiting, err := q.ListWaitingWorkItemsForHuman(ctx, store.ListWaitingWorkItemsForHumanParams{
		CallerActorID: "actor_susp", TenantID: "t_1", IncludeSnoozed: true, Now: now, PageLimit: 50,
	})
	if err != nil || len(suspWaiting) != 0 {
		t.Fatalf("suspended member ListWaitingWorkItemsForHuman len=%d err=%v, want 0", len(suspWaiting), err)
	}
	if _, err := q.GetParticipatingRoomForWorkItems(ctx, store.GetParticipatingRoomForWorkItemsParams{
		AccountID: "acct_susp", RoomID: "r_active",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("suspended member GetParticipatingRoomForWorkItems err=%v, want ErrNoRows", err)
	}

	// Finding 2: Departed, deleting, orphan-thread rooms fail closed in BOTH GetParticipatingRoomForWorkItems and ListWorkItemsForRoom.
	for _, deniedRoom := range []string{"r_departed", "r_deleting", "r_orphan_thread", "r_alice_priv"} {
		if _, err := q.GetParticipatingRoomForWorkItems(ctx, store.GetParticipatingRoomForWorkItemsParams{
			AccountID: "acct_bob", RoomID: deniedRoom,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob GetParticipatingRoomForWorkItems(%s) err=%v, want ErrNoRows", deniedRoom, err)
		}
		items, err := q.ListWorkItemsForRoom(ctx, store.ListWorkItemsForRoomParams{
			TenantID: "t_1", AccountID: "acct_bob", RoomID: deniedRoom, PageLimit: 25,
		})
		if err != nil || len(items) != 0 {
			t.Fatalf("Bob ListWorkItemsForRoom(%s) len=%d err=%v, want 0", deniedRoom, len(items), err)
		}
	}
	if activeItems, err := q.ListWorkItemsForRoom(ctx, store.ListWorkItemsForRoomParams{
		TenantID: "t_1", AccountID: "acct_bob", RoomID: "r_active", PageLimit: 25,
	}); err != nil || len(activeItems) != 1 || activeItems[0].ID != "wi_active" {
		t.Fatalf("Bob ListWorkItemsForRoom(r_active) = %+v err=%v", activeItems, err)
	}

	// Finding 4: Agent parent_work_item_id filter side-channel closed.
	hiddenChildren, err := q.ListWorkItemsForAgent(ctx, store.ListWorkItemsForAgentParams{
		TenantID: "t_1", AgentActorID: "actor_agent", ParentWorkItemIDFilter: "wi_priv_parent", PageLimit: 25,
	})
	if err != nil || len(hiddenChildren) != 0 {
		t.Fatalf("Agent ListWorkItemsForAgent(wi_priv_parent) len=%d err=%v, want 0", len(hiddenChildren), err)
	}
	visibleChildren, err := q.ListWorkItemsForAgent(ctx, store.ListWorkItemsForAgentParams{
		TenantID: "t_1", AgentActorID: "actor_agent", ParentWorkItemIDFilter: "wi_auth_parent", PageLimit: 25,
	})
	if err != nil || len(visibleChildren) != 1 || visibleChildren[0].ID != "wi_child_of_auth" {
		t.Fatalf("Agent ListWorkItemsForAgent(wi_auth_parent) = %+v err=%v", visibleChildren, err)
	}

	// Finding 5: ListInboxRoomDisplayNames and ListVisibleRoomDisplayNamesForHuman omit private/departed/deleting/orphan rooms.
	allRooms := []string{"r_active", "r_departed", "r_deleting", "r_orphan_thread", "r_alice_priv"}
	inboxNames, err := q.ListInboxRoomDisplayNames(ctx, store.ListInboxRoomDisplayNamesParams{
		CallerActorID: "actor_bob", TenantID: "t_1", RoomIds: allRooms,
	})
	if err != nil || len(inboxNames) != 1 || inboxNames[0].ID != "r_active" {
		t.Fatalf("Bob ListInboxRoomDisplayNames = %+v err=%v, want only r_active", inboxNames, err)
	}
	visNames, err := q.ListVisibleRoomDisplayNamesForHuman(ctx, store.ListVisibleRoomDisplayNamesForHumanParams{
		AccountID: "acct_bob", TenantID: "t_1", RoomIds: allRooms,
	})
	if err != nil || len(visNames) != 1 || visNames[0].ID != "r_active" {
		t.Fatalf("Bob ListVisibleRoomDisplayNamesForHuman = %+v err=%v, want only r_active", visNames, err)
	}

	// Finding 6: Admin Alice cannot probe Bob's AnotherMe task via GetWorkItemSubscriptionContextForHuman.
	if _, err := q.GetWorkItemSubscriptionContextForHuman(ctx, store.GetWorkItemSubscriptionContextForHumanParams{
		AccountID: "acct_alice", WorkItemID: "wi_bob_am",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Admin Alice GetWorkItemSubscriptionContextForHuman(wi_bob_am) err=%v, want ErrNoRows", err)
	}
	if subCtx, err := q.GetWorkItemSubscriptionContextForHuman(ctx, store.GetWorkItemSubscriptionContextForHumanParams{
		AccountID: "acct_bob", WorkItemID: "wi_bob_am",
	}); err != nil || subCtx.ID != "wi_bob_am" || subCtx.HumanActorID != "actor_bob" {
		t.Fatalf("Bob GetWorkItemSubscriptionContextForHuman(wi_bob_am) = %+v err=%v", subCtx, err)
	}

	// Finding 3 (sqlc document access guards): Admin Alice cannot bind/upload to
	// Bob's AnotherMe task; Bob cannot bind/upload to departed/deleting/orphan
	// rooms; suspended enterprise member is rejected even for active items/docs.
	if _, err := pool.Exec(ctx, `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ('doc_bob', 't_1', 'Bob Doc', 'plain_text', 'actor_bob', 'human', 'actor_bob', 'human', 'active'),
		       ('doc_susp', 't_1', 'Susp Doc', 'plain_text', 'actor_susp', 'human', 'actor_susp', 'human', 'active')
	`); err != nil {
		t.Fatalf("seed documents for binding access test: %v", err)
	}
	if _, err := q.LockActiveDocumentOwnerForBinding(ctx, store.LockActiveDocumentOwnerForBindingParams{
		AccountID: "acct_susp", DocumentID: "doc_susp",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("suspended LockActiveDocumentOwnerForBinding err=%v, want ErrNoRows", err)
	}
	if owner, err := q.LockActiveDocumentOwnerForBinding(ctx, store.LockActiveDocumentOwnerForBindingParams{
		AccountID: "acct_bob", DocumentID: "doc_bob",
	}); err != nil || owner.TenantID != "t_1" || owner.ActorID != "actor_bob" {
		t.Fatalf("Bob LockActiveDocumentOwnerForBinding = %+v err=%v", owner, err)
	}
	if _, err := q.LockVisibleWorkItemForDocumentBinding(ctx, store.LockVisibleWorkItemForDocumentBindingParams{
		WorkItemID: "wi_bob_am", TenantID: "t_1", ActorID: "actor_alice",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Admin Alice LockVisibleWorkItemForDocumentBinding(wi_bob_am) err=%v, want ErrNoRows", err)
	}
	if _, err := q.LockVisibleWorkItemForDocumentUpload(ctx, store.LockVisibleWorkItemForDocumentUploadParams{
		AccountID: "acct_alice", WorkItemID: "wi_bob_am",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Admin Alice LockVisibleWorkItemForDocumentUpload(wi_bob_am) err=%v, want ErrNoRows", err)
	}
	if _, err := q.LockVisibleWorkItemForDocumentUpload(ctx, store.LockVisibleWorkItemForDocumentUploadParams{
		AccountID: "acct_susp", WorkItemID: "wi_active",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("suspended LockVisibleWorkItemForDocumentUpload(wi_active) err=%v, want ErrNoRows", err)
	}
	for _, deniedWI := range []string{"wi_departed", "wi_deleting", "wi_orphan_thread"} {
		if _, err := q.LockVisibleWorkItemForDocumentBinding(ctx, store.LockVisibleWorkItemForDocumentBindingParams{
			WorkItemID: deniedWI, TenantID: "t_1", ActorID: "actor_bob",
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob LockVisibleWorkItemForDocumentBinding(%s) err=%v, want ErrNoRows", deniedWI, err)
		}
		if _, err := q.LockVisibleWorkItemForDocumentUpload(ctx, store.LockVisibleWorkItemForDocumentUploadParams{
			AccountID: "acct_bob", WorkItemID: deniedWI,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob LockVisibleWorkItemForDocumentUpload(%s) err=%v, want ErrNoRows", deniedWI, err)
		}
	}
	if gotID, err := q.LockVisibleWorkItemForDocumentBinding(ctx, store.LockVisibleWorkItemForDocumentBindingParams{
		WorkItemID: "wi_bob_am", TenantID: "t_1", ActorID: "actor_bob",
	}); err != nil || gotID != "wi_bob_am" {
		t.Fatalf("Bob LockVisibleWorkItemForDocumentBinding(wi_bob_am) = %q err=%v", gotID, err)
	}
	if upRow, err := q.LockVisibleWorkItemForDocumentUpload(ctx, store.LockVisibleWorkItemForDocumentUploadParams{
		AccountID: "acct_bob", WorkItemID: "wi_bob_am",
	}); err != nil || upRow.TenantID != "t_1" || upRow.ActorID != "actor_bob" || upRow.WorkItemID != "wi_bob_am" {
		t.Fatalf("Bob LockVisibleWorkItemForDocumentUpload(wi_bob_am) = %+v err=%v", upRow, err)
	}
}
