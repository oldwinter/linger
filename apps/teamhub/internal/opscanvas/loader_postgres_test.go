package opscanvas

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

type explainPlanEnvelope struct {
	Plan          explainPlanNode `json:"Plan"`
	ExecutionTime float64         `json:"Execution Time"`
}

type explainPlanNode struct {
	NodeType     string            `json:"Node Type"`
	RelationName string            `json:"Relation Name,omitempty"`
	IndexName    string            `json:"Index Name,omitempty"`
	Filter       string            `json:"Filter,omitempty"`
	IndexCond    string            `json:"Index Cond,omitempty"`
	SharedHit    int64             `json:"Shared Hit Blocks,omitempty"`
	Plans        []explainPlanNode `json:"Plans,omitempty"`
}

func collectSeqScanRelations(node explainPlanNode, out *[]string) {
	if node.NodeType == "Seq Scan" && node.RelationName != "" {
		*out = append(*out, node.RelationName)
	}
	for _, child := range node.Plans {
		collectSeqScanRelations(child, out)
	}
}

func runExplainJSONWithPlanCacheMode(ctx context.Context, pool *pgxpool.Pool, mode, sql string, args ...any) (explainPlanEnvelope, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return explainPlanEnvelope{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if mode != "" {
		if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = "+mode); err != nil {
			return explainPlanEnvelope{}, err
		}
	}
	var raw []byte
	if err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, args...).Scan(&raw); err != nil {
		return explainPlanEnvelope{}, err
	}
	var plans []explainPlanEnvelope
	if err := json.Unmarshal(raw, &plans); err != nil {
		return explainPlanEnvelope{}, err
	}
	if len(plans) == 0 {
		return explainPlanEnvelope{}, fmt.Errorf("empty EXPLAIN JSON result")
	}
	return plans[0], nil
}

func runBaselineLatestSettledAgentRun(ctx context.Context, pool *pgxpool.Pool, tenantID, agentActorID string) (SettledAgentRun, error) {
	var (
		out         SettledAgentRun
		agentActive int64
		roomActive  int64
	)
	err := pool.QueryRow(ctx, `
WITH latest AS (
    SELECT run.run_id,
           run.context_key,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '')::text AS room_id,
           coalesce(ctx.task_id, '')::text AS task_id,
           run.status
    FROM agent_local_runs run
    JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
    WHERE ctx.tenant_id = $1
      AND ctx.agent_actor_id = $2
    ORDER BY coalesce(run.finished_at, run.updated_at, run.created_at) DESC, run.run_id DESC
    LIMIT 1
)
SELECT coalesce((SELECT run_id FROM latest), '')::text,
       coalesce((SELECT room_id FROM latest), '')::text,
       coalesce((SELECT task_id FROM latest), '')::text,
       coalesce((SELECT status FROM latest), '')::text,
       (
           SELECT count(*)
           FROM agent_local_runs run
           JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
           WHERE ctx.tenant_id = $1
             AND ctx.agent_actor_id = $2
             AND run.status IN ('running', 'queued')
       )::bigint,
       CASE
           WHEN coalesce((SELECT room_id FROM latest), '') = '' THEN 0::bigint
           ELSE (
               SELECT count(*)
               FROM agent_local_runs run
               JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
               WHERE ctx.tenant_id = $1
                 AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '') = (SELECT room_id FROM latest)
                 AND run.status IN ('running', 'queued')
           )::bigint
       END,
       coalesce((
           SELECT array_agg(DISTINCT inp.source_message_id)
           FROM agent_runtime_inputs inp
           WHERE inp.context_key = (SELECT context_key FROM latest)
             AND inp.source_message_id IS NOT NULL
             AND inp.source_message_id <> ''
             AND (
                 inp.local_run_id = (SELECT run_id FROM latest)
                 OR EXISTS (
                     SELECT 1
                     FROM agent_local_run_inputs link
                     WHERE link.run_id = (SELECT run_id FROM latest)
                       AND link.context_key = inp.context_key
                       AND link.input_id = inp.input_id
                 )
             )
       ), '{}'::text[])`, tenantID, agentActorID).Scan(
		&out.RunID,
		&out.RoomID,
		&out.TaskID,
		&out.Status,
		&agentActive,
		&roomActive,
		&out.SourceMessageIDs,
	)
	if err != nil {
		return SettledAgentRun{}, err
	}
	out.AgentHasActiveRuns = agentActive > 0
	out.RoomHasActiveRuns = roomActive > 0
	out.InputsObserved = true
	sort.Strings(out.SourceMessageIDs)
	return out, nil
}

func runBaselineLoadRecentRuns(
	ctx context.Context,
	pool *pgxpool.Pool,
	scope Scope,
	agentIDs, visibleRoomIDs, authorizedAgentIDs []string,
	now time.Time,
) ([]loadedRunRow, error) {
	if len(agentIDs) == 0 {
		return nil, nil
	}
	cutoff := now.Add(-24 * time.Hour)
	query := `
WITH visible_contexts AS (
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id
    FROM agent_execution_contexts context
    WHERE context.tenant_id = $1
      AND context.agent_actor_id = ANY($2::text[])
)
SELECT run.run_id,
       context.agent_actor_id,
       coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
       coalesce(context.task_id, '')::text AS task_id,
       run.status,
       coalesce(run.visibility_title, '')::text AS visibility_title,
       run.terminal,
       coalesce(run.finished_at, run.updated_at, run.created_at) AS event_at
FROM visible_contexts context
JOIN agent_local_runs run
  ON run.context_key = context.context_key
WHERE (
    run.status IN ('running', 'queued')
    OR (run.finished_at IS NOT NULL AND run.finished_at >= $5)
)
  AND (
    (coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
     AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = ANY($3::text[]))
    OR (
        coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = ''
        AND (
            (coalesce(context.task_id, '') = '' AND context.agent_actor_id = ANY($6::text[]))
            OR (
                coalesce(context.task_id, '') <> ''
                AND EXISTS (
                    SELECT 1
                    FROM work_items wi
                    WHERE wi.id = context.task_id
                      AND wi.tenant_id = $1
                      AND wi.archived_at IS NULL
                      AND ` + taskVisibilitySQL("wi", "$4", "$6") + `
                )
            )
        )
    )
)
ORDER BY event_at DESC, run.run_id DESC
LIMIT 400`

	rows, err := pool.Query(
		ctx,
		query,
		scope.TenantID,
		nonNilSlice(agentIDs),
		nonNilSlice(visibleRoomIDs),
		scope.HumanActorID,
		cutoff,
		nonNilSlice(authorizedAgentIDs),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]loadedRunRow, 0)
	for rows.Next() {
		var row loadedRunRow
		var terminalRaw []byte
		var eventAt pgtype.Timestamptz
		if err := rows.Scan(
			&row.RunID,
			&row.AgentActorID,
			&row.RoomID,
			&row.TaskID,
			&row.Status,
			&row.VisibilityTitle,
			&terminalRaw,
			&eventAt,
		); err != nil {
			return nil, err
		}
		if eventAt.Valid {
			row.UpdatedAt = eventAt.Time.UTC()
		}
		row.ErrorMessage = extractRunTerminalError(terminalRaw)
		out = append(out, row)
	}
	return out, rows.Err()
}

