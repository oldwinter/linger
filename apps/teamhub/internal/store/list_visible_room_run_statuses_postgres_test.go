package store_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

// legacyListVisibleRoomRunStatusesForAccountSQL preserves the pre-optimization
// query verbatim as a dual-track oracle for semantic parity and buffer/latency
// regression measurements.
const legacyListVisibleRoomRunStatusesForAccountSQL = `
SELECT run.run_id,run.status,run.created_at,run.updated_at,run.finished_at,run.attempt_count,run.terminal,run.usage,
       context.agent_actor_id,actor.kind AS agent_kind,actor.display_name AS agent_display_name,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id=run.run_id),0)::bigint AS event_ordinal,
       COALESCE(CASE WHEN run.status='canceled' THEN left(run.terminal->>'reason',1000) END,'')::text AS stop_reason,
       agent_local_run_replied(run.run_id)::boolean AS replied,
       coalesce(agent_local_run_effective_visibility_kind(run.run_id,run.visibility_kind),'')::text AS visibility_kind,
       coalesce(agent_local_run_queue_ahead(run.run_id),-1)::integer AS queue_ahead,
       coalesce(run.visibility_title,'')::text AS visibility_title
FROM rooms room
JOIN actors caller ON caller.tenant_id=room.tenant_id
 AND caller.account_id=$1::text AND caller.kind='human'
JOIN active_room_members membership
  ON membership.room_id=collaboration_membership_room_id(room.id) AND membership.actor_id=caller.id
 AND room_actor_participating(room.id,caller.id)
JOIN agent_execution_contexts context ON context.tenant_id=room.tenant_id
JOIN agent_local_runs run ON run.context_key=context.context_key
 AND (
   run.status_room_id=room.id
   OR (run.status='failed' AND run.status_room_id IS NULL AND context.context_kind='meta' AND context.room_id=room.id)
 )
JOIN actors actor ON actor.id=context.agent_actor_id AND actor.tenant_id=context.tenant_id
WHERE room.id=$2::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (context.context_kind <> 'meta' OR EXISTS (
    SELECT 1 FROM active_room_members agent_member
    WHERE agent_member.room_id=context.room_id
      AND agent_member.actor_id=context.agent_actor_id
      AND agent_member.membership_epoch_id=context.membership_epoch_id
  ))
  AND (run.status IN ('queued','running')
    OR (run.status='canceled'
      AND run.finished_at>clock_timestamp()-interval '24 hours'
      AND NOT EXISTS (
        SELECT 1 FROM agent_local_runs newer
        JOIN agent_execution_contexts newer_context ON newer_context.context_key=newer.context_key
        WHERE newer.status_room_id=run.status_room_id
          AND newer_context.agent_actor_id=context.agent_actor_id
          AND (newer.created_at,newer.run_id)>(run.created_at,run.run_id)))
    OR (run.status='failed'
      AND run.finished_at>clock_timestamp()-interval '7 days'
      AND NOT EXISTS (
        SELECT 1 FROM agent_local_runs newer
        JOIN agent_execution_contexts newer_context ON newer_context.context_key=newer.context_key
        WHERE COALESCE(newer.status_room_id, CASE WHEN newer_context.context_kind='meta' THEN newer_context.room_id END)=COALESCE(run.status_room_id, context.room_id)
          AND newer_context.agent_actor_id=context.agent_actor_id
          AND (newer.created_at,newer.run_id)>(run.created_at,run.run_id))))
ORDER BY run.created_at,run.run_id`

func setupIsolatedRunStatusPool(t *testing.T, prefix string) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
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
	dbName := prefix + "_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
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

func queryLegacyRoomRunStatuses(
	ctx context.Context,
	pool *pgxpool.Pool,
	accountID, roomID string,
) ([]store.ListVisibleRoomRunStatusesForAccountRow, error) {
	rows, err := pool.Query(ctx, legacyListVisibleRoomRunStatusesForAccountSQL, accountID, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []store.ListVisibleRoomRunStatusesForAccountRow{}
	for rows.Next() {
		var i store.ListVisibleRoomRunStatusesForAccountRow
		if err := rows.Scan(
			&i.RunID,
			&i.Status,
			&i.CreatedAt,
			&i.UpdatedAt,
			&i.FinishedAt,
			&i.AttemptCount,
			&i.Terminal,
			&i.Usage,
			&i.AgentActorID,
			&i.AgentKind,
			&i.AgentDisplayName,
			&i.EventOrdinal,
			&i.StopReason,
			&i.Replied,
			&i.VisibilityKind,
			&i.QueueAhead,
			&i.VisibilityTitle,
		); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return items, nil
}

func runIDsFromRows(rows []store.ListVisibleRoomRunStatusesForAccountRow) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.RunID)
	}
	return out
}

