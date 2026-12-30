package store_test

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// referenceListOwnerActivityDatesSinceSQL is the independent #3194 reference
// oracle using direct access_room joins (excluding deleting rooms, threads
// under deleting/deleted parents, and departed room_member_states epochs).
const referenceListOwnerActivityDatesSinceSQL = `
SELECT activity_date::date AS activity_date, count(*)::bigint AS event_count
FROM (
    SELECT note_date AS activity_date
    FROM public.pocket_notes
    WHERE tenant_id = $1::text
      AND owner_actor_id = $2::text
      AND hidden_at IS NULL
      AND note_date >= $3::date
    UNION ALL
    SELECT (updated_at AT TIME ZONE 'UTC')::date AS activity_date
    FROM public.work_items
    WHERE tenant_id = $1::text
      AND created_by_actor_id = $2::text
      AND archived_at IS NULL
      AND updated_at >= $4::timestamptz
    UNION ALL
    SELECT source_date AS activity_date
    FROM memory_index.tracking_items
    WHERE tenant_id = $1::text
      AND owner_actor_id = $2::text
      AND source_date >= $3::date
    UNION ALL
    SELECT (capture.created_at AT TIME ZONE 'UTC')::date AS activity_date
    FROM public.capture_sessions capture
    JOIN public.rooms room
      ON room.id = capture.room_id
     AND room.tenant_id = capture.tenant_id
     AND room.deleted_at IS NULL
     AND room.deletion_started_at IS NULL
    JOIN public.rooms access_room
      ON access_room.id = COALESCE(room.parent_room_id, room.id)
     AND access_room.tenant_id = room.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
    JOIN public.room_members membership
      ON membership.tenant_id = capture.tenant_id
     AND membership.room_id = access_room.id
     AND membership.actor_id = $2::text
    WHERE capture.tenant_id = $1::text
      AND capture.status = 'finalized'
      AND capture.hidden_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.room_member_states departed
          WHERE departed.room_id = membership.room_id
            AND departed.actor_id = membership.actor_id
            AND departed.participation_epoch_id = membership.membership_epoch_id
            AND departed.left_at IS NOT NULL
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.hidden_meetings hidden
          WHERE hidden.tenant_id = capture.tenant_id
            AND hidden.owner_actor_id = $2::text
            AND hidden.capture_session_id = capture.id
      )
      AND capture.created_at >= $4::timestamptz
) events
GROUP BY activity_date
ORDER BY activity_date ASC`

