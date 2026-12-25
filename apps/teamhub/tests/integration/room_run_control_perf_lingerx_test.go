package integration_test

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	perfTenantID      = "tenant_perf_bench"
	perfOtherTenantID = "tenant_perf_other"
	perfOwnerAcctID   = "acct_perf_owner"
	perfPeerAcctID    = "acct_perf_peer"
	perfOtherAcctID   = "acct_perf_other"
)

// legacyRoomRunControlSQL preserves the pre-optimization SQL verbatim so
// dual-track tests verify byte-for-byte semantic equivalence and measure exact
// buffer/latency improvements on the same database state.
var legacyRoomRunControlSQL = map[string]string{
	"ListRunningRoomIDsForTenantAccount": `
SELECT room.id
FROM agent_local_runs run
JOIN agent_execution_contexts context ON context.context_key=run.context_key
JOIN active_room_members agent_member
  ON agent_member.room_id=context.room_id
 AND agent_member.actor_id=context.agent_actor_id
 AND agent_member.membership_epoch_id=context.membership_epoch_id
JOIN rooms status_room
  ON status_room.id=run.status_room_id
 AND status_room.tenant_id=context.tenant_id
JOIN rooms room
  ON room.id=context.room_id
 AND room.tenant_id=context.tenant_id
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.account_id=$1::text
 AND caller.kind='human'
JOIN active_room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
LEFT JOIN agent_registrations registration
  ON registration.actor_id=context.agent_actor_id
 AND registration.tenant_id=context.tenant_id
LEFT JOIN local_computers computer
  ON computer.computer_id=registration.computer_id
 AND computer.removed_at IS NULL
WHERE context.context_kind='meta'
  AND context.tenant_id=$2::text
  AND (
    run.status='running'
    OR (
      run.status='queued'
      AND (
        coalesce(registration.computer_id,'')=''
        OR computer.status='online'
      )
    )
  )
  AND run.status_room_id IS NOT NULL
  AND NOT agent_local_run_replied(run.run_id)
  AND status_room.deleted_at IS NULL
  AND status_room.deletion_started_at IS NULL
  AND room_actor_participating(status_room.id,caller.id)
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
  AND room_actor_participating(room.id,caller.id)
UNION
SELECT room.id
FROM work_items item
JOIN task_execution_generations generation
  ON generation.task_id=item.id
 AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
CROSS JOIN LATERAL (
  SELECT origin.room_id
  FROM work_item_room_links origin
  WHERE origin.work_item_id=item.id
    AND origin.tenant_id=item.tenant_id
    AND origin.link_type='origin'
  UNION
  SELECT live.home_room_id AS room_id
  FROM voice_live_tasks live
  WHERE live.work_item_id=item.id
) task_link
JOIN rooms task_room
  ON task_room.id=task_link.room_id
 AND task_room.tenant_id=item.tenant_id
JOIN rooms room
  ON room.id=COALESCE(task_room.parent_room_id,task_room.id)
 AND room.tenant_id=item.tenant_id
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.account_id=$1::text
 AND caller.kind='human'
JOIN active_room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
JOIN agent_registrations registration
  ON registration.actor_id=generation.result_agent_actor_id
 AND registration.tenant_id=item.tenant_id
 AND registration.status='active'
LEFT JOIN local_computers computer
  ON computer.computer_id=registration.computer_id
 AND computer.removed_at IS NULL
WHERE item.tenant_id=$2::text
  AND item.kind='task'
  AND item.archived_at IS NULL
  AND NOT item.quiet
  AND item.task_execution_generation IS NOT NULL
  AND item.task_execution_status='running'
  AND (
    coalesce(registration.computer_id,'')=''
    OR computer.status='online'
    OR EXISTS (
      SELECT 1
      FROM agent_execution_contexts alter_ego_context
      JOIN agent_local_runs alter_ego_run
        ON alter_ego_run.context_key=alter_ego_context.context_key
      WHERE alter_ego_context.tenant_id=item.tenant_id
        AND alter_ego_context.context_kind='alter_ego'
        AND alter_ego_context.agent_actor_id=generation.result_agent_actor_id
        AND alter_ego_context.task_id=item.id
        AND alter_ego_run.status='running'
    )
  )
  AND task_room.deleted_at IS NULL
  AND task_room.deletion_started_at IS NULL
  AND room_actor_participating(task_room.id,caller.id)
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND room_actor_participating(room.id,caller.id)
ORDER BY id`,

	"ListFailedRoomRunsForTenantAccount": `
WITH latest AS (
    SELECT DISTINCT ON (room.id)
           room.id AS room_id,
           run.run_id,
           run.status,
           coalesce(run.status_room_id, '')::text AS status_room_id,
           context.tenant_id,
           caller.id AS caller_actor_id,
           context.agent_actor_id,
           COALESCE(run.finished_at, run.updated_at)::timestamptz AS failed_at,
           run.attempt_count,
           run.visibility_kind,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal
    FROM agent_local_runs run
    JOIN agent_execution_contexts context ON context.context_key=run.context_key
    JOIN active_room_members agent_member
      ON agent_member.room_id=context.room_id
     AND agent_member.actor_id=context.agent_actor_id
     AND agent_member.membership_epoch_id=context.membership_epoch_id
    JOIN rooms status_room
      ON status_room.id=COALESCE(run.status_room_id, context.room_id)
     AND status_room.tenant_id=context.tenant_id
    JOIN rooms room ON room.id=context.room_id AND room.tenant_id=context.tenant_id
    JOIN actors caller ON caller.tenant_id=room.tenant_id
      AND caller.account_id=$1::text AND caller.kind='human'
    JOIN active_room_members membership ON membership.room_id=room.id AND membership.actor_id=caller.id
    WHERE context.context_kind='meta'
      AND run.created_at > clock_timestamp() - interval '7 days'
      AND context.tenant_id=$2::text
      AND status_room.deleted_at IS NULL AND status_room.deletion_started_at IS NULL
      AND (status_room.side_chat_kind <> 'btw' OR status_room.owner_human_actor_id = caller.id)
      AND room_actor_participating(status_room.id,caller.id)
      AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
      AND NOT room.mute_notifications
      AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
      AND room_actor_participating(room.id,caller.id)
    ORDER BY room.id, run.created_at DESC, run.run_id DESC
)
SELECT latest.room_id,
       latest.run_id,
       latest.status_room_id,
       coalesce(CASE WHEN status_room.id IS NOT NULL AND status_room.id <> latest.room_id THEN status_room.name END, '')::text AS status_room_name,
       latest.agent_actor_id,
       coalesce(agent.display_name, '')::text AS agent_display_name,
       latest.failed_at,
       latest.attempt_count,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id=latest.run_id), 0)::bigint AS event_ordinal,
       coalesce(agent_local_run_effective_visibility_kind(latest.run_id, latest.visibility_kind), '')::text AS visibility_kind,
       latest.visibility_title,
       latest.terminal,
       coalesce(latest_event.summary, '')::text AS latest_activity
FROM latest
JOIN actors agent ON agent.id=latest.agent_actor_id AND agent.tenant_id=latest.tenant_id
LEFT JOIN rooms status_room
  ON status_room.id=latest.status_room_id
 AND status_room.tenant_id=latest.tenant_id
 AND status_room.deleted_at IS NULL
 AND status_room.deletion_started_at IS NULL
LEFT JOIN LATERAL (
  SELECT left(
           btrim(
             CASE
               WHEN event.event_type='activity.started'
                 THEN COALESCE(event.payload->>'title', '')
               WHEN event.event_type='status.changed' AND COALESCE(event.payload->>'status', '')<>'stopped'
                 THEN COALESCE(event.payload->>'title', '')
               WHEN event.event_type='plan.updated'
                 THEN COALESCE(
                   (SELECT step->>'content'
                    FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(event.payload->'steps')='array'
                           THEN event.payload->'steps' ELSE '[]'::jsonb END
                    ) step
                    WHERE step->>'status'='in_progress'
                    LIMIT 1),
                   ''
                 )
               ELSE ''
             END
           ),
           300
         )::text AS summary
  FROM agent_runtime_status_events event
  WHERE event.local_run_id=latest.run_id
    AND event.event_type IN ('activity.started', 'status.changed', 'plan.updated')
    AND btrim(
          CASE
            WHEN event.event_type='activity.started'
              THEN COALESCE(event.payload->>'title', '')
            WHEN event.event_type='status.changed' AND COALESCE(event.payload->>'status', '')<>'stopped'
              THEN COALESCE(event.payload->>'title', '')
            WHEN event.event_type='plan.updated'
              THEN COALESCE(
                (SELECT step->>'content'
                 FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(event.payload->'steps')='array'
                        THEN event.payload->'steps' ELSE '[]'::jsonb END
                 ) step
                 WHERE step->>'status'='in_progress'
                 LIMIT 1),
                ''
              )
            ELSE ''
          END
        )<>''
  ORDER BY event.event_ordinal DESC
  LIMIT 1
) latest_event ON true
WHERE latest.status='failed'
  AND NOT EXISTS (
    SELECT 1
    FROM human_dismissed_failed_runs dismissed
    WHERE dismissed.tenant_id = latest.tenant_id
      AND dismissed.actor_id = latest.caller_actor_id
      AND dismissed.run_id = latest.run_id
  )
ORDER BY latest.room_id`,

	"ListTenantRunningTasks": `
SELECT item.id AS task_id,
       item.id AS work_item_id,
       item.title,
       origin_room.id AS origin_room_id,
       coalesce(generation.result_agent_actor_id, '')::text AS assignee_agent_id,
       coalesce(assignee.display_name, '')::text AS assignee_name,
       coalesce(assignee_room.id, '')::text AS assignee_room_id,
       COALESCE(generation.created_at, item.created_at)::timestamptz AS started_at,
       coalesce(latest_event.summary, '')::text AS latest_summary,
       coalesce(item.task_execution_status, 'running')::text AS status,
       item.quiet
FROM work_items item
JOIN actors caller
  ON caller.tenant_id=item.tenant_id
 AND caller.account_id=$1::text
 AND caller.kind='human'
LEFT JOIN work_item_room_links origin_link
  ON origin_link.work_item_id=item.id
 AND origin_link.tenant_id=item.tenant_id
 AND origin_link.link_type='origin'
LEFT JOIN voice_live_tasks voice_task
  ON voice_task.work_item_id=item.id
JOIN rooms origin_room
  ON origin_room.id=COALESCE(origin_link.room_id, voice_task.home_room_id)
 AND origin_room.tenant_id=item.tenant_id
 AND origin_room.deleted_at IS NULL
 AND origin_room.deletion_started_at IS NULL
JOIN rooms access_room
  ON access_room.id=COALESCE(origin_room.parent_room_id, origin_room.id)
 AND access_room.tenant_id=item.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN active_room_members membership
  ON membership.room_id=access_room.id
 AND membership.actor_id=caller.id
LEFT JOIN task_execution_generations generation
  ON generation.task_id=item.id
 AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
LEFT JOIN actors assignee
  ON assignee.id=generation.result_agent_actor_id
 AND assignee.tenant_id=item.tenant_id
LEFT JOIN rooms assignee_room
  ON assignee_room.tenant_id=item.tenant_id
 AND assignee_room.direct_human_actor_id=caller.id
 AND assignee_room.direct_agent_actor_id=generation.result_agent_actor_id
 AND assignee_room.deleted_at IS NULL
 AND assignee_room.deletion_started_at IS NULL
 AND EXISTS (
   SELECT 1
   FROM active_room_members direct_member
   WHERE direct_member.room_id=assignee_room.id
     AND direct_member.tenant_id=assignee_room.tenant_id
     AND direct_member.actor_id=caller.id
 )
 AND room_actor_participating(assignee_room.id, caller.id)
LEFT JOIN LATERAL (
  SELECT task_run.run_id
  FROM agent_execution_contexts task_ctx
  JOIN agent_local_runs task_run
    ON task_run.context_key=task_ctx.context_key
   AND task_run.status<>'queued'
  WHERE task_ctx.context_kind='alter_ego'
    AND task_ctx.agent_actor_id=generation.result_agent_actor_id
    AND task_ctx.task_id=item.id
  ORDER BY task_run.created_at DESC, task_run.run_id DESC
  LIMIT 1
) latest_run ON true
LEFT JOIN LATERAL (
  SELECT left(
           btrim(
             CASE
               WHEN event.event_type IN ('status.changed', 'activity.started')
                 THEN COALESCE(event.payload->>'title', '')
               WHEN event.event_type='plan.updated'
                 THEN COALESCE(
                   (SELECT step->>'content'
                    FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(event.payload->'steps')='array'
                           THEN event.payload->'steps' ELSE '[]'::jsonb END
                    ) step
                    WHERE step->>'status'='in_progress'
                    LIMIT 1),
                   ''
                 )
               ELSE ''
             END
           ),
           300
         )::text AS summary
  FROM agent_runtime_status_events event
  WHERE event.local_run_id=latest_run.run_id
    AND event.event_type IN ('activity.started', 'status.changed', 'plan.updated')
    AND btrim(
          CASE
            WHEN event.event_type IN ('status.changed', 'activity.started')
              THEN COALESCE(event.payload->>'title', '')
            WHEN event.event_type='plan.updated'
              THEN COALESCE(
                (SELECT step->>'content'
                 FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(event.payload->'steps')='array'
                        THEN event.payload->'steps' ELSE '[]'::jsonb END
                 ) step
                 WHERE step->>'status'='in_progress'
                 LIMIT 1),
                ''
              )
            ELSE ''
          END
        )<>''
  ORDER BY event.event_ordinal DESC
  LIMIT 1
) latest_event ON true
WHERE item.tenant_id=$2::text
  AND item.kind='task'
  AND item.archived_at IS NULL
  AND NOT item.quiet
  AND item.task_execution_status IN ('running', 'waiting_for_approval')
  AND room_actor_participating(origin_room.id, caller.id)
ORDER BY item.created_at, item.id
LIMIT 100`,
}