func TestListVisibleRoomRunStatusesForAccountParityPostgres(t *testing.T) {
	pool := setupIsolatedRunStatusPool(t, "run_status_parity")
	ctx := t.Context()

	seedSQL := `
BEGIN;

INSERT INTO accounts(id, email, password_hash) VALUES
  ('acct_owner', 'owner@parity.test', 'hash'),
  ('acct_left', 'left@parity.test', 'hash'),
  ('acct_unauth', 'unauth@parity.test', 'hash'),
  ('acct_other_tenant', 'other@parity.test', 'hash');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_owner', 'tenant_a', 'human', 'Owner', 'acct_owner', NULL),
  ('actor_left', 'tenant_a', 'human', 'Left Human', 'acct_left', NULL),
  ('actor_unauth', 'tenant_a', 'human', 'Unauth Human', 'acct_unauth', NULL),
  ('actor_other_tenant', 'tenant_b', 'human', 'Other Tenant', 'acct_other_tenant', NULL);

-- 16 agents in tenant_a to isolate every visibility and superseding branch
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT format('actor_ag_%s', lpad(g::text, 2, '0')), 'tenant_a', 'agent', format('Agent %s', g), NULL, format('ag_%s', g)
FROM generate_series(1, 16) g;

INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, computer_id, local_runtime_type, workspace_grant_id
)
SELECT format('actor_ag_%s', lpad(g::text, 2, '0')), 'tenant_a', format('agm_%s', lpad(g::text, 2, '0')),
       'active', 'Parity agent', 'local/qwen', 'actor_owner', 'general', 'comp_1', 'pi', 'grant_1'
FROM generate_series(1, 16) g;

-- Rooms in tenant_a: main room, isolated second room, deleted room, deleting room, thread room
INSERT INTO rooms(
  id, tenant_id, name, created_by_actor_id,
  deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id
) VALUES
  ('room_main', 'tenant_a', 'Main Room', 'actor_owner', NULL, NULL, NULL, NULL),
  ('room_iso', 'tenant_a', 'Isolated Room', 'actor_owner', NULL, NULL, NULL, NULL),
  ('room_deleted', 'tenant_a', 'Deleted Room', 'actor_owner', clock_timestamp() - interval '2 hours', 'actor_owner', clock_timestamp() - interval '1 hour', 'actor_owner'),
  ('room_deleting', 'tenant_a', 'Deleting Room', 'actor_owner', clock_timestamp() - interval '1 minute', 'actor_owner', NULL, NULL);

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('room_main', 'tenant_a', 'actor_owner', 'owner', 'actor_owner', 'ep_owner_main'),
  ('room_main', 'tenant_a', 'actor_left', 'member', 'actor_owner', 'ep_left_main'),
  ('room_iso', 'tenant_a', 'actor_owner', 'owner', 'actor_owner', 'ep_owner_iso'),
  ('room_deleted', 'tenant_a', 'actor_owner', 'owner', 'actor_owner', 'ep_owner_deleted'),
  ('room_deleting', 'tenant_a', 'actor_owner', 'owner', 'actor_owner', 'ep_owner_deleting');

-- Mark actor_left as having left room_main for their active membership epoch
INSERT INTO room_member_states(room_id, actor_id, participation_epoch_id, left_at)
VALUES ('room_main', 'actor_left', 'ep_left_main', clock_timestamp() - interval '5 minutes');

-- Root message and thread room under room_main
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind)
VALUES ('msg_thread_root', 'tenant_a', 'room_main', 'actor_owner', 'root', '[{"type":"text","content":"root"}]'::jsonb, 'conversation');

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
VALUES ('room_thread', 'tenant_a', 'Thread Room', 'actor_owner', 'room_main', 'msg_thread_root');

-- Active agent memberships in room_main (agents 1..15) and room_iso (agent 1)
-- Agent 16 gets a stale membership_epoch_id mismatch.
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'room_main', 'tenant_a', format('actor_ag_%s', lpad(g::text, 2, '0')), 'member', 'actor_owner', format('ep_ag_%s_main', lpad(g::text, 2, '0'))
FROM generate_series(1, 16) g;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('room_iso', 'tenant_a', 'actor_ag_01', 'member', 'actor_owner', 'ep_ag_01_iso'),
  ('room_deleted', 'tenant_a', 'actor_ag_01', 'member', 'actor_owner', 'ep_ag_01_deleted'),
  ('room_deleting', 'tenant_a', 'actor_ag_01', 'member', 'actor_owner', 'ep_ag_01_deleting');

-- Meta contexts for room_main (agents 1..15 matching epoch, agent 16 stale epoch)
INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
)
SELECT format('ctx_main_ag_%s', lpad(g::text, 2, '0')), 'tenant_a',
       format('actor_ag_%s', lpad(g::text, 2, '0')), format('agm_%s', lpad(g::text, 2, '0')),
       'meta', 'active', 'room_main',
       CASE WHEN g = 16 THEN 'ep_stale_mismatch' ELSE format('ep_ag_%s_main', lpad(g::text, 2, '0')) END,
       'collaboration'
FROM generate_series(1, 16) g;

-- Meta contexts for room_iso, room_deleted, room_deleting
INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
) VALUES
  ('ctx_iso_ag_01', 'tenant_a', 'actor_ag_01', 'agm_01', 'meta', 'active', 'room_iso', 'ep_ag_01_iso', 'collaboration'),
  ('ctx_deleted_ag_01', 'tenant_a', 'actor_ag_01', 'agm_01', 'meta', 'active', 'room_deleted', 'ep_ag_01_deleted', 'collaboration'),
  ('ctx_deleting_ag_01', 'tenant_a', 'actor_ag_01', 'agm_01', 'meta', 'active', 'room_deleting', 'ep_ag_01_deleting', 'collaboration');

-- Work items + alter_ego contexts for cross-context and non-meta tests (agents 11, 13, 14)
INSERT INTO work_items(id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id) VALUES
  ('wi_task_11', 'tenant_a', 11, 'task', 'Task 11', 'actor_owner', 'actor_owner'),
  ('wi_task_13', 'tenant_a', 13, 'task', 'Task 13', 'actor_owner', 'actor_owner'),
  ('wi_task_14', 'tenant_a', 14, 'task', 'Task 14', 'actor_owner', 'actor_owner');

INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, task_id
) VALUES
  ('ctx_task_ag_11', 'tenant_a', 'actor_ag_11', 'agm_11', 'alter_ego', 'active', 'wi_task_11'),
  ('ctx_task_ag_13', 'tenant_a', 'actor_ag_13', 'agm_13', 'alter_ego', 'active', 'wi_task_13'),
  ('ctx_task_ag_14', 'tenant_a', 'actor_ag_14', 'agm_14', 'alter_ego', 'active', 'wi_task_14');

-- Seed runs with deterministic timestamps relative to a fixed anchor near now.
WITH anchor AS (SELECT date_trunc('second', clock_timestamp()) AS now_ts)
INSERT INTO agent_local_runs(
  run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at,
  attempt_count, status_room_id
)
SELECT v.run_id, v.context_key, v.status, v.terminal,
       anchor.now_ts + v.created_off,
       anchor.now_ts + v.created_off + interval '10 seconds',
       v.started_off_fn,
       v.finished_off_fn,
       1, v.status_room_id
FROM anchor
CROSS JOIN LATERAL (VALUES
  -- Agent 01: queued (NULL finished_at/started_at) and running (NULL finished_at) -> BOTH VISIBLE
  ('run_01_queued',  'ctx_main_ag_01', 'queued',  NULL::jsonb, -interval '60 minutes', NULL::timestamptz, NULL::timestamptz, 'room_main'),
  ('run_01_running', 'ctx_main_ag_01', 'running', NULL::jsonb, -interval '59 minutes', anchor.now_ts - interval '59 minutes', NULL::timestamptz, 'room_main'),
  -- Agent 01 in room_iso, room_deleted, room_deleting (isolation + deleted checks)
  ('run_iso_running',      'ctx_iso_ag_01',      'running', NULL::jsonb, -interval '58 minutes', anchor.now_ts - interval '58 minutes', NULL::timestamptz, 'room_iso'),
  ('run_deleted_running',  'ctx_deleted_ag_01',  'running', NULL::jsonb, -interval '58 minutes', anchor.now_ts - interval '58 minutes', NULL::timestamptz, 'room_deleted'),
  ('run_deleting_running', 'ctx_deleting_ag_01', 'running', NULL::jsonb, -interval '58 minutes', anchor.now_ts - interval '58 minutes', NULL::timestamptz, 'room_deleting'),

  -- Agent 02: recent succeeded -> NOT visible
  ('run_02_succeeded', 'ctx_main_ag_02', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '50 minutes', anchor.now_ts - interval '50 minutes', anchor.now_ts - interval '49 minutes', 'room_main'),

  -- Agent 03: recent canceled (<24h), followed by newer NULL-room meta run -> STILL VISIBLE
  -- (canceled NOT EXISTS checks status_room_id = run.status_room_id only)
  ('run_03_canceled_vis',  'ctx_main_ag_03', 'canceled',  '{"type":"canceled","reason":"user requested stop"}'::jsonb, -interval '45 minutes', anchor.now_ts - interval '45 minutes', anchor.now_ts - interval '44 minutes', 'room_main'),
  ('run_03_null_after',    'ctx_main_ag_03', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '40 minutes', anchor.now_ts - interval '40 minutes', anchor.now_ts - interval '39 minutes', NULL),

  -- Agent 04: recent canceled superseded by newer status_room_id=room_main run -> NOT visible;
  -- plus old canceled (>24h) -> NOT visible
  ('run_04_canceled_old', 'ctx_main_ag_04', 'canceled',  '{"type":"canceled","reason":"old"}'::jsonb, -interval '30 hours', anchor.now_ts - interval '30 hours', anchor.now_ts - interval '29 hours', 'room_main'),
  ('run_04_canceled_sup', 'ctx_main_ag_04', 'canceled',  '{"type":"canceled","reason":"superseded"}'::jsonb, -interval '35 minutes', anchor.now_ts - interval '35 minutes', anchor.now_ts - interval '34 minutes', 'room_main'),
  ('run_04_newer_succ',   'ctx_main_ag_04', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '30 minutes', anchor.now_ts - interval '30 minutes', anchor.now_ts - interval '29 minutes', 'room_main'),

  -- Agent 05: unsuperseded failed (<7d) with status_room_id=room_main -> VISIBLE
  -- Also followed by newer thread run (status_room_id='room_thread') -> MUST NOT supersede room_main failure!
  ('run_05_failed_room_vis',  'ctx_main_ag_05', 'failed',    '{"type":"failed"}'::jsonb, -interval '3 days', anchor.now_ts - interval '3 days', anchor.now_ts - interval '3 days' + interval '1 minute', 'room_main'),
  ('run_05_thread_newer_suc', 'ctx_main_ag_05', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '20 minutes', anchor.now_ts - interval '20 minutes', anchor.now_ts - interval '19 minutes', 'room_thread'),
  ('run_05_thread_failed',    'ctx_main_ag_05', 'failed',    '{"type":"failed"}'::jsonb, -interval '15 minutes', anchor.now_ts - interval '15 minutes', anchor.now_ts - interval '14 minutes', 'room_thread'),

  -- Agent 06: unsuperseded failed (<7d) with status_room_id IS NULL (meta) -> VISIBLE
  -- Followed by newer thread run (status_room_id='room_thread') -> MUST NOT supersede room_main NULL/meta failure!
  ('run_06_failed_null_old',  'ctx_main_ag_06', 'failed',    '{"type":"failed"}'::jsonb, -interval '4 days', anchor.now_ts - interval '4 days', anchor.now_ts - interval '4 days' + interval '1 minute', NULL),
  ('run_06_failed_null_vis',  'ctx_main_ag_06', 'failed',    '{"type":"failed"}'::jsonb, -interval '2 days', anchor.now_ts - interval '2 days', anchor.now_ts - interval '2 days' + interval '1 minute', NULL),
  ('run_06_thread_newer_suc', 'ctx_main_ag_06', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '10 minutes', anchor.now_ts - interval '10 minutes', anchor.now_ts - interval '9 minutes', 'room_thread'),

  -- Agent 07: CROSS-BRANCH Direction 1 (same meta context):
  -- older failed NULL/meta superseded by newer status_room_id=room_main succeeded -> NOT visible
  ('run_07_failed_null_sup',  'ctx_main_ag_07', 'failed',    '{"type":"failed"}'::jsonb, -interval '25 minutes', anchor.now_ts - interval '25 minutes', anchor.now_ts - interval '24 minutes', NULL),
  ('run_07_newer_room_succ',  'ctx_main_ag_07', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '20 minutes', anchor.now_ts - interval '20 minutes', anchor.now_ts - interval '19 minutes', 'room_main'),

  -- Agent 08: CROSS-BRANCH Direction 2a:
  -- older failed status_room_id=room_main superseded by newer NULL/meta succeeded -> NOT visible
  ('run_08_failed_room_sup',  'ctx_main_ag_08', 'failed',    '{"type":"failed"}'::jsonb, -interval '25 minutes', anchor.now_ts - interval '25 minutes', anchor.now_ts - interval '24 minutes', 'room_main'),
  ('run_08_newer_null_succ',  'ctx_main_ag_08', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '20 minutes', anchor.now_ts - interval '20 minutes', anchor.now_ts - interval '19 minutes', NULL),

  -- Agent 09: CROSS-BRANCH Direction 2b:
  -- older failed status_room_id=room_main superseded by newer NULL/meta failed -> ONLY newer NULL/meta failed is VISIBLE
  ('run_09_failed_room_sup',  'ctx_main_ag_09', 'failed',    '{"type":"failed"}'::jsonb, -interval '25 minutes', anchor.now_ts - interval '25 minutes', anchor.now_ts - interval '24 minutes', 'room_main'),
  ('run_09_failed_null_vis',  'ctx_main_ag_09', 'failed',    '{"type":"failed"}'::jsonb, -interval '18 minutes', anchor.now_ts - interval '18 minutes', anchor.now_ts - interval '17 minutes', NULL),

  -- Agent 10: Expired failed runs (>7 days), both status_room_id=room_main and NULL -> NOT visible
  ('run_10_failed_room_exp',  'ctx_main_ag_10', 'failed',    '{"type":"failed"}'::jsonb, -interval '9 days', anchor.now_ts - interval '9 days', anchor.now_ts - interval '8 days', 'room_main'),
  ('run_10_failed_null_exp',  'ctx_main_ag_10', 'failed',    '{"type":"failed"}'::jsonb, -interval '8 days', anchor.now_ts - interval '8 days', anchor.now_ts - interval '8 days' + interval '1 hour', NULL),

  -- Agent 11: CROSS-BRANCH Direction 1b (cross-context):
  -- older failed NULL/meta in ctx_main_ag_11 superseded by newer status_room_id=room_main in alter_ego ctx_task_ag_11 -> NOT visible
  ('run_11_failed_null_sup',  'ctx_main_ag_11', 'failed',    '{"type":"failed"}'::jsonb, -interval '25 minutes', anchor.now_ts - interval '25 minutes', anchor.now_ts - interval '24 minutes', NULL),
  ('run_11_task_newer_succ',  'ctx_task_ag_11', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '15 minutes', anchor.now_ts - interval '15 minutes', anchor.now_ts - interval '14 minutes', 'room_main'),

  -- Agent 12: Exact created_at tie-break: run_12_tie_a (failed) superseded by run_12_tie_b (succeeded) at IDENTICAL created_at!
  ('run_12_tie_a',            'ctx_main_ag_12', 'failed',    '{"type":"failed"}'::jsonb, -interval '12 minutes', anchor.now_ts - interval '12 minutes', anchor.now_ts - interval '11 minutes', 'room_main'),
  ('run_12_tie_b',            'ctx_main_ag_12', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '12 minutes', anchor.now_ts - interval '12 minutes', anchor.now_ts - interval '11 minutes', NULL),

  -- Agent 13: Non-meta alter_ego context:
  -- status_room_id=room_main failed -> VISIBLE; status_room_id IS NULL failed -> NOT visible
  ('run_13_task_failed_vis',  'ctx_task_ag_13', 'failed',    '{"type":"failed"}'::jsonb, -interval '11 minutes', anchor.now_ts - interval '11 minutes', anchor.now_ts - interval '10 minutes', 'room_main'),
  ('run_13_task_failed_null', 'ctx_task_ag_13', 'failed',    '{"type":"failed"}'::jsonb, -interval '10 minutes', anchor.now_ts - interval '10 minutes', anchor.now_ts - interval '9 minutes', NULL),

  -- Agent 14: CROSS-BRANCH Direction 2c (cross-context):
  -- older failed status_room_id=room_main in alter_ego superseded by newer NULL/meta succeeded in ctx_main_ag_14 -> NOT visible
  ('run_14_task_failed_sup',  'ctx_task_ag_14', 'failed',    '{"type":"failed"}'::jsonb, -interval '22 minutes', anchor.now_ts - interval '22 minutes', anchor.now_ts - interval '21 minutes', 'room_main'),
  ('run_14_meta_newer_null',  'ctx_main_ag_14', 'succeeded', '{"type":"succeeded"}'::jsonb, -interval '16 minutes', anchor.now_ts - interval '16 minutes', anchor.now_ts - interval '15 minutes', NULL),

  -- Agent 15: Exact created_at tie-break for ordering (identical created_at to run_13_task_failed_vis -> ordered by run_id)
  ('run_15_order_tie_vis',    'ctx_main_ag_15', 'failed',    '{"type":"failed"}'::jsonb, -interval '11 minutes', anchor.now_ts - interval '11 minutes', anchor.now_ts - interval '10 minutes', NULL),

  -- Agent 16: Stale membership_epoch_id mismatch -> excluded in BOTH branches
  ('run_16_stale_room',       'ctx_main_ag_16', 'failed',    '{"type":"failed"}'::jsonb, -interval '5 minutes', anchor.now_ts - interval '5 minutes', anchor.now_ts - interval '4 minutes', 'room_main'),
  ('run_16_stale_null',       'ctx_main_ag_16', 'failed',    '{"type":"failed"}'::jsonb, -interval '4 minutes', anchor.now_ts - interval '4 minutes', anchor.now_ts - interval '3 minutes', NULL)
) AS v(run_id, context_key, status, terminal, created_off, started_off_fn, finished_off_fn, status_room_id);

UPDATE agent_local_runs
SET usage = '{"input_tokens":42}'::jsonb,
    visibility_kind = 'foreground',
    visibility_title = 'Checking parity'
WHERE run_id = 'run_01_running';

INSERT INTO agent_runtime_status_events(
  local_run_id, event_ordinal, command_id, segment_id, event_type, payload
) VALUES (
  'run_01_running', 7, 'cmd-parity-01', 'seg_1', 'status.changed', '{"type":"status.changed","status":"working"}'::jsonb
);

COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed parity dataset: %v", err)
	}

	queries := store.New(pool)

	cases := []struct {
		name      string
		accountID string
		roomID    string
		wantIDs   []string
	}{
		{
			name:      "authorized owner in room_main covers all branches and ordering",
			accountID: "acct_owner",
			roomID:    "room_main",
			wantIDs: []string{
				"run_05_failed_room_vis",
				"run_06_failed_null_vis",
				"run_01_queued",
				"run_01_running",
				"run_03_canceled_vis",
				"run_09_failed_null_vis",
				"run_13_task_failed_vis",
				"run_15_order_tie_vis",
			},
		},
		{
			name:      "authorized owner in thread room sees thread run via parent membership",
			accountID: "acct_owner",
			roomID:    "room_thread",
			wantIDs:   []string{"run_05_thread_failed"},
		},
		{
			name:      "authorized owner in isolated room sees only isolated room runs",
			accountID: "acct_owner",
			roomID:    "room_iso",
			wantIDs:   []string{"run_iso_running"},
		},
		{
			name:      "human who left room sees zero rows",
			accountID: "acct_left",
			roomID:    "room_main",
			wantIDs:   []string{},
		},
		{
			name:      "human who left parent room sees zero rows in thread",
			accountID: "acct_left",
			roomID:    "room_thread",
			wantIDs:   []string{},
		},
		{
			name:      "unauthorized account in same tenant sees zero rows",
			accountID: "acct_unauth",
			roomID:    "room_main",
			wantIDs:   []string{},
		},
		{
			name:      "cross-tenant account sees zero rows",
			accountID: "acct_other_tenant",
			roomID:    "room_main",
			wantIDs:   []string{},
		},
		{
			name:      "deleted room returns zero rows",
			accountID: "acct_owner",
			roomID:    "room_deleted",
			wantIDs:   []string{},
		},
		{
			name:      "deleting room returns zero rows",
			accountID: "acct_owner",
			roomID:    "room_deleting",
			wantIDs:   []string{},
		},
		{
			name:      "nonexistent room returns zero rows",
			accountID: "acct_owner",
			roomID:    "room_does_not_exist",
			wantIDs:   []string{},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotNew, err := queries.ListVisibleRoomRunStatusesForAccount(ctx, store.ListVisibleRoomRunStatusesForAccountParams{
				AccountID: tc.accountID,
				RoomID:    tc.roomID,
			})
			if err != nil {
				t.Fatalf("optimized query failed: %v", err)
			}
			gotLegacy, err := queryLegacyRoomRunStatuses(ctx, pool, tc.accountID, tc.roomID)
			if err != nil {
				t.Fatalf("legacy oracle query failed: %v", err)
			}

			gotNewIDs := runIDsFromRows(gotNew)
			if !slices.Equal(gotNewIDs, tc.wantIDs) {
				t.Fatalf("optimized run IDs = %v, want %v", gotNewIDs, tc.wantIDs)
			}
			if !reflect.DeepEqual(gotNew, gotLegacy) {
				t.Fatalf("row-by-row parity mismatch vs legacy oracle:\n  got:  %+v\n  want: %+v", gotNew, gotLegacy)
			}

			if tc.roomID == "room_main" && tc.accountID == "acct_owner" {
				for _, row := range gotNew {
					if row.RunID == "run_03_canceled_vis" && row.StopReason != "user requested stop" {
						t.Fatalf("canceled stop_reason = %q, want %q", row.StopReason, "user requested stop")
					}
					if (row.RunID == "run_01_queued" || row.RunID == "run_01_running") && row.FinishedAt.Valid {
						t.Fatalf("active run %s unexpectedly has FinishedAt=%v", row.RunID, row.FinishedAt)
					}
					if row.RunID == "run_01_running" {
						if row.EventOrdinal != 7 || row.VisibilityKind != "foreground" || row.VisibilityTitle != "Checking parity" {
							t.Fatalf("run_01_running projected fields mismatch: ordinal=%d vis=%q title=%q",
								row.EventOrdinal, row.VisibilityKind, row.VisibilityTitle)
						}
					}
				}
			}
		})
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

type explainJSONEnvelope struct {
	Plan          explainPlanNode `json:"Plan"`
	PlanningTime  float64         `json:"Planning Time"`
	ExecutionTime float64         `json:"Execution Time"`
}

type explainPlanNode struct {
	NodeType                  string            `json:"Node Type"`
	RelationName              string            `json:"Relation Name"`
	IndexName                 string            `json:"Index Name"`
	SubplanName               string            `json:"Subplan Name"`
	ActualRows                float64           `json:"Actual Rows"`
	ActualLoops               float64           `json:"Actual Loops"`
	RowsRemovedByFilter       float64           `json:"Rows Removed by Filter"`
	RowsRemovedByJoinFilter   float64           `json:"Rows Removed by Join Filter"`
	RowsRemovedByIndexRecheck float64           `json:"Rows Removed by Index Recheck"`
	SharedHitBlks             int64             `json:"Shared Hit Blocks"`
	SharedReadBlks            int64             `json:"Shared Read Blocks"`
	Plans                     []explainPlanNode `json:"Plans"`
}

type explainRowVisitStats struct {
	TotalVisits   float64
	MaxNodeVisits float64
	MaxNodeLabel  string
}

type explainPreparedResult struct {
	Envelope     explainJSONEnvelope
	RawJSON      string
	GenericPlans int64
	CustomPlans  int64
}

func collectRowVisitStats(node explainPlanNode) explainRowVisitStats {
	nodeVisits := (node.ActualRows +
		node.RowsRemovedByFilter +
		node.RowsRemovedByJoinFilter +
		node.RowsRemovedByIndexRecheck) * node.ActualLoops
	label := node.NodeType
	if node.RelationName != "" {
		label += " on " + node.RelationName
	}
	if node.IndexName != "" {
		label += " using " + node.IndexName
	}
	if node.SubplanName != "" {
		label += " (" + node.SubplanName + ")"
	}
	stats := explainRowVisitStats{
		TotalVisits:   nodeVisits,
		MaxNodeVisits: nodeVisits,
		MaxNodeLabel:  label,
	}
	for _, child := range node.Plans {
		childStats := collectRowVisitStats(child)
		stats.TotalVisits += childStats.TotalVisits
		if childStats.MaxNodeVisits > stats.MaxNodeVisits {
			stats.MaxNodeVisits = childStats.MaxNodeVisits
			stats.MaxNodeLabel = childStats.MaxNodeLabel
		}
	}
	return stats
}

func findSeqScansOnRelation(node explainPlanNode, relation string) []string {
	var hits []string
	if node.NodeType == "Seq Scan" && node.RelationName == relation {
		label := node.NodeType + " on " + node.RelationName
		if node.SubplanName != "" {
			label += " (" + node.SubplanName + ")"
		}
		hits = append(hits, label)
	}
	for _, child := range node.Plans {
		hits = append(hits, findSeqScansOnRelation(child, relation)...)
	}
	return hits
}

func explainPreparedJSON(
	ctx context.Context,
	conn *pgxpool.Conn,
	planCacheMode string,
	stmtName string,
	querySQL string,
	accountID string,
	roomID string,
) (explainPreparedResult, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+planCacheMode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return explainPreparedResult{}, fmt.Errorf("set plan_cache_mode=%s: %w", planCacheMode, err)
	}
	if _, err := conn.Exec(ctx, fmt.Sprintf("PREPARE %s(text, text) AS %s", stmtName, querySQL), pgx.QueryExecModeSimpleProtocol); err != nil {
		return explainPreparedResult{}, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
	}()

	var raw []byte
	execSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s, %s)",
		stmtName, quoteLiteral(accountID), quoteLiteral(roomID))
	if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		return explainPreparedResult{}, fmt.Errorf("explain %s (%s): %w", stmtName, planCacheMode, err)
	}
	var envelopes []explainJSONEnvelope
	if err := json.Unmarshal(raw, &envelopes); err != nil {
		return explainPreparedResult{}, fmt.Errorf("unmarshal explain json: %w", err)
	}
	if len(envelopes) == 0 {
		return explainPreparedResult{}, fmt.Errorf("empty explain json")
	}

	var genericPlans, customPlans int64
	statsSQL := fmt.Sprintf("SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = %s", quoteLiteral(stmtName))
	if err := conn.QueryRow(ctx, statsSQL, pgx.QueryExecModeSimpleProtocol).Scan(&genericPlans, &customPlans); err != nil {
		return explainPreparedResult{}, fmt.Errorf("query pg_prepared_statements for %s: %w", stmtName, err)
	}

	return explainPreparedResult{
		Envelope:     envelopes[0],
		RawJSON:      string(raw),
		GenericPlans: genericPlans,
		CustomPlans:  customPlans,
	}, nil
}

func quoteLiteral(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func TestListVisibleRoomRunStatusesForAccountExplainPlanRegressionPostgres(t *testing.T) {
	pool := setupIsolatedRunStatusPool(t, "run_status_explain")
	ctx := t.Context()

	// Seed 40 rooms, 200 meta contexts (5 agents x 40 rooms), and 25,000 runs
	// (2% failed = 500 failed runs, 200/500 with NULL status_room_id), plus 4
	// unsuperseded visible runs in room_002 so both 0-row and active/SubPlan
	// execution paths are verified.
	seedSQL := `
BEGIN;

INSERT INTO accounts(id, email, password_hash) VALUES
  ('acct_bench_owner', 'owner@bench.test', 'hash');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_bench_owner', 'tenant_bench', 'human', 'Bench Owner', 'acct_bench_owner', NULL);

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT format('actor_bench_ag_%s', g), 'tenant_bench', 'agent', format('Bench Agent %s', g), NULL, format('bench_ag_%s', g)
FROM generate_series(1, 5) g;

INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, computer_id, local_runtime_type, workspace_grant_id
)
SELECT format('actor_bench_ag_%s', g), 'tenant_bench', format('agm_bench_%s', g), 'active',
       'Bench agent', 'local/qwen', 'actor_bench_owner', 'general', 'comp_1', 'pi', 'grant_1'
