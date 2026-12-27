package opscanvas

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

var loaderPostgresSuite testdb.Suite

func TestMain(m *testing.M) { os.Exit(loaderPostgresSuite.Run(m)) }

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

func runBaselineCountLiveRunningAgent(ctx context.Context, pool *pgxpool.Pool, tenantID, agentActorID string) (int, error) {
	var count int64
	err := pool.QueryRow(ctx, `
SELECT count(*)::bigint
FROM agent_local_runs run
JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
WHERE ctx.tenant_id = $1
  AND ctx.agent_actor_id = $2
  AND run.status = 'running'`,
		tenantID, agentActorID).Scan(&count)
	return int(count), err
}

// TestLoaderQueriesSemanticEquivalencePostgres verifies exact semantic parity
// between the indexed loader queries and baseline SQL inside an isolated
// database.Suite clone across edge cases: NULL finished_at, timestamp ties,
// multiple queued runs with distinct updated_at/created_at, status_room_id
// overrides vs context.room_id fallback, empty meta room_id and alter_ego
// task_id fallbacks, document/task/meta contexts, direct vs linked inputs,
// multi-tenant isolation, empty contexts, and the 400-row limit boundary.
func TestLoaderQueriesSemanticEquivalencePostgres(t *testing.T) {
	pool := loaderPostgresSuite.Pool(t)
	ctx := t.Context()

	suffix := fmt.Sprintf("%016x", time.Now().UnixNano())
	tenA := "ten_leqa_" + suffix
	tenB := "ten_leqb_" + suffix
	humA1 := "hum_a1_" + suffix
	humA2 := "hum_a2_" + suffix
	humB1 := "hum_b1_" + suffix
	agtA1 := "agt_a1_" + suffix // settled + tied finished_at + linked inputs + empty-id fallbacks
	agtA2 := "agt_a2_" + suffix // running + queued with updated_at != created_at + overrides
	agtA3 := "agt_a3_" + suffix // unauthorized agent with doc/task/override + empty-id contexts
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
		"ctx_a1_v1_" + suffix,         // 0: meta rmVis1
		"ctx_a1_v2_" + suffix,         // 1: meta rmVis2
		"ctx_a1_doc_" + suffix,        // 2: document docA1
		"ctx_a1_tov_" + suffix,        // 3: alter_ego wiOriginVis
		"ctx_a1_thd_" + suffix,        // 4: alter_ego wiHidden
		"ctx_a1_tar_" + suffix,        // 5: alter_ego wiArchived
		"ctx_a1_tdo_" + suffix,        // 6: alter_ego wiDirectOther
		"ctx_a2_v1_" + suffix,         // 7: meta rmVis1
		"ctx_a2_hd_" + suffix,         // 8: meta rmHid
		"ctx_a2_twv_" + suffix,        // 9: alter_ego wiWorkVis
		"ctx_a2_tua_" + suffix,        // 10: alter_ego wiUnlinkedAuth
		"ctx_a3_hd_" + suffix,         // 11: meta rmHid
		"ctx_a3_doc_" + suffix,        // 12: document docA3
		"ctx_a4_empty_" + suffix,      // 13: meta rmVis1 (zero runs)
		"ctx_b1_tb_" + suffix,         // 14: tenant B meta
		"ctx_a1_meta_empty_" + suffix, // 15: meta with empty room_id (authorized agent)
		"ctx_a3_meta_empty_" + suffix, // 16: meta with empty room_id (unauthorized agent)
		"ctx_a1_task_empty_" + suffix, // 17: alter_ego with empty task_id (authorized agent)
		"ctx_a3_task_empty_" + suffix, // 18: alter_ego with empty task_id (unauthorized agent)
	}

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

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

	// Include a schema-permitted empty room id ('') to verify meta empty-room fallback parity.
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id) VALUES
		($1,$6,'Vis 1',$8,NULL,NULL),
		($2,$6,'Vis 2',$8,NULL,NULL),
		($3,$6,'Hidden',$9,NULL,NULL),
		($4,$6,'Direct Other',$9,$9,$11),
		($5,$7,'Ten B Room',$10,NULL,NULL),
		('',$6,'Empty Room ID',$8,NULL,NULL)`,
		rmVis1, rmVis2, rmHid, rmDirectOther, rmTenB, tenA, tenB, humA1, humA2, humB1, agtA3)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$6,$8,'owner',$8),
		($2,$6,$8,'owner',$8),
		($3,$6,$9,'owner',$9),
		($4,$6,$9,'owner',$9),
		($5,$7,$10,'owner',$10)`,
		rmVis1, rmVis2, rmHid, rmDirectOther, rmTenB, tenA, tenB, humA1, humA2, humB1)

	now := time.Now().UTC().Truncate(time.Microsecond)
	// Include a schema-permitted empty work_item id ('') to verify alter_ego empty-task fallback parity.
	exec(`INSERT INTO work_items(id,tenant_id,number,kind,title,description,priority,state,version,created_by_actor_id,updated_by_actor_id,archived_at) VALUES
		($1,$7,1,'task','Origin Vis','','medium','in_progress',1,$8,$8,NULL),
		($2,$7,2,'task','Work Vis','','medium','in_progress',1,$8,$8,NULL),
		($3,$7,3,'task','Unlinked Auth','','medium','in_progress',1,$9,$9,NULL),
		($4,$7,4,'task','Hidden Task','','medium','in_progress',1,$10,$10,NULL),
		($5,$7,5,'task','Archived Task','','medium','in_progress',1,$8,$8,$11),
		($6,$7,6,'task','Direct Other Task','','medium','in_progress',1,$10,$10,NULL),
		('',$7,7,'task','Empty Task ID','','medium','in_progress',1,$10,$10,NULL)`,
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

	// Execution contexts covering meta (including empty room_id), alter_ego
	// (including empty task_id), document, empty, and other tenant.
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,room_kind,membership_epoch_id) VALUES
		($1,$9,$10,$10,'meta','active',$13,'collaboration','ep1_'||$17),
		($2,$9,$10,$10,'meta','active',$14,'collaboration','ep2_'||$17),
		($3,$9,$11,$11,'meta','active',$13,'collaboration','ep3_'||$17),
		($4,$9,$11,$11,'meta','active',$15,'collaboration','ep4_'||$17),
		($5,$9,$12,$12,'meta','active',$15,'collaboration','ep5_'||$17),
		($6,$9,$16,$16,'meta','active',$13,'collaboration','ep6_'||$17),
		($7,$9,$10,$10,'meta','active','','collaboration','ep7_'||$17),
		($8,$9,$12,$12,'meta','active','','collaboration','ep8_'||$17)`,
		ctxKeys[0], ctxKeys[1], ctxKeys[7], ctxKeys[8], ctxKeys[11], ctxKeys[13], ctxKeys[15], ctxKeys[16],
		tenA, agtA1, agtA2, agtA3, rmVis1, rmVis2, rmHid, agtA4, suffix)
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,room_kind,membership_epoch_id) VALUES
		($1,$2,$3,$3,'meta','active',$4,'collaboration','epb_'||$5)`,
		ctxKeys[14], tenB, agtB1, rmTenB, suffix)
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,document_id) VALUES
		($1,$3,$4,$4,'document','active',$6),
		($2,$3,$5,$5,'document','active',$7)`,
		ctxKeys[2], ctxKeys[12], tenA, agtA1, agtA3, docA1, docA3)
	exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,task_id) VALUES
		($1,$9,$10,$10,'alter_ego','active',$13),
		($2,$9,$10,$10,'alter_ego','active',$14),
		($3,$9,$10,$10,'alter_ego','active',$15),
		($4,$9,$10,$10,'alter_ego','active',$16),
		($5,$9,$11,$11,'alter_ego','active',$17),
		($6,$9,$11,$11,'alter_ego','active',$18),
		($7,$9,$10,$10,'alter_ego','active',''),
		($8,$9,$12,$12,'alter_ego','active','')`,
		ctxKeys[3], ctxKeys[4], ctxKeys[5], ctxKeys[6], ctxKeys[9], ctxKeys[10], ctxKeys[17], ctxKeys[18],
		tenA, agtA1, agtA2, agtA3, wiOriginVis, wiHidden, wiArchived, wiDirectOther, wiWorkVis, wiUnlinkedAuth)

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

	// Empty meta room_id and empty alter_ego task_id finished runs across both
	// authorized (agtA1) and unauthorized (agtA3) agents, with NULL, visible,
	// and hidden status_room_id overrides.
	runA1EmptyMetaFallback := "run_a1_emeta_fb_" + suffix
	runA1EmptyMetaOverride := "run_a1_emeta_ov_" + suffix
	runA3EmptyMetaExcluded := "run_a3_emeta_no_" + suffix
	runA3EmptyMetaOverride := "run_a3_emeta_ov_" + suffix
	runA1EmptyTaskFallback := "run_a1_etask_fb_" + suffix
	runA1EmptyTaskOverride := "run_a1_etask_ov_" + suffix
	runA3EmptyTaskExcluded := "run_a3_etask_no_" + suffix
	runA3EmptyTaskOverride := "run_a3_etask_ov_" + suffix
	exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,visibility_title) VALUES
		($1,$9,'succeeded','{}'::jsonb,$13,$13,$13,$13,NULL,'A1 empty meta authorized fallback'),
		($2,$9,'succeeded','{}'::jsonb,$14,$14,$14,$14,$21,'A1 empty meta override v1'),
		($3,$10,'succeeded','{}'::jsonb,$15,$15,$15,$15,NULL,'A3 empty meta unauthorized excluded'),
		($4,$10,'succeeded','{}'::jsonb,$16,$16,$16,$16,$21,'A3 empty meta override v1'),
		($5,$11,'succeeded','{}'::jsonb,$17,$17,$17,$17,NULL,'A1 empty task authorized fallback'),
		($6,$11,'succeeded','{}'::jsonb,$18,$18,$18,$18,$22,'A1 empty task override hid'),
		($7,$12,'succeeded','{}'::jsonb,$19,$19,$19,$19,NULL,'A3 empty task unauthorized excluded'),
		($8,$12,'succeeded','{}'::jsonb,$20,$20,$20,$20,$21,'A3 empty task override v1')`,
		runA1EmptyMetaFallback, runA1EmptyMetaOverride, runA3EmptyMetaExcluded, runA3EmptyMetaOverride,
		runA1EmptyTaskFallback, runA1EmptyTaskOverride, runA3EmptyTaskExcluded, runA3EmptyTaskOverride,
		ctxKeys[15], ctxKeys[16], ctxKeys[17], ctxKeys[18],
		now.Add(-21*time.Minute), now.Add(-22*time.Minute), now.Add(-23*time.Minute), now.Add(-24*time.Minute),
		now.Add(-25*time.Minute), now.Add(-26*time.Minute), now.Add(-27*time.Minute), now.Add(-28*time.Minute),
		rmVis1, rmHid)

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
	tQ1Updated := now.Add(-1 * time.Minute)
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
	// unauthorized doc context with status_room_id overridden to visible room (included).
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

	// Spot-check key invariants on agtA1 and agtA3 explicitly.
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

	// Verify CountLiveRunningOnTarget parity across rooms.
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

	// Verify CountLiveRunningOnTarget parity across agents and cross-tenant isolation.
	for _, tc := range []struct {
		tenant  string
		agentID string
	}{
		{tenA, agtA1},
		{tenA, agtA2},
		{tenA, agtA3},
		{tenA, agtA4},
		{tenA, agtA5},
		{tenA, agtB1},
		{tenB, agtB1},
		{tenB, agtA2},
	} {
		want, err := runBaselineCountLiveRunningAgent(ctx, pool, tc.tenant, tc.agentID)
		if err != nil {
			t.Fatalf("baseline CountLiveRunningOnTarget(agent %s,%s): %v", tc.tenant, tc.agentID, err)
		}
		got, err := reader.CountLiveRunningOnTarget(ctx, tc.tenant, HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: tc.agentID})
		if err != nil {
			t.Fatalf("refactored CountLiveRunningOnTarget(agent %s,%s): %v", tc.tenant, tc.agentID, err)
		}
		if got != want {
			t.Fatalf("CountLiveRunningOnTarget(agent %s,%s) mismatch: got=%d want=%d", tc.tenant, tc.agentID, got, want)
		}
	}

	// Verify loadRecentRuns exact row-by-row parity across multiple scope shapes,
	// including empty room_id/task_id fallback and empty string in visibleRoomIDs.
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
			name:       "empty_string_in_visible_rooms",
			scope:      Scope{TenantID: tenA, AccountID: humA1, HumanActorID: humA1},
			agents:     allAgentsA,
			rooms:      []string{"", rmVis1},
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

	// Explicitly assert that empty meta room_id and empty alter_ego task_id
	// authorized fallbacks and visible overrides appear once, while unauthorized
	// non-overridden empty-id runs and hidden overrides are excluded.
	scopeA1 := Scope{TenantID: tenA, AccountID: humA1, HumanActorID: humA1}
	gotEmptyCheck, err := reader.loadRecentRuns(ctx, scopeA1, allAgentsA, []string{"", rmVis1, rmVis2}, authAgentsA, now)
	if err != nil {
		t.Fatalf("loadRecentRuns empty-id spot check: %v", err)
	}
	seenCounts := make(map[string]int, len(gotEmptyCheck))
	for _, r := range gotEmptyCheck {
		seenCounts[r.RunID]++
	}
	for _, wantPresent := range []string{
		runA1EmptyMetaFallback,
		runA1EmptyMetaOverride,
		runA3EmptyMetaOverride,
		runA1EmptyTaskFallback,
		runA3EmptyTaskOverride,
	} {
		if seenCounts[wantPresent] != 1 {
			t.Fatalf("expected run %s exactly once, got %d", wantPresent, seenCounts[wantPresent])
		}
	}
	for _, wantAbsent := range []string{
		runA3EmptyMetaExcluded,
		runA1EmptyTaskOverride,
		runA3EmptyTaskExcluded,
	} {
		if seenCounts[wantAbsent] != 0 {
			t.Fatalf("expected run %s absent, got %d", wantAbsent, seenCounts[wantAbsent])
		}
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