func runBaselineNodeSucceededAgent(ctx context.Context, pool *pgxpool.Pool, tenantID, agentActorID string) (bool, error) {
	var activeCount int64
	var latestStatus string
	err := pool.QueryRow(ctx, `
SELECT (
    SELECT count(*)
    FROM agent_local_runs run
    JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
    WHERE ctx.tenant_id = $1
      AND ctx.agent_actor_id = $2
      AND run.status IN ('running', 'queued')
)::bigint,
coalesce((
    SELECT run.status
    FROM agent_local_runs run
    JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
    WHERE ctx.tenant_id = $1
      AND ctx.agent_actor_id = $2
    ORDER BY coalesce(run.finished_at, run.updated_at, run.created_at) DESC, run.run_id DESC
    LIMIT 1
), '')::text`, tenantID, agentActorID).Scan(&activeCount, &latestStatus)
	if err != nil {
		return false, err
	}
	return activeCount == 0 && latestStatus == "succeeded", nil
}

func runBaselineCountLiveRunningRoom(ctx context.Context, pool *pgxpool.Pool, tenantID, roomID string) (int, error) {
	var count int64
	err := pool.QueryRow(ctx, `
SELECT count(*)::bigint
FROM agent_local_runs run
JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
WHERE ctx.tenant_id = $1
  AND run.status = 'running'
  AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '') = $2`,
		tenantID, roomID).Scan(&count)
	return int(count), err
}

