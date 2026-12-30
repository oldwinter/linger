package store_test

import (
	"context"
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
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func infer3404ParamTypes(args []any) ([]string, error) {
	types := make([]string, len(args))
	for i, a := range args {
		switch a.(type) {
		case string:
			types[i] = "text"
		case []string:
			types[i] = "text[]"
		case bool:
			types[i] = "boolean"
		case int, int32, int64:
			types[i] = "int"
		case pgtype.Timestamptz:
			types[i] = "timestamptz"
		default:
			return nil, fmt.Errorf("unsupported param type %T at $%d", a, i+1)
		}
	}
	return types, nil
}

func format3404ArgList(args []any) (string, error) {
	parts := make([]string, len(args))
	for i, a := range args {
		switch x := a.(type) {
		case string:
			parts[i] = zm6QuoteLit(x) + "::text"
		case []string:
			if len(x) == 0 {
				parts[i] = "ARRAY[]::text[]"
			} else {
				quoted := make([]string, len(x))
				for j, item := range x {
					quoted[j] = zm6QuoteLit(item)
				}
				parts[i] = "ARRAY[" + strings.Join(quoted, ",") + "]::text[]"
			}
		case bool:
			parts[i] = fmt.Sprintf("%t", x)
		case int, int32, int64:
			parts[i] = fmt.Sprintf("%d", x)
		case pgtype.Timestamptz:
			if !x.Valid {
				parts[i] = "NULL::timestamptz"
			} else {
				parts[i] = "timestamptz " + zm6QuoteLit(x.Time.UTC().Format(time.RFC3339Nano))
			}
		default:
			return "", fmt.Errorf("unsupported arg type %T", a)
		}
	}
	return strings.Join(parts, ", "), nil
}

func withPrepared3404(
	ctx context.Context, conn *pgxpool.Conn, mode, stmtName string,
	paramTypes []string, querySQL string, args []any, warmup int,
	measure func(execSQL string) error,
) (int64, int64, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return 0, 0, err
	}
	prepSQL := fmt.Sprintf("PREPARE %s(%s) AS %s", stmtName, strings.Join(paramTypes, ", "), querySQL)
	if _, err := conn.Exec(ctx, prepSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return 0, 0, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() { _, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol) }()
	litList, err := format3404ArgList(args)
	if err != nil {
		return 0, 0, err
	}
	execSQL := fmt.Sprintf("EXECUTE %s(%s)", stmtName, litList)
	for range warmup {
		rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
		if err != nil {
			return 0, 0, err
		}
		for rows.Next() {
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return 0, 0, err
		}
		rows.Close()
	}
	if err := measure(execSQL); err != nil {
		return 0, 0, err
	}
	var genPlans, custPlans int64
	if err := conn.QueryRow(ctx,
		`SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = $1`, stmtName,
	).Scan(&genPlans, &custPlans); err != nil {
		return 0, 0, err
	}
	return genPlans, custPlans, nil
}

