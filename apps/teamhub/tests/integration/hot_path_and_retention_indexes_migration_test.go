//go:build integration_migration_history

package integration_test

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestHotPathAndRetentionIndexesMigration verifies migration 00944 creates all
// nine hot-path and retention indexes, drops the duplicate room_events index,
// that PostgreSQL's real cost-based planner selects every new index on
// populated tables, that the rewritten NextTaskExecutionClaimDelay and
// DeleteExpiredAuthSessions queries preserve exact semantics, and that goose
// Down/Up cleanly reverses and reapplies the migration.
func TestHotPathAndRetentionIndexesMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "hot_path_retention_indexes")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 943); err != nil {
		t.Fatalf("goose UpTo 943: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	addedIndexes := []string{
		"public.agent_presentation_sequences_unattributed_reply_idx",
		"public.message_reactions_tenant_actor_room_created_idx",
		"public.task_effects_live_cleanup_idx",
		"public.external_connections_due_status_check_idx",
		"public.room_events_document_comment_room_seq_idx",
		"public.auth_sessions_expires_at_idx",
		"public.auth_sessions_revoked_at_idx",
		"public.voice_sessions_closed_retention_idx",
		"public.room_reminders_disabled_oneshot_updated_idx",
	}
	droppedIndex := "public.room_events_room_seq_idx"

	assertIndexExists := func(name string, want bool, phase string) {
		t.Helper()
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, name).Scan(&exists); err != nil {
			t.Fatalf("%s: check index %s: %v", phase, name, err)
		}
		if exists != want {
			t.Fatalf("%s: index %s exists=%v, want %v", phase, name, exists, want)
		}
	}
	assertMigrationState := func(applied bool, phase string) {
		t.Helper()
		for _, idx := range addedIndexes {
			assertIndexExists(idx, applied, phase)
		}
		assertIndexExists(droppedIndex, !applied, phase)
		assertIndexExists("public.room_events_room_id_room_seq_key", true, phase)
	}

	assertMigrationState(false, "at 943 before UpTo 944")

	if _, err := provider.UpTo(ctx, 944); err != nil {
		t.Fatalf("goose UpTo 944: %v", err)
	}
	assertMigrationState(true, "after UpTo 944")

	// Seed realistic cardinality so PostgreSQL's real cost-based planner chooses
	// every index without disabling sequential scans.
	seedSQL := `
BEGIN;
INSERT INTO public.accounts (id, password_hash, email)
SELECT 'acc_m944_' || i, 'hash', 'm944_' || i || '@example.com'
FROM generate_series(1, 20) AS i;

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT 'act_h_m944_' || i, 'ten_m944_' || ((i - 1) % 4 + 1), 'human', 'Human ' || i, 'acc_m944_' || i, NULL
FROM generate_series(1, 20) AS i;

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT 'act_a_m944_' || i, 'ten_m944_' || ((i - 1) % 4 + 1), 'agent', 'Agent ' || i, NULL, 'm944_agent_' || i
FROM generate_series(1, 40) AS i;

INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
SELECT 'room_m944_' || i, 'ten_m944_' || ((i - 1) % 4 + 1), 'Room ' || i, 'act_h_m944_' || ((i - 1) % 4 + 1)
FROM generate_series(1, 40) AS i;

INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
SELECT 'room_m944_' || i, 'ten_m944_' || ((i - 1) % 4 + 1), 'act_h_m944_' || ((i - 1) % 4 + 1), 'owner', 'act_h_m944_' || ((i - 1) % 4 + 1)
FROM generate_series(1, 40) AS i;

INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
SELECT
    'msg_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    'room_m944_' || ((i - 1) % 40 + 1),
    'act_a_m944_' || ((i - 1) % 40 + 1),
    'message body ' || i,
    jsonb_build_array(jsonb_build_object('type', 'text', 'content', 'message body ' || i)),
    now() - ((6001 - i) || ' seconds')::interval
FROM generate_series(1, 6000) AS i;

-- 6,000 unattributed agent_presentation_sequences spread across 40 agents and 40 rooms.
INSERT INTO public.agent_presentation_sequences (id, tenant_id, room_id, agent_actor_id, status, created_at, updated_at, local_run_id)
SELECT
    'seq_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    'room_m944_' || ((i - 1) % 40 + 1),
    'act_a_m944_' || ((i - 1) % 40 + 1),
    'completed',
    now() - ((6001 - i) || ' seconds')::interval,
    now() - ((6001 - i) || ' seconds')::interval,
    NULL
FROM generate_series(1, 6000) AS i;

-- 6,000 message_reactions spread across messages, rooms, and agents.
INSERT INTO public.message_reactions (message_id, tenant_id, room_id, actor_id, reaction_id, created_at)
SELECT
    'msg_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    'room_m944_' || ((i - 1) % 40 + 1),
    'act_a_m944_' || ((i - 1) % 40 + 1),
    'ok_hand',
    now() - ((6001 - i) || ' seconds')::interval
FROM generate_series(1, 6000) AS i;

-- 5,000 historical resolved/idle tasks + 2 running tasks + 1 non-running task with pending cleanup_runtime.
INSERT INTO public.work_items (
    id, tenant_id, number, kind, title, priority, state, resolution,
    created_by_actor_id, updated_by_actor_id, created_at, updated_at,
    task_execution_generation, task_execution_status, task_execution_revision,
    task_desired_control, task_control_revision, task_control_settled_revision,
    task_execution_updated_at, task_next_reconcile_at, task_lease_generation
)
SELECT
    'wi_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    i,
    'task',
    'Task ' || i,
    'medium',
    CASE WHEN i <= 4997 THEN 'resolved' ELSE 'in_progress' END,
    CASE WHEN i <= 4997 THEN 'completed' ELSE NULL END,
    'act_h_m944_' || ((i - 1) % 4 + 1),
    'act_h_m944_' || ((i - 1) % 4 + 1),
    now() - ((5001 - i) || ' seconds')::interval,
    now() - ((5001 - i) || ' seconds')::interval,
    1,
    CASE WHEN i IN (4998, 4999) THEN 'running' ELSE 'idle' END,
    1,
    'run', 0, 0,
    now() - ((5001 - i) || ' seconds')::interval,
    CASE
        WHEN i = 4998 THEN now() + interval '45 seconds'
        WHEN i = 4999 THEN now() + interval '90 seconds'
        WHEN i = 5000 THEN now() + interval '30 seconds'
        ELSE now() - interval '1 hour'
    END,
    0
FROM generate_series(1, 5000) AS i;

INSERT INTO public.task_execution_generations (
    task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash
)
SELECT
    'wi_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    1,
    'act_a_m944_' || ((i - 1) % 40 + 1),
    '{"prompt":"audit"}'::jsonb,
    decode(lpad(to_hex(i), 64, '0'), 'hex')
FROM generate_series(1, 5000) AS i;

INSERT INTO public.task_execution_participants (
    task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref
)
SELECT
    'wi_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    1,
    'act_a_m944_' || ((i - 1) % 40 + 1),
    'agt_m944_' || ((i - 1) % 40 + 1),
    '{}'::jsonb
FROM generate_series(1, 5000) AS i;

-- 4,999 completed historical task_effects + 1 pending cleanup_runtime effect on wi_m944_5000.
INSERT INTO public.task_effects (
    id, task_id, tenant_id, generation, root_operation_id, effect_key, operation, owner_id,
    payload, payload_hash, root_payload_hash, dispatch_sequence, status,
    observation, observation_hash, dispatch_started_at, completed_at
)
SELECT
    'eff_m944_' || i,
    'wi_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    1,
    'root_' || i,
    'key_' || i,
    CASE WHEN i % 2 = 0 THEN 'cleanup_runtime' ELSE 'submit_agent_turn' END,
    'owner_' || i,
    '{}'::jsonb,
    decode(lpad(to_hex(i), 64, '0'), 'hex'),
    decode(lpad(to_hex(i), 64, '0'), 'hex'),
    1,
    'succeeded',
    '{}'::jsonb,
    decode(lpad(to_hex(i), 64, '0'), 'hex'),
    now() - interval '10 minutes',
    now() - interval '9 minutes'
FROM generate_series(1, 4999) AS i;

INSERT INTO public.task_effects (
    id, task_id, tenant_id, generation, root_operation_id, effect_key, operation, owner_id,
    payload, payload_hash, root_payload_hash, dispatch_sequence, status
) VALUES (
    'eff_m944_pending_cleanup',
    'wi_m944_5000',
    'ten_m944_4',
    1,
    'root_5000',
    'key_5000',
    'cleanup_runtime',
    'owner_5000',
    '{}'::jsonb,
    decode(lpad(to_hex(5000), 64, '0'), 'hex'),
    decode(lpad(to_hex(5000), 64, '0'), 'hex'),
    1,
    'pending'
);

-- 5,000 external_connections: mostly future checks, 25 due now.
INSERT INTO public.external_connections (
    id, account_id, provider, upstream_connection_id, status, next_status_check_at
)
SELECT
    'conn_m944_' || i,
    'acc_m944_' || ((i - 1) % 20 + 1),
    'gmail',
    'up_m944_' || i,
    CASE
        WHEN i <= 500 THEN 'revoked'
        WHEN i <= 4975 THEN 'active'
        ELSE 'pending'
    END,
    CASE
        WHEN i > 4975 THEN now() - ((5001 - i) || ' seconds')::interval
        ELSE now() + ((i + 60) || ' seconds')::interval
    END
FROM generate_series(1, 5000) AS i;

-- 10,000 room_events in room_m944_1: 9,990 message.created and 10 document.comment.changed.
INSERT INTO public.room_events (
    event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload
)
SELECT
    'ev_m944_' || i,
    'ten_m944_1',
    'room_m944_1',
    i,
    CASE WHEN i > 9990 THEN 'document.comment.changed' ELSE 'message.created' END,
    'act_h_m944_1',
    'res_m944_' || i,
    CASE
        WHEN i > 9990 THEN jsonb_build_object('comment_id', 'cmt_' || i, 'attention_actor_ids', jsonb_build_array('act_h_m944_1'))
        ELSE '{}'::jsonb
    END
FROM generate_series(1, 10000) AS i;

-- 10,000 auth_sessions: 9,980 active, 12 expired, 12 revoked (4 both expired & revoked -> 20 distinct doomed).
INSERT INTO public.auth_sessions (id, account_id, token_hash, created_at, expires_at, revoked_at, revoked_reason)
SELECT
    'sess_m944_' || i,
    'acc_m944_' || ((i - 1) % 20 + 1),
    decode(lpad(to_hex(i), 64, '0'), 'hex'),
    now() - interval '2 hours',
    CASE WHEN i <= 12 THEN now() - interval '10 minutes' ELSE now() + interval '24 hours' END,
    CASE WHEN i > 8 AND i <= 20 THEN now() - interval '5 minutes' ELSE NULL END,
    CASE WHEN i > 8 AND i <= 20 THEN 'logout' ELSE NULL END
FROM generate_series(1, 10000) AS i;

-- 5,000 voice_sessions: 4,990 recently closed, 10 closed > 7 days ago.
INSERT INTO public.voice_sessions (
    id, tenant_id, room_id, created_by_actor_id, status, provider_room_name,
    participant_identity, purpose, closed_at
)
SELECT
    'vs_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    'room_m944_' || ((i - 1) % 40 + 1),
    'act_h_m944_' || ((i - 1) % 4 + 1),
    'closed',
    'prov_room_m944_' || i,
    'part_m944_' || i,
    'chat_dictation',
    CASE
        WHEN i <= 10 THEN now() - interval '10 days'
        ELSE now() - interval '1 day'
    END
FROM generate_series(1, 5000) AS i;

INSERT INTO public.voice_transcript_segments (
    id, event_id, voice_session_id, media_epoch, lane, start_offset_ms, end_offset_ms,
    text, normalized_text, kind, seq
)
SELECT
    'vseg_m944_' || i,
    'vev_m944_' || i,
    'vs_m944_' || i,
    0,
    'live',
    0,
    1000,
    'hello ' || i,
    'hello ' || i,
    'speech',
    1
FROM generate_series(1, 5000) AS i;

-- 5,000 room_reminders: 4,990 enabled daily routines + 10 disabled once routines > 7 days old.
INSERT INTO public.room_reminders (
    id, tenant_id, room_id, created_by_actor_id, instruction, cadence_kind, timezone,
    hour, minute, enabled, next_run_at, run_at, name, updated_at
)
SELECT
    'rem_m944_' || i,
    'ten_m944_' || ((i - 1) % 4 + 1),
    'room_m944_' || ((i - 1) % 40 + 1),
    'act_h_m944_' || ((i - 1) % 4 + 1),
    'Check status ' || i,
    CASE WHEN i <= 10 THEN 'once' ELSE 'daily' END,
    'UTC',
    CASE WHEN i <= 10 THEN NULL ELSE 9 END,
    CASE WHEN i <= 10 THEN NULL ELSE 0 END,
    CASE WHEN i <= 10 THEN false ELSE true END,
    CASE WHEN i <= 10 THEN NULL ELSE now() + interval '1 day' END,
    CASE WHEN i <= 10 THEN now() - interval '10 days' ELSE NULL END,
    'Reminder ' || i,
    CASE WHEN i <= 10 THEN now() - interval '10 days' ELSE now() END
FROM generate_series(1, 5000) AS i;
COMMIT;

ANALYZE public.agent_presentation_sequences;
ANALYZE public.message_reactions;
ANALYZE public.work_items;
ANALYZE public.task_effects;
ANALYZE public.external_connections;
ANALYZE public.room_events;
ANALYZE public.auth_sessions;
ANALYZE public.voice_sessions;
ANALYZE public.voice_transcript_segments;
ANALYZE public.room_reminders;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed plan verification data: %v", err)
	}

	planCases := []struct {
		name           string
		wantIndexes    []string
		forbidSeqScans []string
		genericPlan    bool
		prepareSQL     string
		explainQuery   string
	}{
		{
			name:           "agent_presentation_sequences unattributed reply check uses partial index",
			wantIndexes:    []string{"agent_presentation_sequences_unattributed_reply_idx"},
			forbidSeqScans: []string{"Seq Scan on agent_presentation_sequences"},
			genericPlan:    true,
			prepareSQL: `PREPARE p944_seq(text, text, text, timestamptz, timestamptz) AS
				SELECT sequence.room_id
				FROM public.agent_presentation_sequences sequence
				WHERE sequence.tenant_id = $1
				  AND sequence.agent_actor_id = $2
				  AND sequence.local_run_id IS NULL
				  AND sequence.room_id = $3
				  AND sequence.created_at >= $4
				  AND sequence.created_at <= $5`,
			explainQuery: `EXPLAIN EXECUTE p944_seq('ten_m944_1', 'act_a_m944_1', 'room_m944_1', now() - interval '5 minutes', now())`,
		},
		{
			name:           "message_reactions reply check uses composite index",
			wantIndexes:    []string{"message_reactions_tenant_actor_room_created_idx"},
			forbidSeqScans: []string{"Seq Scan on message_reactions"},
			genericPlan:    true,
			prepareSQL: `PREPARE p944_react(text, text, text, timestamptz, timestamptz) AS
				SELECT reaction.room_id
				FROM public.message_reactions reaction
				WHERE reaction.tenant_id = $1
				  AND reaction.actor_id = $2
				  AND reaction.room_id = $3
				  AND reaction.created_at >= $4
				  AND reaction.created_at <= $5`,
			explainQuery: `EXPLAIN EXECUTE p944_react('ten_m944_1', 'act_a_m944_1', 'room_m944_1', now() - interval '5 minutes', now())`,
		},
		{
			name: "NextTaskExecutionClaimDelay uses claim and live cleanup partial indexes without seq scans",
			wantIndexes: []string{
				"work_items_task_execution_claim_idx",
				"task_effects_live_cleanup_idx",
			},
			forbidSeqScans: []string{
				"Seq Scan on work_items",
				"Seq Scan on task_effects",
			},
			explainQuery: `EXPLAIN SELECT ceil(GREATEST(0, EXTRACT(EPOCH FROM (min(ready.ready_at)-clock_timestamp()))*1000))::bigint AS delay_ms
				FROM (
				  SELECT GREATEST(
				           item.task_next_reconcile_at,
				           COALESCE(item.task_lease_expires_at,'-infinity'::timestamptz)
				         ) AS ready_at
				  FROM public.work_items item
				  WHERE item.task_execution_generation IS NOT NULL
				    AND item.task_execution_status='running'
				  UNION ALL
				  SELECT GREATEST(
				           item.task_next_reconcile_at,
				           COALESCE(item.task_lease_expires_at,'-infinity'::timestamptz),
				           CASE WHEN effect.status='pending' THEN '-infinity'::timestamptz ELSE effect.lease_expires_at END
				         ) AS ready_at
				  FROM public.task_effects effect
				  JOIN public.work_items item
				    ON item.id=effect.task_id
				   AND item.task_execution_generation=effect.generation
				  WHERE effect.operation='cleanup_runtime'
				    AND effect.status IN ('pending','dispatching')
				    AND (effect.status='pending' OR effect.lease_expires_at IS NOT NULL)
				    AND item.task_execution_generation IS NOT NULL
				    AND item.task_execution_status<>'running'
				) ready
				HAVING min(ready.ready_at) IS NOT NULL`,
		},
		{
			name:           "EnqueueDueConnectionReconciles uses partial due status check index",
			wantIndexes:    []string{"external_connections_due_status_check_idx"},
			forbidSeqScans: []string{"Seq Scan on external_connections"},
			explainQuery: `EXPLAIN SELECT id, status, upstream_connection_id
				FROM public.external_connections
				WHERE status IN ('pending','active','expired','failed','disconnecting')
				  AND next_status_check_at <= now()
				ORDER BY next_status_check_at, id
				LIMIT 500`,
		},
		{
			name:           "ListRoomsForTenantAccount unread comment count uses partial room_events index",
			wantIndexes:    []string{"room_events_document_comment_room_seq_idx"},
			forbidSeqScans: []string{"Seq Scan on room_events"},
			explainQuery: `EXPLAIN SELECT count(*)
				FROM public.room_events comment_event
				WHERE comment_event.room_id = 'room_m944_1'
				  AND comment_event.event_type = 'document.comment.changed'
				  AND comment_event.room_seq > 500
				  AND comment_event.payload->'attention_actor_ids' @> jsonb_build_array('act_h_m944_1')`,
		},
		{
			name:           "room_events range scan still uses unique room_id/room_seq key after dropping duplicate index",
			wantIndexes:    []string{"room_events_room_id_room_seq_key"},
			forbidSeqScans: []string{"Seq Scan on room_events"},
			explainQuery: `EXPLAIN SELECT event_id, room_seq
				FROM public.room_events
				WHERE room_id = 'room_m944_1' AND room_seq > 9990
				ORDER BY room_seq`,
		},
		{
			name: "DeleteExpiredAuthSessions uses both expires_at and revoked_at indexes",
			wantIndexes: []string{
				"auth_sessions_expires_at_idx",
				"auth_sessions_revoked_at_idx",
			},
			forbidSeqScans: []string{"Seq Scan on auth_sessions"},
			explainQuery: `EXPLAIN DELETE FROM public.auth_sessions WHERE id IN (
				SELECT id FROM (
				  (SELECT id FROM public.auth_sessions WHERE expires_at < now() LIMIT 1000)
				  UNION
				  (SELECT id FROM public.auth_sessions WHERE revoked_at IS NOT NULL LIMIT 1000)
				) doomed
				LIMIT 1000)`,
		},
		{
			name:           "DeleteExpiredVoiceTranscriptSegments uses voice_sessions closed retention index",
			wantIndexes:    []string{"voice_sessions_closed_retention_idx"},
			forbidSeqScans: []string{"Seq Scan on voice_sessions"},
			explainQuery: `EXPLAIN DELETE FROM public.voice_transcript_segments WHERE id IN (
				SELECT segment.id FROM public.voice_sessions voice
				JOIN public.voice_transcript_segments segment ON segment.voice_session_id = voice.id
				WHERE voice.closed_at < now() - interval '7 days' AND segment.capture_session_id IS NULL
				LIMIT 1000)`,
		},
		{
			name:           "DeleteExpiredVoiceSessions uses voice_sessions closed retention index",
			wantIndexes:    []string{"voice_sessions_closed_retention_idx"},
			forbidSeqScans: []string{"Seq Scan on voice_sessions"},
			explainQuery: `EXPLAIN DELETE FROM public.voice_sessions WHERE id IN (
				SELECT voice.id FROM public.voice_sessions voice
				WHERE voice.closed_at < now() - interval '7 days'
				  AND NOT EXISTS (SELECT 1 FROM public.capture_sessions capture WHERE capture.voice_session_id = voice.id)
				LIMIT 1000)`,
		},
		{
			name:           "DeleteFinishedOneShotRoutines uses disabled oneshot partial index",
			wantIndexes:    []string{"room_reminders_disabled_oneshot_updated_idx"},
			forbidSeqScans: []string{"Seq Scan on room_reminders"},
			explainQuery: `EXPLAIN DELETE FROM public.room_reminders WHERE id IN (
				SELECT id FROM public.room_reminders
				WHERE cadence_kind IN ('once', 'once_wait') AND NOT enabled AND updated_at < now() - interval '7 days'
				LIMIT 1000)`,
		},
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire plan verification connection: %v", err)
	}
	defer conn.Release()

	for _, tc := range planCases {
		if tc.genericPlan {
			if _, err := conn.Exec(ctx, `SET plan_cache_mode = force_generic_plan`); err != nil {
				t.Fatalf("%s: force generic plan: %v", tc.name, err)
			}
		} else {
			if _, err := conn.Exec(ctx, `SET plan_cache_mode = auto`); err != nil {
				t.Fatalf("%s: reset plan cache mode: %v", tc.name, err)
			}
		}
		if tc.prepareSQL != "" {
			if _, err := conn.Exec(ctx, tc.prepareSQL); err != nil {
				t.Fatalf("%s: prepare failed: %v", tc.name, err)
			}
		}
		rows, err := conn.Query(ctx, tc.explainQuery)
		if err != nil {
			t.Fatalf("%s: explain failed: %v", tc.name, err)
		}
		var planLines []string
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				rows.Close()
				t.Fatalf("%s: scan explain line: %v", tc.name, err)
			}
			planLines = append(planLines, line)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			t.Fatalf("%s: explain rows err: %v", tc.name, err)
		}
		rows.Close()
		plan := strings.Join(planLines, "\n")
		for _, wantIdx := range tc.wantIndexes {
			if !strings.Contains(plan, wantIdx) {
				t.Fatalf("%s: expected query plan to use %s, got:\n%s", tc.name, wantIdx, plan)
			}
		}
		for _, forbidden := range tc.forbidSeqScans {
			if strings.Contains(plan, forbidden) {
				t.Fatalf("%s: query plan unexpectedly contained %q:\n%s", tc.name, forbidden, plan)
			}
		}
	}
	_, _ = conn.Exec(ctx, `DEALLOCATE ALL`)
	_, _ = conn.Exec(ctx, `SET plan_cache_mode = auto`)

	// Functional regression checks for the rewritten SQL queries.
	queries := store.New(pool)

	// 1. NextTaskExecutionClaimDelay: earliest ready_at is wi_m944_5000 (~30s, pending cleanup)
	// before wi_m944_4998 (~45s, running).
	delayMs, err := queries.NextTaskExecutionClaimDelay(ctx)
	if err != nil {
		t.Fatalf("NextTaskExecutionClaimDelay with cleanup+running: %v", err)
	}
	if delayMs < 15000 || delayMs > 35000 {
		t.Fatalf("NextTaskExecutionClaimDelay = %dms, want ~30000ms (cleanup task)", delayMs)
	}

	// Mark cleanup effect dispatching with lease_expires_at in 60s -> earliest is now wi_m944_4998 (~45s).
	if _, err := pool.Exec(ctx, `
		UPDATE public.task_effects
		SET status = 'dispatching',
		    worker_id = 'worker_m944',
		    lease_token_hash = decode(repeat('ab', 32), 'hex'),
		    lease_expires_at = now() + interval '60 seconds',
		    dispatch_started_at = now()
		WHERE id = 'eff_m944_pending_cleanup'`); err != nil {
		t.Fatalf("update cleanup effect to dispatching: %v", err)
	}
	delayMs, err = queries.NextTaskExecutionClaimDelay(ctx)
	if err != nil {
		t.Fatalf("NextTaskExecutionClaimDelay after dispatching cleanup: %v", err)
	}
	if delayMs < 35000 || delayMs > 50000 {
		t.Fatalf("NextTaskExecutionClaimDelay = %dms, want ~45000ms (running task)", delayMs)
	}

	// Clear both running tasks and finish the cleanup effect -> must return pgx.ErrNoRows.
	if _, err := pool.Exec(ctx, `
		UPDATE public.work_items SET state = 'resolved', resolution = 'completed', task_execution_status = 'idle'
		WHERE id IN ('wi_m944_4998', 'wi_m944_4999');
		UPDATE public.task_effects
		SET status = 'succeeded', observation = '{}'::jsonb, observation_hash = decode(repeat('cd', 32), 'hex'),
		    completed_at = now(), worker_id = NULL, lease_token_hash = NULL, lease_expires_at = NULL
		WHERE id = 'eff_m944_pending_cleanup'`); err != nil {
		t.Fatalf("clear active tasks and cleanup effect: %v", err)
	}
	if _, err := queries.NextTaskExecutionClaimDelay(ctx); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("NextTaskExecutionClaimDelay when idle: err=%v, want pgx.ErrNoRows", err)
	}

	// 2. DeleteExpiredAuthSessions: 20 distinct doomed rows (8 expired-only, 4 both, 8 revoked-only).
	// Delete in batches of 8 -> 8 + 8 + 4 + 0, leaving 9,980 active sessions intact.
	var totalDeleted int64
	for _, wantBatch := range []int64{8, 8, 4, 0} {
		deleted, err := queries.DeleteExpiredAuthSessions(ctx, 8)
		if err != nil {
			t.Fatalf("DeleteExpiredAuthSessions: %v", err)
		}
		if deleted != wantBatch {
			t.Fatalf("DeleteExpiredAuthSessions deleted=%d, want %d", deleted, wantBatch)
		}
		totalDeleted += deleted
	}
	if totalDeleted != 20 {
		t.Fatalf("total deleted auth_sessions = %d, want 20", totalDeleted)
	}
	var remainingSessions int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.auth_sessions`).Scan(&remainingSessions); err != nil {
		t.Fatal(err)
	}
	if remainingSessions != 9980 {
		t.Fatalf("remaining active auth_sessions = %d, want 9980", remainingSessions)
	}

	// Verify Down cleanly reverses all index changes and Up reapplies idempotently.
	if _, err := provider.DownTo(ctx, 943); err != nil {
		t.Fatalf("goose DownTo 943: %v", err)
	}
	assertMigrationState(false, "after DownTo 943")

	if _, err := provider.UpTo(ctx, 944); err != nil {
		t.Fatalf("reapply goose UpTo 944: %v", err)
	}
	assertMigrationState(true, "after reapply UpTo 944")
}
