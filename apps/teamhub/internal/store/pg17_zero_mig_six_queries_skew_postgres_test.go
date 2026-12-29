package store_test

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func zm6MedianExplain(
	t *testing.T, conn *pgxpool.Conn, mode, stmt string,
	types []string, sqlText string, args []any, warmup int,
) zm6ExplainStats {
	t.Helper()
	ctx := t.Context()
	runs := make([]zm6ExplainStats, 0, 3)
	for i := range 3 {
		st, err := zm6ExplainPrepared(ctx, conn, mode, fmt.Sprintf("%s_%d", stmt, i), types, sqlText, args, warmup)
		if err != nil {
			t.Fatalf("explain %s (%s): %v", stmt, mode, err)
		}
		runs = append(runs, st)
	}
	sort.Slice(runs, func(i, j int) bool { return runs[i].ExecMS < runs[j].ExecMS })
	return runs[1]
}

// TestPG17ZeroMigSixQueriesSkewRegressions verifies differential parity and
// EXPLAIN (ANALYZE, BUFFERS) bounds on adversarial PG17 skew shapes: 1,000-room
// search (before, after VACUUM, padded to 65 pages, and with 20,000 empty Rooms),
// few-room short, wildcard, CJK, common, 17-room cursor, nested thread chains,
// unvacuumed GIN pending lists, deleted memberships, and 1,000-message excluded
// work Rooms, handover task-Room cardinalities (N=1, 10, 62, 63, 1000) with
// multiple meta Contexts, and 64,000-item hot Rooms.
func TestPG17ZeroMigSixQueriesSkewRegressions(t *testing.T) {
	type skewBenchCase struct {
		name              string
		baseTypes         []string
		baseSQL           string
		baseArgs          []any
		liveTypes         []string
		liveSQL           string
		liveArgs          []any
		forbidSeqScanRels []string
		maxCustomBuf      int64
		maxGenericBuf     int64
		maxAutoBuf        int64
		requireAutoGen    bool
		forbidOverBase    bool
	}

	seedSkewRoomsSQL := func(n int) string {
		return fmt.Sprintf(`
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash) VALUES ('acct_a1','a1@zm6.invalid','h'),('acct_a2','a2@zm6.invalid','h'),('acct_b1','b1@zm6.invalid','h');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('h_a1','t_a','human','Human A1','acct_a1',NULL),('h_a2','t_a','human','Human A2','acct_a2',NULL),
  ('h_b1','t_b','human','Human B1','acct_b1',NULL),('ag_a1','t_a','agent','Agent A1',NULL,'ag_a1'),('ag_b1','t_b','agent','Agent B1',NULL,'ag_b1');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id, parent_room_id, root_message_id) VALUES
  ('r_a1','t_a','Room A1','h_a1','h_a1','ag_a1',NULL,NULL),('r_a1_th','t_a','Thread A1','h_a1',NULL,NULL,'r_a1','m_root_a1'),
  ('r_a2','t_a','Room A2','h_a1',NULL,NULL,NULL,NULL),('r_a4','t_a','Room A4','h_a1',NULL,NULL,NULL,NULL),
  ('r_dep','t_a','Room Departed','h_a1',NULL,NULL,NULL,NULL),('r_work','t_a','Work Room','h_a1',NULL,NULL,NULL,NULL),
  ('r_b1','t_b','Room B1','h_b1','h_b1','ag_b1',NULL,NULL);
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('r_a1','t_a','h_a1','owner','h_a1','ep_h_a1_r1'),('r_a1','t_a','ag_a1','member','h_a1','ep_ag_a1_r1'),
  ('r_a2','t_a','h_a1','owner','h_a1','ep_h_a1_r2'),('r_a2','t_a','ag_a1','member','h_a1','ep_ag_a1_r2'),
  ('r_a4','t_a','ag_a1','member','h_a1','ep_ag_a1_r4'),('r_dep','t_a','h_a1','owner','h_a1','ep_h_a1_dep'),
  ('r_work','t_a','h_a1','owner','h_a1','ep_h_a1_work'),('r_b1','t_b','h_b1','owner','h_b1','ep_h_b1_r1'),('r_b1','t_b','ag_b1','member','h_b1','ep_ag_b1_r1');
INSERT INTO room_member_states(room_id, actor_id, read_through_room_seq, left_at, participation_epoch_id, left_room_seq) VALUES
  ('r_dep','h_a1',1,timestamptz '2026-12-22T00:00:00Z','ep_h_a1_dep',1);
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES
  ('ctx_meta_a1','t_a','ag_a1','mgmt_a1','meta','active','r_a1','ep_ag_a1_r1','direct'),
  ('ctx_meta_a4','t_a','ag_a1','mgmt_a1','meta','active','r_a4','ep_ag_a1_r4','collaboration'),
  ('ctx_meta_extra_a4','t_a','ag_extra','mgmt_extra','meta','active','r_a4','ep_ag_extra_r4','collaboration'),
  ('ctx_meta_b1','t_b','ag_b1','mgmt_b1','meta','active','r_b1','ep_ag_b1_r1','direct');
INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, provider_room_name, participant_identity, created_at, updated_at, closed_at, purpose, live_agent_actor_id, live_lease_until) VALUES
  ('vs_a1_direct','t_a','r_a1','h_a1','closed','pr_1','pi_1',timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:05:00Z','chat_live','ag_a1',timestamptz '2026-12-25T10:04:00Z'),
  ('vs_a2_wrong_owner','t_a','r_a2','h_a2','closed','pr_2','pi_2',timestamptz '2026-12-27T12:00:00Z',timestamptz '2026-12-27T12:00:00Z',timestamptz '2026-12-27T12:05:00Z','chat_live','ag_a1',timestamptz '2026-12-27T12:04:00Z'),
  ('vs_a2_task_win','t_a','r_a2','h_a1','closed','pr_3','pi_3',timestamptz '2026-12-26T12:00:00Z',timestamptz '2026-12-26T12:00:00Z',timestamptz '2026-12-26T12:05:00Z','chat_live','ag_a1',timestamptz '2026-12-26T12:04:00Z'),
  ('vs_a4_only','t_a','r_a4','h_a1','closed','pr_4','pi_4',timestamptz '2026-12-26T10:00:00Z',timestamptz '2026-12-26T10:00:00Z',timestamptz '2026-12-26T10:05:00Z','chat_live','ag_a1',timestamptz '2026-12-26T10:04:00Z'),
  ('vs_b1_only','t_b','r_b1','h_b1','closed','pr_5','pi_5',timestamptz '2026-12-27T10:00:00Z',timestamptz '2026-12-27T10:00:00Z',timestamptz '2026-12-27T10:05:00Z','chat_live','ag_b1',timestamptz '2026-12-27T10:04:00Z');
INSERT INTO voice_live_tasks(work_item_id, room_id, owner_actor_id, home_room_id, ordinal, voice_session_id, goal, surface) VALUES
  ('wi_vlt_1','r_a2','h_a1','r_a1',1,'vs_a2_task_win','task in r_a2','workspace');
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id) VALUES
  ('wi_work_ex','t_a','work','r_work','h_a1');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) VALUES
  ('m_a1_1','t_a','r_a1','h_a1','Alpha 100%%_a\b literal check',timestamptz '2026-12-25T10:00:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1),
  ('m_a1_2','t_a','r_a1','h_a1','Alpha 100XaYb wildcard decoy',timestamptz '2026-12-25T10:01:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',2),
  ('m_a1_th','t_a','r_a1_th','h_a1','alpha thread note',timestamptz '2026-12-25T10:02:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1),
  ('m_dep_1','t_a','r_dep','h_a1','alpha departed visible',timestamptz '2026-12-25T10:03:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1),
  ('m_dep_2','t_a','r_dep','h_a1','alpha departed hidden',timestamptz '2026-12-25T10:04:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',2),
  ('m_work_1','t_a','r_work','h_a1','hello work room excluded',timestamptz '2026-12-25T10:05:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1),
  ('m_b1_1','t_b','r_b1','h_b1','hello tenant b isolated',timestamptz '2026-12-25T10:06:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1);
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_dep_1','t_a','r_dep',1,'message.created','h_a1','m_dep_1','{}'::jsonb),
  ('ev_dep_2','t_a','r_dep',2,'message.created','h_a1','m_dep_2','{}'::jsonb);

INSERT INTO rooms(id,tenant_id,name,created_by_actor_id)
SELECT 'z'||i,'t_a','Z'||i,'h_a1' FROM generate_series(1,%[1]d)i;
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id)
SELECT 'z'||i,'t_a',a,'member','h_a1',a||'z'||i FROM generate_series(1,%[1]d)i CROSS JOIN unnest(ARRAY['h_a1','ag_a1'])a;
INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload)
SELECT 'ze'||i,'t_a','z'||i,1,'message.created','h_a1','zm'||i,'{}' FROM generate_series(1,%[1]d)i;
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,created_at,segments,message_kind,room_seq)
SELECT 'zm'||i,'t_a','z'||i,'h_a1','hello',timestamptz '2026-12-01T00:00:00Z','[{"type":"text","text":"hello"}]'::jsonb,'conversation',1 FROM generate_series(1,%[1]d)i;
INSERT INTO work_items(id,tenant_id,number,kind,title,description,priority,state,created_by_actor_id,updated_by_actor_id)
SELECT 'zw'||i,'t_a',1000+i,'issue','test','','medium','open','h_a1','h_a1' FROM generate_series(1,%[1]d)i;
INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,provider_room_name,participant_identity,created_at,updated_at,closed_at,purpose,live_agent_actor_id)
SELECT 'zv'||i,'t_a','z'||i,'h_a1','closed','zp'||i,'zi'||i,timestamptz '2026-12-01T00:00:00Z',timestamptz '2026-12-01T00:00:00Z',timestamptz '2026-12-02T00:00:00Z','chat_live','ag_a1' FROM generate_series(1,%[1]d)i;
INSERT INTO voice_live_tasks(work_item_id,room_id,owner_actor_id,home_room_id,ordinal,voice_session_id,goal,surface)
SELECT 'zw'||i,'z'||i,'h_a1','r_a1',1,'zv'||i,'goal','workspace' FROM generate_series(1,%[1]d)i;
COMMIT;
ANALYZE;
`, n)
	}

	seedFewRoomsSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash) SELECT 'acct_' || g, 'u' || g || '@zm6.invalid', 'h' FROM generate_series(1, 21) g;
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'h_' || g, 't_' || ((g - 1) % 5 + 1), 'human', 'Human ' || g, 'acct_' || g, NULL FROM generate_series(1, 21) g
UNION ALL SELECT 'ag_' || g, 't_' || ((g - 1) % 5 + 1), 'agent', 'Agent ' || g, NULL, 'ag_' || g FROM generate_series(1, 100) g;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id, parent_room_id, root_message_id)
SELECT 'r_' || g, 't_' || ((g - 1) % 5 + 1), 'Room ' || g, 'h_' || ((g - 1) % 5 + 1), CASE WHEN g <= 20 THEN 'h_' || ((g - 1) % 5 + 1) ELSE NULL END,
       CASE WHEN g <= 20 THEN 'ag_' || g ELSE NULL END, CASE WHEN g > 120 THEN 'r_' || ((g - 121) % 25 + 1) ELSE NULL END, CASE WHEN g > 120 THEN 'm_root_' || g ELSE NULL END FROM generate_series(1, 160) g;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ('r_quiet', 't_1', 'Quiet Room', 'h_1');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id)