FROM generate_series(1, 5) g;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'room_bench_' || lpad(r::text, 3, '0'), 'tenant_bench', format('Bench Room %s', r), 'actor_bench_owner'
FROM generate_series(1, 40) r;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'room_bench_' || lpad(r::text, 3, '0'), 'tenant_bench', 'actor_bench_owner', 'owner', 'actor_bench_owner', 'ep_bench_owner_' || lpad(r::text, 3, '0')
FROM generate_series(1, 40) r;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'room_bench_' || lpad(r::text, 3, '0'), 'tenant_bench', format('actor_bench_ag_%s', a), 'member', 'actor_bench_owner', format('ep_bench_ag_%s_%s', a, lpad(r::text, 3, '0'))
FROM generate_series(1, 40) r
CROSS JOIN generate_series(1, 5) a;

INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
)
SELECT format('ctx_bench_r%s_a%s', lpad(r::text, 3, '0'), a), 'tenant_bench', format('actor_bench_ag_%s', a), format('agm_bench_%s', a),
       'meta', 'active', 'room_bench_' || lpad(r::text, 3, '0'), format('ep_bench_ag_%s_%s', a, lpad(r::text, 3, '0')), 'collaboration'
FROM generate_series(1, 40) r
CROSS JOIN generate_series(1, 5) a;