func TestWorkItemAndDocumentIsolation3404SQLInvariants(t *testing.T) {
	t.Parallel()

	readSQL := func(name string) string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join("queries", name))
		if err != nil {
			t.Fatalf("read queries/%s: %v", name, err)
		}
		return string(raw)
	}

	// Zero work-item or document query may call room_actor_participating on a
	// non-root task_room/room alias instead of the validated root access_room.
	for _, name := range []string{
		"work_item.sql",
		"work_item_room.sql",
		"work_item_hierarchy.sql",
		"work_item_comment.sql",
		"document_work_item_access.sql",
		"document_room_access.sql",
		"document_human_access.sql",
	} {
		content := readSQL(name)
		for _, forbidden := range []string{
			"room_actor_participating(task_room.id",
			"room_actor_participating(room.id",
		} {
			if strings.Contains(content, forbidden) {
				t.Fatalf("queries/%s still contains forbidden non-root participation call %q", name, forbidden)
			}
		}
	}

	workItemSQL := readSQL("work_item.sql")
	if got := strings.Count(workItemSQL, "room_actor_participating(task_access_room.id, caller.id)"); got != 3 {
		t.Fatalf("work_item.sql task_access_room participation count=%d want 3", got)
	}
	if got := strings.Count(workItemSQL, "task_access_room.parent_room_id IS NULL"); got != 3 {
		t.Fatalf("work_item.sql task_access_room.parent_room_id IS NULL count=%d want 3", got)
	}

	workItemRoomSQL := readSQL("work_item_room.sql")
	for _, want := range []string{
		"-- name: GetParticipatingOriginRoomActorMember :one",
		"access_room.parent_room_id IS NULL",
		"room_actor_participating(access_room.id, caller.id)",
		"room_actor_participating(access_room.id, actor.id)",
		"room.side_chat_kind <> 'btw'",
	} {
		if !strings.Contains(workItemRoomSQL, want) {
			t.Fatalf("work_item_room.sql missing %q", want)
		}
	}

	hierarchySQL := readSQL("work_item_hierarchy.sql")
	if got := strings.Count(hierarchySQL, "room_actor_participating(task_access_room.id, caller.id)"); got != 2 {
		t.Fatalf("work_item_hierarchy.sql task_access_room participation count=%d want 2", got)
	}
	if got := strings.Count(hierarchySQL, "task_access_room.parent_room_id IS NULL"); got != 2 {
		t.Fatalf("work_item_hierarchy.sql task_access_room.parent_room_id IS NULL count=%d want 2", got)
	}

	docRoomSQL := readSQL("document_room_access.sql")
	for _, want := range []string{
		"-- name: LockParticipatingRoomForDocumentUpload :one",
		"-- name: GetParticipatingHumanActorForRoomDocumentBinding :one",
		"-- name: LockParticipatingHumanActorForRoomBindings :one",
		"-- name: GetParticipatingRoomForDocumentCreate :one",
		"-- name: GetParticipatingRoomForDocumentList :one",
		"-- name: ListRoomDocumentIDsForHuman :many",
		"-- name: GetParticipatingHumanActorForMessageAttachment :one",
		"access_room.parent_room_id IS NULL",
		"room_actor_participating(access_room.id,",
		"em.status IN ('suspended', 'offboarded')",
	} {
		if !strings.Contains(docRoomSQL, want) {
			t.Fatalf("document_room_access.sql missing %q", want)
		}
	}

	docHumanSQL := readSQL("document_human_access.sql")
	for _, want := range []string{
		"-- name: ResolveHumanDocumentAccessV2Strict :one",
		"-- name: GetEffectiveDocumentForHuman :one",
		"-- name: GetEffectiveDocumentsForHuman :many",
		"-- name: ListDocumentSourcesForHuman :many",
		"-- name: LockDocumentForHumanTrash :one",
		"access_room.parent_room_id IS NULL",
		"room_actor_participating(access_room.id,",
		"em.status IN ('suspended', 'offboarded')",
	} {
		if !strings.Contains(docHumanSQL, want) {
			t.Fatalf("document_human_access.sql missing %q", want)
		}
	}
}

func TestWorkItemAndDocument3404PG17ExplainPlan(t *testing.T) {
	pool := zm6SetupIsolatedPool(t, "wi_doc_3404_explain")
	ctx := t.Context()

	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash)