VALUES ('r_del_p', 't_1', 'Deleted Parent', 'h_1', timestamptz '2026-12-20T00:00:00Z', 'h_1', timestamptz '2026-12-20T00:00:00Z', 'h_1');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES ('r_del_th', 't_1', 'Orphan Thread', 'h_1', 'r_del_p', 'm_del_root');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ('r_few_work', 't_1', 'Few Work Room', 'h_1'), ('r_few_dep', 't_1', 'Few Departed Room', 'h_1');
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'r_' || g, 't_' || ((g - 1) % 5 + 1), 'h_' || ((g - 1) % 5 + 1), 'owner', 'h_' || ((g - 1) % 5 + 1), 'ep_h_' || g FROM generate_series(1, 120) g
UNION ALL SELECT 'r_' || g, 't_' || ((g - 1) % 5 + 1), 'ag_' || ((g - 1) % 5 + 1), 'member', 'h_' || ((g - 1) % 5 + 1), 'ep_ag_' || g FROM generate_series(1, 120) g;
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('r_31', 't_1', 'h_6', 'member', 'h_1', 'ep_h6_31'),
  ('r_31', 't_1', 'h_11', 'member', 'h_1', 'ep_h11_1'), ('r_36', 't_1', 'h_11', 'member', 'h_1', 'ep_h11_2'),
  ('r_41', 't_1', 'h_11', 'member', 'h_1', 'ep_h11_3'), ('r_46', 't_1', 'h_11', 'member', 'h_1', 'ep_h11_4'),
  ('r_31', 't_1', 'h_16', 'member', 'h_1', 'ep_h16_1'), ('r_36', 't_1', 'h_16', 'member', 'h_1', 'ep_h16_2'),
  ('r_41', 't_1', 'h_16', 'member', 'h_1', 'ep_h16_3'), ('r_46', 't_1', 'h_16', 'member', 'h_1', 'ep_h16_4'),
  ('r_51', 't_1', 'h_16', 'member', 'h_1', 'ep_h16_5'),
  ('r_del_p', 't_1', 'h_21', 'member', 'h_1', 'ep_h21_del'),
  ('r_56', 't_1', 'h_21', 'member', 'h_1', 'ep_h21_56'),
  ('r_61', 't_1', 'h_21', 'member', 'h_1', 'ep_h21_61'),
  ('r_few_work', 't_1', 'h_21', 'member', 'h_1', 'ep_h21_work'),
  ('r_few_dep', 't_1', 'h_21', 'member', 'h_1', 'ep_h21_dep');
UPDATE rooms
SET deletion_started_at = timestamptz '2026-12-20T00:00:00Z',
    deletion_started_by_actor_id = 'h_1',
    deleted_at = timestamptz '2026-12-20T00:00:00Z',
    deleted_by_actor_id = 'h_1'
WHERE id IN ('r_56', 'r_61');
INSERT INTO room_member_states(room_id, actor_id, read_through_room_seq, left_at, participation_epoch_id, left_room_seq) VALUES
  ('r_few_dep', 'h_21', 1, timestamptz '2026-12-22T00:00:00Z', 'ep_h21_dep', 1);
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id) VALUES
  ('wi_few_work', 't_1', 'work', 'r_few_work', 'h_1');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq)
SELECT 'm_' || g, 't_' || (((g - 1) % 160) % 5 + 1), 'r_' || ((g - 1) % 160 + 1), 'h_' || (((g - 1) % 160) % 5 + 1),
       CASE WHEN g % 7 = 0 THEN 'commonword status update ' || g ELSE 'routine chat message ' || g END,
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds'), '[{"type":"text","text":"x"}]'::jsonb, 'conversation', g FROM generate_series(1, 24000) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) VALUES
  ('m_del_th_1', 't_1', 'r_del_th', 'h_1', 'commonword orphan thread hidden', timestamptz '2026-12-25T10:00:00Z', '[{"type":"text","text":"x"}]'::jsonb, 'conversation', 1),
  ('m_few_work_1', 't_1', 'r_few_work', 'h_1', 'commonword work room hidden', timestamptz '2026-12-25T10:01:00Z', '[{"type":"text","text":"x"}]'::jsonb, 'conversation', 1),
  ('m_few_dep_1', 't_1', 'r_few_dep', 'h_1', 'commonword departed visible', timestamptz '2026-12-25T10:02:00Z', '[{"type":"text","text":"x"}]'::jsonb, 'conversation', 1),
  ('m_few_dep_2', 't_1', 'r_few_dep', 'h_1', 'commonword departed hidden', timestamptz '2026-12-25T10:03:00Z', '[{"type":"text","text":"x"}]'::jsonb, 'conversation', 2);
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_few_dep_1', 't_1', 'r_few_dep', 1, 'message.created', 'h_1', 'm_few_dep_1', '{}'::jsonb),
  ('ev_few_dep_2', 't_1', 'r_few_dep', 2, 'message.created', 'h_1', 'm_few_dep_2', '{}'::jsonb);