-- Exactly 25,000 base runs (40 * 5 * 125), 2% failed (i IN (110, 120) -> 400 failed + 100 at i=40 = 500 failed, 2.0%).
INSERT INTO agent_local_runs(
  run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at,
  attempt_count, status_room_id
)
SELECT
  format('run_bench_r%s_a%s_%s', lpad(r::text, 3, '0'), a, lpad(i::text, 4, '0')),
  format('ctx_bench_r%s_a%s', lpad(r::text, 3, '0'), a),
  CASE WHEN i IN (110, 120) OR (i = 40 AND a <= 2) OR (i = 40 AND a = 3 AND r <= 20) THEN 'failed' ELSE 'succeeded' END,
  CASE WHEN i IN (110, 120) OR (i = 40 AND a <= 2) OR (i = 40 AND a = 3 AND r <= 20) THEN '{"type":"failed"}'::jsonb ELSE '{"type":"succeeded"}'::jsonb END,
  clock_timestamp() - ((126 - i) * interval '6 hours'),
  clock_timestamp() - ((126 - i) * interval '6 hours') + interval '1 minute',
  clock_timestamp() - ((126 - i) * interval '6 hours'),
  clock_timestamp() - ((126 - i) * interval '6 hours') + interval '1 minute',
  1,
  CASE WHEN i = 110 THEN NULL ELSE 'room_bench_' || lpad(r::text, 3, '0') END