func TestListOwnerActivityDatesSinceParityPostgres(t *testing.T) {
	pool := hrSetupIsolatedPool(t, "la_activity_parity")
	ctx := t.Context()
	liveSQL := laCaptureLiveSQL(t)

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	// 1. Empty migrated database parity across plan modes and session timezones.
	emptyCases := []struct {
		name string
		args laQueryArgs
	}{
		{"empty_valid", laQueryArgs{laText("t1"), laText("act_t1_u1"), laDate(t, "2026-10-01"), laTimestamptz(t, "2026-10-01T00:00:00Z")}},
		{"empty_null_dates", laQueryArgs{laText("t1"), laText("act_t1_u1"), pgtype.Date{}, pgtype.Timestamptz{}}},
	}
	for _, tz := range []string{"UTC", "Asia/Shanghai"} {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan", "auto"} {
			if _, err := conn.Exec(ctx, "SET TIME ZONE "+quoteLiteral(tz)+"; SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("set tz=%s mode=%s: %v", tz, mode, err)
			}
			if _, err := conn.Exec(ctx, "PREPARE la_empty_live(text, text, date, timestamptz) AS "+liveSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("prepare empty live: %v", err)
			}
			if _, err := conn.Exec(ctx, "PREPARE la_empty_leg(text, text, date, timestamptz) AS "+referenceListOwnerActivityDatesSinceSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("prepare empty legacy: %v", err)
			}
			for _, tc := range emptyCases {
				got, err := laExecPreparedRows(ctx, conn, "la_empty_live", tc.args)
				if err != nil {
					t.Fatalf("empty live %s (%s/%s): %v", tc.name, tz, mode, err)
				}
				leg, err := laExecPreparedRows(ctx, conn, "la_empty_leg", tc.args)
				if err != nil {
					t.Fatalf("empty legacy %s (%s/%s): %v", tc.name, tz, mode, err)
				}
				if len(got) != 0 || len(leg) != 0 {
					t.Fatalf("empty %s (%s/%s): got=%v leg=%v, want empty", tc.name, tz, mode, got, leg)
				}
			}
			_, _ = conn.Exec(ctx, "DEALLOCATE la_empty_live; DEALLOCATE la_empty_leg", pgx.QueryExecModeSimpleProtocol)
		}
	}

	// 2. Seed schema-legal semantic edge-case fixture covering every production
	// room/thread/membership/visibility/hidden/status/boundary/4-source rule.
	seedSQL := `
BEGIN;

INSERT INTO public.accounts (id, email, password_hash) VALUES
  ('acc_u1', 'u1@parity.test', 'h'),
  ('acc_u2', 'u2@parity.test', 'h'),
  ('acc_u3', 'u3@parity.test', 'h'),
  ('acc_u4', 'u4@parity.test', 'h'),
  ('acc_u5', 'u5@parity.test', 'h'),
  ('acc_t2', 't2@parity.test', 'h');

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('act_t1_u1', 't1', 'human', 'Main',       'acc_u1', NULL),
  ('act_t1_u2', 't1', 'human', 'CoMember',   'acc_u2', NULL),
  ('act_t1_u3', 't1', 'human', 'ChildOnly',  'acc_u3', NULL),
  ('act_t1_u4', 't1', 'human', 'ZeroRooms',  'acc_u4', NULL),
  ('act_t1_u5', 't1', 'human', 'Depth2User', 'acc_u5', NULL),
  ('act_t1_ag', 't1', 'agent', 'Agent',      NULL,     't1_ag'),
  ('act_t2_u1', 't2', 'human', 'T2Owner',    'acc_t2', NULL);

INSERT INTO public.agent_registrations (
  actor_id, tenant_id, agent_management_id, agent_type, status,
  instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id,
  represented_human_actor_id, user_artifact_owner_actor_id, created_by_actor_id, visibility_scope
) VALUES (
  'act_t1_ag', 't1', 'mgmt_t1_ag', 'anotherme', 'active',
  'parity', 'test-model', 'comp_1', 'pi', 'wg_1',
  'act_t1_u1', 'act_t1_u1', 'act_t1_u1', 'sponsor'
);

INSERT INTO public.rooms (
  id, tenant_id, name, created_by_actor_id,
  archived_at, archived_by_actor_id,
  deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id,
  direct_human_actor_id, direct_agent_actor_id
) VALUES
  ('r_standalone',   't1', 'Standalone',  'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_other_only',   't1', 'OtherOnly',   'act_t1_u2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_archived',     't1', 'Archived',    'act_t1_u1', '2026-11-01T00:00:00Z', 'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_del_started',  't1', 'DelStarted',  'act_t1_u1', NULL, NULL, '2026-11-01T00:00:00Z', 'act_t1_u1', NULL, NULL, NULL, NULL),
  ('r_deleted',      't1', 'SoftDeleted', 'act_t1_u1', NULL, NULL, '2026-11-01T00:00:00Z', 'act_t1_u1', '2026-11-02T00:00:00Z', 'act_t1_u1', NULL, NULL),
  ('r_direct',       't1', 'Direct',      'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, 'act_t1_u1', 'act_t1_ag'),
  ('r_left_del',     't1', 'LeftDelete',  'act_t1_u2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_left_state',   't1', 'LeftState',   'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_p_live',       't1', 'ParentLive',  'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_p_del',        't1', 'ParentDel',   'act_t1_u1', NULL, NULL, '2026-11-01T00:00:00Z', 'act_t1_u1', '2026-11-02T00:00:00Z', 'act_t1_u1', NULL, NULL),
  ('r_p_both',       't1', 'ParentBoth',  'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_p_left_state', 't1', 'ParentLeftS', 'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_g_live',       't1', 'GrandLive',   'act_t1_u5', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_g_live2',      't1', 'GrandLive2',  'act_t1_u5', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_t2_main',      't2', 'T2Main',      'act_t2_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_t2_p',         't2', 'T2Parent',    'act_t2_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);

INSERT INTO public.rooms (
  id, tenant_id, name, created_by_actor_id,
  side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications
) VALUES
  ('r_side_std', 't1', 'SideStd', 'act_t1_u1', 'r_direct', 'standard', 'act_t1_u1', false, false),
  ('r_side_btw', 't1', 'SideBtw', 'act_t1_u1', 'r_direct', 'btw',      'act_t1_u1', true,  true);

INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES
  ('m_p_live_1',   't1', 'r_p_live',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_live_2',   't1', 'r_p_live',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_live_del', 't1', 'r_p_live',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_del_1',    't1', 'r_p_del',        'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_del_2',    't1', 'r_p_del',        'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_both_1',   't1', 'r_p_both',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_left_1',   't1', 'r_p_left_state', 'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_g_live_1',   't1', 'r_g_live',       'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_g_live2_1',  't1', 'r_g_live2',      'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_t2_p_1',     't2', 'r_t2_p',         'act_t2_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb);

INSERT INTO public.rooms (
  id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id,
  deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id
) VALUES
  ('r_th_live_1',      't1', 'ThLive1',     'act_t1_u1', 'r_p_live',       'm_p_live_1',   NULL, NULL, NULL, NULL),
  ('r_th_live_2',      't1', 'ThLive2',     'act_t1_u1', 'r_p_live',       'm_p_live_2',   NULL, NULL, NULL, NULL),
  ('r_th_deleted',     't1', 'ThDeleted',   'act_t1_u1', 'r_p_live',       'm_p_live_del', '2026-11-01T00:00:00Z', 'act_t1_u1', '2026-11-02T00:00:00Z', 'act_t1_u1'),
  ('r_th_under_del_1', 't1', 'ThUnderDel1', 'act_t1_u1', 'r_p_del',        'm_p_del_1',    NULL, NULL, NULL, NULL),
  ('r_th_under_del_2', 't1', 'ThUnderDel2', 'act_t1_u1', 'r_p_del',        'm_p_del_2',    NULL, NULL, NULL, NULL),
  ('r_th_both',        't1', 'ThBoth',      'act_t1_u1', 'r_p_both',       'm_p_both_1',   NULL, NULL, NULL, NULL),
  ('r_th_left_st',     't1', 'ThLeftState', 'act_t1_u1', 'r_p_left_state', 'm_p_left_1',   NULL, NULL, NULL, NULL),
  ('r_m_live',         't1', 'MidLive',     'act_t1_u5', 'r_g_live',       'm_g_live_1',   NULL, NULL, NULL, NULL),
  ('r_m_del',          't1', 'MidDel',      'act_t1_u5', 'r_g_live2',      'm_g_live2_1',  '2026-11-01T00:00:00Z', 'act_t1_u5', '2026-11-02T00:00:00Z', 'act_t1_u5'),
  ('r_t2_th',          't2', 'T2Thread',    'act_t2_u1', 'r_t2_p',         'm_t2_p_1',     NULL, NULL, NULL, NULL);

INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES
  ('m_m_live_1', 't1', 'r_m_live', 'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_m_del_1',  't1', 'r_m_del',  'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb);

INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES
  ('r_l_live',       't1', 'LeafLive',     'act_t1_u5', 'r_m_live', 'm_m_live_1'),
  ('r_l_under_mdel', 't1', 'LeafUnderDel', 'act_t1_u5', 'r_m_del',  'm_m_del_1');

INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
  ('r_standalone',     't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_archived',       't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_del_started',    't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_deleted',        't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_direct',         't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_side_std',       't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_left_del',       't1', 'act_t1_u1', 'member', 'act_t1_u2'),
  ('r_left_state',     't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_p_live',         't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_p_del',          't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_th_under_del_2', 't1', 'act_t1_u1', 'member', 'act_t1_u1'),
  ('r_p_both',         't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_th_both',        't1', 'act_t1_u1', 'member', 'act_t1_u1'),
  ('r_p_left_state',   't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_standalone',     't1', 'act_t1_u2', 'member', 'act_t1_u1'),
  ('r_other_only',     't1', 'act_t1_u2', 'owner',  'act_t1_u2'),
  ('r_left_del',       't1', 'act_t1_u2', 'owner',  'act_t1_u2'),
  ('r_side_btw',       't1', 'act_t1_u2', 'member', 'act_t1_u1'),
  ('r_p_live',         't1', 'act_t1_u2', 'member', 'act_t1_u1'),
  ('r_m_live',         't1', 'act_t1_u2', 'member', 'act_t1_u5'),
  ('r_th_live_1',      't1', 'act_t1_u3', 'member', 'act_t1_u1'),
  ('r_th_under_del_2', 't1', 'act_t1_u3', 'member', 'act_t1_u1'),
  ('r_g_live',         't1', 'act_t1_u5', 'owner',  'act_t1_u5'),
  ('r_l_under_mdel',   't1', 'act_t1_u5', 'member', 'act_t1_u5'),
  ('r_t2_main',        't2', 'act_t2_u1', 'owner',  'act_t2_u1'),
  ('r_t2_p',           't2', 'act_t2_u1', 'owner',  'act_t2_u1');

DELETE FROM public.room_members WHERE room_id = 'r_left_del' AND actor_id = 'act_t1_u1';

INSERT INTO public.room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
SELECT m.room_id, m.actor_id, '2026-11-10T00:00:00Z', 5, m.membership_epoch_id
FROM public.room_members m
WHERE m.actor_id = 'act_t1_u1' AND m.room_id IN ('r_left_state', 'r_p_left_state');

INSERT INTO public.voice_sessions (
  id, tenant_id, room_id, created_by_actor_id, status, closed_at,
  provider_room_name, participant_identity, purpose
)
SELECT 'vs_' || r.id, r.tenant_id, r.id, r.created_by_actor_id, 'closed', '2026-10-01T00:00:00Z',
       'lk_' || r.id, 'p_' || r.id, 'chat_dictation'
FROM public.rooms r;

INSERT INTO public.capture_sessions (
  id, tenant_id, room_id, created_by_actor_id, status,
  created_at, updated_at, voice_session_id, requested_transcript_start_offset_ms, hidden_at
) VALUES
  ('cap_before_1us',     't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-09-30 23:59:59.999999+00', '2026-09-30 23:59:59.999999+00', 'vs_r_standalone',     0, NULL),
  ('cap_exact_since',    't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-01 00:00:00.000000+00', '2026-10-01 00:00:00.000000+00', 'vs_r_standalone',     0, NULL),
  ('cap_utc_late',       't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-01 23:59:59.999999+00', '2026-10-01 23:59:59.999999+00', 'vs_r_standalone',     0, NULL),
  ('cap_utc_next',       't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-02 00:00:00.000000+00', '2026-10-02 00:00:00.000000+00', 'vs_r_standalone',     0, NULL),
  ('cap_st_starting',    't1', 'r_standalone',     'act_t1_u1', 'starting',   '2026-10-03 10:00:00+00',        '2026-10-03 10:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_st_recording',   't1', 'r_archived',       'act_t1_u1', 'recording',  '2026-10-03 11:00:00+00',        '2026-10-03 11:00:00+00',        'vs_r_archived',       0, NULL),
  ('cap_st_finalizing',  't1', 'r_del_started',    'act_t1_u1', 'finalizing', '2026-10-03 12:00:00+00',        '2026-10-03 12:00:00+00',        'vs_r_del_started',    0, NULL),
  ('cap_st_recovering',  't1', 'r_standalone',     'act_t1_u1', 'recovering', '2026-10-03 13:00:00+00',        '2026-10-03 13:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_st_failed',      't1', 'r_standalone',     'act_t1_u1', 'failed',     '2026-10-03 14:00:00+00',        '2026-10-03 14:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_global_hid',     't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-04 10:00:00+00',        '2026-10-04 10:00:00+00',        'vs_r_standalone',     0, '2026-10-04 12:00:00+00'),
  ('cap_hid_u1',         't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-05 10:00:00+00',        '2026-10-05 10:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_hid_u2',         't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-06 10:00:00+00',        '2026-10-06 10:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_other_only',     't1', 'r_other_only',     'act_t1_u2', 'finalized',  '2026-10-07 10:00:00+00',        '2026-10-07 10:00:00+00',        'vs_r_other_only',     0, NULL),
  ('cap_archived',       't1', 'r_archived',       'act_t1_u1', 'finalized',  '2026-10-08 10:00:00+00',        '2026-10-08 10:00:00+00',        'vs_r_archived',       0, NULL),
  ('cap_del_started',    't1', 'r_del_started',    'act_t1_u1', 'finalized',  '2026-10-09 10:00:00+00',        '2026-10-09 10:00:00+00',        'vs_r_del_started',    0, NULL),
  ('cap_deleted',        't1', 'r_deleted',        'act_t1_u1', 'finalized',  '2026-10-10 10:00:00+00',        '2026-10-10 10:00:00+00',        'vs_r_deleted',        0, NULL),
  ('cap_direct',         't1', 'r_direct',         'act_t1_u1', 'finalized',  '2026-10-11 10:00:00+00',        '2026-10-11 10:00:00+00',        'vs_r_direct',         0, NULL),
  ('cap_side_std',       't1', 'r_side_std',       'act_t1_u1', 'finalized',  '2026-10-12 10:00:00+00',        '2026-10-12 10:00:00+00',        'vs_r_side_std',       0, NULL),
  ('cap_side_btw',       't1', 'r_side_btw',       'act_t1_u2', 'finalized',  '2026-10-13 10:00:00+00',        '2026-10-13 10:00:00+00',        'vs_r_side_btw',       0, NULL),
  ('cap_left_del',       't1', 'r_left_del',       'act_t1_u2', 'finalized',  '2026-10-14 10:00:00+00',        '2026-10-14 10:00:00+00',        'vs_r_left_del',       0, NULL),
  ('cap_left_state',     't1', 'r_left_state',     'act_t1_u1', 'finalized',  '2026-10-15 10:00:00+00',        '2026-10-15 10:00:00+00',        'vs_r_left_state',     0, NULL),
  ('cap_p_live',         't1', 'r_p_live',         'act_t1_u1', 'finalized',  '2026-10-16 10:00:00+00',        '2026-10-16 10:00:00+00',        'vs_r_p_live',         0, NULL),
  ('cap_th_live_1',      't1', 'r_th_live_1',      'act_t1_u1', 'finalized',  '2026-10-17 10:00:00+00',        '2026-10-17 10:00:00+00',        'vs_r_th_live_1',      0, NULL),
  ('cap_th_live_2',      't1', 'r_th_live_2',      'act_t1_u1', 'finalized',  '2026-10-17 14:00:00+00',        '2026-10-17 14:00:00+00',        'vs_r_th_live_2',      0, NULL),
  ('cap_th_deleted',     't1', 'r_th_deleted',     'act_t1_u1', 'finalized',  '2026-10-18 10:00:00+00',        '2026-10-18 10:00:00+00',        'vs_r_th_deleted',     0, NULL),
  ('cap_p_del',          't1', 'r_p_del',          'act_t1_u1', 'finalized',  '2026-10-19 10:00:00+00',        '2026-10-19 10:00:00+00',        'vs_r_p_del',          0, NULL),
  ('cap_th_under_del_1', 't1', 'r_th_under_del_1', 'act_t1_u1', 'finalized',  '2026-10-20 10:00:00+00',        '2026-10-20 10:00:00+00',        'vs_r_th_under_del_1', 0, NULL),
  ('cap_th_under_del_2', 't1', 'r_th_under_del_2', 'act_t1_u1', 'finalized',  '2026-10-21 10:00:00+00',        '2026-10-21 10:00:00+00',        'vs_r_th_under_del_2', 0, NULL),
  ('cap_th_both',        't1', 'r_th_both',        'act_t1_u1', 'finalized',  '2026-10-22 10:00:00+00',        '2026-10-22 10:00:00+00',        'vs_r_th_both',        0, NULL),
  ('cap_th_left_st',     't1', 'r_th_left_st',     'act_t1_u1', 'finalized',  '2026-10-23 10:00:00+00',        '2026-10-23 10:00:00+00',        'vs_r_th_left_st',     0, NULL),
  ('cap_g_live',         't1', 'r_g_live',         'act_t1_u5', 'finalized',  '2026-10-24 10:00:00+00',        '2026-10-24 10:00:00+00',        'vs_r_g_live',         0, NULL),
  ('cap_m_live',         't1', 'r_m_live',         'act_t1_u5', 'finalized',  '2026-10-25 10:00:00+00',        '2026-10-25 10:00:00+00',        'vs_r_m_live',         0, NULL),
  ('cap_l_live',         't1', 'r_l_live',         'act_t1_u5', 'finalized',  '2026-10-26 10:00:00+00',        '2026-10-26 10:00:00+00',        'vs_r_l_live',         0, NULL),
  ('cap_l_under_mdel',   't1', 'r_l_under_mdel',   'act_t1_u5', 'finalized',  '2026-10-27 10:00:00+00',        '2026-10-27 10:00:00+00',        'vs_r_l_under_mdel',   0, NULL),
  ('cap_dup_1',          't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-11-15 01:00:00+00',        '2026-11-15 01:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_dup_2',          't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-11-15 02:00:00+00',        '2026-11-15 02:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_dup_3',          't1', 'r_p_live',         'act_t1_u1', 'finalized',  '2026-11-15 03:00:00+00',        '2026-11-15 03:00:00+00',        'vs_r_p_live',         0, NULL),
  ('cap_dup_4',          't1', 'r_th_live_1',      'act_t1_u1', 'finalized',  '2026-11-15 04:00:00+00',        '2026-11-15 04:00:00+00',        'vs_r_th_live_1',      0, NULL),
  ('cap_dup_5',          't1', 'r_th_both',        'act_t1_u1', 'finalized',  '2026-11-15 05:00:00+00',        '2026-11-15 05:00:00+00',        'vs_r_th_both',        0, NULL),
  ('cap_t2_1',           't2', 'r_t2_main',        'act_t2_u1', 'finalized',  '2026-10-01 12:00:00+00',        '2026-10-01 12:00:00+00',        'vs_r_t2_main',        0, NULL),
  ('cap_t2_th',          't2', 'r_t2_th',          'act_t2_u1', 'finalized',  '2026-11-15 12:00:00+00',        '2026-11-15 12:00:00+00',        'vs_r_t2_th',          0, NULL);

INSERT INTO public.hidden_meetings (tenant_id, owner_actor_id, capture_session_id) VALUES
  ('t1', 'act_t1_u1', 'cap_hid_u1'),
  ('t1', 'act_t1_u2', 'cap_hid_u2');

INSERT INTO public.pocket_notes (tenant_id, owner_actor_id, note_date, body, hidden_at) VALUES
  ('t1', 'act_t1_u1', '2026-09-30', 'before', NULL),
  ('t1', 'act_t1_u1', '2026-10-01', 'exact',  NULL),
  ('t1', 'act_t1_u1', '2026-10-04', 'hidden', '2026-10-04 15:00:00+00'),
  ('t1', 'act_t1_u1', '2026-11-15', 'dup',    NULL),
  ('t1', 'act_t1_u1', '2026-12-01', 'only',   NULL),
  ('t2', 'act_t2_u1', '2026-11-15', 't2',     NULL);

INSERT INTO public.work_items (
  id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id, archived_at, updated_at
) VALUES
  ('wi_before',   't1', 1, 'issue', 'before',   'act_t1_u1', 'act_t1_u1', NULL,                    '2026-09-30 23:59:59.999999+00'),
  ('wi_exact',    't1', 2, 'issue', 'exact',    'act_t1_u1', 'act_t1_u1', NULL,                    '2026-10-01 00:00:00+00'),
  ('wi_archived', 't1', 3, 'issue', 'archived', 'act_t1_u1', 'act_t1_u1', '2026-10-05 00:00:00+00','2026-10-05 10:00:00+00'),
  ('wi_other',    't1', 4, 'issue', 'other',    'act_t1_u2', 'act_t1_u1', NULL,                    '2026-10-06 10:00:00+00'),
  ('wi_dup_1',    't1', 5, 'issue', 'dup1',     'act_t1_u1', 'act_t1_u1', NULL,                    '2026-11-15 23:59:59+00'),
  ('wi_dup_2',    't1', 6, 'task',  'dup2',     'act_t1_u1', 'act_t1_u1', NULL,                    '2026-11-15 12:00:00+00'),
  ('wi_only_day', 't1', 7, 'issue', 'only_day', 'act_t1_u1', 'act_t1_u1', NULL,                    '2026-12-02 00:00:00+00'),
  ('wi_t2',       't2', 1, 'issue', 't2',       'act_t2_u1', 'act_t2_u1', NULL,                    '2026-11-15 12:00:00+00');

INSERT INTO memory_index.tracking_items (
  id, tenant_id, owner_actor_id, kind, content, source_ref, source_date, source_timezone
) VALUES
  ('ti_00000000000000000000000000000001', 't1', 'act_t1_u1', 'todo',     'before', 'r:1', '2026-09-30', 'UTC'),
  ('ti_00000000000000000000000000000002', 't1', 'act_t1_u1', 'todo',     'exact',  'r:2', '2026-10-01', 'UTC'),
  ('ti_00000000000000000000000000000003', 't1', 'act_t1_u1', 'meeting',  'dup1',   'r:3', '2026-11-15', 'UTC'),
  ('ti_00000000000000000000000000000004', 't1', 'act_t1_u1', 'question', 'dup2',   'r:4', '2026-11-15', 'UTC'),
  ('ti_00000000000000000000000000000005', 't1', 'act_t1_u1', 'todo',     'only',   'r:5', '2026-12-03', 'UTC'),
  ('ti_00000000000000000000000000000006', 't2', 'act_t2_u1', 'todo',     't2',     'r:6', '2026-11-15', 'UTC');

COMMIT;
ANALYZE;
`
	if _, err := conn.Exec(ctx, seedSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("seed parity fixture: %v", err)
	}

	// Independent hand-verified expected results per case enforcing #3194:
	// excludes deleting rooms (2026-10-09), departed rooms (2026-10-15),
	// child threads under departed parents (2026-10-23), and child threads
	// under deleted parents (2026-10-21, 2026-10-27).
	u1FullWant := []laDayCount{
		{"2026-10-01", 5}, {"2026-10-02", 1}, {"2026-10-06", 1}, {"2026-10-08", 1},
		{"2026-10-11", 1}, {"2026-10-12", 1},
		{"2026-10-16", 1}, {"2026-10-17", 2}, {"2026-10-22", 1},
		{"2026-11-15", 10}, {"2026-12-01", 1}, {"2026-12-02", 1},
		{"2026-12-03", 1},
	}
	u1Plus8Want := append([]laDayCount{{"2026-10-01", 1}}, u1FullWant[1:]...)
	u1NullSinceDateWant := []laDayCount{
		{"2026-10-01", 3}, {"2026-10-02", 1}, {"2026-10-06", 1}, {"2026-10-08", 1},
		{"2026-10-11", 1}, {"2026-10-12", 1},
		{"2026-10-16", 1}, {"2026-10-17", 2}, {"2026-10-22", 1},
		{"2026-11-15", 7}, {"2026-12-02", 1},
	}

	dOct01 := laDate(t, "2026-10-01")
	dOct02 := laDate(t, "2026-10-02")
	tsOct01 := laTimestamptz(t, "2026-10-01T00:00:00Z")
	tsOct02Plus8 := laTimestamptz(t, "2026-10-02T00:00:00+08:00")

	parityCases := []struct {
		name string
		args laQueryArgs
		want []laDayCount
	}{
		{"u1_full_matrix", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct01, tsOct01}, u1FullWant},
		{"u1_tight_boundary_us", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct02, laTimestamptz(t, "2026-10-01T23:59:59.999999Z")}, u1Plus8Want},
		{"u1_plus8_utc_boundary", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct02, tsOct02Plus8}, u1Plus8Want},
		{"u1_future_zero", laQueryArgs{laText("t1"), laText("act_t1_u1"), laDate(t, "2027-01-01"), laTimestamptz(t, "2027-01-01T00:00:00Z")}, []laDayCount{}},
		{"u1_null_since_at", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct01, pgtype.Timestamptz{}}, []laDayCount{{"2026-10-01", 2}, {"2026-11-15", 3}, {"2026-12-01", 1}, {"2026-12-03", 1}}},
		{"u1_null_since_date", laQueryArgs{laText("t1"), laText("act_t1_u1"), pgtype.Date{}, tsOct01}, u1NullSinceDateWant},
		{"u1_null_tenant", laQueryArgs{pgtype.Text{}, laText("act_t1_u1"), dOct01, tsOct01}, []laDayCount{}},
		{"u1_null_owner", laQueryArgs{laText("t1"), pgtype.Text{}, dOct01, tsOct01}, []laDayCount{}},
		{"u2_comember_and_mid_depth2", laQueryArgs{laText("t1"), laText("act_t1_u2"), dOct01, tsOct01}, []laDayCount{
			{"2026-10-01", 2}, {"2026-10-02", 1}, {"2026-10-05", 1}, {"2026-10-06", 1},
			{"2026-10-07", 1}, {"2026-10-13", 1}, {"2026-10-14", 1}, {"2026-10-16", 1},
			{"2026-10-17", 2}, {"2026-11-15", 4},
		}},
		{"u3_child_under_deleted_parent_blocked", laQueryArgs{laText("t1"), laText("act_t1_u3"), dOct01, tsOct01}, []laDayCount{}},
		{"u4_zero_rooms", laQueryArgs{laText("t1"), laText("act_t1_u4"), dOct01, tsOct01}, []laDayCount{}},
		{"u5_depth2_1hop", laQueryArgs{laText("t1"), laText("act_t1_u5"), dOct01, tsOct01}, []laDayCount{{"2026-10-24", 1}, {"2026-10-25", 1}}},
		{"t2_isolation", laQueryArgs{laText("t2"), laText("act_t2_u1"), dOct01, tsOct01}, []laDayCount{{"2026-10-01", 1}, {"2026-11-15", 4}}},
		{"cross_tenant_mismatch", laQueryArgs{laText("t2"), laText("act_t1_u1"), dOct01, tsOct01}, []laDayCount{}},
	}

	// Verify typed sqlc method call end-to-end on the main matrix.
	typedRows, err := store.New(pool).ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
		TenantID:     "t1",
		OwnerActorID: "act_t1_u1",
		SinceDate:    dOct01,
		SinceAt:      tsOct01,
	})
	if err != nil {
		t.Fatalf("typed ListOwnerActivityDatesSince: %v", err)
	}
	typedGot, err := laToDayCounts(typedRows)
	if err != nil {
		t.Fatalf("convert typed rows: %v", err)
	}
	if diff := laDiffDayCounts(typedGot, u1FullWant); diff != "" {
		t.Fatalf("typed ListOwnerActivityDatesSince mismatch: %s", diff)
	}

	// Verify 3 plan_cache_mode x 2 session timezones with real PREPARE/EXECUTE
	// against both independent expected rows and the verbatim legacy oracle.
	for _, tz := range []string{"UTC", "Asia/Shanghai"} {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan", "auto"} {
			t.Run(strings.ReplaceAll(tz, "/", "_")+"/"+mode, func(t *testing.T) {
				if _, err := conn.Exec(ctx, "SET TIME ZONE "+quoteLiteral(tz)+"; SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("set tz=%s mode=%s: %v", tz, mode, err)
				}
				if _, err := conn.Exec(ctx, "PREPARE la_par_live(text, text, date, timestamptz) AS "+liveSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("prepare parity live: %v", err)
				}
				if _, err := conn.Exec(ctx, "PREPARE la_par_leg(text, text, date, timestamptz) AS "+referenceListOwnerActivityDatesSinceSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("prepare parity legacy: %v", err)
				}
				defer func() {
					_, _ = conn.Exec(ctx, "DEALLOCATE la_par_live; DEALLOCATE la_par_leg", pgx.QueryExecModeSimpleProtocol)
				}()
				warmups := 0
				if mode == "auto" {
					warmups = 6
					for i := 0; i < warmups; i++ {
						if _, err := laExecPreparedRows(ctx, conn, "la_par_live", parityCases[0].args); err != nil {
							t.Fatalf("warmup live (%s/%s): %v", tz, mode, err)
						}
						if _, err := laExecPreparedRows(ctx, conn, "la_par_leg", parityCases[0].args); err != nil {
							t.Fatalf("warmup legacy (%s/%s): %v", tz, mode, err)
						}
					}
				}
				for _, tc := range parityCases {
					got, err := laExecPreparedRows(ctx, conn, "la_par_live", tc.args)
					if err != nil {
						t.Fatalf("live %s (%s/%s): %v", tc.name, tz, mode, err)
					}
					leg, err := laExecPreparedRows(ctx, conn, "la_par_leg", tc.args)
					if err != nil {
						t.Fatalf("legacy %s (%s/%s): %v", tc.name, tz, mode, err)
					}
					if diff := laDiffDayCounts(got, tc.want); diff != "" {
						t.Fatalf("live %s (%s/%s) vs expected mismatch: %s", tc.name, tz, mode, diff)
					}
					if diff := laDiffDayCounts(got, leg); diff != "" {
						t.Fatalf("live %s (%s/%s) vs legacy oracle mismatch: %s", tc.name, tz, mode, diff)
					}
				}
				gen, cus, err := laPreparedCounts(ctx, conn, "la_par_live")
				if err != nil {
					t.Fatalf("prepared counts (%s/%s): %v", tz, mode, err)
				}
				wantTotal := int64(len(parityCases) + warmups)
				if gen+cus != wantTotal {
					t.Fatalf("parity (%s/%s): generic=%d + custom=%d != %d", tz, mode, gen, cus, wantTotal)
				}
				if mode == "force_generic_plan" && (gen != wantTotal || cus != 0) {
					t.Fatalf("parity (%s/%s): expected generic=%d custom=0, got %d/%d", tz, mode, wantTotal, gen, cus)
				}
				if mode == "force_custom_plan" && (cus != wantTotal || gen != 0) {
					t.Fatalf("parity (%s/%s): expected generic=0 custom=%d, got %d/%d", tz, mode, wantTotal, gen, cus)
				}
				t.Logf("parity tz=%s mode=%s cases=%d warmups=%d generic_plans=%d custom_plans=%d",
					tz, mode, len(parityCases), warmups, gen, cus)
			})
		}
	}

	// 3. Negative controls: prove the harness detects both a mutated count and a
	// broken query missing the #3194 deletion_started_at / departed-member guard.
	badExpected := append([]laDayCount(nil), u1FullWant...)
	badExpected[0].Count++
	if laDiffDayCounts(u1FullWant, badExpected) == "" {
		t.Fatal("negative control failed: laDiffDayCounts missed mutated event_count")
	}
	brokenLeakSQL := `
SELECT (c.created_at AT TIME ZONE 'UTC')::date AS activity_date, count(*)::bigint AS event_count
FROM public.room_members m
JOIN public.rooms r ON r.id = m.room_id AND r.tenant_id = m.tenant_id AND r.deleted_at IS NULL AND r.parent_room_id IS NULL
JOIN public.capture_sessions c ON c.room_id = r.id AND c.tenant_id = $1::text AND c.status = 'finalized' AND c.hidden_at IS NULL AND c.created_at >= $4::timestamptz
WHERE m.tenant_id = $1::text AND m.actor_id = $2::text AND $3::date IS NOT NULL
GROUP BY activity_date ORDER BY activity_date ASC`
	if _, err := conn.Exec(ctx, "SET TIME ZONE 'UTC'; PREPARE la_neg_broken(text, text, date, timestamptz) AS "+brokenLeakSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("prepare negative control: %v", err)
	}
	defer func() { _, _ = conn.Exec(ctx, "DEALLOCATE la_neg_broken", pgx.QueryExecModeSimpleProtocol) }()
	brokenGot, err := laExecPreparedRows(ctx, conn, "la_neg_broken", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct01, tsOct01})
	if err != nil {
		t.Fatalf("execute negative control: %v", err)
	}
	if laDiffDayCounts(brokenGot, u1FullWant) == "" {
		t.Fatal("negative control failed: broken query missing departure/deletion guards unexpectedly matched u1FullWant")
	}
}