COMMIT;
ANALYZE;
`

	runBenchSuite := func(t *testing.T, conn *pgxpool.Conn, prefix string, cases []skewBenchCase) {
		t.Helper()
		var report strings.Builder
		var errs []string
		report.WriteString("\n| Skew Case | Mode | Base (buf / ms) | Rewritten (buf / ms) | Auto (gen/cust) |\n|---|---|---|---|---|\n")
		for idx, tc := range cases {
			zm6AssertParityAllModes(t, conn, prefix+"/"+tc.name, tc.baseTypes, tc.baseSQL, tc.baseArgs, tc.liveTypes, tc.liveSQL, tc.liveArgs, false)
			bCust := zm6MedianExplain(t, conn, "force_custom_plan", fmt.Sprintf("%s_bc_%d", prefix, idx), tc.baseTypes, tc.baseSQL, tc.baseArgs, 1)
			lCust := zm6MedianExplain(t, conn, "force_custom_plan", fmt.Sprintf("%s_lc_%d", prefix, idx), tc.liveTypes, tc.liveSQL, tc.liveArgs, 1)
			bGen := zm6MedianExplain(t, conn, "force_generic_plan", fmt.Sprintf("%s_bg_%d", prefix, idx), tc.baseTypes, tc.baseSQL, tc.baseArgs, 1)
			lGen := zm6MedianExplain(t, conn, "force_generic_plan", fmt.Sprintf("%s_lg_%d", prefix, idx), tc.liveTypes, tc.liveSQL, tc.liveArgs, 1)
			bAuto := zm6MedianExplain(t, conn, "auto", fmt.Sprintf("%s_ba_%d", prefix, idx), tc.baseTypes, tc.baseSQL, tc.baseArgs, 6)
			lAuto := zm6MedianExplain(t, conn, "auto", fmt.Sprintf("%s_la_%d", prefix, idx), tc.liveTypes, tc.liveSQL, tc.liveArgs, 6)
			_, _ = fmt.Fprintf(&report, "| %s | custom | %d / %.3f ms | %d / %.3f ms | - |\n", tc.name, bCust.Buffers, bCust.ExecMS, lCust.Buffers, lCust.ExecMS)
			_, _ = fmt.Fprintf(&report, "| %s | generic | %d / %.3f ms | %d / %.3f ms | - |\n", tc.name, bGen.Buffers, bGen.ExecMS, lGen.Buffers, lGen.ExecMS)
			_, _ = fmt.Fprintf(&report, "| %s | auto(7x) | %d / %.3f ms | %d / %.3f ms | %d / %d |\n", tc.name, bAuto.Buffers, bAuto.ExecMS, lAuto.Buffers, lAuto.ExecMS, lAuto.GenericPlans, lAuto.CustomPlans)
			if lCust.CustomPlans < 1 || lCust.GenericPlans != 0 || lGen.GenericPlans < 1 || lGen.CustomPlans != 0 {
				errs = append(errs, fmt.Sprintf("%s invalid plan counts custom=(%d/%d) generic=(%d/%d)", tc.name, lCust.GenericPlans, lCust.CustomPlans, lGen.GenericPlans, lGen.CustomPlans))
			}
			if tc.requireAutoGen && lAuto.GenericPlans < 1 {
				errs = append(errs, fmt.Sprintf("%s auto(7x) expected generic_plans>=1, got gen=%d cust=%d", tc.name, lAuto.GenericPlans, lAuto.CustomPlans))
			}
			if lCust.Buffers > tc.maxCustomBuf || lGen.Buffers > tc.maxGenericBuf || lAuto.Buffers > tc.maxAutoBuf {
				errs = append(errs, fmt.Sprintf("%s buffers exceeded: custom=%d(max %d) generic=%d(max %d) auto=%d(max %d)", tc.name, lCust.Buffers, tc.maxCustomBuf, lGen.Buffers, tc.maxGenericBuf, lAuto.Buffers, tc.maxAutoBuf))
			}
			if tc.forbidOverBase && (lCust.Buffers > bCust.Buffers || lGen.Buffers > bGen.Buffers || lAuto.Buffers > bAuto.Buffers) {
				errs = append(errs, fmt.Sprintf("%s regressed over base buffers: custom=%d>%d generic=%d>%d auto=%d>%d", tc.name, lCust.Buffers, bCust.Buffers, lGen.Buffers, bGen.Buffers, lAuto.Buffers, bAuto.Buffers))
			}
			for _, rel := range tc.forbidSeqScanRels {
				if zm6HasExecutedSeqScan(lCust.Root, rel) || zm6HasExecutedSeqScan(lGen.Root, rel) || zm6HasExecutedSeqScan(lAuto.Root, rel) {
					errs = append(errs, fmt.Sprintf("%s had forbidden Seq Scan on %s", tc.name, rel))
				}
			}
		}
		t.Log(report.String())
		if len(errs) > 0 {
			t.Fatalf("%s EXPLAIN skew assertions failed:\n%s", prefix, strings.Join(errs, "\n"))
		}
	}

	t.Run("ManyRoomsAndTasksSkew1k", func(t *testing.T) {
		pool := zm6SetupIsolatedPool(t, "zm6_skew1k")
		ctx := t.Context()

		if _, err := pool.Exec(ctx, seedSkewRoomsSQL(1000)); err != nil {
			t.Fatalf("seed 1k skew db: %v", err)
		}
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		defer conn.Release()

		q := store.New(pool)
		q3Types := []string{"text", "text", "text", "text", "text", "int"}
		type p3 = store.SearchVoiceLiveMessagesForAccountParams

		// Verify pre-VACUUM bounds first, then re-verify after VACUUM (ANALYZE)
		// messages so GIN pending-list flushes cannot flip the plan or buffers.
		var preVacCases []skewBenchCase
		for _, sc := range []struct {
			name string
			p    p3
			maxB int64
		}{
			{"Q3 1k-rooms pre-VACUUM notfound", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "notfound", PageLimit: 8}, 30},
			{"Q3 1k-rooms pre-VACUUM hello+zm1", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", Cursor: "zm1", PageLimit: 8}, 33},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, sc.p) })
			baseArgs := []any{sc.p.AccountID, sc.p.TenantID, sc.p.RoomID, sc.p.Query, sc.p.Cursor, sc.p.PageLimit}
			preVacCases = append(preVacCases, skewBenchCase{
				name: sc.name, baseTypes: q3Types, baseSQL: zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs: baseArgs,
				liveTypes: q3Types, liveSQL: s, liveArgs: a,
				maxCustomBuf: sc.maxB, maxGenericBuf: sc.maxB, maxAutoBuf: sc.maxB,
				requireAutoGen: true, forbidOverBase: true,
			})
		}
		for _, hc := range []struct {
			name, key string
			maxB      int64
		}{
			{"Q2 1k-tasks pre-VACUUM handover", "ctx_meta_a1", 100},
			{"Q2 1k-tasks pre-VACUUM single-room", "ctx_meta_a4", 50},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.GetVoiceLiveHandoverForContext(ctx, hc.key) })
			ty := []string{"text"}
			preVacCases = append(preVacCases, skewBenchCase{
				name: hc.name, baseTypes: ty, baseSQL: zm6BaseGetVoiceLiveHandoverForContextSQL, baseArgs: []any{hc.key},
				liveTypes: ty, liveSQL: s, liveArgs: a,
				maxCustomBuf: hc.maxB, maxGenericBuf: hc.maxB, maxAutoBuf: hc.maxB,
				requireAutoGen: true, forbidOverBase: true,
			})
		}
		runBenchSuite(t, conn, "skew1k_prevac", preVacCases)

		for _, tbl := range []string{"messages", "voice_sessions"} {
			if _, err := conn.Exec(ctx, "VACUUM (ANALYZE) "+tbl); err != nil {
				t.Fatalf("vacuum analyze 1k skew %s: %v", tbl, err)
			}
		}

		parityChecks := 0
		for _, tc := range []struct {
			name     string
			p        p3
			nonEmpty bool
		}{
			{"notfound", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "notfound", PageLimit: 8}, false},
			{"hello_cursor_zm1", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", Cursor: "zm1", PageLimit: 8}, false},
			{"hello_all", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", PageLimit: 8}, true},
			{"hello_cursor_zm999", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", Cursor: "zm999", PageLimit: 8}, true},
			{"missing_cursor", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", Cursor: "m_missing", PageLimit: 8}, false},
			{"escape_percent", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "%", PageLimit: 8}, true},
			{"escape_underscore", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "_", PageLimit: 8}, true},
			{"escape_backslash", p3{AccountID: "acct_a1", TenantID: "t_a", Query: `\`, PageLimit: 8}, true},
			{"escape_combo", p3{AccountID: "acct_a1", TenantID: "t_a", Query: `100%_a\b`, PageLimit: 8}, true},
			{"empty_query", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "", PageLimit: 8}, true},
			{"single_room_on_1k_user", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_a1", Query: "alpha", PageLimit: 8}, true},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, tc.p) })
			baseArgs := []any{tc.p.AccountID, tc.p.TenantID, tc.p.RoomID, tc.p.Query, tc.p.Cursor, tc.p.PageLimit}
			parityChecks += zm6AssertParityAllModes(t, conn, "Skew1k/Q3/"+tc.name, q3Types, zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs, q3Types, s, a, tc.nonEmpty)
			if _, err := q.SearchVoiceLiveMessagesForAccount(ctx, tc.p); err != nil {
				t.Fatalf("Skew1k/Q3/%s direct call failed: %v", tc.name, err)
			}
		}

		for _, tc := range []struct {
			name, key string
			nonEmpty  bool
		}{
			{"fanout_1002_rooms", "ctx_meta_a1", true},
			{"single_room_branch", "ctx_meta_a4", true},
			{"tenant_b_isolated", "ctx_meta_b1", true},
			{"missing_ctx", "ctx_missing", false},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.GetVoiceLiveHandoverForContext(ctx, tc.key) })
			ty := []string{"text"}
			parityChecks += zm6AssertParityAllModes(t, conn, "Skew1k/Q2/"+tc.name, ty, zm6BaseGetVoiceLiveHandoverForContextSQL, []any{tc.key}, ty, s, a, tc.nonEmpty)
			_, err := q.GetVoiceLiveHandoverForContext(ctx, tc.key)
			if (tc.nonEmpty && err != nil) || (!tc.nonEmpty && !errors.Is(err, pgx.ErrNoRows)) {
				t.Fatalf("Skew1k/Q2/%s direct call err=%v nonEmpty=%v", tc.name, err, tc.nonEmpty)
			}
		}
		t.Logf("Skew1k differential parity passed: %d mode-case comparisons", parityChecks)

		var cases []skewBenchCase
		for _, sc := range []struct {
			name           string
			p              p3
			maxB           int64
			forbidOverBase bool
		}{
			{"Q3 1k-rooms notfound", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "notfound", PageLimit: 8}, 30, true},
			{"Q3 1k-rooms hello+zm1", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", Cursor: "zm1", PageLimit: 8}, 35, true},
			{"Q3 1k-rooms hello all", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", PageLimit: 8}, 400, false},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, sc.p) })
			baseArgs := []any{sc.p.AccountID, sc.p.TenantID, sc.p.RoomID, sc.p.Query, sc.p.Cursor, sc.p.PageLimit}
			cases = append(cases, skewBenchCase{
				name: sc.name, baseTypes: q3Types, baseSQL: zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs: baseArgs,
				liveTypes: q3Types, liveSQL: s, liveArgs: a,
				maxCustomBuf: sc.maxB, maxGenericBuf: sc.maxB, maxAutoBuf: sc.maxB,
				requireAutoGen: true, forbidOverBase: sc.forbidOverBase,
			})
		}
		for _, hc := range []struct {
			name, key string
			maxB      int64
		}{
			{"Q2 1k-tasks handover", "ctx_meta_a1", 100},
			{"Q2 1k-tasks single-room", "ctx_meta_a4", 50},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.GetVoiceLiveHandoverForContext(ctx, hc.key) })
			ty := []string{"text"}
			cases = append(cases, skewBenchCase{
				name: hc.name, baseTypes: ty, baseSQL: zm6BaseGetVoiceLiveHandoverForContextSQL, baseArgs: []any{hc.key},
				liveTypes: ty, liveSQL: s, liveArgs: a,
				maxCustomBuf: hc.maxB, maxGenericBuf: hc.maxB, maxAutoBuf: hc.maxB,
				requireAutoGen: true, forbidOverBase: true,
			})
		}
		runBenchSuite(t, conn, "skew1k", cases)
	})

	t.Run("HandoverCardinality62And63Skew", func(t *testing.T) {
		ctx := t.Context()
		ty := []string{"text"}
		for _, n := range []int{1, 10, 62, 63} {
			t.Run(fmt.Sprintf("N%d", n), func(t *testing.T) {
				pool := zm6SetupIsolatedPool(t, fmt.Sprintf("zm6_handover_%d", n))
				if _, err := pool.Exec(ctx, seedSkewRoomsSQL(n)); err != nil {
					t.Fatalf("seed handover N=%d db: %v", n, err)
				}
				conn, err := pool.Acquire(ctx)
				if err != nil {
					t.Fatalf("acquire conn: %v", err)
				}
				defer conn.Release()
				if _, err := conn.Exec(ctx, "VACUUM (ANALYZE) voice_sessions;"); err != nil {
					t.Fatalf("vacuum voice_sessions N=%d: %v", n, err)
				}
				q := store.New(pool)
				parityChecks := 0
				for _, tc := range []struct {
					name, key string
					nonEmpty  bool
				}{
					{"fanout", "ctx_meta_a1", true},
					{"single_room", "ctx_meta_a4", true},
					{"tenant_b", "ctx_meta_b1", true},
					{"missing", "ctx_missing", false},
				} {
					s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.GetVoiceLiveHandoverForContext(ctx, tc.key) })
					parityChecks += zm6AssertParityAllModes(t, conn, fmt.Sprintf("HandoverN%d/%s", n, tc.name), ty, zm6BaseGetVoiceLiveHandoverForContextSQL, []any{tc.key}, ty, s, a, tc.nonEmpty)
					_, err := q.GetVoiceLiveHandoverForContext(ctx, tc.key)
					if (tc.nonEmpty && err != nil) || (!tc.nonEmpty && !errors.Is(err, pgx.ErrNoRows)) {
						t.Fatalf("HandoverN%d/%s direct call err=%v nonEmpty=%v", n, tc.name, err, tc.nonEmpty)
					}
				}
				t.Logf("Handover N=%d differential parity passed: %d mode-case comparisons", n, parityChecks)

				s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.GetVoiceLiveHandoverForContext(ctx, "ctx_meta_a1") })
				runBenchSuite(t, conn, fmt.Sprintf("handover_n%d", n), []skewBenchCase{{
					name: fmt.Sprintf("Q2 N=%d handover", n), baseTypes: ty, baseSQL: zm6BaseGetVoiceLiveHandoverForContextSQL, baseArgs: []any{"ctx_meta_a1"},
					liveTypes: ty, liveSQL: s, liveArgs: a,
					maxCustomBuf: 10, maxGenericBuf: 10, maxAutoBuf: 10,
					requireAutoGen: true, forbidOverBase: true,
				}})
			})
		}
	})

	t.Run("FewRoomAccountSkew", func(t *testing.T) {
		pool := zm6SetupIsolatedPool(t, "zm6_few_rooms")
		ctx := t.Context()

		if _, err := pool.Exec(ctx, seedFewRoomsSQL); err != nil {
			t.Fatalf("seed few-room skew db: %v", err)
		}
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		defer conn.Release()
		for _, tbl := range []string{"room_members", "messages"} {
			if _, err := conn.Exec(ctx, "VACUUM (ANALYZE) "+tbl); err != nil {
				t.Fatalf("vacuum few-room skew %s: %v", tbl, err)
			}
		}

		q := store.New(pool)
		q3Types := []string{"text", "text", "text", "text", "text", "int"}
		type p3 = store.SearchVoiceLiveMessagesForAccountParams
		const cjkQuery = "\u4f60\u597d"
		parityChecks := 0
		for _, tc := range []struct {
			name     string
			p        p3
			nonEmpty bool
		}{
			{"acct6_hi", p3{AccountID: "acct_6", TenantID: "t_1", Query: "hi", PageLimit: 8}, false},
			{"acct6_cjk", p3{AccountID: "acct_6", TenantID: "t_1", Query: cjkQuery, PageLimit: 8}, false},
			{"acct6_percent", p3{AccountID: "acct_6", TenantID: "t_1", Query: "%", PageLimit: 8}, false},
			{"acct6_commonword", p3{AccountID: "acct_6", TenantID: "t_1", Query: "commonword", PageLimit: 8}, true},
			{"acct6_commonword_cursor", p3{AccountID: "acct_6", TenantID: "t_1", Query: "commonword", Cursor: "m_4801", PageLimit: 8}, true},
			{"acct6_missing_cursor", p3{AccountID: "acct_6", TenantID: "t_1", Query: "commonword", Cursor: "m_missing", PageLimit: 8}, false},
			{"acct6_notfound", p3{AccountID: "acct_6", TenantID: "t_1", Query: "notfound", PageLimit: 8}, false},
			{"acct6_empty_query", p3{AccountID: "acct_6", TenantID: "t_1", Query: "", PageLimit: 8}, true},
			{"acct11_4rooms_hi", p3{AccountID: "acct_11", TenantID: "t_1", Query: "hi", PageLimit: 8}, false},
			{"acct11_4rooms_commonword", p3{AccountID: "acct_11", TenantID: "t_1", Query: "commonword", PageLimit: 8}, true},
			{"acct16_5rooms_hi", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", PageLimit: 8}, false},
			{"acct16_5rooms_cjk", p3{AccountID: "acct_16", TenantID: "t_1", Query: cjkQuery, PageLimit: 8}, false},
			{"acct16_5rooms_commonword", p3{AccountID: "acct_16", TenantID: "t_1", Query: "commonword", PageLimit: 8}, true},
			{"acct16_5rooms_notfound", p3{AccountID: "acct_16", TenantID: "t_1", Query: "notfound", PageLimit: 8}, false},
			{"acct16_5rooms_hi_cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", Cursor: "m_4801", PageLimit: 8}, false},
			{"acct16_5rooms_cjk_cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: cjkQuery, Cursor: "m_4801", PageLimit: 8}, false},
			{"acct16_5rooms_percent_cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "%", Cursor: "m_4801", PageLimit: 8}, false},
			{"acct16_5rooms_commonword_cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "commonword", Cursor: "m_4801", PageLimit: 8}, true},
			{"acct16_5rooms_empty_cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "", Cursor: "m_4801", PageLimit: 8}, true},
			{"acct16_5rooms_hi_late_cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", Cursor: "m_23900", PageLimit: 8}, false},
			{"acct16_5rooms_notfound_cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "notfound", Cursor: "m_4801", PageLimit: 8}, false},
			{"acct21_del_work_dep_hi", p3{AccountID: "acct_21", TenantID: "t_1", Query: "hi", PageLimit: 8}, false},
			{"acct21_del_work_dep_guards", p3{AccountID: "acct_21", TenantID: "t_1", Query: "commonword", PageLimit: 8}, true},
			{"acct6_zero_rooms_wrong_tenant", p3{AccountID: "acct_6", TenantID: "t_2", Query: "commonword", PageLimit: 8}, false},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, tc.p) })
			baseArgs := []any{tc.p.AccountID, tc.p.TenantID, tc.p.RoomID, tc.p.Query, tc.p.Cursor, tc.p.PageLimit}
			parityChecks += zm6AssertParityAllModes(t, conn, "FewRooms/Q3/"+tc.name, q3Types, zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs, q3Types, s, a, tc.nonEmpty)
			if _, err := q.SearchVoiceLiveMessagesForAccount(ctx, tc.p); err != nil {
				t.Fatalf("FewRooms/Q3/%s direct call failed: %v", tc.name, err)
			}
		}
		t.Logf("FewRooms differential parity passed: %d mode-case comparisons", parityChecks)

		var cases []skewBenchCase
		for _, fc := range []struct {
			name      string
			p         p3
			maxB      int64
			forbidSeq []string
		}{
			{"Q3 acct_6 (1 rm) hi", p3{AccountID: "acct_6", TenantID: "t_1", Query: "hi", PageLimit: 8}, 180, []string{"messages"}},
			{"Q3 acct_6 (1 rm) CJK", p3{AccountID: "acct_6", TenantID: "t_1", Query: cjkQuery, PageLimit: 8}, 180, []string{"messages"}},
			{"Q3 acct_6 (1 rm) %", p3{AccountID: "acct_6", TenantID: "t_1", Query: "%", PageLimit: 8}, 180, []string{"messages"}},
			{"Q3 acct_6 (1 rm) commonword", p3{AccountID: "acct_6", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 290, []string{"messages"}},
			{"Q3 acct_11 (4 rms) hi", p3{AccountID: "acct_11", TenantID: "t_1", Query: "hi", PageLimit: 8}, 650, []string{"messages"}},
			{"Q3 acct_11 (4 rms) commonword", p3{AccountID: "acct_11", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 760, []string{"messages"}},
			{"Q3 acct_16 (5 rms) hi", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", PageLimit: 8}, 700, nil},
			{"Q3 acct_16 (5 rms) CJK", p3{AccountID: "acct_16", TenantID: "t_1", Query: cjkQuery, PageLimit: 8}, 700, nil},
			{"Q3 acct_16 (5 rms) commonword", p3{AccountID: "acct_16", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 820, []string{"messages"}},
			{"Q3 acct_16 (5 rms) notfound", p3{AccountID: "acct_16", TenantID: "t_1", Query: "notfound", PageLimit: 8}, 30, []string{"messages"}},
			{"Q3 acct_16 (5 rms) hi+m_4801", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", Cursor: "m_4801", PageLimit: 8}, 200, []string{"messages"}},
			{"Q3 acct_16 (5 rms) CJK+m_4801", p3{AccountID: "acct_16", TenantID: "t_1", Query: cjkQuery, Cursor: "m_4801", PageLimit: 8}, 200, []string{"messages"}},
			{"Q3 acct_16 (5 rms) %+m_4801", p3{AccountID: "acct_16", TenantID: "t_1", Query: "%", Cursor: "m_4801", PageLimit: 8}, 200, []string{"messages"}},
			{"Q3 acct_16 (5 rms) commonword+m_4801", p3{AccountID: "acct_16", TenantID: "t_1", Query: "commonword", Cursor: "m_4801", PageLimit: 8}, 320, []string{"messages"}},
			{"Q3 acct_16 (5 rms) empty+m_4801", p3{AccountID: "acct_16", TenantID: "t_1", Query: "", Cursor: "m_4801", PageLimit: 8}, 320, []string{"messages"}},
			{"Q3 acct_16 (5 rms) hi+m_23900", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", Cursor: "m_23900", PageLimit: 8}, 800, []string{"messages"}},
			{"Q3 acct_16 (5 rms) notfound+m_4801", p3{AccountID: "acct_16", TenantID: "t_1", Query: "notfound", Cursor: "m_4801", PageLimit: 8}, 200, []string{"messages"}},
			{"Q3 acct_21 (del+work+dep) hi", p3{AccountID: "acct_21", TenantID: "t_1", Query: "hi", PageLimit: 8}, 60, []string{"messages"}},
			{"Q3 acct_21 (del+work+dep) commonword", p3{AccountID: "acct_21", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 60, []string{"messages"}},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, fc.p) })
			baseArgs := []any{fc.p.AccountID, fc.p.TenantID, fc.p.RoomID, fc.p.Query, fc.p.Cursor, fc.p.PageLimit}
			cases = append(cases, skewBenchCase{
				name: fc.name, baseTypes: q3Types, baseSQL: zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs: baseArgs,
				liveTypes: q3Types, liveSQL: s, liveArgs: a, forbidSeqScanRels: fc.forbidSeq,
				maxCustomBuf: fc.maxB, maxGenericBuf: fc.maxB, maxAutoBuf: fc.maxB,
				requireAutoGen: true, forbidOverBase: true,
			})
		}
		runBenchSuite(t, conn, "few_rooms", cases)
	})

	t.Run("Pad65Skew1k", func(t *testing.T) {
		pool := zm6SetupIsolatedPool(t, "zm6_pad65")
		ctx := t.Context()

		if _, err := pool.Exec(ctx, seedSkewRoomsSQL(1000)); err != nil {
			t.Fatalf("seed pad65 base db: %v", err)
		}
		padSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq)
SELECT 'pad_b_' || i, 't_b', 'r_b1', 'h_b1', 'hello',
       timestamptz '2026-12-01T00:00:00Z' + (i * interval '1 second'),
       '[{"type":"text","text":"hello"}]'::jsonb, 'conversation', 100 + i
FROM generate_series(1, 1624) i;
COMMIT;
`
		if _, err := pool.Exec(ctx, padSQL); err != nil {
			t.Fatalf("pad pad65 db: %v", err)
		}
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		defer conn.Release()
		if _, err := conn.Exec(ctx, "VACUUM (ANALYZE) messages"); err != nil {
			t.Fatalf("vacuum analyze pad65 messages: %v", err)
		}
		var msgPages int64
		if err := conn.QueryRow(ctx, "SELECT pg_relation_size('messages'::regclass) / 8192").Scan(&msgPages); err != nil {
			t.Fatalf("query pad65 msg pages: %v", err)
		}
		if msgPages < 65 {
			t.Fatalf("expected messages >= 65 pages after padding, got %d", msgPages)
		}

		q := store.New(pool)
		q3Types := []string{"text", "text", "text", "text", "text", "int"}
		type p3 = store.SearchVoiceLiveMessagesForAccountParams
		parityChecks := 0
		for _, tc := range []struct {
			name     string
			p        p3
			nonEmpty bool
		}{
			{"acct_a1_hi_hidden_dep", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hi", PageLimit: 8}, false},
			{"acct_a1_hello_all", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", PageLimit: 8}, true},
			{"acct_a1_notfound", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "notfound", PageLimit: 8}, false},
			{"acct_a2_zero_rooms_hi", p3{AccountID: "acct_a2", TenantID: "t_a", Query: "hi", PageLimit: 8}, false},
			{"acct_b1_single_room_hello", p3{AccountID: "acct_b1", TenantID: "t_b", Query: "hello", PageLimit: 8}, true},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, tc.p) })
			baseArgs := []any{tc.p.AccountID, tc.p.TenantID, tc.p.RoomID, tc.p.Query, tc.p.Cursor, tc.p.PageLimit}
			parityChecks += zm6AssertParityAllModes(t, conn, "Pad65/Q3/"+tc.name, q3Types, zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs, q3Types, s, a, tc.nonEmpty)
			if _, err := q.SearchVoiceLiveMessagesForAccount(ctx, tc.p); err != nil {
				t.Fatalf("Pad65/Q3/%s direct call failed: %v", tc.name, err)
			}
		}
		t.Logf("Pad65 differential parity passed: %d mode-case comparisons (messages=%d pages)", parityChecks, msgPages)

		var cases []skewBenchCase
		for _, pc := range []struct {
			name           string
			p              p3
			maxB           int64
			requireAutoGen bool
		}{
			{"Q3 pad65 acct_a1 hi", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hi", PageLimit: 8}, 85, true},
			{"Q3 pad65 acct_a1 hello all", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", PageLimit: 8}, 250, true},
			{"Q3 pad65 acct_a1 notfound", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "notfound", PageLimit: 8}, 20, true},
			{"Q3 pad65 acct_a2 hi", p3{AccountID: "acct_a2", TenantID: "t_a", Query: "hi", PageLimit: 8}, 15, true},
			{"Q3 pad65 acct_b1 hello", p3{AccountID: "acct_b1", TenantID: "t_b", Query: "hello", PageLimit: 8}, 250, false},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, pc.p) })
			baseArgs := []any{pc.p.AccountID, pc.p.TenantID, pc.p.RoomID, pc.p.Query, pc.p.Cursor, pc.p.PageLimit}
			cases = append(cases, skewBenchCase{
				name: pc.name, baseTypes: q3Types, baseSQL: zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs: baseArgs,
				liveTypes: q3Types, liveSQL: s, liveArgs: a,
				maxCustomBuf: pc.maxB, maxGenericBuf: pc.maxB, maxAutoBuf: pc.maxB,
				requireAutoGen: pc.requireAutoGen, forbidOverBase: true,
			})
		}
		runBenchSuite(t, conn, "pad65", cases)
	})

	t.Run("WorkRoom1kFewRooms", func(t *testing.T) {
		pool := zm6SetupIsolatedPool(t, "zm6_work1k")
		ctx := t.Context()

		if _, err := pool.Exec(ctx, seedFewRoomsSQL); err != nil {
			t.Fatalf("seed work1k base db: %v", err)
		}
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		defer conn.Release()
		for _, tbl := range []string{"room_members", "messages"} {
			if _, err := conn.Exec(ctx, "VACUUM (ANALYZE) "+tbl); err != nil {
				t.Fatalf("vacuum work1k base %s: %v", tbl, err)
			}
		}
		workPadSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq)
SELECT 'm_few_work_pad_' || i, 't_1', 'r_few_work', 'h_1', 'commonword hi',
       timestamptz '2026-12-20T00:00:00Z' + (i * interval '1 second'),
       '[{"type":"text","text":"x"}]'::jsonb, 'conversation', 100 + i
FROM generate_series(1, 1000) i;
COMMIT;
ANALYZE messages;
`
		if _, err := conn.Exec(ctx, workPadSQL); err != nil {
			t.Fatalf("insert 1000 work room messages: %v", err)
		}

		q := store.New(pool)
		q3Types := []string{"text", "text", "text", "text", "text", "int"}
		type p3 = store.SearchVoiceLiveMessagesForAccountParams
		runWorkChecks := func(phase string) {
			var cases []skewBenchCase
			for _, wc := range []struct {
				name     string
				p        p3
				maxB     int64
				nonEmpty bool
			}{
				{fmt.Sprintf("Q3 work1k-%s acct_21 hi", phase), p3{AccountID: "acct_21", TenantID: "t_1", Query: "hi", PageLimit: 8}, 25, false},
				{fmt.Sprintf("Q3 work1k-%s acct_21 commonword", phase), p3{AccountID: "acct_21", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 40, true},
			} {
				s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, wc.p) })
				baseArgs := []any{wc.p.AccountID, wc.p.TenantID, wc.p.RoomID, wc.p.Query, wc.p.Cursor, wc.p.PageLimit}
				zm6AssertParityAllModes(t, conn, "Work1k/"+phase+"/"+wc.name, q3Types, zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs, q3Types, s, a, wc.nonEmpty)
				if _, err := q.SearchVoiceLiveMessagesForAccount(ctx, wc.p); err != nil {
					t.Fatalf("Work1k/%s/%s direct call failed: %v", phase, wc.name, err)
				}
				cases = append(cases, skewBenchCase{
					name: wc.name, baseTypes: q3Types, baseSQL: zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs: baseArgs,
					liveTypes: q3Types, liveSQL: s, liveArgs: a, forbidSeqScanRels: []string{"messages"},
					maxCustomBuf: wc.maxB, maxGenericBuf: wc.maxB, maxAutoBuf: wc.maxB,
					requireAutoGen: true, forbidOverBase: true,
				})
			}
			runBenchSuite(t, conn, "work1k_"+phase, cases)
		}

		runWorkChecks("prevac")
		if _, err := conn.Exec(ctx, "VACUUM (ANALYZE) messages"); err != nil {
			t.Fatalf("vacuum analyze work1k messages: %v", err)
		}
		runWorkChecks("postvac")
	})

	t.Run("Cursor17RoomsCliff", func(t *testing.T) {
		pool := zm6SetupIsolatedPool(t, "zm6_17rooms")
		ctx := t.Context()

		if _, err := pool.Exec(ctx, seedFewRoomsSQL); err != nil {
			t.Fatalf("seed 17-room base db: %v", err)
		}
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		defer conn.Release()
		for _, tbl := range []string{"room_members", "messages"} {
			if _, err := conn.Exec(ctx, "VACUUM (ANALYZE) "+tbl); err != nil {
				t.Fatalf("vacuum 17-room base %s: %v", tbl, err)
			}
		}
		addMembersSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'r_' || g, 't_1', 'h_16', 'member', 'h_1', 'ep_h16_ext_' || g
FROM generate_series(66, 116, 5) g
UNION ALL
SELECT 'r_26', 't_1', 'h_16', 'member', 'h_1', 'ep_h16_ext_26';
COMMIT;
ANALYZE room_members;
`
		if _, err := conn.Exec(ctx, addMembersSQL); err != nil {
			t.Fatalf("add 17-room memberships: %v", err)
		}
		var memberRooms int64
		if err := conn.QueryRow(ctx, "SELECT count(*) FROM room_members WHERE actor_id = 'h_16'").Scan(&memberRooms); err != nil {
			t.Fatalf("count h_16 memberships: %v", err)
		}
		if memberRooms != 17 {
			t.Fatalf("expected 17 memberships for h_16, got %d", memberRooms)
		}

		q := store.New(pool)
		q3Types := []string{"text", "text", "text", "text", "text", "int"}
		type p3 = store.SearchVoiceLiveMessagesForAccountParams
		var cases []skewBenchCase
		for _, rc := range []struct {
			name     string
			p        p3
			maxB     int64
			nonEmpty bool
		}{
			{"Q3 17-rooms hi+m_191", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", Cursor: "m_191", PageLimit: 8}, 100, false},
			{"Q3 17-rooms commonword+m_191", p3{AccountID: "acct_16", TenantID: "t_1", Query: "commonword", Cursor: "m_191", PageLimit: 8}, 140, true},
			{"Q3 17-rooms notfound+m_191", p3{AccountID: "acct_16", TenantID: "t_1", Query: "notfound", Cursor: "m_191", PageLimit: 8}, 130, false},
			{"Q3 17-rooms hi no-cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "hi", PageLimit: 8}, 650, false},
			{"Q3 17-rooms commonword no-cursor", p3{AccountID: "acct_16", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 650, true},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, rc.p) })
			baseArgs := []any{rc.p.AccountID, rc.p.TenantID, rc.p.RoomID, rc.p.Query, rc.p.Cursor, rc.p.PageLimit}
			zm6AssertParityAllModes(t, conn, "Cursor17/"+rc.name, q3Types, zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs, q3Types, s, a, rc.nonEmpty)
			if _, err := q.SearchVoiceLiveMessagesForAccount(ctx, rc.p); err != nil {
				t.Fatalf("Cursor17/%s direct call failed: %v", rc.name, err)
			}
			cases = append(cases, skewBenchCase{
				name: rc.name, baseTypes: q3Types, baseSQL: zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs: baseArgs,
				liveTypes: q3Types, liveSQL: s, liveArgs: a, forbidSeqScanRels: []string{"messages"},
				maxCustomBuf: rc.maxB, maxGenericBuf: rc.maxB, maxAutoBuf: rc.maxB,
				requireAutoGen: true, forbidOverBase: true,
			})
		}
		runBenchSuite(t, conn, "cursor17", cases)
	})

	t.Run("HotRoom64kWorkItemsSkew", func(t *testing.T) {
		pool := zm6SetupIsolatedPool(t, "zm6_skew64k")
		ctx := t.Context()

		seed64kSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash) SELECT 'acct_' || g, 'u' || g || '@zm6.invalid', 'h' FROM generate_series(1, 21) g;
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'h_' || g, 't_' || ((g - 1) % 5 + 1), 'human', 'Human ' || g, 'acct_' || g, NULL FROM generate_series(1, 21) g
UNION ALL SELECT 'ag_' || g, 't_' || ((g - 1) % 5 + 1), 'agent', 'Agent ' || g, NULL, 'ag_' || g FROM generate_series(1, 100) g;
INSERT INTO local_computers(computer_id, owner_tenant_id, owner_actor_id, display_name, status)
SELECT 'comp_' || g, 't_' || ((g - 1) % 5 + 1), 'h_' || ((g - 1) % 20 + 1), 'Comp ' || g, 'online' FROM generate_series(1, 50) g;
INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, agent_type, created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id, computer_id, local_runtime_type, workspace_grant_id)
SELECT 'ag_' || g, 't_' || ((g - 1) % 5 + 1), 'mgmt_' || g, 'active', 'inst', 'm1', CASE WHEN g <= 20 THEN 'anotherme' ELSE 'general' END, 'h_' || ((g - 1) % 5 + 1),
       CASE WHEN g <= 20 THEN 'h_' || g ELSE NULL END, CASE WHEN g <= 20 THEN 'h_' || g ELSE NULL END, 'comp_' || ((g - 1) % 50 + 1), 'pi', 'wg_1' FROM generate_series(1, 100) g;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'r_' || g, 't_' || ((g - 1) % 5 + 1), 'Room ' || g, 'h_' || ((g - 1) % 5 + 1) FROM generate_series(1, 120) g