func seedRoomRunControlPerfDataset(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := t.Context()

	seedSQL := `
BEGIN;

INSERT INTO accounts(id, password_hash, email) VALUES
  ('acct_perf_owner', 'hash', 'owner@perf.test'),
  ('acct_perf_peer',  'hash', 'peer@perf.test'),
  ('acct_perf_other', 'hash', 'other@perf.test');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_perf_owner', 'tenant_perf_bench', 'human', 'Perf Owner', 'acct_perf_owner', NULL),
  ('actor_perf_peer',  'tenant_perf_bench', 'human', 'Perf Peer',  'acct_perf_peer',  NULL),
  ('actor_perf_other', 'tenant_perf_other', 'human', 'Other User', 'acct_perf_other', NULL);

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_perf_agent_' || i, 'tenant_perf_bench', 'agent', 'Perf Agent ' || i, NULL, 'perf_agent_' || i
FROM generate_series(1, 10) AS i;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_other_agent_' || i, 'tenant_perf_other', 'agent', 'Other Agent ' || i, NULL, 'other_agent_' || i
FROM generate_series(1, 3) AS i;

INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics) VALUES
  ('comp_perf_online',  'Online Host',  'online',  'tenant_perf_bench', 'actor_perf_owner', '["codex"]', '[]', '[]'),
  ('comp_perf_offline', 'Offline Host', 'offline', 'tenant_perf_bench', 'actor_perf_owner', '["codex"]', '[]', '[]');

-- Agents 1-7: online computer; Agents 8-9: offline computer; Agent 10: revoked (NULL computer_id)
INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id)
SELECT
  'actor_perf_agent_' || i,
  'tenant_perf_bench',
  'mgmt_perf_agent_' || i,
  CASE WHEN i = 10 THEN 'revoked' ELSE 'active' END,
  'Perf test instructions',
  'gpt-5',
  'actor_perf_owner',
  CASE WHEN i <= 7 THEN 'comp_perf_online' WHEN i <= 9 THEN 'comp_perf_offline' ELSE NULL END,
  CASE WHEN i <= 9 THEN 'codex' ELSE NULL END,
  CASE WHEN i <= 9 THEN 'grant_perf_1' ELSE NULL END
FROM generate_series(1, 10) AS i;

INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id)
SELECT
  'actor_other_agent_' || i, 'tenant_perf_other', 'mgmt_other_agent_' || i, 'active', 'Other instructions', 'gpt-5', 'actor_perf_other',
  'comp_perf_online', 'codex', 'grant_perf_1'
FROM generate_series(1, 3) AS i;

-- 62 primary rooms in tenant_perf_bench:
--  1..45: normal group rooms
-- 46..50: muted rooms (mute_notifications = true)
-- 51..53: deletion_started rooms
-- 54..55: deleted rooms
-- 56..59: soft-left rooms (owner soft-left at current epoch)
-- 60: re-joined room (owner left_at set on stale epoch, rejoined on current epoch)
-- 61..62: 7-day boundary rooms (61 has only 7d+1h failed run; 62 has 6d23h failed run)
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, mute_notifications, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id)
SELECT
  'room_perf_' || lpad(i::text, 3, '0'),
  'tenant_perf_bench',
  'Perf Room ' || i,
  'actor_perf_owner',
  (i BETWEEN 46 AND 50),
  CASE WHEN i BETWEEN 51 AND 55 THEN now() - interval '2 hours' ELSE NULL END,
  CASE WHEN i BETWEEN 51 AND 55 THEN 'actor_perf_owner' ELSE NULL END,
  CASE WHEN i BETWEEN 54 AND 55 THEN now() - interval '1 hour' ELSE NULL END,
  CASE WHEN i BETWEEN 54 AND 55 THEN 'actor_perf_owner' ELSE NULL END
FROM generate_series(1, 62) AS i;

-- Direct rooms for owner + agents 1..6 (direct room 6 will be soft-left by owner)
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
SELECT
  'room_perf_direct_' || i,
  'tenant_perf_bench',
  'Direct Agent ' || i,
  'actor_perf_owner',
  'actor_perf_owner',
  'actor_perf_agent_' || i
FROM generate_series(1, 6) AS i;

-- Side chats: 2 standard, 2 btw owned by owner, 2 btw owned by peer
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications) VALUES
  ('room_perf_sc_std_1', 'tenant_perf_bench', 'Side Std 1', 'actor_perf_owner', 'room_perf_001', 'standard', 'actor_perf_owner', false, false),
  ('room_perf_sc_std_2', 'tenant_perf_bench', 'Side Std 2', 'actor_perf_peer',  'room_perf_002', 'standard', 'actor_perf_peer',  false, false),
  ('room_perf_btw_own_1', 'tenant_perf_bench', 'BTW Own 1', 'actor_perf_owner', 'room_perf_001', 'btw', 'actor_perf_owner', true, true),
  ('room_perf_btw_own_2', 'tenant_perf_bench', 'BTW Own 2', 'actor_perf_owner', 'room_perf_002', 'btw', 'actor_perf_owner', true, true),
  ('room_perf_btw_peer_1', 'tenant_perf_bench', 'BTW Peer 1', 'actor_perf_peer', 'room_perf_001', 'btw', 'actor_perf_peer', true, true),
  ('room_perf_btw_peer_2', 'tenant_perf_bench', 'BTW Peer 2', 'actor_perf_peer', 'room_perf_002', 'btw', 'actor_perf_peer', true, true);

-- Thread root messages + 10 threads (1..8 live on 1..8, 9 deleted on 9, 10 on soft-left room 56)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments)
SELECT
  'msg_perf_root_' || i,
  'tenant_perf_bench',
  CASE WHEN i = 10 THEN 'room_perf_056' ELSE 'room_perf_' || lpad(i::text, 3, '0') END,
  'actor_perf_owner',
  'Thread root ' || i,
  '[{"type":"text","text":"Thread root"}]'::jsonb
FROM generate_series(1, 10) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id)
SELECT
  'room_perf_thread_' || i,
  'tenant_perf_bench',
  'Perf Thread ' || i,
  'actor_perf_owner',
  CASE WHEN i = 10 THEN 'room_perf_056' ELSE 'room_perf_' || lpad(i::text, 3, '0') END,
  'msg_perf_root_' || i,
  CASE WHEN i = 9 THEN now() - interval '1 hour' ELSE NULL END,
  CASE WHEN i = 9 THEN 'actor_perf_owner' ELSE NULL END,
  CASE WHEN i = 9 THEN now() - interval '30 minutes' ELSE NULL END,
  CASE WHEN i = 9 THEN 'actor_perf_owner' ELSE NULL END
FROM generate_series(1, 10) AS i;

-- Other tenant rooms (15)
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'room_other_' || lpad(i::text, 3, '0'), 'tenant_perf_other', 'Other Room ' || i, 'actor_perf_other'
FROM generate_series(1, 15) AS i;

-- Room memberships: owner + peer in all non-thread primary rooms and side chats; owner in direct rooms
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT r.id, r.tenant_id, 'actor_perf_owner', 'owner', 'actor_perf_owner', 'ep_owner_' || r.id
FROM rooms r
WHERE r.tenant_id = 'tenant_perf_bench' AND r.parent_room_id IS NULL;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT r.id, r.tenant_id, 'actor_perf_peer', 'member', 'actor_perf_owner', 'ep_peer_' || r.id
FROM rooms r
WHERE r.tenant_id = 'tenant_perf_bench' AND r.parent_room_id IS NULL AND r.direct_human_actor_id IS NULL;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT r.id, r.tenant_id, 'actor_perf_other', 'owner', 'actor_perf_other', 'ep_other_' || r.id
FROM rooms r
WHERE r.tenant_id = 'tenant_perf_other';

-- Add 2 agents to every non-thread, non-direct room in tenant_perf_bench
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT r.id, r.tenant_id, 'actor_perf_agent_' || a, 'member', 'actor_perf_owner', 'ep_a' || a || '_' || r.id
FROM rooms r
CROSS JOIN generate_series(1, 2) AS a
WHERE r.tenant_id = 'tenant_perf_bench' AND r.parent_room_id IS NULL AND r.direct_agent_actor_id IS NULL;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'room_perf_direct_' || i, 'tenant_perf_bench', 'actor_perf_agent_' || i, 'member', 'actor_perf_owner', 'ep_da_' || i
FROM generate_series(1, 6) AS i;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('room_perf_020', 'tenant_perf_bench', 'actor_perf_agent_8',  'member', 'actor_perf_owner', 'ep_a8_020'),
  ('room_perf_021', 'tenant_perf_bench', 'actor_perf_agent_8',  'member', 'actor_perf_owner', 'ep_a8_021'),
  ('room_perf_022', 'tenant_perf_bench', 'actor_perf_agent_10', 'member', 'actor_perf_owner', 'ep_a10_022');

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT r.id, r.tenant_id, 'actor_other_agent_1', 'member', 'actor_perf_other', 'ep_oa1_' || r.id
FROM rooms r
WHERE r.tenant_id = 'tenant_perf_other';

-- Soft-left states: rooms 56..59 + direct room 6 active soft-left; room 60 stale epoch (rejoined); room 45 active member with left_at IS NULL
INSERT INTO room_member_states(room_id, actor_id, left_at, participation_epoch_id) VALUES
  ('room_perf_045', 'actor_perf_owner', NULL, 'ep_owner_room_perf_045'),
  ('room_perf_056', 'actor_perf_owner', now() - interval '3 hours', 'ep_owner_room_perf_056'),
  ('room_perf_057', 'actor_perf_owner', now() - interval '3 hours', 'ep_owner_room_perf_057'),
  ('room_perf_058', 'actor_perf_owner', now() - interval '3 hours', 'ep_owner_room_perf_058'),
  ('room_perf_059', 'actor_perf_owner', now() - interval '3 hours', 'ep_owner_room_perf_059'),
  ('room_perf_direct_6', 'actor_perf_owner', now() - interval '3 hours', 'ep_owner_room_perf_direct_6'),
  ('room_perf_060', 'actor_perf_owner', now() - interval '3 hours', 'ep_stale_old_epoch');

-- Meta agent_execution_contexts for every agent member in every room
INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
)
SELECT
  'ctx_meta_' || rm.room_id || '_' || rm.actor_id,
  rm.tenant_id,
  rm.actor_id,
  replace(rm.actor_id, 'actor_', 'mgmt_'),
  'meta',
  'active',
  rm.room_id,
  rm.membership_epoch_id,
  CASE WHEN r.direct_agent_actor_id IS NOT NULL THEN 'direct' ELSE 'collaboration' END
FROM room_members rm
JOIN rooms r ON r.id = rm.room_id
JOIN actors a ON a.id = rm.actor_id AND a.kind = 'agent';

-- Stale-epoch meta context for room_perf_030 (must be ignored)
INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
) VALUES (
  'ctx_meta_stale_030', 'tenant_perf_bench', 'actor_perf_agent_3', 'mgmt_perf_agent_3', 'meta',
  'active', 'room_perf_030', 'ep_stale_agent', 'collaboration'
);

-- Seed 7,500 historical runs across meta contexts (excluding boundary rooms 61 and 62):
--   5,500 within last 7 days (6 days .. 2 hours ago)
--   2,000 older than 7 days (8 days .. 25 days ago)
WITH meta_ctxs AS (
  SELECT context_key, room_id, row_number() OVER (ORDER BY context_key) AS rn, count(*) OVER () AS cnt
  FROM agent_execution_contexts
  WHERE context_kind = 'meta'
    AND context_key <> 'ctx_meta_stale_030'
    AND room_id NOT IN ('room_perf_061', 'room_perf_062')
)
INSERT INTO agent_local_runs(
  run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at,
  attempt_count, status_room_id, visibility_kind, visibility_title
)
SELECT
  'run_hist_' || lpad(i::text, 5, '0'),
  mc.context_key,
  CASE WHEN (i % 7) = 0 THEN 'failed' WHEN (i % 11) = 0 THEN 'canceled' ELSE 'succeeded' END,
  CASE WHEN (i % 7) = 0 THEN '{"type":"failed","code":"provider_error","detail":"upstream timeout"}'::jsonb
       WHEN (i % 11) = 0 THEN '{"type":"canceled"}'::jsonb
       ELSE '{"type":"succeeded"}'::jsonb END,
  CASE WHEN i <= 5500
       THEN now() - interval '2 hours' - ((5500 - i) * interval '90 seconds')
       ELSE now() - interval '8 days' - ((i - 5500) * interval '10 minutes')
  END,
  CASE WHEN i <= 5500
       THEN now() - interval '2 hours' - ((5500 - i) * interval '90 seconds') + interval '20 seconds'
       ELSE now() - interval '8 days' - ((i - 5500) * interval '10 minutes') + interval '20 seconds'
  END,
  CASE WHEN i <= 5500
       THEN now() - interval '2 hours' - ((5500 - i) * interval '90 seconds') + interval '1 second'
       ELSE now() - interval '8 days' - ((i - 5500) * interval '10 minutes') + interval '1 second'
  END,
  CASE WHEN i <= 5500
       THEN now() - interval '2 hours' - ((5500 - i) * interval '90 seconds') + interval '20 seconds'
       ELSE now() - interval '8 days' - ((i - 5500) * interval '10 minutes') + interval '20 seconds'
  END,
  1,
  CASE WHEN (i % 20) = 0 THEN NULL ELSE mc.room_id END,
  'foreground',
  'Run ' || i
FROM generate_series(1, 7500) AS i
JOIN meta_ctxs mc ON mc.rn = ((i - 1) % mc.cnt) + 1;

-- Explicit latest-run edge cases within last 30 minutes & 7-day boundary
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id, visibility_kind, visibility_title) VALUES
  ('run_edge_001_fail',     'ctx_meta_room_perf_001_actor_perf_agent_1', 'failed', '{"type":"failed","code":"tool_error","detail":"thread fail"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 2, 'room_perf_thread_1', 'starting', 'Thread work'),
  ('run_edge_002_fail',     'ctx_meta_room_perf_002_actor_perf_agent_1', 'failed', '{"type":"failed","code":"model_error","detail":"null status room"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 1, NULL, 'foreground', 'Null status room'),
  ('run_edge_003_old_fail', 'ctx_meta_room_perf_003_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '15 minutes', now() - interval '14 minutes', now() - interval '15 minutes', now() - interval '14 minutes', 1, 'room_perf_003', 'foreground', 'Old fail'),
  ('run_edge_003_new_ok',   'ctx_meta_room_perf_003_actor_perf_agent_2', 'succeeded', '{"type":"succeeded"}', now() - interval '8 minutes', now() - interval '7 minutes', now() - interval '8 minutes', now() - interval '7 minutes', 1, 'room_perf_003', 'foreground', 'New ok'),
  ('run_edge_004_dismissed','ctx_meta_room_perf_004_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 1, 'room_perf_004', 'foreground', 'Dismissed'),
  ('run_edge_005_old_dism', 'ctx_meta_room_perf_005_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '20 minutes', now() - interval '19 minutes', now() - interval '20 minutes', now() - interval '19 minutes', 1, 'room_perf_005', 'foreground', 'Old dismissed'),
  ('run_edge_005_new_fail', 'ctx_meta_room_perf_005_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '5 minutes', now() - interval '4 minutes', 1, 'room_perf_005', 'foreground', 'New fail'),
  ('run_edge_006_live_fail','ctx_meta_room_perf_006_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '12 minutes', now() - interval '11 minutes', now() - interval '12 minutes', now() - interval '11 minutes', 1, 'room_perf_006', 'foreground', 'Live fail'),
  ('run_edge_006_del_thr',  'ctx_meta_room_perf_006_actor_perf_agent_1', 'succeeded', '{"type":"succeeded"}', now() - interval '4 minutes', now() - interval '3 minutes', now() - interval '4 minutes', now() - interval '3 minutes', 1, 'room_perf_thread_9', 'foreground', 'Deleted thread run'),
  ('run_edge_007_a_fail',   'ctx_meta_room_perf_007_actor_perf_agent_1', 'failed', '{"type":"failed"}', date_trunc('second', now() - interval '6 minutes'), now() - interval '5 minutes', now() - interval '6 minutes', now() - interval '5 minutes', 1, 'room_perf_007', 'foreground', 'Tie fail'),
  ('run_edge_007_z_ok',     'ctx_meta_room_perf_007_actor_perf_agent_2', 'succeeded', '{"type":"succeeded"}', date_trunc('second', now() - interval '6 minutes'), now() - interval '5 minutes', now() - interval '6 minutes', now() - interval '5 minutes', 1, 'room_perf_007', 'foreground', 'Tie ok'),
  -- room_perf_008: older visible failed run + newer succeeded run whose status_room is peer-owned /btw (hidden from owner, visible to peer)
  ('run_edge_008_vis_fail', 'ctx_meta_room_perf_008_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '12 minutes', now() - interval '11 minutes', now() - interval '12 minutes', now() - interval '11 minutes', 1, 'room_perf_008', 'foreground', 'Owner sees this fail'),
  ('run_edge_008_btw_ok',   'ctx_meta_room_perf_008_actor_perf_agent_1', 'succeeded', '{"type":"succeeded"}', now() - interval '3 minutes', now() - interval '2 minutes', now() - interval '3 minutes', now() - interval '2 minutes', 1, 'room_perf_btw_peer_1', 'foreground', 'Peer btw ok'),
  -- room_perf_010: older failed run superseded by newer running run below
  ('run_edge_010_old_fail', 'ctx_meta_room_perf_010_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '12 minutes', now() - interval '11 minutes', now() - interval '12 minutes', now() - interval '11 minutes', 1, 'room_perf_010', 'foreground', 'Superseded by running'),
  ('run_edge_046_muted',    'ctx_meta_room_perf_046_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 1, 'room_perf_046', 'foreground', 'Muted'),
  ('run_edge_056_left',     'ctx_meta_room_perf_056_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 1, 'room_perf_056', 'foreground', 'Soft left'),
  ('run_edge_060_rejoin',   'ctx_meta_room_perf_060_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 1, 'room_perf_060', 'foreground', 'Rejoined'),
  ('run_edge_061_old_7d',   'ctx_meta_room_perf_061_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '7 days 1 hour', now() - interval '7 days 59 minutes', now() - interval '7 days 1 hour', now() - interval '7 days 59 minutes', 1, 'room_perf_061', 'foreground', 'Outside 7d window'),
  ('run_edge_062_in_7d',    'ctx_meta_room_perf_062_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '6 days 23 hours', now() - interval '6 days 22 hours', now() - interval '6 days 23 hours', now() - interval '6 days 22 hours', 1, 'room_perf_062', 'foreground', 'Inside 7d window'),
  ('run_edge_btw_own',      'ctx_meta_room_perf_btw_own_1_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 1, 'room_perf_btw_own_1', 'foreground', 'BTW own'),
  ('run_edge_btw_peer',     'ctx_meta_room_perf_btw_peer_1_actor_perf_agent_1', 'failed', '{"type":"failed"}', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '10 minutes', now() - interval '9 minutes', 1, 'room_perf_btw_peer_1', 'foreground', 'BTW peer'),
  ('run_edge_030_stale',    'ctx_meta_stale_030', 'failed', '{"type":"failed"}', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', now() - interval '1 minute', 1, 'room_perf_030', 'foreground', 'Stale epoch');

INSERT INTO human_dismissed_failed_runs(tenant_id, actor_id, run_id, room_id) VALUES
  ('tenant_perf_bench', 'actor_perf_owner', 'run_edge_004_dismissed', 'room_perf_004'),
  ('tenant_perf_bench', 'actor_perf_owner', 'run_edge_005_old_dism',  'room_perf_005');

-- Active running / queued runs for ListRunningRoomIDsForTenantAccount
INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, started_at, attempt_count, status_room_id) VALUES
  ('run_act_010_running', 'ctx_meta_room_perf_010_actor_perf_agent_1', 'running', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 1, 'room_perf_010'),
  ('run_act_011_replied', 'ctx_meta_room_perf_011_actor_perf_agent_1', 'running', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 1, 'room_perf_011'),
  ('run_act_012_q_on',    'ctx_meta_room_perf_012_actor_perf_agent_1', 'queued',  now() - interval '2 minutes', now() - interval '1 minute', NULL, 0, 'room_perf_012'),
  ('run_act_020_q_off',   'ctx_meta_room_perf_020_actor_perf_agent_8', 'queued',  now() - interval '2 minutes', now() - interval '1 minute', NULL, 0, 'room_perf_020'),
  ('run_act_021_r_off',   'ctx_meta_room_perf_021_actor_perf_agent_8', 'running', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 1, 'room_perf_021'),
  ('run_act_022_q_cloud', 'ctx_meta_room_perf_022_actor_perf_agent_10','queued',  now() - interval '2 minutes', now() - interval '1 minute', NULL, 0, 'room_perf_022'),
  ('run_act_013_null_sr', 'ctx_meta_room_perf_013_actor_perf_agent_1', 'running', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 1, NULL),
  ('run_act_047_muted',   'ctx_meta_room_perf_047_actor_perf_agent_1', 'running', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 1, 'room_perf_047'),
  ('run_act_btw_own',     'ctx_meta_room_perf_btw_own_2_actor_perf_agent_1', 'running', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 1, 'room_perf_btw_own_2'),
  ('run_act_btw_peer',    'ctx_meta_room_perf_btw_peer_2_actor_perf_agent_1','running', now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 1, 'room_perf_btw_peer_2');

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments) VALUES
  ('msg_perf_reply_011', 'tenant_perf_bench', 'room_perf_011', 'actor_perf_agent_1', 'Done!', '[{"type":"text","text":"Done!"}]'::jsonb),
  ('msg_perf_out_001',   'tenant_perf_bench', 'room_perf_001', 'actor_perf_agent_1', 'Partial', '[{"type":"text","text":"Partial"}]'::jsonb);

INSERT INTO agent_runtime_status_events(local_run_id, event_ordinal, command_id, event_type, payload, activity_id, message_id, segment_id) VALUES
  ('run_act_011_replied', 1, 'cmd_reply_011_0001', 'presentation.output_created',
   '{"type":"presentation.output_created","output_id":"out_011","output_kind":"message","surface":"room_timeline","continues":false}'::jsonb,
   NULL, 'msg_perf_reply_011', 'seg_1'),
  ('run_edge_001_fail', 1, 'cmd_out_001_0001', 'presentation.output_created',
   '{"type":"presentation.output_created","output_id":"out_001","output_kind":"message","surface":"room_timeline","continues":true}'::jsonb,
   NULL, 'msg_perf_out_001', 'seg_1'),
  ('run_edge_001_fail', 2, 'cmd_act_001_0002', 'activity.started',
   '{"type":"activity.started","title":"Analyzing thread failure"}'::jsonb,
   'act_edge_001', NULL, 'seg_1'),
  ('run_edge_002_fail', 1, 'cmd_plan_002_0001', 'plan.updated',
   '{"type":"plan.updated","steps":[{"content":"Step 1","status":"completed"},{"content":"Step 2 active","status":"in_progress"}]}'::jsonb,
   NULL, NULL, 'seg_1');

-- Seed 30,000 status events across recent historical runs (5 events for 6,000 runs)
INSERT INTO agent_runtime_status_events(local_run_id, event_ordinal, command_id, event_type, payload, activity_id, outcome, segment_id)
SELECT
  'run_hist_' || lpad(r::text, 5, '0'),
  e,
  'cmd_hist_' || r || '_' || e,
  CASE e
    WHEN 1 THEN 'status.changed'
    WHEN 2 THEN 'activity.started'
    WHEN 3 THEN 'activity.updated'
    WHEN 4 THEN 'activity.finished'
    ELSE 'status.changed'
  END,
  CASE e
    WHEN 1 THEN '{"type":"status.changed","status":"thinking","title":"Planning"}'::jsonb
    WHEN 2 THEN '{"type":"activity.started","title":"Running check"}'::jsonb
    WHEN 3 THEN '{"type":"activity.updated","title":"Still running"}'::jsonb
    WHEN 4 THEN '{"type":"activity.finished"}'::jsonb
    ELSE '{"type":"status.changed","status":"stopped","title":"Stopped"}'::jsonb
  END,
  CASE WHEN e IN (2, 3, 4) THEN 'act_' || r ELSE NULL END,
  CASE WHEN e = 4 THEN 'succeeded' ELSE NULL END,
  'seg_1'
FROM generate_series(1, 6000) AS r
CROSS JOIN generate_series(1, 5) AS e;

-- Seed 1,500 historical resolved tasks + 30 active running/waiting_for_approval tasks
INSERT INTO work_items(
  id, tenant_id, number, kind, title, priority, state, resolution,
  created_by_actor_id, updated_by_actor_id, created_at, updated_at,
  quiet, task_execution_generation, task_execution_status, task_execution_revision,
  task_desired_control, task_control_revision, task_control_settled_revision,
  task_execution_updated_at, task_next_reconcile_at, task_lease_generation
)
SELECT
  'wi_perf_' || lpad(i::text, 4, '0'),
  'tenant_perf_bench',
  i,
  'task',
  'Perf Task ' || i,
  'medium',
  CASE WHEN i <= 1500 THEN 'resolved' ELSE 'in_progress' END,
  CASE WHEN i <= 1500 THEN 'completed' ELSE NULL END,
  'actor_perf_owner',
  'actor_perf_owner',
  now() - ((1600 - i) * interval '1 minute'),
  now() - ((1600 - i) * interval '1 minute'),
  (i IN (1525, 1526)),
  1,
  CASE
    WHEN i <= 1500 THEN 'idle'
    WHEN i BETWEEN 1521 AND 1524 THEN 'waiting_for_approval'
    ELSE 'running'
  END,
  1,
  'run',
  0,
  0,
  now() - ((1600 - i) * interval '1 minute'),
  now(),
  0
FROM generate_series(1, 1530) AS i;

INSERT INTO task_execution_generations(task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash)
SELECT
  'wi_perf_' || lpad(i::text, 4, '0'),
  'tenant_perf_bench',
  1,
  CASE
    WHEN i IN (1529, 1530) THEN 'actor_perf_agent_8'
    ELSE 'actor_perf_agent_' || (((i - 1) % 6) + 1)
  END,
  '{"prompt":"perf"}'::jsonb,
  decode(lpad(to_hex(i), 64, '0'), 'hex')
FROM generate_series(1, 1530) AS i;

INSERT INTO task_execution_participants(task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref)
SELECT
  'wi_perf_' || lpad(i::text, 4, '0'),
  'tenant_perf_bench',
  1,
  CASE
    WHEN i IN (1529, 1530) THEN 'actor_perf_agent_8'
    ELSE 'actor_perf_agent_' || (((i - 1) % 6) + 1)
  END,
  CASE
    WHEN i IN (1529, 1530) THEN 'mgmt_perf_agent_8'
    ELSE 'mgmt_perf_agent_' || (((i - 1) % 6) + 1)
  END,
  '{}'::jsonb
FROM generate_series(1, 1530) AS i;

INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
SELECT
  'wi_perf_' || lpad(i::text, 4, '0'),
  'tenant_perf_bench',
  'origin',
  CASE
    WHEN i <= 1500 THEN 'room_perf_' || lpad((((i - 1) % 40) + 1)::text, 3, '0')
    WHEN i BETWEEN 1501 AND 1512 THEN 'room_perf_' || lpad((i - 1480)::text, 3, '0')
    WHEN i BETWEEN 1513 AND 1516 THEN 'room_perf_thread_' || (i - 1512)
    WHEN i BETWEEN 1521 AND 1524 THEN 'room_perf_' || lpad((i - 1496)::text, 3, '0')
    WHEN i IN (1525, 1526) THEN 'room_perf_035'
    WHEN i = 1527 THEN 'room_perf_056'
    WHEN i = 1528 THEN 'room_perf_thread_10'
    WHEN i = 1529 THEN 'room_perf_036'
    WHEN i = 1530 THEN 'room_perf_037'
  END,
  'actor_perf_owner'
FROM generate_series(1, 1530) AS i
WHERE i NOT BETWEEN 1517 AND 1520;

INSERT INTO voice_live_tasks(work_item_id, room_id, owner_actor_id, home_room_id, ordinal, goal, surface)
SELECT
  'wi_perf_' || lpad(i::text, 4, '0'),
  'room_perf_' || lpad((i - 1502)::text, 3, '0'),
  'actor_perf_owner',
  'room_perf_' || lpad((i - 1502)::text, 3, '0'),
  i - 1516,
  'Voice live goal ' || i,
  'desktop'
FROM generate_series(1517, 1520) AS i;

-- Alter ego contexts + runs + status events for active tasks 1501..1530 (skip 1529 to test offline-without-running-run)
INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  task_id, target_residency
)
SELECT
  'ctx_ae_wi_perf_' || lpad(i::text, 4, '0'),
  'tenant_perf_bench',
  CASE WHEN i = 1530 THEN 'actor_perf_agent_8' ELSE 'actor_perf_agent_' || (((i - 1) % 6) + 1) END,
  CASE WHEN i = 1530 THEN 'mgmt_perf_agent_8' ELSE 'mgmt_perf_agent_' || (((i - 1) % 6) + 1) END,
  'alter_ego',
  'wi_perf_' || lpad(i::text, 4, '0'),
  'active'
FROM generate_series(1501, 1530) AS i
WHERE i <> 1529;

INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, started_at, attempt_count)
SELECT
  'run_ae_' || i,
  'ctx_ae_wi_perf_' || lpad(i::text, 4, '0'),
  'running',
  now() - interval '5 minutes',
  now() - interval '1 minute',
  now() - interval '5 minutes',
  1
FROM generate_series(1501, 1530) AS i
WHERE i <> 1529;

-- Add a newer queued run on task 1501 (must be ignored by latest_run's status <> 'queued' filter)
INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, attempt_count) VALUES
  ('run_ae_1501_queued', 'ctx_ae_wi_perf_1501', 'queued', now() - interval '1 minute', now() - interval '30 seconds', 0);

INSERT INTO agent_runtime_status_events(local_run_id, event_ordinal, command_id, event_type, payload, activity_id, outcome, segment_id)
SELECT
  'run_ae_' || i,
  e,
  'cmd_ae_' || i || '_' || e,
  CASE
    WHEN e = 195 THEN 'plan.updated'
    WHEN e = 190 THEN 'activity.started'
    WHEN (e % 3) = 0 THEN 'activity.updated'
    WHEN (e % 3) = 1 THEN 'activity.started'
    ELSE 'activity.finished'
  END,
  CASE
    WHEN e = 195 THEN ('{"type":"plan.updated","steps":[{"content":"Step A","status":"completed"},{"content":"Executing task ' || i || '","status":"in_progress"}]}')::jsonb
    WHEN e = 190 THEN ('{"type":"activity.started","title":"Working on task ' || i || '"}')::jsonb
    WHEN (e % 3) = 0 THEN '{"type":"activity.updated","title":"Noise"}'::jsonb
    WHEN (e % 3) = 1 THEN '{"type":"activity.started","title":"   "}'::jsonb
    ELSE '{"type":"activity.finished"}'::jsonb
  END,
  CASE WHEN e = 195 THEN NULL ELSE 'ae_act_' || i || '_' || e END,
  CASE WHEN e <> 195 AND e <> 190 AND (e % 3) = 2 THEN 'succeeded' ELSE NULL END,
  'seg_1'
FROM generate_series(1501, 1530) AS i
CROSS JOIN generate_series(1, 200) AS e
WHERE i <> 1529;

COMMIT;

ANALYZE accounts;
ANALYZE actors;
ANALYZE local_computers;
ANALYZE agent_registrations;
ANALYZE rooms;
ANALYZE room_members;
ANALYZE room_member_states;
ANALYZE messages;
ANALYZE agent_execution_contexts;
ANALYZE agent_local_runs;
ANALYZE agent_runtime_status_events;
ANALYZE human_dismissed_failed_runs;
ANALYZE work_items;
ANALYZE task_execution_generations;
ANALYZE work_item_room_links;
ANALYZE voice_live_tasks;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed perf dataset: %v", err)
	}
}

type queryExplainMetrics struct {
	ExecTimeMs     float64
	PlanTimeMs     float64
	SharedHitBlks  int64
	SharedReadBlks int64
	ActualRows     int64
	PlanText       string
}

func runQueryExplainAnalyze(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) (queryExplainMetrics, error) {
	rows, err := pool.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, args...)
	if err != nil {
		return queryExplainMetrics{}, err
	}
	defer rows.Close()
	if !rows.Next() {
		return queryExplainMetrics{}, fmt.Errorf("empty EXPLAIN result")
	}
	var raw []byte
	if err := rows.Scan(&raw); err != nil {
		return queryExplainMetrics{}, err
	}
	var parsed []struct {
		Plan struct {
			ActualRows       float64 `json:"Actual Rows"`
			SharedHitBlocks  int64   `json:"Shared Hit Blocks"`
			SharedReadBlocks int64   `json:"Shared Read Blocks"`
		} `json:"Plan"`
		PlanningTime  float64 `json:"Planning Time"`
		ExecutionTime float64 `json:"Execution Time"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return queryExplainMetrics{}, err
	}

	textRows, err := pool.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS) "+sql, args...)
	if err != nil {
		return queryExplainMetrics{}, err
	}
	defer textRows.Close()
	var lines []string
	for textRows.Next() {
		var line string
		if err := textRows.Scan(&line); err != nil {
			return queryExplainMetrics{}, err
		}
		lines = append(lines, line)
	}
	return queryExplainMetrics{
		ExecTimeMs:     parsed[0].ExecutionTime,
		PlanTimeMs:     parsed[0].PlanningTime,
		SharedHitBlks:  parsed[0].Plan.SharedHitBlocks,
		SharedReadBlks: parsed[0].Plan.SharedReadBlocks,
		ActualRows:     int64(parsed[0].Plan.ActualRows),
		PlanText:       strings.Join(lines, "\n"),
	}, nil
}