// TestLoaderQueriesSemanticEquivalencePostgres verifies exact semantic parity
// between the indexed loader queries and baseline SQL across edge cases:
// NULL finished_at, timestamp ties, multiple queued runs with distinct
// updated_at/created_at, status_room_id overrides vs context.room_id fallback,
// document/task/meta contexts, direct vs linked inputs, multi-tenant isolation,
// empty contexts, and the 400-row limit boundary.
func TestLoaderQueriesSemanticEquivalencePostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("%016x", time.Now().UnixNano())
	tenA := "ten_leqa_" + suffix
	tenB := "ten_leqb_" + suffix
	humA1 := "hum_a1_" + suffix
	humA2 := "hum_a2_" + suffix
	humB1 := "hum_b1_" + suffix
	agtA1 := "agt_a1_" + suffix // settled + tied finished_at + linked inputs
	agtA2 := "agt_a2_" + suffix // running + queued with updated_at != created_at + overrides
	agtA3 := "agt_a3_" + suffix // unauthorized agent with doc/task/override runs
	agtA4 := "agt_a4_" + suffix // empty context (zero runs)
	agtA5 := "agt_a5_" + suffix // no contexts at all
	agtB1 := "agt_b1_" + suffix // other tenant isolation

	rmVis1 := "rm_v1_" + suffix
	rmVis2 := "rm_v2_" + suffix
	rmHid := "rm_hd_" + suffix
	rmDirectOther := "rm_dm_" + suffix
	rmTenB := "rm_tb_" + suffix

	wiOriginVis := "wi_ov_" + suffix
	wiWorkVis := "wi_wv_" + suffix
	wiUnlinkedAuth := "wi_ua_" + suffix
	wiHidden := "wi_hd_" + suffix
	wiArchived := "wi_ar_" + suffix
	wiDirectOther := "wi_do_" + suffix

	docA1 := "doc_a1_" + suffix
	docA3 := "doc_a3_" + suffix

	ctxKeys := []string{
		"ctx_a1_v1_" + suffix,
		"ctx_a1_v2_" + suffix,
		"ctx_a1_doc_" + suffix,
		"ctx_a1_tov_" + suffix,
		"ctx_a1_thd_" + suffix,
		"ctx_a1_tar_" + suffix,
		"ctx_a1_tdo_" + suffix,
		"ctx_a2_v1_" + suffix,
		"ctx_a2_hd_" + suffix,
		"ctx_a2_twv_" + suffix,
		"ctx_a2_tua_" + suffix,
		"ctx_a3_hd_" + suffix,
		"ctx_a3_doc_" + suffix,
		"ctx_a4_empty_" + suffix,
		"ctx_b1_tb_" + suffix,
	}

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		for _, ck := range ctxKeys {
			_, _ = pool.Exec(ctx, "DELETE FROM agent_local_run_inputs WHERE context_key=$1", ck)
			_, _ = pool.Exec(ctx, "DELETE FROM agent_runtime_inputs WHERE context_key=$1", ck)
			_, _ = pool.Exec(ctx, "DELETE FROM agent_local_runs WHERE context_key=$1", ck)
			_, _ = pool.Exec(ctx, "DELETE FROM agent_execution_contexts WHERE context_key=$1", ck)
		}
		for _, ten := range []string{tenA, tenB} {
			for _, tbl := range []string{
				"work_item_room_links",
				"work_item_assignments",
				"work_items",
				"documents",
				"room_member_states",
				"room_members",
				"rooms",
				"agent_registrations",
				"actors",
			} {
				_, _ = pool.Exec(ctx, "DELETE FROM "+tbl+" WHERE tenant_id=$1", ten)
			}
		}
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id IN ($1,$2,$3)", humA1, humA2, humB1)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,$1||'@example.com','x'),
		($2,$2||'@example.com','x'),
		($3,$3||'@example.com','x')`, humA1, humA2, humB1)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$10,'human','Human A1',$1,NULL),
		($2,$10,'human','Human A2',$2,NULL),
		($3,$11,'human','Human B1',$3,NULL),
		($4,$10,'agent','Agent A1',NULL,'agt-'||$4),
		($5,$10,'agent','Agent A2',NULL,'agt-'||$5),
		($6,$10,'agent','Agent A3',NULL,'agt-'||$6),
		($7,$10,'agent','Agent A4',NULL,'agt-'||$7),
		($8,$10,'agent','Agent A5',NULL,'agt-'||$8),
		($9,$11,'agent','Agent B1',NULL,'agt-'||$9)`,
		humA1, humA2, humB1, agtA1, agtA2, agtA3, agtA4, agtA5, agtB1, tenA, tenB)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id) VALUES
		($1,$7,$1,'active','Test','model',$9,'comp_1','codex','g1'),
		($2,$7,$2,'active','Test','model',$9,'comp_1','codex','g1'),
		($3,$7,$3,'active','Test','model',$10,'comp_1','codex','g1'),
		($4,$7,$4,'active','Test','model',$9,'comp_1','codex','g1'),
		($5,$7,$5,'active','Test','model',$9,'comp_1','codex','g1'),
		($6,$8,$6,'active','Test','model',$11,'comp_1','codex','g1')`,
		agtA1, agtA2, agtA3, agtA4, agtA5, agtB1, tenA, tenB, humA1, humA2, humB1)

	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id) VALUES
		($1,$6,'Vis 1',$8,NULL,NULL),
		($2,$6,'Vis 2',$8,NULL,NULL),
		($3,$6,'Hidden',$9,NULL,NULL),
		($4,$6,'Direct Other',$9,$9,$11),
		($5,$7,'Ten B Room',$10,NULL,NULL)`,
		rmVis1, rmVis2, rmHid, rmDirectOther, rmTenB, tenA, tenB, humA1, humA2, humB1, agtA3)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$6,$8,'owner',$8),
		($2,$6,$8,'owner',$8),
		($3,$6,$9,'owner',$9),
		($4,$6,$9,'owner',$9),
		($5,$7,$10,'owner',$10)`,
		rmVis1, rmVis2, rmHid, rmDirectOther, rmTenB, tenA, tenB, humA1, humA2, humB1)

	now := time.Now().UTC().Truncate(time.Microsecond)
	exec(`INSERT INTO work_items(id,tenant_id,number,kind,title,description,priority,state,version,created_by_actor_id,updated_by_actor_id,archived_at) VALUES
		($1,$7,1,'task','Origin Vis','','medium','in_progress',1,$8,$8,NULL),
		($2,$7,2,'task','Work Vis','','medium','in_progress',1,$8,$8,NULL),
		($3,$7,3,'task','Unlinked Auth','','medium','in_progress',1,$9,$9,NULL),
		($4,$7,4,'task','Hidden Task','','medium','in_progress',1,$10,$10,NULL),
		($5,$7,5,'task','Archived Task','','medium','in_progress',1,$8,$8,$11),
		($6,$7,6,'task','Direct Other Task','','medium','in_progress',1,$10,$10,NULL)`,
		wiOriginVis, wiWorkVis, wiUnlinkedAuth, wiHidden, wiArchived, wiDirectOther,
		tenA, humA1, agtA1, humA2, now.Add(-time.Hour))
	exec(`INSERT INTO work_item_room_links(work_item_id,tenant_id,room_id,link_type,linked_by_actor_id) VALUES
		($1,$6,$7,'origin',$9),
		($2,$6,$8,'work',$9),
		($3,$6,$10,'origin',$11),
		($4,$6,$7,'origin',$9),
		($5,$6,$12,'origin',$11)`,
		wiOriginVis, wiWorkVis, wiHidden, wiArchived, wiDirectOther,
		tenA, rmVis1, rmVis2, humA1, rmHid, humA2, rmDirectOther)

	exec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES
		($1,$3,'Doc A1','markdown',$4,'human',$4,'human','active'),
		($2,$3,'Doc A3','markdown',$5,'human',$5,'human','active')`,
		docA1, docA3, tenA, humA1, humA2)

	// Execution contexts covering meta, alter_ego, document, empty, and other tenant.
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,room_kind,membership_epoch_id) VALUES
		($1,$7,$8,$8,'meta','active',$11,'collaboration','ep1_'||$15),
		($2,$7,$8,$8,'meta','active',$12,'collaboration','ep2_'||$15),
		($3,$7,$9,$9,'meta','active',$11,'collaboration','ep3_'||$15),
		($4,$7,$9,$9,'meta','active',$13,'collaboration','ep4_'||$15),
		($5,$7,$10,$10,'meta','active',$13,'collaboration','ep5_'||$15),
		($6,$7,$14,$14,'meta','active',$11,'collaboration','ep6_'||$15)`,
		ctxKeys[0], ctxKeys[1], ctxKeys[7], ctxKeys[8], ctxKeys[11], ctxKeys[13],
		tenA, agtA1, agtA2, agtA3, rmVis1, rmVis2, rmHid, agtA4, suffix)
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,room_kind,membership_epoch_id) VALUES
		($1,$2,$3,$3,'meta','active',$4,'collaboration','epb_'||$5)`,
		ctxKeys[14], tenB, agtB1, rmTenB, suffix)
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,document_id) VALUES
		($1,$3,$4,$4,'document','active',$6),
		($2,$3,$5,$5,'document','active',$7)`,
		ctxKeys[2], ctxKeys[12], tenA, agtA1, agtA3, docA1, docA3)
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,task_id) VALUES
		($1,$7,$8,$8,'alter_ego','active',$10),
		($2,$7,$8,$8,'alter_ego','active',$11),
		($3,$7,$8,$8,'alter_ego','active',$12),
		($4,$7,$8,$8,'alter_ego','active',$13),
		($5,$7,$9,$9,'alter_ego','active',$14),
		($6,$7,$9,$9,'alter_ego','active',$15)`,
		ctxKeys[3], ctxKeys[4], ctxKeys[5], ctxKeys[6], ctxKeys[9], ctxKeys[10],
		tenA, agtA1, agtA2, wiOriginVis, wiHidden, wiArchived, wiDirectOther, wiWorkVis, wiUnlinkedAuth)

	// 1. Agent A1: tied finished_at across contexts, failed/canceled/succeeded,
	// old (>24h) finished run, status_room_id overrides to visible & hidden rooms,
	// document run, task runs (visible, hidden, archived, direct-other).
	tTie := now.Add(-5 * time.Minute)
	runA1TieLow := "run_a1_tie_a_" + suffix
	runA1TieHigh := "run_a1_tie_z_" + suffix
	exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,visibility_title) VALUES
		($1,$10,'succeeded','{}'::jsonb,$17,$17,$17,$17,NULL,'A1 tie low'),
		($2,$11,'succeeded','{}'::jsonb,$17,$17,$17,$17,$18,'A1 tie high override v1'),
		($3,$10,'failed','{"error":"boom"}'::jsonb,$19,$19,$19,$19,$20,'A1 v1 overridden to hidden'),
		($4,$10,'canceled','{"reason":"stopped"}'::jsonb,$21,$21,$21,$21,NULL,'A1 old >24h'),
		($5,$12,'succeeded','{}'::jsonb,$22,$22,$22,$22,NULL,'A1 doc authorized'),
		($6,$13,'succeeded','{}'::jsonb,$23,$23,$23,$23,NULL,'A1 task origin vis'),
		($7,$14,'succeeded','{}'::jsonb,$24,$24,$24,$24,NULL,'A1 task hidden'),
		($8,$15,'succeeded','{}'::jsonb,$25,$25,$25,$25,$18,'A1 task archived overridden to v1'),
		($9,$16,'succeeded','{}'::jsonb,$26,$26,$26,$26,NULL,'A1 task direct other')`,
		runA1TieLow, runA1TieHigh,
		"run_a1_hid_ov_"+suffix, "run_a1_old_"+suffix, "run_a1_doc_"+suffix,
		"run_a1_tov_"+suffix, "run_a1_thd_"+suffix, "run_a1_tar_ov_"+suffix, "run_a1_tdo_"+suffix,
		ctxKeys[0], ctxKeys[1], ctxKeys[2], ctxKeys[3], ctxKeys[4], ctxKeys[5], ctxKeys[6],
		tTie, rmVis1,
		now.Add(-6*time.Minute), rmHid,
		now.Add(-30*time.Hour),
		now.Add(-7*time.Minute),
		now.Add(-8*time.Minute),
		now.Add(-9*time.Minute),
		now.Add(-10*time.Minute),
		now.Add(-11*time.Minute))

	// Link inputs to runA1TieHigh via direct local_run_id, agent_local_run_inputs,
	// duplicate overlap, NULL/empty source_message_id, and an unrelated run.
	exec(`INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,status,local_run_id) VALUES
		($1,'in_direct','{}'::jsonb,decode(repeat('11',32),'hex'),'inbox','msg_direct_'||$4,'handled',$2),
		($1,'in_link_only','{}'::jsonb,decode(repeat('22',32),'hex'),'inbox','msg_link_'||$4,'handled',NULL),
		($1,'in_both','{}'::jsonb,decode(repeat('33',32),'hex'),'inbox','msg_direct_'||$4,'handled',$2),
		($1,'in_null','{}'::jsonb,decode(repeat('44',32),'hex'),'inbox',NULL,'handled',$2),
		($1,'in_empty','{}'::jsonb,decode(repeat('55',32),'hex'),'inbox','','handled',$2),
		($3,'in_other_run','{}'::jsonb,decode(repeat('66',32),'hex'),'inbox','msg_other_'||$4,'handled',$5)`,
		ctxKeys[1], runA1TieHigh, ctxKeys[0], suffix, runA1TieLow)
	exec(`INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal) VALUES
		($1,$2,'in_link_only','initial',0),
		($1,$2,'in_both','steer',1)`, runA1TieHigh, ctxKeys[1])

	// 2. Agent A2: running run (created >24h ago so active-age invariance is tested),
	// a finished run tied on the exact same timestamp as the running run's updated_at,
	// two queued runs in the SAME context where the older-created queued run has
	// a NEWER updated_at, plus task runs (work vis + unlinked auth).
	tQ1Created := now.Add(-2 * time.Hour)
	tQ1Updated := now.Add(-1 * time.Minute) // newest updated_at despite earlier created_at!
	tQ2Created := now.Add(-1 * time.Hour)
	tQ2Updated := now.Add(-2 * time.Minute)
	tRunUpd := now.Add(-3 * time.Minute)
	exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,visibility_title) VALUES
		($1,$7,'running',NULL,$11,$12,$11,NULL,NULL,'A2 running old-created in v1'),
		($2,$8,'queued',NULL,$13,$14,NULL,NULL,$17,'A2 queued older-created newer-updated override v2'),
		($3,$8,'queued',NULL,$15,$16,NULL,NULL,NULL,'A2 queued newer-created older-updated hidden'),
		($4,$9,'succeeded','{}'::jsonb,$18,$18,$18,$18,NULL,'A2 task work vis'),
		($5,$10,'succeeded','{}'::jsonb,$19,$19,$19,$19,NULL,'A2 task unlinked auth'),
		($6,$7,'succeeded','{}'::jsonb,$12,$12,$12,$12,NULL,'A2 finished tied with running updated_at')`,
		"run_a2_run_"+suffix, "run_a2_q1_"+suffix, "run_a2_q2_"+suffix,
		"run_a2_twv_"+suffix, "run_a2_tua_"+suffix, "run_a2_tie_fin_"+suffix,
		ctxKeys[7], ctxKeys[8], ctxKeys[9], ctxKeys[10],
		now.Add(-48*time.Hour), tRunUpd,
		tQ1Created, tQ1Updated,
		tQ2Created, tQ2Updated, rmVis2,
		now.Add(-12*time.Minute), now.Add(-13*time.Minute))

	// 3. Agent A3 (unauthorized): hidden meta context overridden to visible room,
	// unauthorized doc context with NULL status_room_id (excluded), and
	// unauthorized doc context with status_room_id overridden to visible room (included!).
	// Also test tie between finished_at and a running run's updated_at on agtA3,
	// plus latest run with empty room_id (document context) verifying
	// RoomHasActiveRuns stays false even when other active runs exist.
	exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,visibility_title) VALUES
		($1,$4,'succeeded','{}'::jsonb,$6,$6,$6,$6,$7,'A3 hidden meta override v2'),
		($2,$5,'succeeded','{}'::jsonb,$8,$8,$8,$8,NULL,'A3 doc unauthorized excluded'),
		($3,$5,'succeeded','{}'::jsonb,$9,$9,$9,$9,$7,'A3 doc unauthorized override v2')`,
		"run_a3_meta_ov_"+suffix, "run_a3_doc_no_"+suffix, "run_a3_doc_ov_"+suffix,
		ctxKeys[11], ctxKeys[12],
		now.Add(-14*time.Minute), rmVis2,
		now.Add(-1*time.Minute), now.Add(-16*time.Minute))

	// 4. Tenant B active running run (must never leak into Tenant A queries).
	exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,visibility_title) VALUES
		($1,$2,'running',NULL,$3,$3,$3,NULL,$4,'Tenant B running')`,
		"run_b1_run_"+suffix, ctxKeys[14], now.Add(-30*time.Second), rmTenB)

	reader := newPostgresReader(pool, nil, nil)

	// Verify LatestSettledAgentRun + NodeSucceeded parity across all agents & tenants.
	for _, tc := range []struct {
		name    string
		tenant  string
		agentID string
	}{
		{"settled_tie_and_room_active_from_other_agent", tenA, agtA1},
		{"queued_updated_at_beats_created_at_and_running", tenA, agtA2},
		{"unauthorized_agent_override", tenA, agtA3},
		{"empty_context_zero_runs", tenA, agtA4},
		{"no_contexts_at_all", tenA, agtA5},
		{"tenant_b_isolation", tenB, agtB1},
		{"cross_tenant_mismatch", tenB, agtA1},
	} {
		t.Run("LatestSettledAgentRun/"+tc.name, func(t *testing.T) {
			want, err := runBaselineLatestSettledAgentRun(ctx, pool, tc.tenant, tc.agentID)
			if err != nil {
				t.Fatalf("baseline LatestSettledAgentRun: %v", err)
			}
			got, err := reader.LatestSettledAgentRun(ctx, tc.tenant, tc.agentID)
			if err != nil {
				t.Fatalf("refactored LatestSettledAgentRun: %v", err)
			}
			sort.Strings(got.SourceMessageIDs)
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("LatestSettledAgentRun mismatch:\n got: %+v\nwant: %+v", got, want)
			}

			wantDone, err := runBaselineNodeSucceededAgent(ctx, pool, tc.tenant, tc.agentID)
			if err != nil {
				t.Fatalf("baseline NodeSucceeded: %v", err)
			}
			gotDone, err := reader.NodeSucceeded(ctx, tc.tenant, AgentNodeID(tc.agentID))
			if err != nil {
				t.Fatalf("refactored NodeSucceeded: %v", err)
			}
			if gotDone != wantDone {
				t.Fatalf("NodeSucceeded mismatch: got=%v want=%v", gotDone, wantDone)
			}
		})
	}

	// Spot-check key invariants on agtA1 and agtA3 explicitly:
	// - agtA1: tie-breaker picked runA1TieHigh, roomActive is true (agtA2 running in rmVis1),
	//   and both direct + linked inputs were observed and deduplicated.
	// - agtA3: latest run is in document context with empty room_id -> RoomHasActiveRuns is false.
	gotA1, err := reader.LatestSettledAgentRun(ctx, tenA, agtA1)
	if err != nil {
		t.Fatalf("LatestSettledAgentRun(agtA1): %v", err)
	}
	if gotA1.RunID != runA1TieHigh || gotA1.RoomID != rmVis1 || gotA1.AgentHasActiveRuns || !gotA1.RoomHasActiveRuns {
		t.Fatalf("unexpected agtA1 settled run state: %+v", gotA1)
	}
	wantMsgs := []string{"msg_direct_" + suffix, "msg_link_" + suffix}
	sort.Strings(wantMsgs)
	if !reflect.DeepEqual(gotA1.SourceMessageIDs, wantMsgs) {
		t.Fatalf("unexpected agtA1 SourceMessageIDs: got=%v want=%v", gotA1.SourceMessageIDs, wantMsgs)
	}
	gotA3, err := reader.LatestSettledAgentRun(ctx, tenA, agtA3)
	if err != nil {
		t.Fatalf("LatestSettledAgentRun(agtA3): %v", err)
	}
	if gotA3.RunID != "run_a3_doc_no_"+suffix || gotA3.RoomID != "" || gotA3.RoomHasActiveRuns {
		t.Fatalf("unexpected agtA3 empty-room settled run state: %+v", gotA3)
	}

	// Verify CountLiveRunningOnTarget parity across rooms (including overrides,
	// fallback, hidden, and cross-tenant isolation).
	for _, tc := range []struct {
		tenant string
		roomID string
	}{
		{tenA, rmVis1},
		{tenA, rmVis2},
		{tenA, rmHid},
		{tenA, rmTenB},
		{tenB, rmTenB},
		{tenB, rmVis1},
	} {
		want, err := runBaselineCountLiveRunningRoom(ctx, pool, tc.tenant, tc.roomID)
		if err != nil {
			t.Fatalf("baseline CountLiveRunningOnTarget(%s,%s): %v", tc.tenant, tc.roomID, err)
		}
		got, err := reader.CountLiveRunningOnTarget(ctx, tc.tenant, HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: tc.roomID})
		if err != nil {
			t.Fatalf("refactored CountLiveRunningOnTarget(%s,%s): %v", tc.tenant, tc.roomID, err)
		}
		if got != want {
			t.Fatalf("CountLiveRunningOnTarget(%s,%s) mismatch: got=%d want=%d", tc.tenant, tc.roomID, got, want)
		}
	}

	// Verify loadRecentRuns exact row-by-row parity across multiple scope shapes.
	allAgentsA := []string{agtA1, agtA2, agtA3, agtA4, agtA5}
	authAgentsA := []string{agtA1, agtA2}
	for _, tc := range []struct {
		name       string
		scope      Scope
		agents     []string
		rooms      []string
		authAgents []string
	}{
		{
			name:       "full_visible_scope",
			scope:      Scope{TenantID: tenA, AccountID: humA1, HumanActorID: humA1},
			agents:     allAgentsA,
			rooms:      []string{rmVis1, rmVis2},
			authAgents: authAgentsA,
		},
		{
			name:       "single_room_subset",
			scope:      Scope{TenantID: tenA, AccountID: humA1, HumanActorID: humA1},
			agents:     allAgentsA,
			rooms:      []string{rmVis2},
			authAgents: authAgentsA,
		},
		{
			name:       "empty_visible_rooms",
			scope:      Scope{TenantID: tenA, AccountID: humA1, HumanActorID: humA1},
			agents:     allAgentsA,
			rooms:      []string{},
			authAgents: authAgentsA,
		},
		{
			name:       "empty_authorized_agents",
			scope:      Scope{TenantID: tenA, AccountID: humA1, HumanActorID: humA1},
			agents:     allAgentsA,
			rooms:      []string{rmVis1, rmVis2},
			authAgents: []string{},
		},
		{
			name:       "other_human_different_task_visibility",
			scope:      Scope{TenantID: tenA, AccountID: humA2, HumanActorID: humA2},
			agents:     allAgentsA,
			rooms:      []string{rmHid, rmDirectOther},
			authAgents: []string{agtA3},
		},
		{
			name:       "tenant_b_isolation",
			scope:      Scope{TenantID: tenB, AccountID: humB1, HumanActorID: humB1},
			agents:     []string{agtB1, agtA1},
			rooms:      []string{rmTenB, rmVis1},
			authAgents: []string{agtB1},
		},
	} {
		t.Run("loadRecentRuns/"+tc.name, func(t *testing.T) {
			want, err := runBaselineLoadRecentRuns(ctx, pool, tc.scope, tc.agents, tc.rooms, tc.authAgents, now)
			if err != nil {
				t.Fatalf("baseline loadRecentRuns: %v", err)
			}
			got, err := reader.loadRecentRuns(ctx, tc.scope, tc.agents, tc.rooms, tc.authAgents, now)
			if err != nil {
				t.Fatalf("refactored loadRecentRuns: %v", err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("loadRecentRuns mismatch (got=%d rows, want=%d rows):\n got: %+v\nwant: %+v", len(got), len(want), got, want)
			}
		})
	}

	// Verify exact LIMIT 400 truncation + ordering parity when > 400 recent runs match.
	exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,visibility_title)
		SELECT format('run_lim_%04s_%s', g, $2::text),
		       $1::text,
		       'succeeded',
		       '{}'::jsonb,
		       $3::timestamptz - (g * interval '1 second'),
		       $3::timestamptz - (g * interval '1 second'),
		       $3::timestamptz - (g * interval '1 second'),
		       $3::timestamptz - (g * interval '1 second'),
		       NULL,
		       format('Limit %s', g)
		FROM generate_series(1, 420) g`, ctxKeys[0], suffix, now.Add(-20*time.Minute))

	scopeA1 := Scope{TenantID: tenA, AccountID: humA1, HumanActorID: humA1}
	wantLim, err := runBaselineLoadRecentRuns(ctx, pool, scopeA1, allAgentsA, []string{rmVis1, rmVis2}, authAgentsA, now)
	if err != nil {
		t.Fatalf("baseline loadRecentRuns limit 400: %v", err)
	}
	gotLim, err := reader.loadRecentRuns(ctx, scopeA1, allAgentsA, []string{rmVis1, rmVis2}, authAgentsA, now)
	if err != nil {
		t.Fatalf("refactored loadRecentRuns limit 400: %v", err)
	}
	if len(gotLim) != 400 || !reflect.DeepEqual(gotLim, wantLim) {
		t.Fatalf("loadRecentRuns limit-400 mismatch: got=%d want=%d", len(gotLim), len(wantLim))
	}
}

// TestLoaderQueriesPostgresPlanAvoidsFullScans seeds realistic multi-tenant
// scale (450 rooms, 3,450 execution contexts, 12,000 local runs) inside an
// isolated test prefix and verifies via PostgreSQL EXPLAIN (ANALYZE, BUFFERS,
// FORMAT JSON) that LatestSettledAgentRun, loadRecentRuns, NodeSucceeded, and
// CountLiveRunningOnTarget execute with zero Seq Scan on agent_local_runs and
// zero Seq Scan on agent_execution_contexts, while matching baseline SQL
// row-for-row.
func TestLoaderQueriesPostgresPlanAvoidsFullScans(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("p%012x", time.Now().UnixNano()&0xffffffffffff)
	tenPrefix := "ten_" + suffix + "_"
	ctxPrefix := "ctx_" + suffix + "_"

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}
	defer func() {
		_, _ = pool.Exec(ctx, "DELETE FROM agent_local_run_inputs WHERE context_key LIKE $1", ctxPrefix+"%")
		_, _ = pool.Exec(ctx, "DELETE FROM agent_runtime_inputs WHERE context_key LIKE $1", ctxPrefix+"%")
		_, _ = pool.Exec(ctx, "DELETE FROM agent_local_runs WHERE context_key LIKE $1", ctxPrefix+"%")
		_, _ = pool.Exec(ctx, "DELETE FROM agent_execution_contexts WHERE context_key LIKE $1", ctxPrefix+"%")
		for _, tbl := range []string{
			"work_item_room_links",
			"work_item_assignments",
			"work_items",
			"room_member_states",
			"room_members",
			"rooms",
			"agent_registrations",
			"actors",
		} {
			_, _ = pool.Exec(ctx, "DELETE FROM "+tbl+" WHERE tenant_id LIKE $1", tenPrefix+"%")
		}
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id LIKE $1", "hum_"+suffix+"_%")
	}()

	// Seed 5 tenants, 450 rooms, 3,450 agent_execution_contexts, 12,000 agent_local_runs.
	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO accounts (id, email, password_hash)
SELECT format('hum_%s_%s_%s', $2::text, ts.t_idx, g), format('hum_%s_%s_%s@example.com', $2::text, ts.t_idx, g), 'x'
FROM tenant_specs ts, generate_series(1, ts.n_humans) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT format('hum_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, 'human', format('Human %s', g), format('hum_%s_%s_%s', $2::text, ts.t_idx, g), NULL
FROM tenant_specs ts, generate_series(1, ts.n_humans) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT format('agt_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, 'agent', format('Agent %s', g), NULL, format('agt-%s-%s-%s', $2::text, ts.t_idx, g)
FROM tenant_specs ts, generate_series(1, ts.n_agents) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO agent_registrations (
    actor_id, tenant_id, agent_management_id, status, instructions,
    runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
)
SELECT format('agt_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, format('agt_%s_%s_%s', $2::text, ts.t_idx, g),
       'active', 'Test', 'test-model', format('hum_%s_%s_1', $2::text, ts.t_idx), 'comp_p', 'codex', 'grant_p'
FROM tenant_specs ts, generate_series(1, ts.n_agents) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
SELECT format('rm_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, format('Room %s', g), format('hum_%s_%s_1', $2::text, ts.t_idx)
FROM tenant_specs ts, generate_series(1, ts.n_rooms) g`, tenPrefix, suffix)

	exec(`
INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
SELECT r.id, r.tenant_id, r.created_by_actor_id, 'owner', r.created_by_actor_id
FROM rooms r WHERE r.tenant_id LIKE $1::text`, tenPrefix+"%")

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO work_items (
    id, tenant_id, number, kind, title, description, priority, state, version,
    created_by_actor_id, updated_by_actor_id
)
SELECT format('wi_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, g, 'task', format('Task %s', g), '',
       'medium', 'in_progress', 1, format('hum_%s_%s_1', $2::text, ts.t_idx), format('hum_%s_%s_1', $2::text, ts.t_idx)
FROM tenant_specs ts, generate_series(1, ts.n_tasks) g`, tenPrefix, suffix)

	exec(`
WITH meta_pairs AS (
    SELECT ($1::text || '1')::text AS tid,
           format('agt_%s_1_%s', $2::text, a) AS agent_id,
           format('rm_%s_1_%s', $2::text, ((a * 7 + r) % 300) + 1) AS room_id
    FROM generate_series(1, 40) a, generate_series(1, 50) r
    UNION ALL
    SELECT ($1::text || ts.t_idx::text)::text AS tid,
           format('agt_%s_%s_%s', $2::text, ts.t_idx, a) AS agent_id,
           format('rm_%s_%s_%s', $2::text, ts.t_idx, ((a * 3 + r) % ts.n_rooms) + 1) AS room_id
    FROM (VALUES (2, 38), (3, 38), (4, 37), (5, 37)) AS ts(t_idx, n_rooms),
         generate_series(1, 15) a, generate_series(1, 17) r
    WHERE (a - 1) * 17 + r <= 250
)
INSERT INTO agent_execution_contexts (
    context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    target_residency, room_id, room_kind, membership_epoch_id
)
SELECT format('%smeta_%s_%s', $3::text, agent_id, room_id), tid, agent_id, agent_id,
       'meta', 'active', room_id, 'collaboration', format('ep_%s_%s', agent_id, room_id)
FROM meta_pairs
ON CONFLICT DO NOTHING`, tenPrefix, suffix, ctxPrefix)

	exec(`
WITH task_pairs AS (
    SELECT ($1::text || '1')::text AS tid,
           format('agt_%s_1_%s', $2::text, ((g - 1) % 40) + 1) AS agent_id,
           format('wi_%s_1_%s', $2::text, ((g - 1) % 100) + 1) AS task_id
    FROM generate_series(1, 250) g
    UNION ALL
    SELECT ($1::text || ts.t_idx::text)::text AS tid,
           format('agt_%s_%s_%s', $2::text, ts.t_idx, ((g - 1) % 15) + 1) AS agent_id,
           format('wi_%s_%s_%s', $2::text, ts.t_idx, ((g - 1) % 25) + 1) AS task_id
    FROM (VALUES (2), (3), (4), (5)) AS ts(t_idx), generate_series(1, 50) g
)
INSERT INTO agent_execution_contexts (
    context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    target_residency, task_id
)
SELECT format('%stask_%s_%s', $3::text, agent_id, task_id), tid, agent_id, agent_id,
       'alter_ego', 'active', task_id
FROM task_pairs
ON CONFLICT DO NOTHING`, tenPrefix, suffix, ctxPrefix)

	exec(`
WITH numbered_ctx AS (
    SELECT context_key, tenant_id, room_id,
           row_number() OVER (ORDER BY context_key) AS rn,
           count(*) OVER () AS total_ctx
    FROM agent_execution_contexts
    WHERE context_key LIKE $1::text
),
run_specs AS (
    SELECT g,
           CASE
               WHEN g <= 25 THEN 'running'
               WHEN g <= 60 THEN 'queued'
               WHEN g % 10 = 0 THEN 'failed'
               WHEN g % 25 = 0 THEN 'canceled'
               ELSE 'succeeded'
           END AS status,
           CASE
               WHEN g <= 60 THEN g
               WHEN g <= 2060 THEN ((g - 61) % 80) + 1
               ELSE ((g - 1) % (SELECT total_ctx FROM numbered_ctx LIMIT 1)) + 1
           END AS ctx_rn,
           CASE
               WHEN g <= 25 THEN now() - (g * interval '10 seconds')
               WHEN g <= 60 THEN now() - (g * interval '15 seconds')
               WHEN g <= 660 THEN now() - (((g - 60) * 140) * interval '1 second')
               ELSE now() - interval '25 hours' - (((g - 660) * 200) * interval '1 second')
           END AS base_ts
    FROM generate_series(1, 12000) g
)
INSERT INTO agent_local_runs (
    run_id, context_key, status, terminal, created_at, updated_at,
    started_at, finished_at, status_room_id, visibility_title
)
SELECT format('run_%s_%06s', $2::text, rs.g),
       nc.context_key,
       rs.status,
       CASE
           WHEN rs.status IN ('succeeded', 'failed', 'canceled') THEN '{}'::jsonb
           ELSE NULL
       END,
       rs.base_ts - interval '5 seconds',
       rs.base_ts,
       CASE WHEN rs.status <> 'queued' THEN rs.base_ts - interval '3 seconds' ELSE NULL END,
       CASE WHEN rs.status IN ('succeeded', 'failed', 'canceled') THEN rs.base_ts ELSE NULL END,
       CASE
           WHEN nc.room_id IS NOT NULL AND rs.g % 3 = 0 THEN nc.room_id
           ELSE NULL
       END,
       format('Run %s', rs.g)
FROM run_specs rs
JOIN numbered_ctx nc ON nc.rn = rs.ctx_rn`, ctxPrefix+"%", suffix)

	exec(`ANALYZE agent_execution_contexts, agent_local_runs, agent_runtime_inputs, agent_local_run_inputs`)

	ten1 := tenPrefix + "1"
	ten2 := tenPrefix + "2"
	agt1 := fmt.Sprintf("agt_%s_1_1", suffix)
	agt2 := fmt.Sprintf("agt_%s_2_1", suffix)
	hum1 := fmt.Sprintf("hum_%s_1_1", suffix)
	hum2 := fmt.Sprintf("hum_%s_2_1", suffix)
	rm1 := fmt.Sprintf("rm_%s_1_1", suffix)

	t1Agents := make([]string, 10)
	for i := range t1Agents {
		t1Agents[i] = fmt.Sprintf("agt_%s_1_%d", suffix, i+1)
	}
	t1Rooms := make([]string, 30)
	for i := range t1Rooms {
		t1Rooms[i] = fmt.Sprintf("rm_%s_1_%d", suffix, i+1)
	}
	t2Agents := make([]string, 5)
	for i := range t2Agents {
		t2Agents[i] = fmt.Sprintf("agt_%s_2_%d", suffix, i+1)
	}
	t2Rooms := make([]string, 10)
	for i := range t2Rooms {
		t2Rooms[i] = fmt.Sprintf("rm_%s_2_%d", suffix, i+1)
	}

	now := time.Now().UTC()
	cutoff := now.Add(-24 * time.Hour)
	reader := newPostgresReader(pool, nil, nil)

	// 1. Verify full-scale row-by-row equivalence on seeded 12,000-run dataset.
	for _, pair := range []struct {
		tenant  string
		agentID string
	}{
		{ten1, agt1},
		{ten2, agt2},
	} {
		want, err := runBaselineLatestSettledAgentRun(ctx, pool, pair.tenant, pair.agentID)
		if err != nil {
			t.Fatalf("baseline LatestSettledAgentRun(%s,%s): %v", pair.tenant, pair.agentID, err)
		}
		got, err := reader.LatestSettledAgentRun(ctx, pair.tenant, pair.agentID)
		if err != nil {
			t.Fatalf("LatestSettledAgentRun(%s,%s): %v", pair.tenant, pair.agentID, err)
		}
		sort.Strings(got.SourceMessageIDs)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("scale LatestSettledAgentRun(%s,%s) mismatch:\n got: %+v\nwant: %+v", pair.tenant, pair.agentID, got, want)
		}
	}

	for _, sc := range []struct {
		name   string
		scope  Scope
		agents []string
		rooms  []string
	}{
		{"ten1_10x30", Scope{TenantID: ten1, AccountID: hum1, HumanActorID: hum1}, t1Agents, t1Rooms},
		{"ten2_5x10", Scope{TenantID: ten2, AccountID: hum2, HumanActorID: hum2}, t2Agents, t2Rooms},
	} {
		want, err := runBaselineLoadRecentRuns(ctx, pool, sc.scope, sc.agents, sc.rooms, sc.agents, now)
		if err != nil {
			t.Fatalf("baseline loadRecentRuns(%s): %v", sc.name, err)
		}
		got, err := reader.loadRecentRuns(ctx, sc.scope, sc.agents, sc.rooms, sc.agents, now)
		if err != nil {
			t.Fatalf("loadRecentRuns(%s): %v", sc.name, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("scale loadRecentRuns(%s) mismatch: got=%d want=%d", sc.name, len(got), len(want))
		}
	}

	// 2. Verify PostgreSQL EXPLAIN plans avoid Seq Scan on agent_local_runs and
	// agent_execution_contexts across all four refactored queries.
	for _, tc := range []struct {
		name string
		sql  string
		args []any
	}{
		{
			name: "LatestSettledAgentRun_ten1",
			sql:  latestSettledAgentRunQuery,
			args: []any{ten1, agt1},
		},
		{
			name: "LatestSettledAgentRun_ten2",
			sql:  latestSettledAgentRunQuery,
			args: []any{ten2, agt2},
		},
		{
			name: "loadRecentRuns_ten1_10x30",
			sql:  loadRecentRunsQuery(),
			args: []any{ten1, t1Agents, t1Rooms, hum1, cutoff, t1Agents},
		},
		{
			name: "loadRecentRuns_ten2_5x10",
			sql:  loadRecentRunsQuery(),
			args: []any{ten2, t2Agents, t2Rooms, hum2, cutoff, t2Agents},
		},
		{
			name: "NodeSucceeded_agent",
			sql:  nodeSucceededAgentQuery,
			args: []any{ten1, agt1},
		},
		{
			name: "CountLiveRunningOnTarget_room",
			sql:  countLiveRunningOnRoomQuery,
			args: []any{ten1, rm1},
		},
	} {
		t.Run("EXPLAIN/"+tc.name, func(t *testing.T) {
			for _, mode := range []string{"", "force_generic_plan"} {
				env, err := runExplainJSONWithPlanCacheMode(ctx, pool, mode, tc.sql, tc.args...)
				if err != nil {
					t.Fatalf("EXPLAIN %s (mode=%q): %v", tc.name, mode, err)
				}
				var seqScans []string
				collectSeqScanRelations(env.Plan, &seqScans)
				for _, rel := range seqScans {
					if rel == "agent_local_runs" || rel == "agent_execution_contexts" {
						planJSON, _ := json.MarshalIndent(env.Plan, "", "  ")
						t.Fatalf("%s (mode=%q) performed forbidden Seq Scan on %s (all seq scans: %s, exec=%.3fms, hits=%d)\nplan:\n%s",
							tc.name, mode, rel, strings.Join(seqScans, ","), env.ExecutionTime, env.Plan.SharedHit, string(planJSON))
					}
				}
			}
		})
	}
}