UNION ALL VALUES ('r_quiet', 't_1', 'Quiet Room', 'h_1');
INSERT INTO work_items(id, tenant_id, number, kind, title, description, priority, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at)
SELECT 'wi_' || g, 't_' || ((g - 1) % 5 + 1), g, CASE WHEN g % 3 = 0 THEN 'task' ELSE 'issue' END, 'WI ' || g, 'd', 'medium',
       CASE WHEN g % 10 = 0 THEN 'waiting' WHEN g % 10 IN (1, 2) THEN 'in_progress' WHEN g % 10 IN (3, 4, 5) THEN 'open' ELSE 'resolved' END,
       'h_' || ((g - 1) % 5 + 1), 'h_' || ((g - 1) % 5 + 1),
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '30 seconds'), timestamptz '2026-12-01T00:00:00Z' + (g * interval '30 seconds')
FROM generate_series(1, 8000) g;
INSERT INTO work_items(id, tenant_id, number, kind, title, description, priority, state, created_by_actor_id, updated_by_actor_id) VALUES
  ('wi_q1','t_1',90001,'issue','Q1','','medium','open','h_1','h_1'),
  ('wi_q2','t_1',90002,'issue','Q2','','medium','open','h_1','h_1'),
  ('wi_q3','t_1',90003,'issue','Q3','','medium','open','h_1','h_1');
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
SELECT 'wi_' || g, 't_' || ((g - 1) % 5 + 1), 'origin', 'r_' || ((((g - 1) % 24) * 5) + ((g - 1) % 5) + 1), 'h_' || ((g - 1) % 5 + 1) FROM generate_series(1, 8000) g
UNION ALL VALUES ('wi_q1','t_1','origin','r_quiet','h_1'),('wi_q2','t_1','origin','r_quiet','h_1'),('wi_q3','t_1','origin','r_quiet','h_1');
INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id)
SELECT 'wi_' || g, 't_' || ((g - 1) % 5 + 1),
       CASE WHEN g <= 250 AND (g - 1) % 5 = 0 THEN 'ag_1' ELSE 'ag_' || ((((g - 1) % 20) * 5) + ((g - 1) % 5) + 1) END,
       'h_' || ((g - 1) % 5 + 1) FROM generate_series(1, 4000) g;