SELECT 'acct_' || g, 'u' || g || '@3404.invalid', 'h' FROM generate_series(1, 30) g;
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
    created_by_actor_id, updated_by_actor_id, parent_work_item_id, created_at, updated_at
)
SELECT 'wi_' || g, 't_1', g,
       CASE WHEN g % 2 = 0 THEN 'task' ELSE 'issue' END,
       'Work Item ' || g, 'desc', 'medium', 'open',
       'ag_' || ((g - 1) % 200 + 1),
       'ag_' || ((g - 1) % 200 + 1),
       CASE WHEN g > 10 AND g <= 210 THEN 'wi_' || ((g - 1) % 10 + 1) ELSE NULL END,
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds'),
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds')
FROM generate_series(1, 1500) g;
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
SELECT 'wi_' || g, 't_1', 'origin', 'r_' || ((g - 1) % 40 + 1), 'h_1'
FROM generate_series(1, 1200) g;
INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id)
SELECT 'wi_' || (g * 3), 't_1', 'ag_' || ((g - 1) % 200 + 1), 'h_1'
FROM generate_series(1, 500) g;
INSERT INTO documents(
    id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
    creator_actor_id, creator_actor_kind, status, created_at, updated_at
)
SELECT 'doc_' || g, 't_1', 'Doc ' || g, 'plain_text',
       CASE WHEN g % 3 = 0 THEN 'ag_' || ((g - 1) % 200 + 1) ELSE 'h_1' END,
       CASE WHEN g % 3 = 0 THEN 'agent' ELSE 'human' END,
       'h_1', 'human', 'active',
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '5 seconds'),
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '5 seconds')
FROM generate_series(1, 300) g;
INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
SELECT 'db_' || g, 't_1', 'doc_' || g, 'room', 'r_' || ((g - 1) % 40 + 1), 'editor', 'active'
FROM generate_series(1, 300) g;
COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed 3404 scale db: %v", err)
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	listWISQL, listWIArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.ListWorkItemsForHuman(ctx, store.ListWorkItemsForHumanParams{
			TenantID: "t_1", AccountID: "acct_2", KindFilter: "task", PageLimit: 50,
		})
	})
	getWISQL, getWIArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{
			ID: "wi_2", AccountID: "acct_2",
		})
	})
	routeSQL, routeArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.CanAccountAccessWorkItemForRouting(ctx, store.CanAccountAccessWorkItemForRoutingParams{
			AccountID: "acct_2", WorkItemID: "wi_2", TenantID: "t_1",
		})
	})
	visIDsSQL, visIDsArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.ListVisibleWorkItemSummariesByIDsForHuman(ctx, store.ListVisibleWorkItemSummariesByIDsForHumanParams{
			HumanActorID: "h_2", TenantID: "t_1", WorkItemIds: []string{"wi_2", "wi_12", "wi_22", "wi_32", "wi_42"},
		})
	})
	visChildSQL, visChildArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.ListVisibleChildWorkItemSummariesByParentsForHuman(ctx, store.ListVisibleChildWorkItemSummariesByParentsForHumanParams{
			HumanActorID: "h_2", TenantID: "t_1", ParentIds: []string{"wi_1", "wi_2", "wi_3"},
		})
	})
	getDocSQL, getDocArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.GetEffectiveDocumentForHuman(ctx, store.GetEffectiveDocumentForHumanParams{
			AccountID: "acct_2", DocumentID: "doc_2",
		})
	})
	getDocsSQL, getDocsArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.GetEffectiveDocumentsForHuman(ctx, store.GetEffectiveDocumentsForHumanParams{
			AccountID: "acct_2", DocumentIds: []string{"doc_1", "doc_12", "doc_24", "doc_36", "doc_48"},
		})
	})
	listRoomDocsSQL, listRoomDocsArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.ListRoomDocumentIDsForHuman(ctx, store.ListRoomDocumentIDsForHumanParams{
			AccountID: "acct_2", RoomID: "r_1", PageLimit: 50,
		})
	})

	getWIFU, getWIFUArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.GetWorkItemForHumanForUpdate(ctx, store.GetWorkItemForHumanForUpdateParams{
			ID: "wi_2", AccountID: "acct_2",
		})
	})
	resolveDocSQL, resolveDocArgs := zm6SpySQL(func(q *store.Queries) {
		_, _ = q.ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
			AccountID: "acct_2", DocumentID: "doc_2",
		})
	})

	type explainCase struct {
		name              string
		stmtPrefix        string
		sqlText           string
		args              []any
		maxAgentRegLoops  float64
		requireAgentNodes bool
	}
	cases := []explainCase{
		{
			name:              "ListWorkItemsForHuman",
			stmtPrefix:        "q3404_list_wi",
			sqlText:           listWISQL,
			args:              listWIArgs,
			maxAgentRegLoops:  1,
			requireAgentNodes: true,
		},
		{
			name:             "GetWorkItemForHuman",
			stmtPrefix:       "q3404_get_wi",
			sqlText:          getWISQL,
			args:             getWIArgs,
			maxAgentRegLoops: 1,
		},
		{
			name:             "GetWorkItemForHumanForUpdate",
			stmtPrefix:       "q3404_get_wi_fu",
			sqlText:          getWIFU,
			args:             getWIFUArgs,
			maxAgentRegLoops: 1,
		},
		{
			name:             "CanAccountAccessWorkItemForRouting",
			stmtPrefix:       "q3404_route_wi",
			sqlText:          routeSQL,
			args:             routeArgs,
			maxAgentRegLoops: 1,
		},
		{
			name:              "ListVisibleWorkItemSummariesByIDsForHuman",
			stmtPrefix:        "q3404_vis_ids",
			sqlText:           visIDsSQL,
			args:              visIDsArgs,
			maxAgentRegLoops:  1,
			requireAgentNodes: true,
		},
		{
			name:              "ListVisibleChildWorkItemSummariesByParentsForHuman",
			stmtPrefix:        "q3404_vis_children",
			sqlText:           visChildSQL,
			args:              visChildArgs,
			maxAgentRegLoops:  1,
			requireAgentNodes: true,
		},
		{
			name:             "ResolveHumanDocumentAccessV2Strict",
			stmtPrefix:       "q3404_resolve_doc",
			sqlText:          resolveDocSQL,
			args:             resolveDocArgs,
			maxAgentRegLoops: 1,
		},
		{
			name:             "GetEffectiveDocumentForHuman",
			stmtPrefix:       "q3404_get_doc",
			sqlText:          getDocSQL,
			args:             getDocArgs,
			maxAgentRegLoops: 1,
		},
		{
			name:              "GetEffectiveDocumentsForHuman",
			stmtPrefix:        "q3404_get_docs",
			sqlText:           getDocsSQL,
			args:              getDocsArgs,
			maxAgentRegLoops:  1,
			requireAgentNodes: true,
		},
		{
			name:             "ListRoomDocumentIDsForHuman",
			stmtPrefix:       "q3404_list_room_docs",
			sqlText:          listRoomDocsSQL,
			args:             listRoomDocsArgs,
			maxAgentRegLoops: 1,
		},
	}

	modes := []struct {
		mode   string
		warmup int
	}{
		{mode: "force_custom_plan", warmup: 0},
		{mode: "force_generic_plan", warmup: 0},
		{mode: "auto", warmup: 6},
	}

	for _, pm := range modes {
		for _, tc := range cases {
			paramTypes, err := infer3404ParamTypes(tc.args)
			if err != nil {
				t.Fatalf("%s infer param types: %v", tc.name, err)
			}
			stmtName := fmt.Sprintf("%s_%s", tc.stmtPrefix, pm.mode)
			var raw []byte
			genPlans, custPlans, err := withPrepared3404(
				ctx, conn, pm.mode, stmtName, paramTypes, tc.sqlText, tc.args, pm.warmup,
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
					tc.name, pm.mode, totalTempRead, totalTempWritten, string(raw))
			}
			if tc.requireAgentNodes && agentRegNodes == 0 {
				t.Fatalf("%s(%s) expected agent_registrations scan node (got 0)\n%s", tc.name, pm.mode, string(raw))
			}
			if maxAgentRegLoops > tc.maxAgentRegLoops {
				t.Fatalf("%s(%s) agent_registrations loops=%.0f > max %.0f\n%s",
					tc.name, pm.mode, maxAgentRegLoops, tc.maxAgentRegLoops, string(raw))
			}
			t.Logf("PG17 EXPLAIN %s [%s]: exec=%.3fms shared_hit=%d shared_read=%d gen=%d cust=%d agent_reg_loops=%.0f temp_spills=0",
				tc.name, pm.mode, env[0].ExecutionTime, root.SharedHitBlocks, root.SharedReadBlocks,
				genPlans, custPlans, maxAgentRegLoops)
		}
	}
}

