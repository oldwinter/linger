package integration_test

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestWorkItemHierarchyMaxDepthBoundaryAndReparent3135(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	createNode := func(title, parentID, key string) workItemResponse {
		t.Helper()
		payload := map[string]any{
			"kind":           "issue",
			"title":          title,
			"origin_room_id": roomID,
		}
		if parentID != "" {
			payload["parent_work_item_id"] = parentID
		}
		st, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", payload, key)
		if st != http.StatusCreated {
			t.Fatalf("create %s status=%d body=%s", title, st, body)
		}
		var item workItemResponse
		decode(t, body, &item)
		return item
	}

	// 1. Build an exact 32-node chain (depth 1..32): all 32 must be ALLOWED.
	chain := make([]workItemResponse, 32)
	for i := range 32 {
		parentID := ""
		if i > 0 {
			parentID = chain[i-1].ID
		}
		chain[i] = createNode(
			fmt.Sprintf("Chain32-%02d-%s", i+1, suffix),
			parentID,
			fmt.Sprintf("wi3135-c32-%02d-%s", i+1, suffix),
		)
	}

	// 2. Appending a 33rd node at the bottom MUST be REJECTED (409).
	if st, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":                "issue",
		"title":               "Chain33-Bottom-" + suffix,
		"parent_work_item_id": chain[31].ID,
	}, "wi3135-c33-bottom-"+suffix); st != http.StatusConflict {
		t.Fatalf("33rd node at bottom status=%d want 409 body=%s", st, body)
	}

	// 3. Vector D: Prepending a new root above the 32-node chain (total depth 33) MUST be REJECTED (409).
	prependRoot := createNode("PrependRoot-"+suffix, "", "wi3135-prepend-root-"+suffix)
	if st, _, body := env.request(alice, http.MethodPatch, "/v0/work-items/"+chain[0].ID, map[string]any{
		"expected_version":    chain[0].Version,
		"parent_work_item_id": prependRoot.ID,
	}, "wi3135-prepend-reject-"+suffix); st != http.StatusConflict {
		t.Fatalf("Vector D bypass: prepending root above 32-node chain status=%d want 409 body=%s", st, body)
	}

	// 4. Archiving the deepest leaf (depth 32) MUST NOT allow prepending above chain[0]
	//    (otherwise unarchiving chain[31] later would create a 33-node chain).
	if st, _, body := env.request(alice, http.MethodPost, "/v0/work-items/"+chain[31].ID+"/archive", map[string]any{
		"expected_version": chain[31].Version,
	}, "wi3135-archive-leaf-"+suffix); st != http.StatusOK {
		t.Fatalf("archive leaf status=%d body=%s", st, body)
	}
	if st, _, body := env.request(alice, http.MethodPatch, "/v0/work-items/"+chain[0].ID, map[string]any{
		"expected_version":    chain[0].Version,
		"parent_work_item_id": prependRoot.ID,
	}, "wi3135-prepend-archived-leaf-"+suffix); st != http.StatusConflict {
		t.Fatalf("Vector D bypass via archived leaf: status=%d want 409 body=%s", st, body)
	}

	// 5. Reparenting a height-5 subtree (5 nodes deep) under depth-28 node (total 33) REJECTED;
	//    under depth-27 node (total 32) ALLOWED.
	base := make([]workItemResponse, 28)
	for i := range 28 {
		parentID := ""
		if i > 0 {
			parentID = base[i-1].ID
		}
		base[i] = createNode(
			fmt.Sprintf("Base28-%02d-%s", i+1, suffix),
			parentID,
			fmt.Sprintf("wi3135-b28-%02d-%s", i+1, suffix),
		)
	}
	sub := make([]workItemResponse, 5)
	for i := range 5 {
		parentID := ""
		if i > 0 {
			parentID = sub[i-1].ID
		}
		sub[i] = createNode(
			fmt.Sprintf("Sub5-%02d-%s", i+1, suffix),
			parentID,
			fmt.Sprintf("wi3135-s5-%02d-%s", i+1, suffix),
		)
	}
	// Add a shorter sibling branch off sub[1] to verify branching trees compute true max height.
	_ = createNode("Sub5-Sibling-"+suffix, sub[1].ID, "wi3135-s5-sib-"+suffix)

	// Depth 28 + height 5 = 33 -> REJECTED.
	if st, _, body := env.request(alice, http.MethodPatch, "/v0/work-items/"+sub[0].ID, map[string]any{
		"expected_version":    sub[0].Version,
		"parent_work_item_id": base[27].ID,
	}, "wi3135-sub5-under-28-"+suffix); st != http.StatusConflict {
		t.Fatalf("Vector D bypass: height-5 subtree under depth-28 node status=%d want 409 body=%s", st, body)
	}

	// Depth 27 + height 5 = 32 -> ALLOWED.
	st, _, okBody := env.request(alice, http.MethodPatch, "/v0/work-items/"+sub[0].ID, map[string]any{
		"expected_version":    sub[0].Version,
		"parent_work_item_id": base[26].ID,
	}, "wi3135-sub5-under-27-"+suffix)
	if st != http.StatusOK {
		t.Fatalf("height-5 subtree under depth-27 node status=%d want 200 body=%s", st, okBody)
	}
	var reparentedSub workItemResponse
	decode(t, okBody, &reparentedSub)

	// Re-sending the same parent at exact depth 32 stays ALLOWED.
	st, _, noopBody := env.request(alice, http.MethodPatch, "/v0/work-items/"+sub[0].ID, map[string]any{
		"expected_version":    reparentedSub.Version,
		"parent_work_item_id": base[26].ID,
	}, "wi3135-sub5-noop-"+suffix)
	if st != http.StatusOK {
		t.Fatalf("idempotent same-parent update at depth 32 status=%d want 200 body=%s", st, noopBody)
	}

	// Cycle check at exact max depth 32: base[0].parent = sub[4] MUST be REJECTED (409).
	if st, _, body := env.request(alice, http.MethodPatch, "/v0/work-items/"+base[0].ID, map[string]any{
		"expected_version":    base[0].Version,
		"parent_work_item_id": sub[4].ID,
	}, "wi3135-cycle-depth32-"+suffix); st != http.StatusConflict {
		t.Fatalf("cycle at depth 32 status=%d want 409 body=%s", st, body)
	}

	// Agent Business API reparent bypass attempt: assign official agent to base[0] and grant prependRoot.
	if st, _, b := env.request(alice, http.MethodPut, "/v0/work-items/"+base[0].ID+"/assignments/actor_acme_official", nil, "wi3135-assign-b0-"+suffix); st != http.StatusOK {
		t.Fatalf("assign agent to base[0] status=%d body=%s", st, b)
	}
	if st, _, b := env.request(alice, http.MethodPut, "/v0/work-items/"+prependRoot.ID+"/access-grants/actor_acme_official", nil, "wi3135-grant-pr-"+suffix); st != http.StatusOK {
		t.Fatalf("grant agent prependRoot status=%d body=%s", st, b)
	}
	agentSt, agentBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items/updates", map[string]any{
		"invocation_id":       mcpFileInvocationID("wi3135-agent-prepend-" + suffix),
		"work_item_id":        base[0].ID,
		"expected_version":    base[0].Version,
		"parent_work_item_id": prependRoot.ID,
	})
	if agentSt != http.StatusConflict {
		t.Fatalf("Vector D bypass via Agent API: status=%d want 409 body=%s", agentSt, agentBody)
	}

	// 6. Concurrent depth-limit race: two 16-node chains (cA[0..15], cB[0..15]) + extra root.
	//    Concurrently set cB[0].parent = cA[15] (depth 32) AND cA[0].parent = extra (together depth 33).
	//    Exactly one must succeed (200) and one must fail (409).
	cA := make([]workItemResponse, 16)
	cB := make([]workItemResponse, 16)
	for i := range 16 {
		pA, pB := "", ""
		if i > 0 {
			pA, pB = cA[i-1].ID, cB[i-1].ID
		}
		cA[i] = createNode(fmt.Sprintf("RaceA-%02d-%s", i+1, suffix), pA, fmt.Sprintf("wi3135-ra-%02d-%s", i+1, suffix))
		cB[i] = createNode(fmt.Sprintf("RaceB-%02d-%s", i+1, suffix), pB, fmt.Sprintf("wi3135-rb-%02d-%s", i+1, suffix))
	}
	extra := createNode("RaceExtra-"+suffix, "", "wi3135-rextra-"+suffix)

	type raceResult struct {
		status int
		body   string
	}
	results := make([]raceResult, 2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		s, _, b := env.request(alice, http.MethodPatch, "/v0/work-items/"+cB[0].ID, map[string]any{
			"expected_version":    cB[0].Version,
			"parent_work_item_id": cA[15].ID,
		}, "wi3135-race-cb-under-ca-"+suffix)
		results[0] = raceResult{status: s, body: string(b)}
	}()
	go func() {
		defer wg.Done()
		<-start
		s, _, b := env.request(alice, http.MethodPatch, "/v0/work-items/"+cA[0].ID, map[string]any{
			"expected_version":    cA[0].Version,
			"parent_work_item_id": extra.ID,
		}, "wi3135-race-ca-under-extra-"+suffix)
		results[1] = raceResult{status: s, body: string(b)}
	}()
	close(start)
	wg.Wait()

	okCount, conflictCount := 0, 0
	for _, r := range results {
		switch r.status {
		case http.StatusOK:
			okCount++
		case http.StatusConflict:
			conflictCount++
		default:
			t.Fatalf("concurrent depth race unexpected status=%d body=%s", r.status, r.body)
		}
	}
	if okCount != 1 || conflictCount != 1 {
		t.Fatalf("concurrent depth race expected {200, 409}, got %+v", results)
	}
}