INSERT INTO work_items(id,tenant_id,number,kind,title,description,priority,state,created_by_actor_id,updated_by_actor_id)
SELECT 'zwi'||i,'t_1',100000+i,'issue','test','','medium','open','h_1','h_1' FROM generate_series(1,64000)i;
INSERT INTO work_item_room_links(work_item_id,tenant_id,link_type,room_id,linked_by_actor_id)
SELECT 'zwi'||i,'t_1','origin','r_1','h_1' FROM generate_series(1,64000)i;
COMMIT;
ANALYZE;
`
		if _, err := pool.Exec(ctx, seed64kSQL); err != nil {
			t.Fatalf("seed 64k skew db: %v", err)
		}
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		defer conn.Release()

		q := store.New(pool)
		bt := []string{"text", "boolean", "text", "text", "text", "boolean", "int", "timestamptz", "text", "int"}
		lt := []string{"text", "boolean", "boolean", "int", "timestamptz", "text", "int", "text", "text", "text"}
		type p5 = store.ListWorkItemsForRoomParams
		parityChecks := 0
		for _, tc := range []struct {
			name string
			p    p5
		}{
			{"hot_room_no_peer", p5{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_1", PageLimit: 25}},
			{"hot_room_with_peer", p5{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_1", PeerActorID: "ag_1", PageLimit: 25}},
			{"hot_room_cursor", p5{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_1", HasCursor: true, CursorRank: 2, CursorUpdatedAt: zm6TS("2026-12-30T00:00:00Z"), CursorID: "zwi50000", PageLimit: 25}},
			{"quiet_room_on_72k", p5{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_quiet", PageLimit: 25}},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.ListWorkItemsForRoom(ctx, tc.p) })
			baseArgs := []any{tc.p.TenantID, tc.p.IncludeArchived, tc.p.AccountID, tc.p.RoomID, tc.p.PeerActorID, tc.p.HasCursor, tc.p.CursorRank, tc.p.CursorUpdatedAt, tc.p.CursorID, tc.p.PageLimit}
			parityChecks += zm6AssertParityAllModes(t, conn, "Skew64k/Q5/"+tc.name, bt, zm6BaseListWorkItemsForRoomSQL, baseArgs, lt, s, a, true)
			if _, err := q.ListWorkItemsForRoom(ctx, tc.p); err != nil {
				t.Fatalf("Skew64k/Q5/%s direct call failed: %v", tc.name, err)
			}
		}
		t.Logf("Skew64k differential parity passed: %d mode-case comparisons", parityChecks)

		var cases []skewBenchCase
		for _, wc := range []struct {
			name           string
			p              p5
			maxC, maxG     int64
			forbidSeq      []string
			requireAutoGen bool
			forbidOverBase bool
		}{
			{"Q5 64k hot room", p5{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_1", PageLimit: 25}, 2500, 2900, nil, true, true},
			{"Q5 64k hot+peer", p5{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_1", PeerActorID: "ag_1", PageLimit: 25}, 2500, 2900, nil, true, false},
			{"Q5 64k quiet room", p5{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_quiet", PageLimit: 25}, 50, 50, []string{"work_items"}, false, true},
		} {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.ListWorkItemsForRoom(ctx, wc.p) })
			baseArgs := []any{wc.p.TenantID, wc.p.IncludeArchived, wc.p.AccountID, wc.p.RoomID, wc.p.PeerActorID, wc.p.HasCursor, wc.p.CursorRank, wc.p.CursorUpdatedAt, wc.p.CursorID, wc.p.PageLimit}
			cases = append(cases, skewBenchCase{
				name: wc.name, baseTypes: bt, baseSQL: zm6BaseListWorkItemsForRoomSQL, baseArgs: baseArgs,
				liveTypes: lt, liveSQL: s, liveArgs: a, forbidSeqScanRels: wc.forbidSeq,
				maxCustomBuf: wc.maxC, maxGenericBuf: wc.maxG, maxAutoBuf: wc.maxG,
				requireAutoGen: wc.requireAutoGen, forbidOverBase: wc.forbidOverBase,
			})
		}
		runBenchSuite(t, conn, "skew64k", cases)
	})

	type p3 = store.SearchVoiceLiveMessagesForAccountParams
	type q3SkewSpec struct {
		name           string
		p              p3
		maxB           int64
		nonEmpty       bool
		forbidSeq      []string
		requireAutoGen bool
	}
	mustExec := func(t *testing.T, conn *pgxpool.Conn, label, sqlText string) {
		t.Helper()
		if _, err := conn.Exec(t.Context(), sqlText); err != nil {
			t.Fatalf("%s: %v", label, err)
		}
	}
	openR5DB := func(t *testing.T, dbName, seedSQL string) (*pgxpool.Pool, *pgxpool.Conn) {
		t.Helper()
		pool := zm6SetupIsolatedPool(t, dbName)
		if _, err := pool.Exec(t.Context(), seedSQL); err != nil {
			t.Fatalf("seed %s: %v", dbName, err)
		}
		conn, err := pool.Acquire(t.Context())
		if err != nil {
			t.Fatalf("acquire %s conn: %v", dbName, err)
		}
		t.Cleanup(conn.Release)
		return pool, conn
	}
	runQ3SkewSuite := func(t *testing.T, pool *pgxpool.Pool, conn *pgxpool.Conn, prefix string, specs []q3SkewSpec) {
		t.Helper()
		ctx, q, q3Types := t.Context(), store.New(pool), []string{"text", "text", "text", "text", "text", "int"}
		cases := make([]skewBenchCase, 0, len(specs))
		for _, sc := range specs {
			s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, sc.p) })
			baseArgs := []any{sc.p.AccountID, sc.p.TenantID, sc.p.RoomID, sc.p.Query, sc.p.Cursor, sc.p.PageLimit}
			zm6AssertParityAllModes(t, conn, prefix+"/"+sc.name, q3Types, zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs, q3Types, s, a, sc.nonEmpty)
			if _, err := q.SearchVoiceLiveMessagesForAccount(ctx, sc.p); err != nil {
				t.Fatalf("%s/%s direct call failed: %v", prefix, sc.name, err)
			}
			cases = append(cases, skewBenchCase{
				name: sc.name, baseTypes: q3Types, baseSQL: zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs: baseArgs,
				liveTypes: q3Types, liveSQL: s, liveArgs: a, forbidSeqScanRels: sc.forbidSeq,
				maxCustomBuf: sc.maxB, maxGenericBuf: sc.maxB, maxAutoBuf: sc.maxB,
				requireAutoGen: sc.requireAutoGen, forbidOverBase: true,
			})
		}
		runBenchSuite(t, conn, prefix, cases)
	}

	t.Run("NestedThreadChainParity", func(t *testing.T) {
		pool, conn := openR5DB(t, "zm6_nested", seedFewRoomsSQL)
		// Insert g -> p -> c and deleted-parent g2 -> p2 -> c2 with FK constraints enabled.
		mustExec(t, conn, "seed nested chain", `BEGIN;
