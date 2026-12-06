package studio_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/studio"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestStudioMultiHumanIsolationAndOptimizedQueriesPostgres(t *testing.T) {
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	const (
		tenantID        = "ten_studio_iso"
		aliceAccountID  = "acc_studio_alice"
		bobAccountID    = "acc_studio_bob"
		aliceActorID    = "actor_studio_alice"
		bobActorID      = "actor_studio_bob"
		aliceAgentID    = "actor_studio_alice_am"
		aliceAgentMgmt  = "mgmt_studio_alice_am"
		sharedAgentID   = "actor_studio_shared_gen"
		sharedAgentMgmt = "mgmt_studio_shared_gen"
		aliceCompID     = "comp_studio_alice"
		bobCompID       = "comp_studio_bob"
		sharedRoomID    = "room_studio_shared"
		alicePrivRoomID = "room_studio_alice_priv"
		aliceDirRoomID  = "room_studio_alice_dir"
	)

	now := time.Now().UTC().Truncate(time.Second)
	windowStart := now.Add(-6 * time.Hour)
	windowEnd := now

	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_local_runs WHERE run_id LIKE 'run_studio_iso_%'`)
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_execution_contexts WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_memory_journal_entries WHERE id LIKE 'amj_studio_iso_%'`)
		_, _ = pool.Exec(context.Background(), `DELETE FROM work_item_activities WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM work_item_assignments WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM work_item_room_links WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM work_items WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_suggestions WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_look_around_configs WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM local_computer_subscription_accounts WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM local_computers WHERE computer_id IN ($1, $2)`, aliceCompID, bobCompID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM room_members WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM rooms WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_registrations WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM actors WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM accounts WHERE id IN ($1, $2)`, aliceAccountID, bobAccountID)
	})

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, sql)
		}
	}

	// 1. Seed two human accounts in the same tenant.
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, 'studio-alice@example.com', 'x'), ($2, 'studio-bob@example.com', 'x')`,
		aliceAccountID, bobAccountID)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES
		($1, $3, 'human', 'Alice', $4),
		($2, $3, 'human', 'Bob', $5)`,
		aliceActorID, bobActorID, tenantID, aliceAccountID, bobAccountID)

	// 2. Seed two agents:
	//    - aliceAgentID: Alice's private AnotherMe (invited into shared room with Bob!)
	//    - sharedAgentID: workspace-visible general agent
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES
		($1, $3, 'agent', 'Alice AnotherMe', '@alice-am'),
		($2, $3, 'agent', 'Shared Builder', '@shared-builder')`,
		aliceAgentID, sharedAgentID, tenantID)
	mustExec(`INSERT INTO local_computers (computer_id, display_name, status, owner_tenant_id, owner_actor_id) VALUES
		($1, 'Alice Mac', 'online', $3, $4),
		($2, 'Bob Mac', 'online', $3, $5)`,
		aliceCompID, bobCompID, tenantID, aliceActorID, bobActorID)
	mustExec(`INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, agent_type, visibility_scope,
			represented_human_actor_id, user_artifact_owner_actor_id,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES
		($1, $3, $4, 'active', 'Alice private AM', 'test-model', $6, 'anotherme', 'sponsor', $6, $6, $7, 'claude', 'grant_alice'),
		($2, $3, $5, 'active', 'Shared workspace bot', 'test-model', $6, 'general', 'workspace', NULL, NULL, $8, 'codex', 'grant_bob')`,
		aliceAgentID, sharedAgentID, tenantID, aliceAgentMgmt, sharedAgentMgmt, aliceActorID, aliceCompID, bobCompID)

	// 3. Seed rooms:
	//    - sharedRoomID: Alice + Bob + aliceAgentID + sharedAgentID
	//    - alicePrivRoomID: Alice + aliceAgentID (Bob is NOT a member!)
	//    - aliceDirRoomID: Alice direct room with aliceAgentID
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id) VALUES
		($1, $4, 'Shared Engineering', $5, NULL, NULL),
		($2, $4, 'Alice Secret Room', $5, NULL, NULL),
		($3, $4, 'Alice Direct', $5, $5, $6)`,
		sharedRoomID, alicePrivRoomID, aliceDirRoomID, tenantID, aliceActorID, aliceAgentID)
	mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
		($1, $4, $5, 'owner', $5, 'ep_sh_a'),
		($1, $4, $6, 'member', $5, 'ep_sh_b'),
		($1, $4, $7, 'member', $5, 'ep_sh_am'),
		($1, $4, $8, 'member', $5, 'ep_sh_gen'),
		($2, $4, $5, 'owner', $5, 'ep_pr_a'),
		($2, $4, $7, 'member', $5, 'ep_pr_am'),
		($3, $4, $5, 'owner', $5, 'ep_dr_a'),
		($3, $4, $7, 'member', $5, 'ep_dr_am')`,
		sharedRoomID, alicePrivRoomID, aliceDirRoomID, tenantID, aliceActorID, bobActorID, aliceAgentID, sharedAgentID)

	// 4. Look Around configs & suggestions on BOTH Alice's private AnotherMe and Shared Builder.
	recentLookAround := now.Add(-10 * time.Second)
	mustExec(`INSERT INTO agent_look_around_configs (agent_actor_id, tenant_id, enabled, last_run_at, last_status, updated_at) VALUES
		($1, $3, true, $4, 'succeeded', $4),
		($2, $3, true, $4, 'succeeded', $4)`,
		aliceAgentID, sharedAgentID, tenantID, recentLookAround)
	mustExec(`INSERT INTO agent_suggestions (id, tenant_id, agent_actor_id, title, summary, dedupe_key, created_at, updated_at) VALUES
		('sugg_studio_iso_alice', $1, $2, 'ALICE_SECRET_LOOKAROUND', 'Private finding', 'dedupe_alice', $4, $4),
		('sugg_studio_iso_shared', $1, $3, 'SHARED_WORKSPACE_LOOKAROUND', 'Workspace finding', 'dedupe_shared', $4, $4)`,
		tenantID, aliceAgentID, sharedAgentID, now.Add(-20*time.Minute))

	// 5. Subscription pool cooldown on Alice's computer (must NOT leak to Bob!).
	cooldownUntil := now.Add(45 * time.Minute)
	mustExec(`INSERT INTO local_computer_subscription_accounts (
			id, computer_id, tenant_id, owner_actor_id, runtime, label, status, cooldown_until, enabled, updated_at
		) VALUES ('subacct_0123456789abcdef', $1, $2, $3, 'claude', 'Alice Pro', 'rate_limited', $4, true, $5)`,
		aliceCompID, tenantID, aliceActorID, cooldownUntil, now.Add(-1*time.Minute))

	// 6. Seed WorkItems:
	//    - wi_shared (in sharedRoomID): visible to BOTH Alice & Bob
	//    - wi_alice_priv (in alicePrivRoomID): MUST be hidden from Bob!
	//    - wi_alice_unlinked (no room links, created by Alice for aliceAgentID): MUST be hidden from Bob!
	eventAt := now.Add(-30 * time.Minute)
	mustExec(`INSERT INTO work_items (id, tenant_id, number, kind, title, state, resolution, wait_reason, created_by_actor_id, updated_by_actor_id, created_at, updated_at) VALUES
		('wi_studio_iso_shared', $1, 101, 'task', 'SHARED_ROOM_WORKITEM', 'resolved', 'completed', NULL, $2, $4, $5, $5),
		('wi_studio_iso_priv', $1, 102, 'task', 'ALICE_PRIVATE_COLLAB_WORKITEM', 'waiting', NULL, 'ALICE_PRIVATE_WAIT', $2, $3, $5, $5),
		('wi_studio_iso_unlinked', $1, 103, 'task', 'ALICE_UNLINKED_PRIVATE_WORKITEM', 'in_progress', NULL, NULL, $2, $3, $5, $5)`,
		tenantID, aliceActorID, aliceAgentID, sharedAgentID, eventAt)
	mustExec(`INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id) VALUES
		('wi_studio_iso_shared', $1, 'origin', $2, $4),
		('wi_studio_iso_priv', $1, 'origin', $3, $4)`,
		tenantID, sharedRoomID, alicePrivRoomID, aliceActorID)
	mustExec(`INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id) VALUES
		('wi_studio_iso_shared', $1, $2, $4),
		('wi_studio_iso_priv', $1, $3, $4),
		('wi_studio_iso_unlinked', $1, $3, $4)`,
		tenantID, sharedAgentID, aliceAgentID, aliceActorID)

	// 7. Seed Activities and Journals for shared vs private WorkItems.
	mustExec(`INSERT INTO work_item_activities (id, work_item_id, tenant_id, kind, actor_id, from_state, to_state, room_id, occurred_at) VALUES
		('act_studio_iso_shared', 'wi_studio_iso_shared', $1, 'state_transitioned', $2, 'in_progress', 'resolved', $4, $6),
		('act_studio_iso_priv', 'wi_studio_iso_priv', $1, 'created', $3, NULL, 'open', $5, $6)`,
		tenantID, sharedAgentID, aliceAgentID, sharedRoomID, alicePrivRoomID, eventAt)
	monthKey := eventAt.UTC().Format("2006-01")
	mustExec(`INSERT INTO agent_memory_journal_entries (id, agent_id, work_item_id, month_key, entry_line, occurred_at) VALUES
		('amj_studio_iso_shared', $1, 'wi_studio_iso_shared', $3, 'SHARED_JOURNAL_ENTRY completed', $4),
		('amj_studio_iso_priv', $2, 'wi_studio_iso_priv', $3, 'ALICE_PRIVATE_JOURNAL_ENTRY completed', $4)`,
		sharedAgentMgmt, aliceAgentMgmt, monthKey, eventAt)

	// 8. Seed roomless AlterEgo task execution contexts & runs for private vs shared tasks.
	runStart := now.Add(-15 * time.Minute)
	runEnd := now.Add(-10 * time.Minute)
	mustExec(`INSERT INTO agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, task_id, target_residency, compaction_state, updated_at
		) VALUES
		('ctx_studio_iso_shared', $1, $2, $4, 'alter_ego', 'wi_studio_iso_shared', 'active', '{"notice_pending":false}'::jsonb, $6),
		('ctx_studio_iso_priv', $1, $3, $5, 'alter_ego', 'wi_studio_iso_priv', 'active', '{"notice_pending":true}'::jsonb, $6)`,
		tenantID, sharedAgentID, aliceAgentID, sharedAgentMgmt, aliceAgentMgmt, now.Add(-5*time.Second))
	mustExec(`INSERT INTO agent_local_runs (
			run_id, context_key, status, terminal, visibility_title, started_at, finished_at, created_at, updated_at
		) VALUES
		('run_studio_iso_shared', 'ctx_studio_iso_shared', 'succeeded', '{"type":"completed"}'::jsonb, 'SHARED_TASK_RUN_TITLE', $1, $2, $1, $2),
		('run_studio_iso_priv', 'ctx_studio_iso_priv', 'running', NULL, 'ALICE_PRIVATE_TASK_RUN_TITLE', $1, NULL, $1, $3)`,
		runStart, runEnd, now.Add(-2*time.Second))

	svc := studio.New(pool, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))

	// Verify Bob's Snapshot & Timelapse (redact=false) NEVER leak Alice's private Look Around,
	// private collaboration room WorkItems/Activities/Journals/TaskRuns/Compactions,
	// unlinked private WorkItems, or Alice's computer subscription quota waits.
	bobSnap, err := svc.Snapshot(ctx, bobAccountID, tenantID, bobActorID)
	if err != nil {
		t.Fatalf("Bob Snapshot failed: %v", err)
	}
	bobSnapJSON, _ := json.Marshal(bobSnap)
	bobSnapStr := string(bobSnapJSON)
	for _, forbidden := range []string{
		"ALICE_SECRET_LOOKAROUND",
		"ALICE_PRIVATE_COLLAB_WORKITEM",
		"ALICE_PRIVATE_WAIT",
		"ALICE_UNLINKED_PRIVATE_WORKITEM",
		"ALICE_PRIVATE_TASK_RUN_TITLE",
		"ALICE_PRIVATE_JOURNAL_ENTRY",
	} {
		if strings.Contains(bobSnapStr, forbidden) {
			t.Fatalf("Bob Snapshot leaked private data %q:\n%s", forbidden, bobSnapStr)
		}
	}
	for _, agent := range bobSnap.Agents {
		if agent.ActorId == aliceAgentID {
			if agent.State == httpapi.StudioAgentStateWaitingQuota {
				t.Fatalf("Bob must not see Alice's computer quota cooldown on %s: %+v", agent.ActorId, agent)
			}
			if agent.State == httpapi.StudioAgentStateLookAround {
				t.Fatalf("Bob must not see Alice's private AnotherMe Look Around state: %+v", agent)
			}
			if agent.State == httpapi.StudioAgentStateWorking {
				t.Fatalf("Bob must not see Alice's private collab task run as working: %+v", agent)
			}
			if agent.Compacting {
				t.Fatalf("Bob must not see Alice's private collab task compaction: %+v", agent)
			}
		}
		if agent.ActorId == sharedAgentID && agent.State != httpapi.StudioAgentStateLookAround {
			t.Fatalf("Bob should still see workspace general agent Look Around state; got %q", agent.State)
		}
	}

	bobTimelapse, err := svc.Timelapse(ctx, bobAccountID, tenantID, bobActorID, windowStart, windowEnd, false)
	if err != nil {
		t.Fatalf("Bob Timelapse failed: %v", err)
	}
	bobTlJSON, _ := json.Marshal(bobTimelapse)
	bobTlStr := string(bobTlJSON)
	for _, forbidden := range []string{
		"ALICE_SECRET_LOOKAROUND",
		"ALICE_PRIVATE_COLLAB_WORKITEM",
		"ALICE_UNLINKED_PRIVATE_WORKITEM",
		"ALICE_PRIVATE_JOURNAL_ENTRY",
		"ALICE_PRIVATE_TASK_RUN_TITLE",
	} {
		if strings.Contains(bobTlStr, forbidden) {
			t.Fatalf("Bob Timelapse leaked private data %q:\n%s", forbidden, bobTlStr)
		}
	}
	if !strings.Contains(bobTlStr, "SHARED_WORKSPACE_LOOKAROUND") {
		t.Fatalf("Bob Timelapse should include workspace general Look Around suggestion:\n%s", bobTlStr)
	}
	if !strings.Contains(bobTlStr, "SHARED_ROOM_WORKITEM") {
		t.Fatalf("Bob Timelapse should include shared collaboration room WorkItem:\n%s", bobTlStr)
	}

	// Verify Alice DOES see her own private room, own computer quota wait, and own Look Around.
	aliceSnap, err := svc.Snapshot(ctx, aliceAccountID, tenantID, aliceActorID)
	if err != nil {
		t.Fatalf("Alice Snapshot failed: %v", err)
	}
	var sawAliceQuota bool
	for _, agent := range aliceSnap.Agents {
		if agent.ActorId == aliceAgentID && agent.State == httpapi.StudioAgentStateWaitingQuota {
			sawAliceQuota = true
		}
	}
	if !sawAliceQuota {
		t.Fatalf("Alice should see her own computer's waiting_quota state on %s; got %+v", aliceAgentID, aliceSnap.Agents)
	}

	aliceTimelapse, err := svc.Timelapse(ctx, aliceAccountID, tenantID, aliceActorID, windowStart, windowEnd, false)
	if err != nil {
		t.Fatalf("Alice Timelapse failed: %v", err)
	}
	aliceTlJSON, _ := json.Marshal(aliceTimelapse)
	aliceTlStr := string(aliceTlJSON)
	if !strings.Contains(aliceTlStr, "ALICE_SECRET_LOOKAROUND") {
		t.Fatalf("Alice Timelapse should include her own AnotherMe Look Around suggestion:\n%s", aliceTlStr)
	}
	if !strings.Contains(aliceTlStr, "ALICE_PRIVATE_COLLAB_WORKITEM") {
		t.Fatalf("Alice Timelapse should include her own private collaboration room WorkItem:\n%s", aliceTlStr)
	}
}