FROM generate_series(1, 40) r
CROSS JOIN generate_series(1, 5) a
CROSS JOIN generate_series(1, 125) i;

-- Unsuperseded visible runs in room_bench_002 covering running, canceled,
-- failed with status_room_id, and failed with NULL status_room_id.
INSERT INTO agent_local_runs(
  run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at,
  attempt_count, status_room_id
) VALUES
  ('run_bench_vis_running',     'ctx_bench_r002_a1', 'running',  NULL,                                          clock_timestamp() - interval '2 minutes',  clock_timestamp() - interval '1 minute',  clock_timestamp() - interval '2 minutes',  NULL,                                    1, 'room_bench_002'),
  ('run_bench_vis_canceled',    'ctx_bench_r002_a2', 'canceled', '{"type":"canceled","reason":"user stop"}'::jsonb, clock_timestamp() - interval '10 minutes', clock_timestamp() - interval '9 minutes', clock_timestamp() - interval '10 minutes', clock_timestamp() - interval '9 minutes', 1, 'room_bench_002'),
  ('run_bench_vis_failed_room', 'ctx_bench_r002_a3', 'failed',   '{"type":"failed"}'::jsonb,                    clock_timestamp() - interval '20 minutes', clock_timestamp() - interval '19 minutes', clock_timestamp() - interval '20 minutes', clock_timestamp() - interval '19 minutes', 1, 'room_bench_002'),
  ('run_bench_vis_failed_null', 'ctx_bench_r002_a4', 'failed',   '{"type":"failed"}'::jsonb,                    clock_timestamp() - interval '30 minutes', clock_timestamp() - interval '29 minutes', clock_timestamp() - interval '30 minutes', clock_timestamp() - interval '29 minutes', 1, NULL);

COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed 25k benchmark dataset: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE"); err != nil {
		t.Fatalf("VACUUM ANALYZE: %v", err)
	}

	// Capture the live SQL executed by store.Queries.
	capture := &sqlCaptureDB{pool: pool}
	capturedQueries := store.New(capture)
	gotEmpty, err := capturedQueries.ListVisibleRoomRunStatusesForAccount(ctx, store.ListVisibleRoomRunStatusesForAccountParams{
		AccountID: "acct_bench_owner",
		RoomID:    "room_bench_001",
	})
	if err != nil {
		t.Fatalf("live query room_bench_001: %v", err)
	}
	if len(gotEmpty) != 0 {
		t.Fatalf("room_bench_001 rows = %d, want 0", len(gotEmpty))
	}
	liveSQL := capture.lastSQL

	gotActive, err := capturedQueries.ListVisibleRoomRunStatusesForAccount(ctx, store.ListVisibleRoomRunStatusesForAccountParams{
		AccountID: "acct_bench_owner",
		RoomID:    "room_bench_002",
	})
	if err != nil {
		t.Fatalf("live query room_bench_002: %v", err)
	}
	legacyActive, err := queryLegacyRoomRunStatuses(ctx, pool, "acct_bench_owner", "room_bench_002")
	if err != nil {
		t.Fatalf("legacy query room_bench_002: %v", err)
	}
	if len(gotActive) != 4 || !reflect.DeepEqual(gotActive, legacyActive) {
		t.Fatalf("room_bench_002 parity mismatch: len=%d legacyLen=%d", len(gotActive), len(legacyActive))
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "SET plan_cache_mode = default", pgx.QueryExecModeSimpleProtocol)
		conn.Release()
	}()

	// Assert ZERO Seq Scan on agent_local_runs, bounded single-node and total
	// tree row visits, and verified generic vs custom plan execution under both
	// auto and force_generic_plan for empty (0 rows) and non-empty (4 rows) rooms.
	const (
		maxSingleNodeRowVisits = 2000.0
		maxTotalTreeRowVisits  = 5000.0
	)
	for _, roomCase := range []struct {
		roomID   string
		wantRows int
	}{
		{roomID: "room_bench_001", wantRows: 0},
		{roomID: "room_bench_002", wantRows: 4},
	} {
		for _, mode := range []string{"auto", "force_generic_plan"} {
			res, err := explainPreparedJSON(ctx, conn, mode, "list_visible_new", liveSQL, "acct_bench_owner", roomCase.roomID)
			if err != nil {
				t.Fatalf("explain live SQL (%s, %s): %v", roomCase.roomID, mode, err)
			}
			env := res.Envelope
			if int(env.Plan.ActualRows) != roomCase.wantRows {
				t.Fatalf("explain (%s, %s) actual rows = %.0f, want %d", roomCase.roomID, mode, env.Plan.ActualRows, roomCase.wantRows)
			}
			if mode == "force_generic_plan" {
				if res.GenericPlans != 1 || res.CustomPlans != 0 {
					t.Fatalf("expected generic plan execution for (%s, %s): generic_plans=%d custom_plans=%d",
						roomCase.roomID, mode, res.GenericPlans, res.CustomPlans)
				}
				if !strings.Contains(res.RawJSON, "$1") || !strings.Contains(res.RawJSON, "$2") {
					t.Fatalf("generic plan JSON missing $1/$2 parameter placeholders (%s, %s):\n%s",
						roomCase.roomID, mode, res.RawJSON)
				}
				if strings.Contains(res.RawJSON, "acct_bench_owner") || strings.Contains(res.RawJSON, roomCase.roomID) {
					t.Fatalf("generic plan JSON folded literal parameter IDs (%s, %s):\n%s",
						roomCase.roomID, mode, res.RawJSON)
				}
			} else if res.CustomPlans != 1 || res.GenericPlans != 0 {
				t.Fatalf("expected custom plan execution on first auto run (%s, %s): generic_plans=%d custom_plans=%d",
					roomCase.roomID, mode, res.GenericPlans, res.CustomPlans)
			}
			if seqScans := findSeqScansOnRelation(env.Plan, "agent_local_runs"); len(seqScans) > 0 {
				t.Fatalf("unexpected Seq Scan on agent_local_runs (%s, %s): %v\nplan=%s", roomCase.roomID, mode, seqScans, res.RawJSON)
			}
			visits := collectRowVisitStats(env.Plan)
			t.Logf("plan-budget room=%s mode=%s generic=%d custom=%d max_node_visits=%.0f (%s) total_tree_visits=%.0f",
				roomCase.roomID, mode, res.GenericPlans, res.CustomPlans, visits.MaxNodeVisits, visits.MaxNodeLabel, visits.TotalVisits)
			if visits.MaxNodeVisits > maxSingleNodeRowVisits {
				t.Fatalf("single-node row visits exceeded budget (%s, %s): %.0f (%s) > %.0f\nplan=%s",
					roomCase.roomID, mode, visits.MaxNodeVisits, visits.MaxNodeLabel, maxSingleNodeRowVisits, res.RawJSON)
			}
			if visits.TotalVisits > maxTotalTreeRowVisits {
				t.Fatalf("total-tree row visits exceeded budget (%s, %s): %.0f > %.0f\nplan=%s",
					roomCase.roomID, mode, visits.TotalVisits, maxTotalTreeRowVisits, res.RawJSON)
			}
		}
	}

	// Measure BEFORE vs AFTER median Execution Time across 5 alternating runs
	// (after 1 warmup) and shared buffers under both auto and force_generic_plan.
	for _, roomID := range []string{"room_bench_001", "room_bench_002"} {
		for _, mode := range []string{"auto", "force_generic_plan"} {
			// Warmup
			if _, err := explainPreparedJSON(ctx, conn, mode, "bench_old", legacyListVisibleRoomRunStatusesForAccountSQL, "acct_bench_owner", roomID); err != nil {
				t.Fatalf("warmup old (%s, %s): %v", roomID, mode, err)
			}
			if _, err := explainPreparedJSON(ctx, conn, mode, "bench_new", liveSQL, "acct_bench_owner", roomID); err != nil {
				t.Fatalf("warmup new (%s, %s): %v", roomID, mode, err)
			}

			var oldMs, newMs []float64
			var lastOld, lastNew explainJSONEnvelope
			for range 5 {
				ro, err := explainPreparedJSON(ctx, conn, mode, "bench_old", legacyListVisibleRoomRunStatusesForAccountSQL, "acct_bench_owner", roomID)
				if err != nil {
					t.Fatalf("bench old (%s, %s): %v", roomID, mode, err)
				}
				rn, err := explainPreparedJSON(ctx, conn, mode, "bench_new", liveSQL, "acct_bench_owner", roomID)
				if err != nil {
					t.Fatalf("bench new (%s, %s): %v", roomID, mode, err)
				}
				oldMs = append(oldMs, ro.Envelope.ExecutionTime)
				newMs = append(newMs, rn.Envelope.ExecutionTime)
				lastOld = ro.Envelope
				lastNew = rn.Envelope
			}
			slices.Sort(oldMs)
			slices.Sort(newMs)
			oldMed := oldMs[len(oldMs)/2]
			newMed := newMs[len(newMs)/2]
			oldBuf := lastOld.Plan.SharedHitBlks + lastOld.Plan.SharedReadBlks
			newBuf := max(int64(1), lastNew.Plan.SharedHitBlks+lastNew.Plan.SharedReadBlks)
			bufRatio := float64(oldBuf) / float64(newBuf)

			t.Logf("room=%s mode=%s rows=%.0f | BEFORE median=%.3fms (range %.3f..%.3fms) buffers=%d | AFTER median=%.3fms (range %.3f..%.3fms) buffers=%d | speedup=%.1fx latency, %.1fx buffers",
				roomID, mode, lastNew.Plan.ActualRows,
				oldMed, oldMs[0], oldMs[len(oldMs)-1], oldBuf,
				newMed, newMs[0], newMs[len(newMs)-1], newBuf,
				oldMed/newMed, bufRatio)

			if bufRatio < 20.0 {
				t.Fatalf("expected >=20x buffer reduction for room=%s mode=%s, got %.1fx (old=%d new=%d)",
					roomID, mode, bufRatio, oldBuf, newBuf)
			}
		}
	}
}