INSERT INTO accounts(id, email, password_hash) VALUES ('acct_np','np@zm6.invalid','h'),('acct_npc','npc@zm6.invalid','h'),('acct_ng','ng@zm6.invalid','h'),('acct_ngp','ngp@zm6.invalid','h'),('acct_ndel','ndel@zm6.invalid','h');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ('h_np','t_n','human','NP','acct_np'),('h_npc','t_n','human','NPC','acct_npc'),('h_ng','t_n','human','NG','acct_ng'),('h_ngp','t_n','human','NGP','acct_ngp'),('h_ndel','t_n','human','NDEL','acct_ndel');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ('r_g','t_n','G','h_ng'),('r_g2','t_n','G2','h_ndel');
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES ('ev_g','t_n','r_g',1,'message.created','h_ng','m_root_g','{}'),('ev_g2','t_n','r_g2',1,'message.created','h_ndel','m_root_g2','{}');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) VALUES ('m_root_g','t_n','r_g','h_ng','nested needle g',timestamptz '2026-12-25T10:00:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1),('m_root_g2','t_n','r_g2','h_ndel','delchain g2',timestamptz '2026-12-25T10:03:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1);
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES ('r_p','t_n','P','h_ng','r_g','m_root_g');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id) VALUES ('r_p2','t_n','P2','h_ndel','r_g2','m_root_g2',timestamptz '2026-12-20T00:00:00Z','h_ndel',timestamptz '2026-12-20T00:00:00Z','h_ndel');
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES ('ev_p','t_n','r_p',1,'message.created','h_np','m_root_p','{}'),('ev_p2','t_n','r_p2',1,'message.created','h_ndel','m_root_p2','{}');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) VALUES ('m_root_p','t_n','r_p','h_np','nested needle p',timestamptz '2026-12-25T10:01:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1),('m_root_p2','t_n','r_p2','h_ndel','delchain p2',timestamptz '2026-12-25T10:04:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1);
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES ('r_c','t_n','C','h_np','r_p','m_root_p'),('r_c2','t_n','C2','h_ndel','r_p2','m_root_p2');
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES ('ev_c','t_n','r_c',1,'message.created','h_np','m_c','{}'),('ev_c2','t_n','r_c2',1,'message.created','h_ndel','m_c2','{}');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) VALUES ('m_c','t_n','r_c','h_np','nested needle c',timestamptz '2026-12-25T10:02:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1),('m_c2','t_n','r_c2','h_ndel','delchain c2',timestamptz '2026-12-25T10:05:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',1);
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES ('r_p','t_n','h_np','member','h_ng','ep_np_p'),('r_p','t_n','h_npc','member','h_ng','ep_npc_p'),('r_c','t_n','h_npc','member','h_ng','ep_npc_c'),('r_g','t_n','h_ng','owner','h_ng','ep_ng_g'),('r_g','t_n','h_ngp','owner','h_ng','ep_ngp_g'),('r_p','t_n','h_ngp','member','h_ng','ep_ngp_p'),('r_p2','t_n','h_ndel','member','h_ndel','ep_ndel_p2'),('r_c2','t_n','h_ndel','member','h_ndel','ep_ndel_c2');
COMMIT;`)
		mustExec(t, conn, "vacuum nested", "VACUUM (ANALYZE) rooms, room_members, messages")
		for _, acct := range []string{"acct_np", "acct_npc"} {
			rows, err := store.New(pool).SearchVoiceLiveMessagesForAccount(t.Context(), p3{AccountID: acct, TenantID: "t_n", Query: "needle", PageLimit: 8})
			if err != nil || len(rows) != 1 || rows[0].ID != "m_c" {
				t.Fatalf("nested %s expected [m_c], got len=%d err=%v", acct, len(rows), err)
			}
		}
		runQ3SkewSuite(t, pool, conn, "nested", []q3SkewSpec{
			{"Q3 nested all p-only", p3{AccountID: "acct_np", TenantID: "t_n", Query: "needle", PageLimit: 8}, 35, true, []string{"messages"}, false},
			{"Q3 nested all p+c dedup", p3{AccountID: "acct_npc", TenantID: "t_n", Query: "needle", PageLimit: 8}, 35, true, []string{"messages"}, false},
			{"Q3 nested all g-only", p3{AccountID: "acct_ng", TenantID: "t_n", Query: "needle", PageLimit: 8}, 55, true, []string{"messages"}, false},
			{"Q3 nested all g+p", p3{AccountID: "acct_ngp", TenantID: "t_n", Query: "needle", PageLimit: 8}, 70, true, []string{"messages"}, false},
			{"Q3 nested room r_c", p3{AccountID: "acct_np", TenantID: "t_n", RoomID: "r_c", Query: "needle", PageLimit: 8}, 32, true, []string{"messages"}, false},
			{"Q3 nested room r_p", p3{AccountID: "acct_np", TenantID: "t_n", RoomID: "r_p", Query: "needle", PageLimit: 8}, 15, false, []string{"messages"}, false},
			{"Q3 nested deleted parent", p3{AccountID: "acct_ndel", TenantID: "t_n", Query: "delchain", PageLimit: 8}, 15, false, []string{"messages"}, false},
		})
	})

	t.Run("Work1kDeletedMemberships", func(t *testing.T) {
		pool, conn := openR5DB(t, "zm6_del_mem", seedFewRoomsSQL)
		mustExec(t, conn, "work1k pad", `BEGIN; SET LOCAL session_replication_role = replica;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) SELECT 'm_fw_pad_' || i, 't_1', 'r_few_work', 'h_1', 'commonword hi', timestamptz '2026-12-20T00:00:00Z' + (i * interval '1 second'), '[{"type":"text","text":"x"}]'::jsonb, 'conversation', 100 + i FROM generate_series(1, 1000) i; COMMIT;`)
		for _, ph := range []struct {
			name      string
			from, end int
		}{{"del41", 1, 41}, {"del162", 42, 162}} {
			mustExec(t, conn, ph.name, fmt.Sprintf(`BEGIN; SET LOCAL session_replication_role = replica;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id) SELECT 'r_dx_' || lpad(i::text, 4, '0'), 't_1', 'DX ' || i, 'h_1', timestamptz '2026-12-20T00:00:00Z', 'h_1', timestamptz '2026-12-20T00:00:00Z', 'h_1' FROM generate_series(%d, %d) i;
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) SELECT 'r_dx_' || lpad(i::text, 4, '0'), 't_1', 'h_21', 'member', 'h_1', 'ep_dx_' || i FROM generate_series(%d, %d) i; COMMIT;`, ph.from, ph.end, ph.from, ph.end))
			mustExec(t, conn, "vacuum "+ph.name, "VACUUM (ANALYZE) rooms, room_members, messages")
			runQ3SkewSuite(t, pool, conn, ph.name, []q3SkewSpec{
				{"Q3 " + ph.name + " acct_21 hi", p3{AccountID: "acct_21", TenantID: "t_1", Query: "hi", PageLimit: 8}, 30, false, []string{"messages"}, true},
				{"Q3 " + ph.name + " acct_21 commonword", p3{AccountID: "acct_21", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 45, true, []string{"messages"}, true},
				{"Q3 " + ph.name + " acct_21 hi+m_191", p3{AccountID: "acct_21", TenantID: "t_1", Query: "hi", Cursor: "m_191", PageLimit: 8}, 30, false, []string{"messages"}, true},
			})
		}
	})

	t.Run("UnvacuumedGINPendingList", func(t *testing.T) {
		pool, conn := openR5DB(t, "zm6_ginpend", seedFewRoomsSQL)
		mustExec(t, conn, "vacuum ginpend base", "VACUUM (ANALYZE) room_members, messages")
		mustExec(t, conn, "unvacuumed gin pending insert", `ALTER TABLE messages SET (autovacuum_enabled = false);