func queryLegacyRunningRooms(ctx context.Context, pool *pgxpool.Pool, accountID, tenantID string) ([]string, error) {
	rows, err := pool.Query(ctx, legacyRoomRunControlSQL["ListRunningRoomIDsForTenantAccount"], accountID, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func normalizeFailedRows(rows []store.ListFailedRoomRunsForTenantAccountRow) []store.ListFailedRoomRunsForTenantAccountRow {
	out := make([]store.ListFailedRoomRunsForTenantAccountRow, len(rows))
	for i, r := range rows {
		if r.FailedAt.Valid {
			r.FailedAt = pgtype.Timestamptz{Time: r.FailedAt.Time.UTC(), Valid: true}
		}
		out[i] = r
	}
	return out
}

func queryLegacyFailedRooms(ctx context.Context, pool *pgxpool.Pool, accountID, tenantID string) ([]store.ListFailedRoomRunsForTenantAccountRow, error) {
	rows, err := pool.Query(ctx, legacyRoomRunControlSQL["ListFailedRoomRunsForTenantAccount"], accountID, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.ListFailedRoomRunsForTenantAccountRow{}
	for rows.Next() {
		var i store.ListFailedRoomRunsForTenantAccountRow
		if err := rows.Scan(
			&i.RoomID,
			&i.RunID,
			&i.StatusRoomID,
			&i.StatusRoomName,
			&i.AgentActorID,
			&i.AgentDisplayName,
			&i.FailedAt,
			&i.AttemptCount,
			&i.EventOrdinal,
			&i.VisibilityKind,
			&i.VisibilityTitle,
			&i.Terminal,
			&i.LatestActivity,
		); err != nil {
			return nil, err
		}
		out = append(out, i)
	}
	return normalizeFailedRows(out), rows.Err()
}

func normalizeTaskRows(rows []store.ListTenantRunningTasksRow) []store.ListTenantRunningTasksRow {
	out := make([]store.ListTenantRunningTasksRow, len(rows))
	for i, r := range rows {
		if r.StartedAt.Valid {
			r.StartedAt = pgtype.Timestamptz{Time: r.StartedAt.Time.UTC(), Valid: true}
		}
		out[i] = r
	}
	return out
}

func queryLegacyRunningTasks(ctx context.Context, pool *pgxpool.Pool, accountID, tenantID string) ([]store.ListTenantRunningTasksRow, error) {
	rows, err := pool.Query(ctx, legacyRoomRunControlSQL["ListTenantRunningTasks"], accountID, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.ListTenantRunningTasksRow{}
	for rows.Next() {
		var i store.ListTenantRunningTasksRow
		if err := rows.Scan(
			&i.TaskID,
			&i.WorkItemID,
			&i.Title,
			&i.OriginRoomID,
			&i.AssigneeAgentID,
			&i.AssigneeName,
			&i.AssigneeRoomID,
			&i.StartedAt,
			&i.LatestSummary,
			&i.Status,
			&i.Quiet,
		); err != nil {
			return nil, err
		}
		out = append(out, i)
	}
	return normalizeTaskRows(out), rows.Err()
}

// TestRoomRunControlDualTrackSemanticEquivalence verifies that the optimized
// sqlc queries return byte-for-byte identical rows and fields to the legacy
// SQL across multi-tenant isolation, /btw visibility, soft-leave/rejoin epochs,
// thread inheritance, dismissals, 7-day boundaries, replied runs, and offline
// computer filtering.
func TestRoomRunControlDualTrackSemanticEquivalence(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedRoomRunControlPerfDataset(t, pool)

	ctx := t.Context()
	queries := store.New(pool)

	callers := []struct {
		label     string
		accountID string
		tenantID  string
	}{
		{label: "owner_primary_tenant", accountID: perfOwnerAcctID, tenantID: perfTenantID},
		{label: "peer_primary_tenant", accountID: perfPeerAcctID, tenantID: perfTenantID},
		{label: "other_tenant_owner", accountID: perfOtherAcctID, tenantID: perfOtherTenantID},
		{label: "cross_tenant_denied", accountID: perfOwnerAcctID, tenantID: perfOtherTenantID},
	}

	for _, c := range callers {
		t.Run(c.label, func(t *testing.T) {
			wantRunning, err := queryLegacyRunningRooms(ctx, pool, c.accountID, c.tenantID)
			if err != nil {
				t.Fatalf("legacy running rooms: %v", err)
			}
			gotRunning, err := queries.ListRunningRoomIDsForTenantAccount(ctx, store.ListRunningRoomIDsForTenantAccountParams{
				AccountID: c.accountID,
				TenantID:  c.tenantID,
			})
			if err != nil {
				t.Fatalf("optimized running rooms: %v", err)
			}
			if !slices.Equal(gotRunning, wantRunning) {
				t.Fatalf("ListRunningRoomIDsForTenantAccount mismatch:\ngot:  %v\nwant: %v", gotRunning, wantRunning)
			}

			wantFailed, err := queryLegacyFailedRooms(ctx, pool, c.accountID, c.tenantID)
			if err != nil {
				t.Fatalf("legacy failed rooms: %v", err)
			}
			gotFailedRaw, err := queries.ListFailedRoomRunsForTenantAccount(ctx, store.ListFailedRoomRunsForTenantAccountParams{
				AccountID: c.accountID,
				TenantID:  c.tenantID,
			})
			if err != nil {
				t.Fatalf("optimized failed rooms: %v", err)
			}
			gotFailed := normalizeFailedRows(gotFailedRaw)
			if !reflect.DeepEqual(gotFailed, wantFailed) {
				t.Fatalf("ListFailedRoomRunsForTenantAccount mismatch:\ngot:  %+v\nwant: %+v", gotFailed, wantFailed)
			}

			wantTasks, err := queryLegacyRunningTasks(ctx, pool, c.accountID, c.tenantID)
			if err != nil {
				t.Fatalf("legacy running tasks: %v", err)
			}
			gotTasksRaw, err := queries.ListTenantRunningTasks(ctx, store.ListTenantRunningTasksParams{
				AccountID: c.accountID,
				TenantID:  c.tenantID,
			})
			if err != nil {
				t.Fatalf("optimized running tasks: %v", err)
			}
			gotTasks := normalizeTaskRows(gotTasksRaw)
			if !reflect.DeepEqual(gotTasks, wantTasks) {
				t.Fatalf("ListTenantRunningTasks mismatch:\ngot:  %+v\nwant: %+v", gotTasks, wantTasks)
			}
		})
	}

	// Spot-check critical security and behavioral invariants explicitly.
	ownerRunning, err := queries.ListRunningRoomIDsForTenantAccount(ctx, store.ListRunningRoomIDsForTenantAccountParams{
		AccountID: perfOwnerAcctID, TenantID: perfTenantID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(ownerRunning, "room_perf_btw_own_2") || slices.Contains(ownerRunning, "room_perf_btw_peer_2") {
		t.Fatalf("owner /btw running isolation violated: %v", ownerRunning)
	}
	if slices.Contains(ownerRunning, "room_perf_011") || slices.Contains(ownerRunning, "room_perf_020") || slices.Contains(ownerRunning, "room_perf_013") {
		t.Fatalf("replied/offline-queued/null-status-room leaked into running rooms: %v", ownerRunning)
	}
	if !slices.Contains(ownerRunning, "room_perf_021") || !slices.Contains(ownerRunning, "room_perf_022") || !slices.Contains(ownerRunning, "room_perf_047") {
		t.Fatalf("expected running-offline/queued-cloud/muted-running rooms missing: %v", ownerRunning)
	}

	ownerFailed, err := queries.ListFailedRoomRunsForTenantAccount(ctx, store.ListFailedRoomRunsForTenantAccountParams{
		AccountID: perfOwnerAcctID, TenantID: perfTenantID,
	})
	if err != nil {
		t.Fatal(err)
	}
	failedByRoom := make(map[string]store.ListFailedRoomRunsForTenantAccountRow, len(ownerFailed))
	for _, r := range ownerFailed {
		failedByRoom[r.RoomID] = r
	}
	if r, ok := failedByRoom["room_perf_001"]; !ok || r.StatusRoomName != "Perf Thread 1" || r.VisibilityKind != "foreground" || r.LatestActivity != "Analyzing thread failure" {
		t.Fatalf("room_perf_001 failed metadata mismatch: %+v (found=%v)", r, ok)
	}
	if r, ok := failedByRoom["room_perf_002"]; !ok || r.StatusRoomID != "" || r.StatusRoomName != "" || r.LatestActivity != "Step 2 active" {
		t.Fatalf("room_perf_002 null-status-room metadata mismatch: %+v (found=%v)", r, ok)
	}
	for _, excluded := range []string{"room_perf_003", "room_perf_004", "room_perf_007", "room_perf_010", "room_perf_030", "room_perf_046", "room_perf_056", "room_perf_061", "room_perf_btw_peer_1"} {
		if _, found := failedByRoom[excluded]; found {
			t.Fatalf("room %s should not appear in owner failed rooms", excluded)
		}
	}
	for _, expected := range []string{"room_perf_005", "room_perf_006", "room_perf_008", "room_perf_060", "room_perf_062"} {
		if _, found := failedByRoom[expected]; !found {
			t.Fatalf("room %s missing from owner failed rooms", expected)
		}
	}

	// Cross-tenant query must return empty results.
	crossRunning, err := queries.ListRunningRoomIDsForTenantAccount(ctx, store.ListRunningRoomIDsForTenantAccountParams{
		AccountID: perfOwnerAcctID, TenantID: perfOtherTenantID,
	})
	if err != nil || len(crossRunning) != 0 {
		t.Fatalf("cross-tenant running leak: %v err=%v", crossRunning, err)
	}
}

// TestRoomRunControlQueryPlanAndBufferRegression verifies on a realistic
// synthetic dataset that the optimized queries avoid per-row
// room_actor_participating SQL function overhead, use the intended existing
// indexes, and substantially cut shared buffer traffic compared to the legacy
// SQL.
func TestRoomRunControlQueryPlanAndBufferRegression(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedRoomRunControlPerfDataset(t, pool)

	ctx := t.Context()

	// Capture the live SQL statements executed by store.Queries via a tiny
	// wrapper on pgxpool.Pool so we benchmark the exact generated queries.
	liveSQL := map[string]string{}
	liveArgs := map[string][]any{}
	capture := &sqlCaptureDB{pool: pool}
	cq := store.New(capture)

	if _, err := cq.ListRunningRoomIDsForTenantAccount(ctx, store.ListRunningRoomIDsForTenantAccountParams{
		AccountID: perfOwnerAcctID, TenantID: perfTenantID,
	}); err != nil {
		t.Fatal(err)
	}
	liveSQL["ListRunningRoomIDsForTenantAccount"] = capture.lastSQL
	liveArgs["ListRunningRoomIDsForTenantAccount"] = slices.Clone(capture.lastArgs)

	if _, err := cq.ListFailedRoomRunsForTenantAccount(ctx, store.ListFailedRoomRunsForTenantAccountParams{
		AccountID: perfOwnerAcctID, TenantID: perfTenantID,
	}); err != nil {
		t.Fatal(err)
	}
	liveSQL["ListFailedRoomRunsForTenantAccount"] = capture.lastSQL
	liveArgs["ListFailedRoomRunsForTenantAccount"] = slices.Clone(capture.lastArgs)

	if _, err := cq.ListTenantRunningTasks(ctx, store.ListTenantRunningTasksParams{
		AccountID: perfOwnerAcctID, TenantID: perfTenantID,
	}); err != nil {
		t.Fatal(err)
	}
	liveSQL["ListTenantRunningTasks"] = capture.lastSQL
	liveArgs["ListTenantRunningTasks"] = slices.Clone(capture.lastArgs)

	specs := []struct {
		name             string
		wantPlanSubstrs  []string
		minBufferSpeedup float64
	}{
		{
			name: "ListRunningRoomIDsForTenantAccount",
			wantPlanSubstrs: []string{
				"agent_local_runs_one_running_idx",
				"agent_local_runs_queue_idx",
			},
			minBufferSpeedup: 5.0,
		},
		{
			name: "ListFailedRoomRunsForTenantAccount",
			wantPlanSubstrs: []string{
				"agent_local_runs_recent_context_idx",
			},
			minBufferSpeedup: 50.0,
		},
		{
			name: "ListTenantRunningTasks",
			wantPlanSubstrs: []string{
				"work_items_tenant_running_tasks_idx",
				"agent_local_runs_recent_context_idx",
			},
			minBufferSpeedup: 2.0,
		},
	}

	for _, sp := range specs {
		oldSQL := legacyRoomRunControlSQL[sp.name]
		newSQL := liveSQL[sp.name]
		newArgs := liveArgs[sp.name]

		// 2 warmups per side
		for range 2 {
			if _, err := runQueryExplainAnalyze(ctx, pool, oldSQL, perfOwnerAcctID, perfTenantID); err != nil {
				t.Fatalf("%s old warmup: %v", sp.name, err)
			}
			if _, err := runQueryExplainAnalyze(ctx, pool, newSQL, newArgs...); err != nil {
				t.Fatalf("%s new warmup: %v", sp.name, err)
			}
		}

		// 7 alternating runs per side
		var oldMs, newMs []float64
		var lastOld, lastNew queryExplainMetrics
		for range 7 {
			mo, err := runQueryExplainAnalyze(ctx, pool, oldSQL, perfOwnerAcctID, perfTenantID)
			if err != nil {
				t.Fatalf("%s old explain: %v", sp.name, err)
			}
			mn, err := runQueryExplainAnalyze(ctx, pool, newSQL, newArgs...)
			if err != nil {
				t.Fatalf("%s new explain: %v", sp.name, err)
			}
			oldMs = append(oldMs, mo.ExecTimeMs)
			newMs = append(newMs, mn.ExecTimeMs)
			lastOld = mo
			lastNew = mn
		}
		slices.Sort(oldMs)
		slices.Sort(newMs)
		oldMed := oldMs[len(oldMs)/2]
		newMed := newMs[len(newMs)/2]
		oldBuf := lastOld.SharedHitBlks + lastOld.SharedReadBlks
		newBuf := max(int64(1), lastNew.SharedHitBlks+lastNew.SharedReadBlks)
		bufRatio := float64(oldBuf) / float64(newBuf)

		t.Logf("%s: rows=%d | OLD median=%.3fms (range %.3f..%.3fms) buffers=%d | NEW median=%.3fms (range %.3f..%.3fms) buffers=%d | speedup=%.1fx latency, %.1fx buffers",
			sp.name, lastNew.ActualRows,
			oldMed, oldMs[0], oldMs[len(oldMs)-1], oldBuf,
			newMed, newMs[0], newMs[len(newMs)-1], newBuf,
			oldMed/newMed, bufRatio)

		if lastOld.ActualRows != lastNew.ActualRows {
			t.Fatalf("%s row count mismatch: old=%d new=%d", sp.name, lastOld.ActualRows, lastNew.ActualRows)
		}
		if strings.Contains(lastNew.PlanText, "room_actor_participating") || strings.Contains(lastNew.PlanText, "collaboration_membership_room_id") {
			t.Fatalf("%s optimized plan still invokes room_actor_participating / collaboration_membership_room_id:\n%s", sp.name, lastNew.PlanText)
		}
		for _, want := range sp.wantPlanSubstrs {
			if !strings.Contains(lastNew.PlanText, want) {
				t.Fatalf("%s optimized plan missing %q:\n%s", sp.name, want, lastNew.PlanText)
			}
		}
		if bufRatio < sp.minBufferSpeedup {
			t.Fatalf("%s buffer reduction %.1fx < expected %.1fx (old=%d new=%d)\nNEW PLAN:\n%s",
				sp.name, bufRatio, sp.minBufferSpeedup, oldBuf, newBuf, lastNew.PlanText)
		}
	}
}

type sqlCaptureDB struct {
	pool     *pgxpool.Pool
	lastSQL  string
	lastArgs []any
}

func (c *sqlCaptureDB) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	c.lastSQL = sql
	c.lastArgs = args
	return c.pool.Exec(ctx, sql, args...)
}

func (c *sqlCaptureDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	c.lastSQL = sql
	c.lastArgs = args
	return c.pool.Query(ctx, sql, args...)
}

func (c *sqlCaptureDB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	c.lastSQL = sql
	c.lastArgs = args
	return c.pool.QueryRow(ctx, sql, args...)
}