type spyRow3135 struct{}

func (spyRow3135) Scan(...any) error { return pgx.ErrNoRows }

type spyDBTX3135 struct {
	sql  string
	args []any
}

func (s *spyDBTX3135) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	s.sql, s.args = sql, args
	return pgconn.CommandTag{}, pgx.ErrNoRows
}

func (s *spyDBTX3135) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	s.sql, s.args = sql, args
	return nil, pgx.ErrNoRows
}

func (s *spyDBTX3135) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	s.sql, s.args = sql, args
	return spyRow3135{}
}

func captureSQL3135(invoke func(q *store.Queries)) (string, []any) {
	spy := &spyDBTX3135{}
	invoke(store.New(spy))
	return spy.sql, spy.args
}

func explainAnalyzePlan3135(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sqlText string, args ...any) string {
	t.Helper()
	rows, err := pool.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS) "+sqlText, args...)
	if err != nil {
		t.Fatalf("EXPLAIN failed: %v\nsql=%s", err, sqlText)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatalf("scan EXPLAIN line: %v", err)
		}
		lines = append(lines, line)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("EXPLAIN rows err: %v", err)
	}
	return strings.Join(lines, "\n")
}

func TestWorkItem3135QueryPlansPG17(t *testing.T) {
	allowParallelIntegrationTest(t)
	dbURL := newIntegrationDatabase(t)
	ctx := t.Context()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect isolated DB: %v", err)
	}
	t.Cleanup(pool.Close)
	seedPeerHumanActor(t, pool)

	var computerID, grantID string
	if err := pool.QueryRow(ctx, `
		SELECT computer_id, workspace_grant_id
		FROM agent_registrations
		WHERE agent_management_id = $1
	`, acmeOfficialAgentManagementID).Scan(&computerID, &grantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}

	// Seed 200 agents and 1,200 work items (including a 32-node chain and 50 children under one parent)
	// so PG17 statistics reflect realistic multi-agent tenant cardinality.
	if _, err := pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		SELECT 'actor_plan_ag_' || g, $1, 'agent', 'Plan Agent ' || g, 'plan-ag-' || g
		FROM generate_series(1, 200) g
	`, acmeTenant); err != nil {
		t.Fatalf("seed 200 agent actors: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
		)
		SELECT 'actor_plan_ag_' || g, $1, 'general', 'active', 'Bench agent',
		       CASE WHEN g % 2 = 0 THEN 'actor_acme_alice' ELSE 'actor_acme_bob' END,
		       'am_plan_ag_' || g, 'codex-default',
		       $2, 'codex', $3, 'sponsor', 1
		FROM generate_series(1, 200) g
	`, acmeTenant, computerID, grantID); err != nil {
		t.Fatalf("seed 200 agent registrations: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_items (
			id, tenant_id, number, kind, title, description, priority, state,
			version, created_by_actor_id, updated_by_actor_id, updated_at
		)
		SELECT 'wi_plan_' || g, $1, 10000 + g,
		       CASE WHEN g % 3 = 0 THEN 'task' ELSE 'issue' END,
		       'Plan Item ' || g, 'Desc', 'medium', 'open',
		       1,
		       CASE WHEN g % 3 = 0 THEN 'actor_plan_ag_' || ((g % 200) + 1) ELSE 'actor_acme_alice' END,
		       'actor_acme_alice',
		       now() - (g || ' seconds')::interval
		FROM generate_series(1, 1200) g
	`, acmeTenant); err != nil {
		t.Fatalf("seed 1200 work items: %v", err)
	}
	// Link a 32-node chain wi_plan_1 -> wi_plan_2 -> ... -> wi_plan_32.
	if _, err := pool.Exec(ctx, `
		UPDATE work_items
		SET parent_work_item_id = 'wi_plan_' || (substring(id from 'wi_plan_([0-9]+)')::int - 1)
		WHERE id IN (SELECT 'wi_plan_' || g FROM generate_series(2, 32) g)
	`); err != nil {
		t.Fatalf("link 32-node chain: %v", err)
	}
	// Attach 40 children under wi_plan_100 (mix of private tasks and issues).
	if _, err := pool.Exec(ctx, `
		UPDATE work_items
		SET parent_work_item_id = 'wi_plan_100'
		WHERE id IN (SELECT 'wi_plan_' || g FROM generate_series(101, 140) g)
	`); err != nil {
		t.Fatalf("link 40 children: %v", err)
	}
	// Seed 400 assignments so the assignment visibility branch is exercised under realistic stats.
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id)
		SELECT 'wi_plan_' || g, $1, 'actor_plan_ag_' || ((g % 200) + 1), 'actor_acme_alice'
		FROM generate_series(1, 400) g
	`, acmeTenant); err != nil {
		t.Fatalf("seed 400 assignments: %v", err)
	}
	if _, err := pool.Exec(ctx, `ANALYZE work_items, agent_registrations, work_item_assignments, actors`); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}

	// Verify actual store calls return expected counts/depths before EXPLAIN.
	q := store.New(pool)
	depth, err := q.GetWorkItemSubtreeMaxDepth(ctx, store.GetWorkItemSubtreeMaxDepthParams{
		RootID:   "wi_plan_1",
		TenantID: acmeTenant,
	})
	if err != nil || depth != 32 {
		t.Fatalf("GetWorkItemSubtreeMaxDepth(wi_plan_1) = %d, err=%v; want 32", depth, err)
	}
	visParents, err := q.ListVisibleWorkItemSummariesByIDsForHuman(ctx, store.ListVisibleWorkItemSummariesByIDsForHumanParams{
		TenantID:     acmeTenant,
		WorkItemIds:  []string{"wi_plan_1", "wi_plan_3", "wi_plan_6"},
		HumanActorID: "actor_acme_bob",
	})
	if err != nil || len(visParents) == 0 {
		t.Fatalf("ListVisibleWorkItemSummariesByIDsForHuman err=%v len=%d", err, len(visParents))
	}
	visChildren, err := q.ListVisibleChildWorkItemSummariesByParentsForHuman(ctx, store.ListVisibleChildWorkItemSummariesByParentsForHumanParams{
		TenantID:     acmeTenant,
		ParentIds:    []string{"wi_plan_100"},
		HumanActorID: "actor_acme_bob",
	})
	if err != nil || len(visChildren) == 0 {
		t.Fatalf("ListVisibleChildWorkItemSummariesByParentsForHuman err=%v len=%d", err, len(visChildren))
	}
	if _, err := q.ListWorkItemsForHuman(ctx, store.ListWorkItemsForHumanParams{
		TenantID: acmeTenant, AccountID: "account_bob", ScopeFilter: "personal",
		HasCursor: false, CursorUpdatedAt: pgtype.Timestamptz{}, PageLimit: 25,
	}); err != nil {
		t.Fatalf("ListWorkItemsForHuman: %v", err)
	}

	assertNoRepeatedAgentSeqScan := func(name, plan string) {
		t.Helper()
		for _, line := range strings.Split(plan, "\n") {
			if strings.Contains(line, "Seq Scan on agent_registrations") && !strings.Contains(line, "loops=1)") && !strings.Contains(line, "(never executed)") {
				t.Fatalf("%s performed repeated per-row Seq Scan on agent_registrations:\n%s", name, plan)
			}
		}
	}

	// Capture EXPLAIN (ANALYZE, BUFFERS) on the exact sqlc-generated SQL for all 5 queries.
	subtreeSQL, subtreeArgs := captureSQL3135(func(sq *store.Queries) {
		_, _ = sq.GetWorkItemSubtreeMaxDepth(ctx, store.GetWorkItemSubtreeMaxDepthParams{
			RootID: "wi_plan_1", TenantID: acmeTenant,
		})
	})
	subtreePlan := explainAnalyzePlan3135(t, ctx, pool, subtreeSQL, subtreeArgs...)
	t.Logf("EXPLAIN GetWorkItemSubtreeMaxDepth:\n%s", subtreePlan)
	if strings.Contains(subtreePlan, "Seq Scan on work_items") {
		t.Fatalf("GetWorkItemSubtreeMaxDepth unexpectedly used Seq Scan on work_items:\n%s", subtreePlan)
	}
	if !strings.Contains(subtreePlan, "work_items_tenant_parent_idx") {
		t.Fatalf("GetWorkItemSubtreeMaxDepth did not use work_items_tenant_parent_idx:\n%s", subtreePlan)
	}

	childVisSQL, childVisArgs := captureSQL3135(func(sq *store.Queries) {
		_, _ = sq.ListVisibleChildWorkItemSummariesByParentsForHuman(ctx, store.ListVisibleChildWorkItemSummariesByParentsForHumanParams{
			TenantID: acmeTenant, ParentIds: []string{"wi_plan_100"}, HumanActorID: "actor_acme_bob",
		})
	})
	childVisPlan := explainAnalyzePlan3135(t, ctx, pool, childVisSQL, childVisArgs...)
	t.Logf("EXPLAIN ListVisibleChildWorkItemSummariesByParentsForHuman:\n%s", childVisPlan)
	if strings.Contains(childVisPlan, "Seq Scan on work_items") {
		t.Fatalf("ListVisibleChildWorkItemSummariesByParentsForHuman used Seq Scan on work_items:\n%s", childVisPlan)
	}
	assertNoRepeatedAgentSeqScan("ListVisibleChildWorkItemSummariesByParentsForHuman", childVisPlan)
	if !strings.Contains(childVisPlan, "work_items_tenant_parent_idx") {
		t.Fatalf("ListVisibleChildWorkItemSummariesByParentsForHuman did not use work_items_tenant_parent_idx:\n%s", childVisPlan)
	}

	parentVisSQL, parentVisArgs := captureSQL3135(func(sq *store.Queries) {
		_, _ = sq.ListVisibleWorkItemSummariesByIDsForHuman(ctx, store.ListVisibleWorkItemSummariesByIDsForHumanParams{
			TenantID: acmeTenant, WorkItemIds: []string{"wi_plan_1", "wi_plan_3", "wi_plan_6"}, HumanActorID: "actor_acme_bob",
		})
	})
	parentVisPlan := explainAnalyzePlan3135(t, ctx, pool, parentVisSQL, parentVisArgs...)
	t.Logf("EXPLAIN ListVisibleWorkItemSummariesByIDsForHuman:\n%s", parentVisPlan)
	if strings.Contains(parentVisPlan, "Seq Scan on work_items") {
		t.Fatalf("ListVisibleWorkItemSummariesByIDsForHuman used Seq Scan on work_items:\n%s", parentVisPlan)
	}
	assertNoRepeatedAgentSeqScan("ListVisibleWorkItemSummariesByIDsForHuman", parentVisPlan)
	if !strings.Contains(parentVisPlan, "work_items_pkey") {
		t.Fatalf("ListVisibleWorkItemSummariesByIDsForHuman did not use work_items_pkey:\n%s", parentVisPlan)
	}

	getHumanSQL, getHumanArgs := captureSQL3135(func(sq *store.Queries) {
		_, _ = sq.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{
			ID: "wi_plan_3", AccountID: "account_bob",
		})
	})
	getHumanPlan := explainAnalyzePlan3135(t, ctx, pool, getHumanSQL, getHumanArgs...)
	t.Logf("EXPLAIN GetWorkItemForHuman:\n%s", getHumanPlan)
	if strings.Contains(getHumanPlan, "Seq Scan on work_items") {
		t.Fatalf("GetWorkItemForHuman used Seq Scan on work_items:\n%s", getHumanPlan)
	}
	assertNoRepeatedAgentSeqScan("GetWorkItemForHuman", getHumanPlan)
	if !strings.Contains(getHumanPlan, "work_items_pkey") && !strings.Contains(getHumanPlan, "work_items_id_tenant_id_key") {
		t.Fatalf("GetWorkItemForHuman did not use work_items PK/unique index:\n%s", getHumanPlan)
	}

	listHumanSQL, listHumanArgs := captureSQL3135(func(sq *store.Queries) {
		_, _ = sq.ListWorkItemsForHuman(ctx, store.ListWorkItemsForHumanParams{
			TenantID: acmeTenant, AccountID: "account_bob", ScopeFilter: "personal",
			HasCursor: false, CursorUpdatedAt: pgtype.Timestamptz{}, PageLimit: 25,
		})
	})
	listHumanPlan := explainAnalyzePlan3135(t, ctx, pool, listHumanSQL, listHumanArgs...)
	t.Logf("EXPLAIN ListWorkItemsForHuman:\n%s", listHumanPlan)
	assertNoRepeatedAgentSeqScan("ListWorkItemsForHuman", listHumanPlan)
}