BEGIN; SET LOCAL session_replication_role = replica;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) SELECT 'm_pend_' || g, 't_2', 'r_2', 'h_2', 'pending gin token_' || g || ' a_' || (g % 97) || ' b_' || (g % 89) || ' c_' || md5(g::text), timestamptz '2026-12-26T00:00:00Z' + (g * interval '1 second'), '[{"type":"text","text":"x"}]'::jsonb, 'conversation', 50000 + g FROM generate_series(1, 1700) g;
COMMIT; ANALYZE messages;`)
		runQ3SkewSuite(t, pool, conn, "ginpend", []q3SkewSpec{
			{"Q3 ginpend acct_6 notfound+m_5151", p3{AccountID: "acct_6", TenantID: "t_1", Query: "notfound", Cursor: "m_5151", PageLimit: 8}, 55, false, []string{"messages"}, true},
			{"Q3 ginpend acct_6 notfound+m_5311", p3{AccountID: "acct_6", TenantID: "t_1", Query: "notfound", Cursor: "m_5311", PageLimit: 8}, 55, false, []string{"messages"}, true},
			{"Q3 ginpend acct_6 notfound uncursored", p3{AccountID: "acct_6", TenantID: "t_1", Query: "notfound", PageLimit: 8}, 170, false, []string{"messages"}, true},
		})
	})

	t.Run("Pad65With20kEmptyRooms", func(t *testing.T) {
		pool, conn := openR5DB(t, "zm6_pad20k", seedSkewRoomsSQL(1000))
		mustExec(t, conn, "seed 20k rooms + pad64", `BEGIN; SET LOCAL session_replication_role = replica;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) SELECT 'r_b_empty_' || i, 't_b', 'Empty B ' || i, 'h_b1' FROM generate_series(1, 20000) i;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) SELECT 'pad_b_' || i, 't_b', 'r_b1', 'h_b1', 'hello', timestamptz '2026-12-01T00:00:00Z' + (i * interval '1 second'), '[{"type":"text","text":"hello"}]'::jsonb, 'conversation', 100 + i FROM generate_series(1, 1595) i; COMMIT;`)
		mustExec(t, conn, "vacuum pad20k", "VACUUM (ANALYZE) rooms, room_members, messages")
		var msgPages, roomPages int64
		if err := conn.QueryRow(t.Context(), "SELECT pg_relation_size('messages'::regclass)/8192, pg_relation_size('rooms'::regclass)/8192").Scan(&msgPages, &roomPages); err != nil || msgPages != 64 || roomPages < 290 {
			t.Fatalf("expected pad64_20k msg=64 rooms>=290, got msg=%d rooms=%d err=%v", msgPages, roomPages, err)
		}
		runQ3SkewSuite(t, pool, conn, "pad64_20k", []q3SkewSpec{
			{"Q3 20k-p64 acct_b1 notfound", p3{AccountID: "acct_b1", TenantID: "t_b", Query: "notfound", PageLimit: 8}, 68, false, nil, true},
			{"Q3 20k-p64 acct_b1 hi", p3{AccountID: "acct_b1", TenantID: "t_b", Query: "hi", PageLimit: 8}, 68, false, nil, true},
		})
		mustExec(t, conn, "pad to 65 pages", `BEGIN; SET LOCAL session_replication_role = replica;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq) SELECT 'pad_b_' || i, 't_b', 'r_b1', 'h_b1', 'hello', timestamptz '2026-12-01T00:00:00Z' + (i * interval '1 second'), '[{"type":"text","text":"hello"}]'::jsonb, 'conversation', 100 + i FROM generate_series(1596, 1625) i; COMMIT;`)
		mustExec(t, conn, "vacuum pad65 messages", "VACUUM (ANALYZE) messages")
		if err := conn.QueryRow(t.Context(), "SELECT pg_relation_size('messages'::regclass)/8192").Scan(&msgPages); err != nil || msgPages < 65 {
			t.Fatalf("expected pad65_20k msg>=65, got %d err=%v", msgPages, err)
		}
		runQ3SkewSuite(t, pool, conn, "pad65_20k", []q3SkewSpec{
			{"Q3 20k-p65 acct_b1 notfound", p3{AccountID: "acct_b1", TenantID: "t_b", Query: "notfound", PageLimit: 8}, 20, false, nil, true},
			{"Q3 20k-p65 acct_b1 hi", p3{AccountID: "acct_b1", TenantID: "t_b", Query: "hi", PageLimit: 8}, 68, false, nil, true},
			{"Q3 20k-p65 acct_a1 hi", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hi", PageLimit: 8}, 80, false, nil, false},
			{"Q3 20k-p65 acct_a1 hello", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "hello", PageLimit: 8}, 600, true, nil, false},
		})
	})
}