func TestWorkItemAndDocument3404PG17StoreIsolation(t *testing.T) {
	pool := zm6SetupIsolatedPool(t, "wi_doc_3404_iso")
	ctx := t.Context()

	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash) VALUES
  ('acct_alice', 'alice@3404.invalid', 'h'),
  ('acct_bob', 'bob@3404.invalid', 'h'),
  ('acct_susp', 'susp@3404.invalid', 'h');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_alice', 't_1', 'human', 'Alice', 'acct_alice', NULL),
  ('actor_bob', 't_1', 'human', 'Bob', 'acct_bob', NULL),
  ('actor_susp', 't_1', 'human', 'Suspended', 'acct_susp', NULL);
INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name) VALUES
  ('org_1', 't_1', 'org-1', 'Org 1');
INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES
  ('em_alice', 'org_1', 't_1', 'acct_alice', 'actor_alice', 'owner', 'active', true),
  ('em_bob', 'org_1', 't_1', 'acct_bob', 'actor_bob', 'member', 'active', true),
  ('em_susp', 'org_1', 't_1', 'acct_susp', NULL, 'member', 'suspended', false);
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, deleted_at, deletion_started_at, deleted_by_actor_id, deletion_started_by_actor_id, side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications) VALUES
  ('r_root_active', 't_1', 'Active Root', 'actor_alice', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, false, false),
  ('r_th_active', 't_1', 'Active Depth1 Thread', 'actor_alice', 'r_root_active', 'm_r1', NULL, NULL, NULL, NULL, NULL, 'standard', NULL, false, false),
  ('r_root_del', 't_1', 'Deleted Root', 'actor_alice', NULL, NULL, now(), now(), 'actor_alice', 'actor_alice', NULL, 'standard', NULL, false, false),
  ('r_ch_del', 't_1', 'Child Under Del Root', 'actor_alice', 'r_root_del', 'm_d1', NULL, NULL, NULL, NULL, NULL, 'standard', NULL, false, false),
  ('r_gc_del', 't_1', 'Grandchild Del Root', 'actor_alice', 'r_ch_del', 'm_d2', NULL, NULL, NULL, NULL, NULL, 'standard', NULL, false, false),
  ('r_root_dep', 't_1', 'Departed Root', 'actor_alice', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, false, false),
  ('r_ch_dep', 't_1', 'Child Under Dep Root', 'actor_alice', 'r_root_dep', 'm_p1', NULL, NULL, NULL, NULL, NULL, 'standard', NULL, false, false),
  ('r_gc_dep', 't_1', 'Grandchild Dep Root', 'actor_alice', 'r_ch_dep', 'm_p2', NULL, NULL, NULL, NULL, NULL, 'standard', NULL, false, false),
  ('r_btw', 't_1', 'Alice BTW', 'actor_alice', NULL, NULL, NULL, NULL, NULL, NULL, 'r_root_active', 'btw', 'actor_alice', true, true);
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('r_root_active', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_a1'),
  ('r_root_active', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_b1'),
  ('r_root_active', 't_1', 'actor_susp', 'member', 'actor_alice', 'ep_s1'),
  ('r_root_del', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_bd1'),
  ('r_ch_del', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_bd2'),
  ('r_root_dep', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_ap1'),
  ('r_root_dep', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_bp1'),
  ('r_ch_dep', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_bp2'),
  ('r_btw', 't_1', 'actor_alice', 'owner', 'actor_alice', 'ep_abtw'),
  ('r_btw', 't_1', 'actor_bob', 'member', 'actor_alice', 'ep_bbtw');
INSERT INTO room_member_states(room_id, actor_id, left_at, left_room_seq, participation_epoch_id) VALUES
  ('r_root_dep', 'actor_bob', now(), 1, 'ep_bp1');
INSERT INTO work_items(id, tenant_id, number, kind, title, description, priority, state, created_by_actor_id, updated_by_actor_id, parent_work_item_id) VALUES
  ('wi_parent', 't_1', 1, 'issue', 'Shared Parent', 'p', 'medium', 'open', 'actor_alice', 'actor_alice', NULL),
  ('wi_active_th', 't_1', 2, 'task', 'Active Thread Task', 'ok', 'medium', 'open', 'actor_alice', 'actor_alice', 'wi_parent'),
  ('wi_gc_del', 't_1', 3, 'task', 'GC Del Task', 'secret', 'high', 'open', 'actor_alice', 'actor_alice', 'wi_parent'),
  ('wi_gc_dep', 't_1', 4, 'task', 'GC Dep Task', 'secret', 'high', 'open', 'actor_alice', 'actor_alice', 'wi_parent'),
  ('wi_btw', 't_1', 5, 'task', 'BTW Task', 'secret', 'high', 'open', 'actor_alice', 'actor_alice', 'wi_parent');
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id) VALUES
  ('wi_parent', 't_1', 'origin', 'r_root_active', 'actor_alice'),
  ('wi_active_th', 't_1', 'origin', 'r_th_active', 'actor_alice'),
  ('wi_gc_del', 't_1', 'origin', 'r_gc_del', 'actor_alice'),
  ('wi_gc_dep', 't_1', 'origin', 'r_gc_dep', 'actor_alice'),
  ('wi_btw', 't_1', 'origin', 'r_btw', 'actor_alice');
INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status) VALUES
  ('doc_dep_only', 't_1', 'Departed Only', 'plain_text', 'actor_alice', 'human', 'actor_alice', 'human', 'active'),
  ('doc_multi', 't_1', 'Multi Room', 'plain_text', 'actor_alice', 'human', 'actor_alice', 'human', 'active'),
  ('doc_btw', 't_1', 'BTW Doc', 'plain_text', 'actor_alice', 'human', 'actor_alice', 'human', 'active'),
  ('doc_active_th', 't_1', 'Active Thread Doc', 'plain_text', 'actor_alice', 'human', 'actor_alice', 'human', 'active');
INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status) VALUES
  ('b_dep_only', 't_1', 'doc_dep_only', 'room', 'r_root_dep', 'editor', 'active'),
  ('b_multi_dep', 't_1', 'doc_multi', 'room', 'r_root_dep', 'manager', 'active'),
  ('b_multi_act', 't_1', 'doc_multi', 'room', 'r_root_active', 'viewer', 'active'),
  ('b_btw', 't_1', 'doc_btw', 'room', 'r_btw', 'editor', 'active'),
  ('b_act_th', 't_1', 'doc_active_th', 'room', 'r_th_active', 'editor', 'active');
COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed 3404 store isolation db: %v", err)
	}

	q := store.New(pool)

	// P1-2: All 6 work-item queries deny Bob on wi_gc_del, wi_gc_dep, wi_btw and allow wi_active_th.
	for _, deniedWI := range []string{"wi_gc_del", "wi_gc_dep", "wi_btw"} {
		if _, err := q.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{ID: deniedWI, AccountID: "acct_bob"}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob GetWorkItemForHuman(%s) err=%v want ErrNoRows", deniedWI, err)
		}
		if _, err := q.GetWorkItemForHumanForUpdate(ctx, store.GetWorkItemForHumanForUpdateParams{ID: deniedWI, AccountID: "acct_bob"}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob GetWorkItemForHumanForUpdate(%s) err=%v want ErrNoRows", deniedWI, err)
		}
		canRoute, err := q.CanAccountAccessWorkItemForRouting(ctx, store.CanAccountAccessWorkItemForRoutingParams{
			AccountID: "acct_bob", WorkItemID: deniedWI, TenantID: "t_1",
		})
		if err != nil || canRoute {
			t.Fatalf("Bob CanAccountAccessWorkItemForRouting(%s) = (%v, %v), want (false, nil)", deniedWI, canRoute, err)
		}
	}
	listed, err := q.ListWorkItemsForHuman(ctx, store.ListWorkItemsForHumanParams{
		TenantID: "t_1", AccountID: "acct_bob", KindFilter: "task", PageLimit: 50,
	})
	if err != nil || len(listed) != 1 || listed[0].ID != "wi_active_th" {
		t.Fatalf("Bob ListWorkItemsForHuman = %+v err=%v want [wi_active_th]", listed, err)
	}
	summaries, err := q.ListVisibleWorkItemSummariesByIDsForHuman(ctx, store.ListVisibleWorkItemSummariesByIDsForHumanParams{
		TenantID: "t_1", HumanActorID: "actor_bob",
		WorkItemIds: []string{"wi_active_th", "wi_gc_del", "wi_gc_dep", "wi_btw"},
	})
	if err != nil || len(summaries) != 1 || summaries[0].ID != "wi_active_th" {
		t.Fatalf("Bob ListVisibleWorkItemSummariesByIDsForHuman = %+v err=%v want [wi_active_th]", summaries, err)
	}
	children, err := q.ListVisibleChildWorkItemSummariesByParentsForHuman(ctx, store.ListVisibleChildWorkItemSummariesByParentsForHumanParams{
		TenantID: "t_1", HumanActorID: "actor_bob", ParentIds: []string{"wi_parent"},
	})
	if err != nil || len(children) != 1 || children[0].ID != "wi_active_th" {
		t.Fatalf("Bob ListVisibleChildWorkItemSummariesByParentsForHuman = %+v err=%v want [wi_active_th]", children, err)
	}

	// Suspended enterprise member denied everywhere (work items + documents).
	if _, err := q.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{ID: "wi_active_th", AccountID: "acct_susp"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("suspended GetWorkItemForHuman err=%v want ErrNoRows", err)
	}
	if _, err := q.GetEffectiveDocumentForHuman(ctx, store.GetEffectiveDocumentForHumanParams{AccountID: "acct_susp", DocumentID: "doc_multi"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("suspended GetEffectiveDocumentForHuman err=%v want ErrNoRows", err)
	}
	if _, err := q.GetParticipatingOriginRoomActorMember(ctx, store.GetParticipatingOriginRoomActorMemberParams{
		RoomID: "r_root_active", TenantID: "t_1", ActorID: "actor_susp",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("suspended GetParticipatingOriginRoomActorMember err=%v want ErrNoRows", err)
	}

	// P1-1: Document strict access denies departed/btw, downgrades multi-room, and allows active depth-1 thread.
	for _, deniedDoc := range []string{"doc_dep_only", "doc_btw"} {
		if _, err := q.GetEffectiveDocumentForHuman(ctx, store.GetEffectiveDocumentForHumanParams{AccountID: "acct_bob", DocumentID: deniedDoc}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob GetEffectiveDocumentForHuman(%s) err=%v want ErrNoRows", deniedDoc, err)
		}
		if _, err := q.ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{AccountID: "acct_bob", DocumentID: deniedDoc}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob ResolveHumanDocumentAccessV2Strict(%s) err=%v want ErrNoRows", deniedDoc, err)
		}
	}
	multiDoc, err := q.GetEffectiveDocumentForHuman(ctx, store.GetEffectiveDocumentForHumanParams{AccountID: "acct_bob", DocumentID: "doc_multi"})
	if err != nil || multiDoc.ContentRole != "viewer" || multiDoc.CanWrite || multiDoc.CanManage {
		t.Fatalf("Bob GetEffectiveDocumentForHuman(doc_multi) = (role=%q write=%v manage=%v err=%v), want viewer/false/false",
			multiDoc.ContentRole, multiDoc.CanWrite, multiDoc.CanManage, err)
	}
	actThreadDoc, err := q.GetEffectiveDocumentForHuman(ctx, store.GetEffectiveDocumentForHumanParams{AccountID: "acct_bob", DocumentID: "doc_active_th"})
	if err != nil || actThreadDoc.ContentRole != "editor" || !actThreadDoc.CanWrite {
		t.Fatalf("Bob GetEffectiveDocumentForHuman(doc_active_th) = (role=%q write=%v err=%v), want editor/true",
			actThreadDoc.ContentRole, actThreadDoc.CanWrite, err)
	}
	for _, deniedRoom := range []string{"r_root_dep", "r_ch_del", "r_gc_del", "r_gc_dep", "r_btw"} {
		if _, err := q.GetParticipatingOriginRoomActorMember(ctx, store.GetParticipatingOriginRoomActorMemberParams{
			RoomID: deniedRoom, TenantID: "t_1", ActorID: "actor_bob",
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob GetParticipatingOriginRoomActorMember(%s) err=%v want ErrNoRows", deniedRoom, err)
		}
	}
	if _, err := q.GetParticipatingOriginRoomActorMember(ctx, store.GetParticipatingOriginRoomActorMemberParams{
		RoomID: "r_th_active", TenantID: "t_1", ActorID: "actor_bob",
	}); err != nil {
		t.Fatalf("Bob GetParticipatingOriginRoomActorMember(r_th_active) err=%v want nil", err)
	}
}
