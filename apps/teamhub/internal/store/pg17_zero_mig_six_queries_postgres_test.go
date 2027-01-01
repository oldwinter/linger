package store_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

// Verbatim pre-rewrite SQL oracles for the six zero-migration PG17 queries.
const (
	zm6BaseListAgentActiveRunBlockersSQL = `
SELECT run.run_id, run.context_key, coalesce(context.room_id, '')::text AS room_id, coalesce(context.task_id, '')::text AS task_id, run.status, run.created_at
FROM agent_local_runs run JOIN agent_execution_contexts context ON context.context_key = run.context_key
WHERE context.tenant_id = $1::text AND context.agent_actor_id = $2::text AND run.status IN ('queued', 'running')
ORDER BY run.created_at DESC, run.run_id DESC`

	zm6BaseGetVoiceLiveHandoverForContextSQL = `
SELECT voice.id,voice.room_id,voice.created_by_actor_id,voice.live_agent_actor_id
FROM agent_execution_contexts context JOIN voice_sessions voice
 ON voice.tenant_id=context.tenant_id AND voice.live_agent_actor_id=context.agent_actor_id
WHERE context.context_key=$1::text AND context.context_kind='meta'
 AND voice.purpose='chat_live' AND (voice.status IN ('closing','closed') OR voice.live_lease_until<=now())
 AND (voice.room_id=context.room_id OR EXISTS(SELECT 1 FROM voice_live_tasks task
  WHERE task.room_id=voice.room_id AND task.owner_actor_id=voice.created_by_actor_id AND task.home_room_id=context.room_id))
 AND EXISTS(SELECT 1 FROM active_room_members member WHERE member.room_id=voice.room_id AND member.actor_id=context.agent_actor_id)
 AND NOT EXISTS(SELECT 1 FROM agent_live_handover_receipts receipt
  JOIN agent_runtime_inputs input ON input.context_key=receipt.context_key AND input.input_id=receipt.input_id
  WHERE receipt.context_key=context.context_key AND receipt.voice_session_id=voice.id
   AND (input.status='steering' OR EXISTS(SELECT 1 FROM agent_local_run_inputs link
    JOIN agent_local_runs run ON run.run_id=link.run_id
    WHERE link.context_key=receipt.context_key AND link.input_id=receipt.input_id AND run.status IN ('queued','running','succeeded'))))
ORDER BY voice.created_at DESC,voice.id DESC LIMIT 1`

	zm6BaseSearchVoiceLiveMessagesForAccountSQL = `
WITH page AS (
  SELECT m.id, m.created_at FROM messages m JOIN rooms r ON r.id=m.room_id
  JOIN actors caller ON caller.tenant_id=r.tenant_id AND caller.account_id=$1::text AND caller.kind='human'
  JOIN rooms access_room ON access_room.id=COALESCE(r.parent_room_id, r.id) AND access_room.parent_room_id IS NULL AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
  JOIN active_room_members membership ON membership.room_id=access_room.id AND membership.actor_id=caller.id
  WHERE r.tenant_id=$2::text AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
    AND ($3::text='' OR m.room_id=$3::text) AND m.message_kind='conversation' AND m.card_context_message_id IS NULL
    AND (r.side_chat_kind<>'btw' OR r.owner_human_actor_id=caller.id)
    AND (access_room.side_chat_kind<>'btw' OR access_room.owner_human_actor_id=caller.id)
    AND NOT EXISTS (SELECT 1 FROM room_member_states departure WHERE departure.room_id=access_room.id AND departure.actor_id=caller.id AND departure.participation_epoch_id=membership.membership_epoch_id AND departure.left_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND em.status IN ('suspended','offboarded') AND (em.actor_id=caller.id OR (caller.account_id IS NOT NULL AND em.account_id=caller.account_id)))
    AND NOT EXISTS (SELECT 1 FROM room_membership_event_floors f WHERE f.membership_epoch_id=membership.membership_epoch_id AND f.room_id IN (access_room.id, r.id) AND f.floor_room_seq>0 AND (EXISTS (SELECT 1 FROM room_member_states pd WHERE pd.room_id=access_room.id AND pd.actor_id=caller.id AND pd.left_at IS NOT NULL AND pd.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id) OR EXISTS (SELECT 1 FROM room_events pr WHERE pr.room_id=access_room.id AND pr.tenant_id=r.tenant_id AND pr.event_type='room.member.removed' AND pr.resource_id=caller.id AND pr.room_seq<=COALESCE((SELECT pf.floor_room_seq FROM room_membership_event_floors pf WHERE pf.membership_epoch_id=membership.membership_epoch_id AND pf.room_id=access_room.id),0)) OR (EXISTS (SELECT 1 FROM room_member_states ps WHERE ps.room_id=access_room.id AND ps.actor_id=caller.id AND ps.participation_epoch_id IS NOT NULL) AND EXISTS (SELECT 1 FROM room_events pl WHERE pl.room_id=access_room.id AND pl.tenant_id=r.tenant_id AND pl.event_type='room.participation.changed' AND pl.resource_id=caller.id AND pl.payload->>'status'='left' AND pl.room_seq<=COALESCE((SELECT pf.floor_room_seq FROM room_membership_event_floors pf WHERE pf.membership_epoch_id=membership.membership_epoch_id AND pf.room_id=access_room.id),0))) OR EXISTS (SELECT 1 FROM room_events pa WHERE pa.room_id=access_room.id AND pa.tenant_id=r.tenant_id AND pa.event_type='room.member.added' AND pa.resource_id=caller.id OFFSET 1 LIMIT 1)) AND CASE WHEN f.room_id=r.id AND m.room_seq IS NOT NULL THEN m.room_seq<=f.floor_room_seq WHEN f.room_id=r.id AND m.room_seq IS NULL THEN NOT COALESCE((SELECT ev.room_seq>f.floor_room_seq FROM room_events ev WHERE ev.tenant_id=r.tenant_id AND ev.room_id=r.id AND ev.event_type='message.created' AND ev.resource_id=m.id ORDER BY ev.room_seq ASC LIMIT 1), m.created_at>=membership.joined_at) ELSE NOT EXISTS (SELECT 1 FROM room_membership_event_floors rf WHERE rf.membership_epoch_id=membership.membership_epoch_id AND rf.room_id=r.id AND rf.floor_room_seq>0) AND m.created_at<membership.joined_at END)
    AND NOT EXISTS (SELECT 1 FROM work_item_room_links work_room WHERE work_room.tenant_id=r.tenant_id AND work_room.room_id=access_room.id AND work_room.link_type='work')
    AND strpos(lower(m.body),lower($4::text))>0
    AND ($5::text='' OR (m.created_at,m.id) < (SELECT created_at,id FROM messages WHERE id=$5::text))
  ORDER BY m.created_at DESC, m.id DESC LIMIT $6::int
)
SELECT m.id, m.tenant_id, m.room_id, m.author_actor_id, m.body, m.segments, m.message_kind,
       m.card_context_message_id, m.card_title, m.card_kind, m.created_at, m.reply_to_message_id,
       author.kind AS author_kind, author.display_name AS author_display_name, author.account_id AS author_account_id,
       author.handle AS author_handle, author.created_at AS author_created_at, r.name AS room_name,
       (r.direct_agent_actor_id IS NOT NULL)::boolean AS is_direct, coalesce(direct_peer.display_name,'')::text AS direct_peer_display_name,
       (r.parent_room_id IS NOT NULL)::boolean AS is_thread, coalesce(r.parent_room_id,'')::text AS parent_room_id,
       coalesce(r.root_message_id,'')::text AS root_message_id,
       ARRAY(SELECT DISTINCT reference->>'document_id' FROM agent_history_messages history
        CROSS JOIN LATERAL jsonb_array_elements(history.resource_references) reference
        WHERE history.message_id=m.id AND history.tenant_id=m.tenant_id ORDER BY reference->>'document_id')::text[] AS document_ids,
       coalesce((SELECT capture.quick_notes FROM jsonb_array_elements(m.segments) segment
        JOIN capture_sessions capture ON capture.id=segment->>'capture_id' AND capture.tenant_id=m.tenant_id AND capture.room_id=m.room_id AND capture.hidden_at IS NULL
        WHERE segment->>'type'='meeting_notes' AND capture.quick_notes_state='ready' LIMIT 1),'null'::jsonb)::jsonb AS meeting_summary
FROM page JOIN messages m ON m.id=page.id JOIN rooms r ON r.id=m.room_id
JOIN actors author ON author.id=m.author_actor_id AND author.tenant_id=m.tenant_id
LEFT JOIN actors direct_peer ON direct_peer.id=r.direct_agent_actor_id AND direct_peer.tenant_id=m.tenant_id
ORDER BY page.created_at DESC, page.id DESC`

	zm6BaseListDueScheduledRestartRecoveriesSQL = `
SELECT rec.source_run_id, rec.root_run_id, rec.context_key, rec.tenant_id, rec.status_room_id, rec.interrupted_cause,
       rec.last_activity_at, rec.attempt_number, rec.recovery_state, rec.next_eligible_at, ctx.context_kind AS exec_context_kind,
       COALESCE(reg.computer_id, '')::text AS computer_id, COALESCE(reg.local_runtime_type, '')::text AS local_runtime_type,
       COALESCE(reg.runtime_model, '')::text AS runtime_model,
       COALESCE(CASE WHEN lc.removed_at IS NULL THEN lc.status ELSE 'removed' END, '')::text AS computer_status,
       agent_local_run_serves_chat(rec.source_run_id)::boolean AS serves_chat,
       COALESCE(agent_local_run_effective_visibility_kind(run.run_id, run.visibility_kind), '')::text AS effective_visibility_kind
FROM agent_run_restart_recoveries rec JOIN agent_local_runs run ON run.run_id = rec.source_run_id
JOIN agent_execution_contexts ctx ON ctx.context_key = rec.context_key
LEFT JOIN agent_registrations reg ON reg.agent_management_id = ctx.agent_management_id AND reg.tenant_id = ctx.tenant_id
LEFT JOIN local_computers lc ON lc.computer_id = reg.computer_id
WHERE rec.recovery_state = 'scheduled' AND (rec.next_eligible_at IS NULL OR rec.next_eligible_at <= $1::timestamptz)
  AND ($2::text = '' OR COALESCE(reg.computer_id, '') = $2::text)
ORDER BY CASE WHEN ctx.context_kind = 'meta' AND (agent_local_run_serves_chat(rec.source_run_id)
      OR COALESCE(agent_local_run_effective_visibility_kind(run.run_id, run.visibility_kind), '') IN ('foreground', 'starting')) THEN 1
    WHEN ctx.context_kind = 'document' THEN 2 WHEN ctx.context_kind = 'meta' THEN 3 ELSE 4 END ASC,
  rec.last_activity_at DESC, rec.source_run_id ASC LIMIT $3::integer`

	zm6BaseListWorkItemsForRoomSQL = `
SELECT wi.id, wi.tenant_id, wi.number, wi.kind, wi.title, wi.description, wi.priority, wi.state, wi.resolution,
       wi.version, wi.created_by_actor_id, wi.updated_by_actor_id, wi.archived_at, wi.created_at, wi.updated_at,
       wi.task_source_key, wi.task_execution_generation, wi.task_execution_status, wi.task_execution_revision,
       wi.task_execution_reason_code, wi.task_desired_control, wi.task_control_revision, wi.task_control_settled_revision,
       wi.task_control_outcome, wi.task_control_source_kind, wi.task_control_source_id, wi.task_control_requested_by_actor_id,
       wi.task_control_requested_at, wi.task_control_payload, wi.task_execution_updated_at, wi.task_next_reconcile_at,
       wi.task_worker_id, wi.task_lease_token_hash, wi.task_lease_generation, wi.task_lease_expires_at, wi.quiet,
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id,
       wi.parent_work_item_id, wi.deliverables_json, wi.waiting_watchdog_notified_at
FROM work_items wi
WHERE wi.tenant_id = $1::text AND ($2::boolean OR wi.archived_at IS NULL)
  AND EXISTS (SELECT 1 FROM actors caller WHERE caller.tenant_id = wi.tenant_id AND caller.account_id = $3::text AND caller.kind = 'human'
        AND (EXISTS (SELECT 1 FROM work_item_room_links link WHERE link.work_item_id = wi.id AND link.tenant_id = wi.tenant_id
              AND link.link_type IN ('origin', 'work') AND link.room_id = $4::text)
          OR ($5::text <> '' AND EXISTS (SELECT 1 FROM work_item_assignments assignment
              JOIN actors peer ON peer.id = assignment.actor_id AND peer.tenant_id = wi.tenant_id AND peer.kind = 'agent'
              JOIN agent_registrations registration ON registration.actor_id = assignment.actor_id AND registration.tenant_id = wi.tenant_id
                AND registration.status = 'active' AND registration.created_by_actor_id = caller.id
              WHERE assignment.work_item_id = wi.id AND assignment.tenant_id = wi.tenant_id AND assignment.actor_id = $5::text))))
  AND (NOT $6::boolean OR (
      CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0 WHEN wi.state IN ('in_progress', 'waiting') THEN 1 WHEN wi.state = 'open' THEN 2 ELSE 3 END > $7::int
      OR (CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0 WHEN wi.state IN ('in_progress', 'waiting') THEN 1 WHEN wi.state = 'open' THEN 2 ELSE 3 END = $7::int
          AND (wi.updated_at, wi.id) < ($8::timestamptz, $9::text))))
ORDER BY CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0 WHEN wi.state IN ('in_progress', 'waiting') THEN 1 WHEN wi.state = 'open' THEN 2 ELSE 3 END ASC,
         wi.updated_at DESC, wi.id DESC LIMIT $10::int`

	zm6BaseListStrandedWaitingWorkItemsForWatchdogSQL = `
SELECT wi.id, wi.tenant_id, wi.number, wi.title, wi.wait_reason, wi.wake_source, wi.created_by_actor_id, wi.updated_at
FROM work_items wi
WHERE wi.archived_at IS NULL AND wi.state = 'waiting' AND wi.waiting_watchdog_notified_at IS NULL
  AND wi.updated_at <= $1::timestamptz AND (wi.snoozed_until IS NULL OR wi.snoozed_until <= $2::timestamptz)
  AND COALESCE(wi.wake_source, '') <> 'quota_reset'
  AND NOT EXISTS (SELECT 1 FROM needs_you_inbox_snoozes s
      WHERE s.tenant_id = wi.tenant_id AND s.item_kind = 'work_item' AND s.item_id = wi.id AND s.snoozed_until > $2::timestamptz)
  AND NOT EXISTS (SELECT 1 FROM room_reminders rr
      WHERE rr.tenant_id = wi.tenant_id AND rr.enabled AND (rr.next_run_at IS NULL OR rr.next_run_at > $2::timestamptz)
        AND (rr.work_item_id = wi.id OR (rr.work_item_id IS NULL AND rr.cadence_kind = 'once_wait'
          AND (rr.wait_event_key = wi.id OR (wi.wake_source IS NOT NULL
            AND EXISTS (SELECT 1 FROM work_item_room_links link WHERE link.work_item_id = wi.id AND link.tenant_id = wi.tenant_id AND link.room_id = rr.room_id)
            AND (rr.wait_event_source = wi.wake_source OR rr.wait_event_key = wi.wake_source
              OR (COALESCE(rr.wait_event_source, '') || ':' || COALESCE(rr.wait_event_key, '')) = wi.wake_source))))))
ORDER BY wi.updated_at ASC, wi.id ASC LIMIT $3::int`
)

type zm6SpyRow struct{}

func (zm6SpyRow) Scan(...any) error { return pgx.ErrNoRows }

type zm6SQLSpy struct {
	sql  string
	args []any
}

func (s *zm6SQLSpy) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	s.sql, s.args = sql, args
	return pgconn.CommandTag{}, errors.New("spy")
}
func (s *zm6SQLSpy) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	s.sql, s.args = sql, args
	return nil, errors.New("spy")
}
func (s *zm6SQLSpy) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	s.sql, s.args = sql, args
	return zm6SpyRow{}
}

type zm6PlanNode struct {
	NodeType        string        `json:"Node Type"`
	RelationName    string        `json:"Relation Name"`
	ActualLoops     float64       `json:"Actual Loops"`
	SharedHitBlocks int64         `json:"Shared Hit Blocks"`
	SharedReadBlks  int64         `json:"Shared Read Blocks"`
	Plans           []zm6PlanNode `json:"Plans"`
}

type zm6PlanEnvelope struct {
	Plan          zm6PlanNode `json:"Plan"`
	ExecutionTime float64     `json:"Execution Time"`
}

type zm6ExplainStats struct {
	Buffers, GenericPlans, CustomPlans int64
	ExecMS                             float64
	Root                               zm6PlanNode
}

func zm6SetupIsolatedPool(t *testing.T, prefix string) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	if strings.TrimSpace(os.Getenv("TEAMHUB_TEST_RUN_TOKEN")) != "" {
		cfg, err := testdb.ControlConfig(ctx)
		if err != nil {
			t.Fatalf("validate managed test control database: %v", err)
		}
		controlURL = cfg.ConnString()
	}
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect test control database: %v", err)
	}
	t.Cleanup(controlPool.Close)
	var rnd [6]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		t.Fatalf("generate db suffix: %v", err)
	}
	dbName := prefix + "_" + hex.EncodeToString(rnd[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})
	testURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("build isolated db URL: %v", err)
	}
	if err := migrations.Up(ctx, testURL); err != nil {
		t.Fatalf("migrate isolated db %s: %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, testURL)
	if err != nil {
		t.Fatalf("connect isolated db %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func zm6QuoteLit(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func zm6FormatArgList(args []any) (string, error) {
	parts := make([]string, len(args))
	for i, a := range args {
		switch x := a.(type) {
		case string:
			parts[i] = zm6QuoteLit(x) + "::text"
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

func zm6NormVal(v any) string {
	if v == nil {
		return "<nil>"
	}
	switch x := v.(type) {
	case time.Time:
		return "T:" + x.UTC().Format(time.RFC3339Nano)
	case []byte:
		return "B:" + string(x)
	default:
		if b, err := json.Marshal(x); err == nil {
			return "J:" + string(b)
		}
		return fmt.Sprintf("%T:%v", x, x)
	}
}

func zm6WithPrepared(
	ctx context.Context, conn *pgxpool.Conn, mode, stmtName string,
	paramTypes []string, querySQL string, args []any, warmup int, measure func(execSQL string) error,
) (int64, int64, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return 0, 0, err
	}
	prepSQL := fmt.Sprintf("PREPARE %s(%s) AS %s", stmtName, strings.Join(paramTypes, ", "), querySQL)
	if _, err := conn.Exec(ctx, prepSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return 0, 0, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() { _, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol) }()
	litList, err := zm6FormatArgList(args)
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
	statSQL := "SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = " + zm6QuoteLit(stmtName)
	if err := conn.QueryRow(ctx, statSQL, pgx.QueryExecModeSimpleProtocol).Scan(&genPlans, &custPlans); err != nil {
		return 0, 0, err
	}
	return genPlans, custPlans, nil
}

func zm6ExecPreparedRows(
	ctx context.Context, conn *pgxpool.Conn, mode, stmtName string,
	paramTypes []string, querySQL string, args []any, warmup int,
) ([]string, [][]string, int64, int64, error) {
	var cols []string
	var out [][]string
	genPlans, custPlans, err := zm6WithPrepared(ctx, conn, mode, stmtName, paramTypes, querySQL, args, warmup, func(execSQL string) error {
		rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
		if err != nil {
			return err
		}
		defer rows.Close()
		fds := rows.FieldDescriptions()
		cols = make([]string, len(fds))
		for i, fd := range fds {
			cols[i] = fd.Name
		}
		for rows.Next() {
			vals, err := rows.Values()
			if err != nil {
				return err
			}
			row := make([]string, len(vals))
			for i, v := range vals {
				row[i] = zm6NormVal(v)
			}
			out = append(out, row)
		}
		return rows.Err()
	})
	return cols, out, genPlans, custPlans, err
}

func zm6ExplainPrepared(
	ctx context.Context, conn *pgxpool.Conn, mode, stmtName string,
	paramTypes []string, querySQL string, args []any, warmup int,
) (zm6ExplainStats, error) {
	var env []zm6PlanEnvelope
	genPlans, custPlans, err := zm6WithPrepared(ctx, conn, mode, stmtName, paramTypes, querySQL, args, warmup, func(execSQL string) error {
		var raw []byte
		if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &env); err != nil || len(env) == 0 {
			return fmt.Errorf("decode explain json: %w", err)
		}
		return nil
	})
	if err != nil {
		return zm6ExplainStats{}, err
	}
	return zm6ExplainStats{
		Buffers: env[0].Plan.SharedHitBlocks + env[0].Plan.SharedReadBlks, ExecMS: env[0].ExecutionTime,
		GenericPlans: genPlans, CustomPlans: custPlans, Root: env[0].Plan,
	}, nil
}

func zm6HasExecutedSeqScan(node zm6PlanNode, rel string) bool {
	if node.NodeType == "Seq Scan" && node.RelationName == rel && node.ActualLoops > 0 {
		return true
	}
	for _, ch := range node.Plans {
		if zm6HasExecutedSeqScan(ch, rel) {
			return true
		}
	}
	return false
}

func zm6AssertParityAllModes(
	t *testing.T, conn *pgxpool.Conn, label string,
	baseTypes []string, baseSQL string, baseArgs []any,
	liveTypes []string, liveSQL string, liveArgs []any, expectNonEmpty bool,
) int {
	t.Helper()
	ctx := t.Context()
	baseCols, baseRows, _, _, err := zm6ExecPreparedRows(ctx, conn, "force_custom_plan", "zm6_b_ref", baseTypes, baseSQL, baseArgs, 0)
	if err != nil {
		t.Fatalf("%s baseline exec failed: %v", label, err)
	}
	if expectNonEmpty && len(baseRows) == 0 {
		t.Fatalf("%s: expected non-empty baseline rows", label)
	}
	checks := 0
	for _, m := range []struct {
		name   string
		warmup int
	}{{"force_custom_plan", 0}, {"force_generic_plan", 0}, {"auto", 6}} {
		gotCols, gotRows, genPlans, custPlans, err := zm6ExecPreparedRows(ctx, conn, m.name, "zm6_c_"+m.name, liveTypes, liveSQL, liveArgs, m.warmup)
		if err != nil {
			t.Fatalf("%s (%s) live exec failed: %v", label, m.name, err)
		}
		if (m.name == "force_custom_plan" && (custPlans < 1 || genPlans != 0)) ||
			(m.name == "force_generic_plan" && (genPlans < 1 || custPlans != 0)) ||
			(m.name == "auto" && custPlans+genPlans < 7) {
			t.Fatalf("%s (%s): unexpected plan counts gen=%d cust=%d", label, m.name, genPlans, custPlans)
		}
		if !reflect.DeepEqual(gotCols, baseCols) {
			t.Fatalf("%s (%s): cols got=%v want=%v", label, m.name, gotCols, baseCols)
		}
		if !reflect.DeepEqual(gotRows, baseRows) {
			t.Fatalf("%s (%s): row mismatch\n  got(%d):  %v\n  want(%d): %v", label, m.name, len(gotRows), gotRows, len(baseRows), baseRows)
		}
		checks++
	}
	return checks
}

func zm6TS(iso string) pgtype.Timestamptz {
	ts, err := time.Parse(time.RFC3339Nano, iso)
	if err != nil {
		panic(err)
	}
	return pgtype.Timestamptz{Time: ts.UTC(), Valid: true}
}

func zm6SpySQL(fn func(*store.Queries)) (string, []any) {
	spy := &zm6SQLSpy{}
	fn(store.New(spy))
	return spy.sql, spy.args
}

func TestPG17ZeroMigSixQueriesDifferentialParity(t *testing.T) {
	pool := zm6SetupIsolatedPool(t, "zm6_parity")
	ctx := t.Context()

	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash) VALUES ('acct_a1','a1@zm6.invalid','h'),('acct_a2','a2@zm6.invalid','h'),('acct_b1','b1@zm6.invalid','h');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('h_a1','t_a','human','Human A1','acct_a1',NULL),('h_a2','t_a','human','Human A2','acct_a2',NULL),('h_b1','t_b','human','Human B1','acct_b1',NULL),
  ('ag_a1','t_a','agent','Agent A1',NULL,'ag_a1'),('ag_a2','t_a','agent','Agent A2',NULL,'ag_a2'),('ag_a_arch','t_a','agent','Agent Arch',NULL,'ag_a_arch'),
  ('ag_a_other','t_a','agent','Agent Other',NULL,'ag_a_other'),('ag_b1','t_b','agent','Agent B1',NULL,'ag_b1');
INSERT INTO local_computers(computer_id, owner_tenant_id, owner_actor_id, display_name, status, removed_at) VALUES
  ('comp_a1','t_a','h_a1','Comp A1','online',NULL),('comp_a2','t_a','h_a1','Comp A2','offline',NULL),
  ('comp_a_rem','t_a','h_a1','Comp Rem','removed',timestamptz '2026-12-20T00:00:00Z'),('comp_b1','t_b','h_b1','Comp B1','online',NULL);
INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, agent_type, created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id, computer_id, local_runtime_type, workspace_grant_id, archived_at, archived_by_actor_id) VALUES
  ('ag_a1','t_a','mgmt_a1','active','inst','m1','anotherme','h_a1','h_a1','h_a1','comp_a1','pi','wg_1',NULL,NULL),
  ('ag_a2','t_a','mgmt_a2','active','inst','m2','general','h_a1',NULL,NULL,'comp_a2','codex','wg_1',NULL,NULL),
  ('ag_a_arch','t_a','mgmt_a_arch','archived','inst','m3','general','h_a1',NULL,NULL,'comp_a_rem','pi','wg_1',timestamptz '2026-12-20T00:00:00Z','h_a1'),
  ('ag_a_other','t_a','mgmt_a_other','active','inst','m4','general','h_a2',NULL,NULL,'comp_a1','pi','wg_1',NULL,NULL),
  ('ag_b1','t_b','mgmt_b1','active','inst','m5','anotherme','h_b1','h_b1','h_b1','comp_b1','pi','wg_1',NULL,NULL);
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id, parent_room_id, root_message_id, deleted_at, deletion_started_at, deleted_by_actor_id, deletion_started_by_actor_id) VALUES
  ('r_a1','t_a','Room A1','h_a1','h_a1','ag_a1',NULL,NULL,NULL,NULL,NULL,NULL),('r_a1_th','t_a','Thread A1','h_a1',NULL,NULL,'r_a1','m_root_a1',NULL,NULL,NULL,NULL),
  ('r_qp','t_a','Quiet Parent','h_a1',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),('r_qp_th','t_a','Quiet Parent Thread','h_a1',NULL,NULL,'r_qp','m_root_qp',NULL,NULL,NULL,NULL),
  ('r_a2','t_a','Room A2','h_a1',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),('r_a3','t_a','Room A3 NoAgent','h_a1',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('r_a4','t_a','Room A4 Receipts','h_a1',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),('r_dep','t_a','Room Departed','h_a1',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('r_dep_th_f','t_a','Thread Dep Frozen','h_a1',NULL,NULL,'r_dep','m_root_dep1',NULL,NULL,NULL,NULL),('r_dep_th_u','t_a','Thread Dep Unfrozen','h_a1',NULL,NULL,'r_dep','m_root_dep2',NULL,NULL,NULL,NULL),
  ('r_work','t_a','Work Room','h_a1',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),('r_del','t_a','Deleted Room','h_a1',NULL,NULL,NULL,NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-20T00:00:00Z','h_a1','h_a1'),
  ('r_del_start','t_a','Deleting Room','h_a1',NULL,NULL,NULL,NULL,NULL,timestamptz '2026-12-20T00:00:00Z',NULL,'h_a1'),('r_del_parent_th','t_a','Thread Of Deleting','h_a1',NULL,NULL,'r_del_start','m_root_del',NULL,NULL,NULL,NULL),
  ('r_b1','t_b','Room B1','h_b1','h_b1','ag_b1',NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('r_a1','t_a','h_a1','owner','h_a1','ep_h_a1_r1'),('r_a1','t_a','ag_a1','member','h_a1','ep_ag_a1_r1'),('r_qp','t_a','h_a1','owner','h_a1','ep_h_a1_qp'),
  ('r_a2','t_a','h_a1','owner','h_a1','ep_h_a1_r2'),('r_a2','t_a','ag_a1','member','h_a1','ep_ag_a1_r2'),('r_a4','t_a','ag_a1','member','h_a1','ep_ag_a1_r4'),
  ('r_dep','t_a','h_a1','owner','h_a1','ep_h_a1_dep'),('r_work','t_a','h_a1','owner','h_a1','ep_h_a1_work'),('r_del','t_a','h_a1','owner','h_a1','ep_h_a1_del'),
  ('r_del_start','t_a','h_a1','owner','h_a1','ep_h_a1_dels'),('r_b1','t_b','h_b1','owner','h_b1','ep_h_b1_r1'),('r_b1','t_b','ag_b1','member','h_b1','ep_ag_b1_r1');
INSERT INTO room_member_states(room_id, actor_id, read_through_room_seq, left_at, participation_epoch_id, left_room_seq) VALUES
  ('r_dep','h_a1',2,timestamptz '2026-12-22T00:00:00Z','ep_h_a1_dep',2),('r_dep_th_f','h_a1',1,timestamptz '2026-12-22T00:00:00Z','ep_h_a1_dep',1);
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind, task_id, document_id) VALUES
  ('ctx_meta_a1','t_a','ag_a1','mgmt_a1','meta','active','r_a1','ep_ag_a1_r1','direct',NULL,NULL),('ctx_meta_a4','t_a','ag_a1','mgmt_a1','meta','active','r_a4','ep_ag_a1_r4','collaboration',NULL,NULL),
  ('ctx_task_a1','t_a','ag_a1','mgmt_a1','alter_ego','active',NULL,NULL,NULL,'wi_a1',NULL),('ctx_doc_a1','t_a','ag_a1','mgmt_a1','document','active',NULL,NULL,NULL,NULL,'doc_a1'),
  ('ctx_meta_a2','t_a','ag_a2','mgmt_a2','meta','active','r_a2','ep_ag_a1_r2','collaboration',NULL,NULL),('ctx_meta_arch','t_a','ag_a_arch','mgmt_a_arch','meta','active','r_a2','ep_ag_a1_r2','collaboration',NULL,NULL),
  ('ctx_meta_b1','t_b','ag_b1','mgmt_b1','meta','active','r_b1','ep_ag_b1_r1','direct',NULL,NULL);
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, visibility_kind) VALUES
  ('run_a_run','ctx_meta_a1','running',NULL,timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:00:00Z',NULL,'foreground'),
  ('run_a_q1','ctx_task_a1','queued',NULL,timestamptz '2026-12-25T10:05:00Z',timestamptz '2026-12-25T10:05:00Z',NULL,NULL,'starting'),
  ('run_a_q2','ctx_doc_a1','queued',NULL,timestamptz '2026-12-25T10:05:00Z',timestamptz '2026-12-25T10:05:00Z',NULL,NULL,'starting'),
  ('run_a_dead1','ctx_meta_a1','succeeded','{"ok":true}',timestamptz '2026-12-25T09:00:00Z',timestamptz '2026-12-25T09:00:00Z',timestamptz '2026-12-25T09:00:00Z',timestamptz '2026-12-25T09:01:00Z','foreground'),
  ('run_a_dead2','ctx_meta_a2','failed','{"err":"x"}',timestamptz '2026-12-25T09:00:00Z',timestamptz '2026-12-25T09:00:00Z',timestamptz '2026-12-25T09:00:00Z',timestamptz '2026-12-25T09:01:00Z','background_routine'),
  ('run_b_run','ctx_meta_b1','running',NULL,timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:00:00Z',NULL,'foreground'),
  ('rrun_p1_fg','ctx_meta_a1','failed','{"err":"int"}',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:01:00Z','foreground'),
  ('rrun_p1_st_promo','ctx_meta_a1','failed','{"err":"int"}',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:01:00Z','starting'),
  ('rrun_p1_st_plain','ctx_meta_a1','failed','{"err":"int"}',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:00:00Z',timestamptz '2026-12-26T01:01:00Z','starting'),
  ('rrun_p1_bg_hw','ctx_meta_a2','failed','{"err":"int"}',timestamptz '2026-12-26T02:00:00Z',timestamptz '2026-12-26T02:00:00Z',timestamptz '2026-12-26T02:00:00Z',timestamptz '2026-12-26T02:01:00Z','background_routine'),
  ('rrun_p1_bg_ment','ctx_meta_arch','failed','{"err":"int"}',timestamptz '2026-12-26T02:00:00Z',timestamptz '2026-12-26T02:00:00Z',timestamptz '2026-12-26T02:00:00Z',timestamptz '2026-12-26T02:01:00Z','background_proactive'),
  ('rrun_p2_doc','ctx_doc_a1','failed','{"err":"int"}',timestamptz '2026-12-26T03:00:00Z',timestamptz '2026-12-26T03:00:00Z',timestamptz '2026-12-26T03:00:00Z',timestamptz '2026-12-26T03:01:00Z','starting'),
  ('rrun_p3_bg_nochat','ctx_meta_a1','failed','{"err":"int"}',timestamptz '2026-12-26T04:00:00Z',timestamptz '2026-12-26T04:00:00Z',timestamptz '2026-12-26T04:00:00Z',timestamptz '2026-12-26T04:01:00Z','background_routine'),
  ('rrun_p3_null_vis','ctx_meta_a1','failed','{"err":"int"}',timestamptz '2026-12-26T04:00:00Z',timestamptz '2026-12-26T04:00:00Z',timestamptz '2026-12-26T04:00:00Z',timestamptz '2026-12-26T04:01:00Z',NULL),
  ('rrun_p4_task','ctx_task_a1','failed','{"err":"int"}',timestamptz '2026-12-26T05:00:00Z',timestamptz '2026-12-26T05:00:00Z',timestamptz '2026-12-26T05:00:00Z',timestamptz '2026-12-26T05:01:00Z','foreground'),
  ('rrun_future','ctx_meta_a1','failed','{"err":"int"}',timestamptz '2026-12-26T06:00:00Z',timestamptz '2026-12-26T06:00:00Z',timestamptz '2026-12-26T06:00:00Z',timestamptz '2026-12-26T06:01:00Z','foreground'),
  ('rrun_resumed','ctx_meta_a1','failed','{"err":"int"}',timestamptz '2026-12-26T06:00:00Z',timestamptz '2026-12-26T06:00:00Z',timestamptz '2026-12-26T06:00:00Z',timestamptz '2026-12-26T06:01:00Z','foreground'),
  ('rcpt_run_succ','ctx_meta_a4','succeeded','{"ok":true}',timestamptz '2026-12-25T08:00:00Z',timestamptz '2026-12-25T08:00:00Z',timestamptz '2026-12-25T08:00:00Z',timestamptz '2026-12-25T08:01:00Z','foreground'),
  ('rcpt_run_fail','ctx_meta_a4','failed','{"err":"x"}',timestamptz '2026-12-25T08:00:00Z',timestamptz '2026-12-25T08:00:00Z',timestamptz '2026-12-25T08:00:00Z',timestamptz '2026-12-25T08:01:00Z','foreground');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, source_kind, status, payload, payload_hash) VALUES
  ('ctx_meta_a2','inp_hw',1,'inbox','handled','{"acceptedNotification":{"messages":[{"messageKind":"agent_runtime","humanWaiting":"true"}]}}'::jsonb,sha256('a'::bytea)),
  ('ctx_meta_arch','inp_ment',1,'inbox','handled','{"acceptedNotification":{"messages":[{"messageKind":"conversation","authorType":"user","mentioned":"true"}]}}'::jsonb,sha256('b'::bytea)),
  ('ctx_meta_a1','inp_nochat',1,'inbox','handled','{"acceptedNotification":{"messages":[{"messageKind":"agent_runtime","firedRoutine":"true"}]}}'::jsonb,sha256('c'::bytea)),
  ('ctx_meta_a4','inp_rcpt_steer',1,'inbox','steering','{}'::jsonb,sha256('d'::bytea)),
  ('ctx_meta_a4','inp_rcpt_succ',2,'inbox','handled','{}'::jsonb,sha256('e'::bytea)),('ctx_meta_a4','inp_rcpt_fail',3,'inbox','handled','{}'::jsonb,sha256('f'::bytea));
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal) VALUES
  ('rrun_p1_bg_hw','ctx_meta_a2','inp_hw','initial',1),('rrun_p1_bg_ment','ctx_meta_arch','inp_ment','initial',1),
  ('rrun_p3_bg_nochat','ctx_meta_a1','inp_nochat','initial',1),('rcpt_run_succ','ctx_meta_a4','inp_rcpt_succ','initial',1),('rcpt_run_fail','ctx_meta_a4','inp_rcpt_fail','initial',1);
INSERT INTO agent_runtime_status_events(local_run_id, event_ordinal, command_id, event_type, payload, segment_id) VALUES
  ('rrun_p1_st_promo',1,'cmd_promo','presentation.output_created','{"output_id":"o1"}'::jsonb,'seg_1');
INSERT INTO agent_run_restart_recoveries(source_run_id, root_run_id, context_key, tenant_id, status_room_id, interrupted_cause, last_activity_at, attempt_number, recovery_state, next_eligible_at) VALUES
  ('rrun_p1_fg','rrun_p1_fg','ctx_meta_a1','t_a','r_a1','process_interrupted',timestamptz '2026-12-27T10:00:00Z',1,'scheduled',NULL),
  ('rrun_p1_st_promo','rrun_p1_st_promo','ctx_meta_a1','t_a','r_a1','process_interrupted',timestamptz '2026-12-27T10:00:00Z',1,'scheduled',timestamptz '2026-12-28T00:00:00Z'),
  ('rrun_p1_st_plain','rrun_p1_st_plain','ctx_meta_a1','t_a','r_a1','process_interrupted',timestamptz '2026-12-27T09:00:00Z',1,'scheduled',timestamptz '2026-12-28T00:00:00Z'),
  ('rrun_p1_bg_hw','rrun_p1_bg_hw','ctx_meta_a2','t_a','r_a2','host_restart',timestamptz '2026-12-27T11:00:00Z',1,'scheduled',NULL),
  ('rrun_p1_bg_ment','rrun_p1_bg_ment','ctx_meta_arch','t_a','r_a2','host_restart',timestamptz '2026-12-27T11:00:00Z',1,'scheduled',timestamptz '2026-12-27T12:00:00Z'),
  ('rrun_p2_doc','rrun_p2_doc','ctx_doc_a1','t_a',NULL,'process_interrupted',timestamptz '2026-12-27T12:00:00Z',1,'scheduled',NULL),
  ('rrun_p3_bg_nochat','rrun_p3_bg_nochat','ctx_meta_a1','t_a','r_a1','process_interrupted',timestamptz '2026-12-27T13:00:00Z',1,'scheduled',NULL),
  ('rrun_p3_null_vis','rrun_p3_null_vis','ctx_meta_a1','t_a','r_a1','process_interrupted',timestamptz '2026-12-27T13:00:00Z',1,'scheduled',NULL),
  ('rrun_p4_task','rrun_p4_task','ctx_task_a1','t_a',NULL,'process_interrupted',timestamptz '2026-12-27T14:00:00Z',1,'scheduled',NULL),
  ('rrun_future','rrun_future','ctx_meta_a1','t_a','r_a1','process_interrupted',timestamptz '2026-12-27T15:00:00Z',1,'scheduled',timestamptz '2027-02-01T00:00:00Z'),
  ('rrun_resumed','rrun_resumed','ctx_meta_a1','t_a','r_a1','process_interrupted',timestamptz '2026-12-27T15:00:00Z',1,'resumed',NULL);
INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, provider_room_name, participant_identity, created_at, updated_at, closed_at, purpose, live_agent_actor_id, live_lease_until) VALUES
  ('vs_a1_direct','t_a','r_a1','h_a1','closed','pr_1','pi_1',timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:05:00Z','chat_live','ag_a1',timestamptz '2026-12-25T10:04:00Z'),
  ('vs_a1_active_future','t_a','r_a1','h_a1','connected','pr_2','pi_2',timestamptz '2026-12-28T10:00:00Z',timestamptz '2026-12-28T10:00:00Z',NULL,'chat_live','ag_a1',now()+interval '1 hour'),
  ('vs_a1_dictation','t_a','r_a1','h_a1','closed','pr_3','pi_3',timestamptz '2026-12-28T11:00:00Z',timestamptz '2026-12-28T11:00:00Z',timestamptz '2026-12-28T11:01:00Z','chat_dictation','ag_a1',timestamptz '2026-12-28T11:00:00Z'),
  ('vs_a2_wrong_owner','t_a','r_a2','h_a2','closed','pr_4','pi_4',timestamptz '2026-12-27T12:00:00Z',timestamptz '2026-12-27T12:00:00Z',timestamptz '2026-12-27T12:05:00Z','chat_live','ag_a1',timestamptz '2026-12-27T12:04:00Z'),
  ('vs_a2_task_win','t_a','r_a2','h_a1','connected','pr_5','pi_5',timestamptz '2026-12-26T12:00:00Z',timestamptz '2026-12-26T12:00:00Z',NULL,'chat_live','ag_a1',now()-interval '10 minutes'),
  ('vs_a3_no_member','t_a','r_a3','h_a1','closed','pr_6','pi_6',timestamptz '2026-12-28T12:00:00Z',timestamptz '2026-12-28T12:00:00Z',timestamptz '2026-12-28T12:05:00Z','chat_live','ag_a1',timestamptz '2026-12-28T12:04:00Z'),
  ('vs_a4_rcpt_steer','t_a','r_a4','h_a1','closed','pr_7','pi_7',timestamptz '2026-12-27T15:00:00Z',timestamptz '2026-12-27T15:00:00Z',timestamptz '2026-12-27T15:05:00Z','chat_live','ag_a1',timestamptz '2026-12-27T15:04:00Z'),
  ('vs_a4_rcpt_succ','t_a','r_a4','h_a1','closed','pr_8','pi_8',timestamptz '2026-12-27T14:00:00Z',timestamptz '2026-12-27T14:00:00Z',timestamptz '2026-12-27T14:05:00Z','chat_live','ag_a1',timestamptz '2026-12-27T14:04:00Z'),
  ('vs_a4_tie_a','t_a','r_a4','h_a1','closing','pr_9','pi_9',timestamptz '2026-12-27T13:00:00Z',timestamptz '2026-12-27T13:00:00Z',NULL,'chat_live','ag_a1',now()+interval '1 hour'),
  ('vs_a4_tie_b','t_a','r_a4','h_a1','closed','pr_10','pi_10',timestamptz '2026-12-27T13:00:00Z',timestamptz '2026-12-27T13:00:00Z',timestamptz '2026-12-27T13:05:00Z','chat_live','ag_a1',timestamptz '2026-12-27T13:04:00Z'),
  ('vs_b1_only','t_b','r_b1','h_b1','closed','pr_11','pi_11',timestamptz '2026-12-27T10:00:00Z',timestamptz '2026-12-27T10:00:00Z',timestamptz '2026-12-27T10:05:00Z','chat_live','ag_b1',timestamptz '2026-12-27T10:04:00Z');
INSERT INTO voice_live_tasks(work_item_id, room_id, owner_actor_id, home_room_id, ordinal, voice_session_id, goal, surface) VALUES
  ('wi_vlt_1','r_a2','h_a1','r_a1',1,'vs_a2_task_win','task in r_a2','workspace'),('wi_vlt_2','r_a3','h_a1','r_a1',2,'vs_a3_no_member','task in r_a3','workspace');
INSERT INTO agent_live_handover_receipts(context_key, voice_session_id, input_id) VALUES
  ('ctx_meta_a4','vs_a4_rcpt_steer','inp_rcpt_steer'),('ctx_meta_a4','vs_a4_rcpt_succ','inp_rcpt_succ'),('ctx_meta_a4','vs_a4_tie_b','inp_rcpt_fail');
INSERT INTO capture_sessions(id, tenant_id, room_id, voice_session_id, created_by_actor_id, status, requested_transcript_start_offset_ms, quick_notes_state, quick_notes) VALUES
  ('cap_a1','t_a','r_a1','vs_a1_direct','h_a1','finalized',0,'ready','{"summary":"Alpha recap"}'::jsonb);
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, card_context_message_id, room_seq) VALUES
  ('m_a1_1','t_a','r_a1','h_a1','Alpha project note',timestamptz '2026-12-25T10:00:00Z','[{"type":"meeting_notes","capture_id":"cap_a1"}]'::jsonb,'conversation',NULL,1),
  ('m_a1_2','t_a','r_a1','ag_a1','alpha tie A',timestamptz '2026-12-25T10:01:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,2),
  ('m_a1_3','t_a','r_a1','h_a1','ALPHA tie B',timestamptz '2026-12-25T10:01:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,3),
  ('m_a1_rt','t_a','r_a1','ag_a1','alpha runtime hidden',timestamptz '2026-12-25T10:02:00Z','[{"type":"text","text":"x"}]'::jsonb,'agent_runtime',NULL,4),
  ('m_a1_card','t_a','r_a1','ag_a1','alpha card context',timestamptz '2026-12-25T10:03:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation','m_a1_1',5),
  ('m_a1_th_1','t_a','r_a1_th','h_a1','alpha inside thread',timestamptz '2026-12-25T10:04:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1),
  ('m_qp_th_1','t_a','r_qp_th','h_a1','alpha quiet parent thread',timestamptz '2026-12-25T10:04:30Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1),
  ('m_dep_1','t_a','r_dep','h_a1','alpha dep visible seq 2',timestamptz '2026-12-25T10:05:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,2),
  ('m_dep_2','t_a','r_dep','h_a1','alpha dep hidden seq 3',timestamptz '2026-12-25T10:06:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,3),
  ('m_dep_tf_1','t_a','r_dep_th_f','h_a1','alpha dep thread visible seq 1',timestamptz '2026-12-25T10:07:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1),
  ('m_dep_tf_2','t_a','r_dep_th_f','h_a1','alpha dep thread hidden seq 2',timestamptz '2026-12-25T10:08:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,2),
  ('m_dep_tu_1','t_a','r_dep_th_u','h_a1','alpha dep unfrozen hidden',timestamptz '2026-12-25T10:09:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1),
  ('m_work_1','t_a','r_work','h_a1','alpha work room excluded',timestamptz '2026-12-25T10:10:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1),
  ('m_del_1','t_a','r_del','h_a1','alpha deleted excluded',timestamptz '2026-12-25T10:11:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1),
  ('m_delp_th','t_a','r_del_parent_th','h_a1','alpha deleting parent excluded',timestamptz '2026-12-25T10:12:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1),
  ('m_b1_1','t_b','r_b1','h_b1','alpha tenant b isolated',timestamptz '2026-12-25T10:13:00Z','[{"type":"text","text":"x"}]'::jsonb,'conversation',NULL,1);
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_dep_1','t_a','r_dep',2,'message.created','h_a1','m_dep_1','{}'::jsonb),('ev_dep_2','t_a','r_dep',3,'message.created','h_a1','m_dep_2','{}'::jsonb),
  ('ev_deptf_1','t_a','r_dep_th_f',1,'message.created','h_a1','m_dep_tf_1','{}'::jsonb),('ev_deptf_2','t_a','r_dep_th_f',2,'message.created','h_a1','m_dep_tf_2','{}'::jsonb),
  ('ev_deptu_1','t_a','r_dep_th_u',1,'message.created','h_a1','m_dep_tu_1','{}'::jsonb);
INSERT INTO work_items(id, tenant_id, number, kind, title, description, priority, state, resolution, created_by_actor_id, updated_by_actor_id, archived_at, created_at, updated_at, task_execution_generation, task_execution_status, task_execution_revision, task_desired_control, task_control_revision, task_control_settled_revision, task_execution_updated_at, task_next_reconcile_at, task_lease_generation, wait_reason, wake_source, snoozed_until, waiting_watchdog_notified_at) VALUES
  ('wi_r0_run','t_a',1,'task','R0 Run','','high','in_progress',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T10:00:00Z',1,'running',1,'run',0,0,timestamptz '2026-12-25T10:00:00Z',timestamptz '2026-12-25T10:00:00Z',0,NULL,NULL,NULL,NULL),
  ('wi_r1_tie_a','t_a',2,'issue','R1 Tie A','','medium','in_progress',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T10:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('wi_r1_tie_b','t_a',3,'issue','R1 Tie B','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T10:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'Wait B',NULL,NULL,NULL),
  ('wi_r2_peer','t_a',4,'issue','R2 Peer Only','','medium','open',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T09:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('wi_r3_arch','t_a',5,'issue','R3 Archived','','low','resolved','completed','h_a1','h_a1',timestamptz '2026-12-24T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T08:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('wi_other_owner','t_a',6,'issue','Other Owner','','medium','open',NULL,'h_a2','h_a2',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T11:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('wi_arch_agent','t_a',7,'issue','Archived Agent','','medium','open',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T11:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('wi_work_both','t_a',8,'issue','Work Both','','medium','open',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T11:30:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('wi_b1','t_b',1,'issue','Tenant B','','medium','open',NULL,'h_b1','h_b1',NULL,timestamptz '2026-12-20T00:00:00Z',timestamptz '2026-12-25T12:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
  ('wi_wd_ok1','t_a',20,'issue','WD OK 1','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'w1',NULL,timestamptz '2026-12-27T00:00:00Z',NULL),
  ('wi_wd_ok2','t_a',21,'issue','WD OK 2 Tie','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'w2','github:unlinked',NULL,NULL),
  ('wi_wd_ok_b','t_b',22,'issue','WD OK B','','medium','waiting',NULL,'h_b1','h_b1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-21T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'wb',NULL,NULL,NULL),
  ('wi_wd_quota','t_a',23,'issue','WD Quota','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'q','quota_reset',NULL,NULL),
  ('wi_wd_snoozed','t_a',24,'issue','WD Snoozed','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'s',NULL,timestamptz '2026-12-29T00:00:00Z',NULL),
  ('wi_wd_notified','t_a',25,'issue','WD Notified','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'n',NULL,NULL,timestamptz '2026-12-22T00:00:00Z'),
  ('wi_wd_inbox_snz','t_a',26,'issue','WD Inbox Snz','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'is',NULL,NULL,NULL),
  ('wi_wd_rr_direct','t_a',27,'issue','WD RR Direct','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'rd',NULL,NULL,NULL),
  ('wi_wd_rr_keyid','t_a',28,'issue','WD RR KeyID','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'rk',NULL,NULL,NULL),
  ('wi_wd_rr_src','t_a',29,'issue','WD RR Src','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'rs','github',NULL,NULL),
  ('wi_wd_rr_key','t_a',30,'issue','WD RR Key','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'rk2','pr-99',NULL,NULL),
  ('wi_wd_rr_pair','t_a',31,'issue','WD RR Pair','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-20T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'rp','linear:LIN-7',NULL,NULL),
  ('wi_wd_rr_past','t_a',32,'issue','WD RR Past','','medium','waiting',NULL,'h_a1','h_a1',NULL,timestamptz '2026-12-10T00:00:00Z',timestamptz '2026-12-22T00:00:00Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'rp2','linear:LIN-7',NULL,NULL);
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id) VALUES
  ('wi_work_both','t_a','origin','r_work','h_a1'),('wi_work_both','t_a','work','r_work','h_a1'),
  ('wi_r0_run','t_a','origin','r_a1','h_a1'),('wi_r1_tie_a','t_a','origin','r_a1','h_a1'),('wi_r1_tie_b','t_a','origin','r_a1','h_a1'),
  ('wi_r3_arch','t_a','origin','r_a1','h_a1'),('wi_b1','t_b','origin','r_b1','h_b1'),
  ('wi_wd_rr_src','t_a','origin','r_a2','h_a1'),('wi_wd_rr_key','t_a','origin','r_a2','h_a1'),
  ('wi_wd_rr_pair','t_a','origin','r_a2','h_a1'),('wi_wd_rr_past','t_a','origin','r_a4','h_a1');
INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id) VALUES
  ('wi_r0_run','t_a','ag_a1','h_a1'),('wi_work_both','t_a','ag_a1','h_a1'),('wi_r2_peer','t_a','ag_a1','h_a1'),
  ('wi_other_owner','t_a','ag_a_other','h_a2'),('wi_arch_agent','t_a','ag_a_arch','h_a1'),('wi_r1_tie_a','t_a','h_a1','h_a1');
INSERT INTO needs_you_inbox_snoozes(tenant_id, actor_id, item_kind, item_id, snoozed_until) VALUES
  ('t_a','h_a1','work_item','wi_wd_inbox_snz',timestamptz '2026-12-30T00:00:00Z'),
  ('t_a','h_a1','work_item','wi_wd_ok1',timestamptz '2026-12-27T00:00:00Z'),('t_a','h_a1','decision','wi_wd_ok2',timestamptz '2026-12-30T00:00:00Z');
INSERT INTO room_reminders(id, tenant_id, room_id, created_by_actor_id, instruction, cadence_kind, timezone, hour, minute, enabled, next_run_at, name, run_at, wait_event_source, wait_event_key, work_item_id) VALUES
  ('rr_direct','t_a','r_a1','h_a1','c','daily','UTC',9,0,true,timestamptz '2026-12-30T00:00:00Z','dir',NULL,NULL,NULL,'wi_wd_rr_direct'),
  ('rr_keyid','t_a','r_a1','h_a1','c','once_wait','UTC',NULL,NULL,true,timestamptz '2026-12-30T00:00:00Z','kid',timestamptz '2026-12-30T00:00:00Z','webhook','wi_wd_rr_keyid',NULL),
  ('rr_src','t_a','r_a2','h_a1','c','once_wait','UTC',NULL,NULL,true,timestamptz '2026-12-30T00:00:00Z','src',timestamptz '2026-12-30T00:00:00Z','github','pr-99',NULL),
  ('rr_pair','t_a','r_a2','h_a1','c','once_wait','UTC',NULL,NULL,true,timestamptz '2026-12-30T00:00:00Z','pair',timestamptz '2026-12-30T00:00:00Z','linear','LIN-7',NULL),
  ('rr_past','t_a','r_a4','h_a1','c','once_wait','UTC',NULL,NULL,true,timestamptz '2026-12-27T00:00:00Z','past',timestamptz '2026-12-27T00:00:00Z','linear','LIN-7',NULL),
  ('rr_unlinked','t_a','r_a4','h_a1','c','once_wait','UTC',NULL,NULL,true,timestamptz '2026-12-30T00:00:00Z','unlk',timestamptz '2026-12-30T00:00:00Z','github','unlinked',NULL);
COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed parity db: %v", err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	totalChecks := 0
	q := store.New(pool)

	for _, tc := range []struct {
		name     string
		p        store.ListAgentActiveRunBlockersParams
		nonEmpty bool
	}{
		{"active_multi_ctx_ties", store.ListAgentActiveRunBlockersParams{TenantID: "t_a", AgentActorID: "ag_a1"}, true},
		{"idle_agent", store.ListAgentActiveRunBlockersParams{TenantID: "t_a", AgentActorID: "ag_a2"}, false},
		{"tenant_b", store.ListAgentActiveRunBlockersParams{TenantID: "t_b", AgentActorID: "ag_b1"}, true},
		{"cross_tenant_blocked", store.ListAgentActiveRunBlockersParams{TenantID: "t_a", AgentActorID: "ag_b1"}, false},
	} {
		s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.ListAgentActiveRunBlockers(ctx, tc.p) })
		ty := []string{"text", "text"}
		totalChecks += zm6AssertParityAllModes(t, conn, "Q1/"+tc.name, ty, zm6BaseListAgentActiveRunBlockersSQL, []any{tc.p.TenantID, tc.p.AgentActorID}, ty, s, a, tc.nonEmpty)
		if _, err := q.ListAgentActiveRunBlockers(ctx, tc.p); err != nil {
			t.Fatalf("Q1/%s direct call failed: %v", tc.name, err)
		}
	}

	for _, tc := range []struct {
		name, key string
		nonEmpty  bool
	}{
		{"task_owner_and_expired_lease", "ctx_meta_a1", true}, {"receipts_and_tie_break", "ctx_meta_a4", true},
		{"non_meta_doc", "ctx_doc_a1", false}, {"non_meta_task", "ctx_task_a1", false},
		{"tenant_b_isolated", "ctx_meta_b1", true}, {"missing_ctx", "ctx_missing", false},
	} {
		s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.GetVoiceLiveHandoverForContext(ctx, tc.key) })
		ty := []string{"text"}
		totalChecks += zm6AssertParityAllModes(t, conn, "Q2/"+tc.name, ty, zm6BaseGetVoiceLiveHandoverForContextSQL, []any{tc.key}, ty, s, a, tc.nonEmpty)
		_, err := q.GetVoiceLiveHandoverForContext(ctx, tc.key)
		if (tc.nonEmpty && err != nil) || (!tc.nonEmpty && !errors.Is(err, pgx.ErrNoRows)) {
			t.Fatalf("Q2/%s direct call err=%v nonEmpty=%v", tc.name, err, tc.nonEmpty)
		}
	}

	q3Types := []string{"text", "text", "text", "text", "text", "int"}
	type p3 = store.SearchVoiceLiveMessagesForAccountParams
	for _, tc := range []struct {
		name     string
		p        p3
		nonEmpty bool
	}{
		{"all_rooms_alpha", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "AlPhA", PageLimit: 20}, true},
		{"single_room_r_a1", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_a1", Query: "alpha", PageLimit: 20}, true},
		{"single_thread", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_a1_th", Query: "alpha", PageLimit: 20}, true},
		{"quiet_parent_thread", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_qp_th", Query: "alpha", PageLimit: 20}, true},
		{"departed_parent", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_dep", Query: "alpha", PageLimit: 20}, false},
		{"departed_thread_frozen", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_dep_th_f", Query: "alpha", PageLimit: 20}, false},
		{"departed_thread_unfrozen", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_dep_th_u", Query: "alpha", PageLimit: 20}, false},
		{"work_room_excluded", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_work", Query: "alpha", PageLimit: 20}, false},
		{"deleted_room_excluded", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_del", Query: "alpha", PageLimit: 20}, false},
		{"deleting_parent_thread_excluded", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_del_parent_th", Query: "alpha", PageLimit: 20}, false},
		{"cursor_tie_split", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_a1", Query: "alpha", Cursor: "m_a1_3", PageLimit: 20}, true},
		{"cursor_all_rooms", p3{AccountID: "acct_a1", TenantID: "t_a", Query: "alpha", Cursor: "m_dep_1", PageLimit: 2}, true},
		{"cursor_missing", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_a1", Query: "alpha", Cursor: "m_missing", PageLimit: 20}, false},
		{"empty_query", p3{AccountID: "acct_a1", TenantID: "t_a", RoomID: "r_a1", Query: "", PageLimit: 20}, true},
		{"cross_tenant_blocked", p3{AccountID: "acct_a1", TenantID: "t_b", Query: "alpha", PageLimit: 20}, false},
		{"tenant_b", p3{AccountID: "acct_b1", TenantID: "t_b", Query: "alpha", PageLimit: 20}, true},
	} {
		s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.SearchVoiceLiveMessagesForAccount(ctx, tc.p) })
		baseArgs := []any{tc.p.AccountID, tc.p.TenantID, tc.p.RoomID, tc.p.Query, tc.p.Cursor, tc.p.PageLimit}
		totalChecks += zm6AssertParityAllModes(t, conn, "Q3/"+tc.name, q3Types, zm6BaseSearchVoiceLiveMessagesForAccountSQL, baseArgs, q3Types, s, a, tc.nonEmpty)
		if _, err := q.SearchVoiceLiveMessagesForAccount(ctx, tc.p); err != nil {
			t.Fatalf("Q3/%s direct call failed: %v", tc.name, err)
		}
	}

	q4Types := []string{"timestamptz", "text", "int"}
	nowQ4 := zm6TS("2026-12-28T12:00:00Z")
	type p4 = store.ListDueScheduledRestartRecoveriesParams
	for _, tc := range []struct {
		name     string
		p        p4
		nonEmpty bool
	}{
		{"all_computers_full", p4{Now: nowQ4, ComputerID: "", BatchLimit: 50}, true},
		{"all_computers_limit4", p4{Now: nowQ4, ComputerID: "", BatchLimit: 4}, true},
		{"comp_a1_only", p4{Now: nowQ4, ComputerID: "comp_a1", BatchLimit: 50}, true},
		{"comp_a2_offline", p4{Now: nowQ4, ComputerID: "comp_a2", BatchLimit: 50}, true},
		{"comp_a_removed", p4{Now: nowQ4, ComputerID: "comp_a_rem", BatchLimit: 50}, true},
		{"comp_missing", p4{Now: nowQ4, ComputerID: "comp_none", BatchLimit: 50}, false},
	} {
		s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.ListDueScheduledRestartRecoveries(ctx, tc.p) })
		totalChecks += zm6AssertParityAllModes(t, conn, "Q4/"+tc.name, q4Types, zm6BaseListDueScheduledRestartRecoveriesSQL, []any{tc.p.Now, tc.p.ComputerID, tc.p.BatchLimit}, q4Types, s, a, tc.nonEmpty)
		if _, err := q.ListDueScheduledRestartRecoveries(ctx, tc.p); err != nil {
			t.Fatalf("Q4/%s direct call failed: %v", tc.name, err)
		}
	}

	q5BaseTypes := []string{"text", "boolean", "text", "text", "text", "boolean", "int", "timestamptz", "text", "int"}
	q5LiveTypes := []string{"text", "boolean", "boolean", "int", "timestamptz", "text", "int", "text", "text", "text"}
	type p5 = store.ListWorkItemsForRoomParams
	for _, tc := range []struct {
		name     string
		p        p5
		nonEmpty bool
	}{
		{"links_only_dedup", p5{TenantID: "t_a", AccountID: "acct_a1", RoomID: "r_a1", PageLimit: 25}, true},
		{"work_origin_peer_dedup", p5{TenantID: "t_a", AccountID: "acct_a1", RoomID: "r_work", PeerActorID: "ag_a1", PageLimit: 25}, true},
		{"links_and_peer_dedup", p5{TenantID: "t_a", AccountID: "acct_a1", RoomID: "r_a1", PeerActorID: "ag_a1", PageLimit: 25}, true},
		{"include_archived", p5{TenantID: "t_a", IncludeArchived: true, AccountID: "acct_a1", RoomID: "r_a1", PeerActorID: "ag_a1", PageLimit: 25}, true},
		{"peer_archived_excluded", p5{TenantID: "t_a", AccountID: "acct_a1", RoomID: "r_a2", PeerActorID: "ag_a_arch", PageLimit: 25}, false},
		{"peer_other_owner_excluded", p5{TenantID: "t_a", AccountID: "acct_a1", RoomID: "r_a2", PeerActorID: "ag_a_other", PageLimit: 25}, false},
		{"peer_human_excluded", p5{TenantID: "t_a", AccountID: "acct_a1", RoomID: "r_a2", PeerActorID: "h_a1", PageLimit: 25}, false},
		{"cursor_same_rank_tie", p5{TenantID: "t_a", IncludeArchived: true, AccountID: "acct_a1", RoomID: "r_a1", PeerActorID: "ag_a1", HasCursor: true, CursorRank: 1, CursorUpdatedAt: zm6TS("2026-12-25T10:00:00Z"), CursorID: "wi_r1_tie_b", PageLimit: 25}, true},
		{"cursor_rank_boundary", p5{TenantID: "t_a", IncludeArchived: true, AccountID: "acct_a1", RoomID: "r_a1", PeerActorID: "ag_a1", HasCursor: true, CursorRank: 0, CursorUpdatedAt: zm6TS("2026-12-25T10:00:00Z"), CursorID: "wi_r0_run", PageLimit: 2}, true},
		{"cross_tenant_blocked", p5{TenantID: "t_a", IncludeArchived: true, AccountID: "acct_b1", RoomID: "r_a1", PeerActorID: "ag_a1", PageLimit: 25}, false},
		{"tenant_b", p5{TenantID: "t_b", AccountID: "acct_b1", RoomID: "r_b1", PageLimit: 25}, true},
	} {
		s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.ListWorkItemsForRoom(ctx, tc.p) })
		baseArgs := []any{tc.p.TenantID, tc.p.IncludeArchived, tc.p.AccountID, tc.p.RoomID, tc.p.PeerActorID, tc.p.HasCursor, tc.p.CursorRank, tc.p.CursorUpdatedAt, tc.p.CursorID, tc.p.PageLimit}
		totalChecks += zm6AssertParityAllModes(t, conn, "Q5/"+tc.name, q5BaseTypes, zm6BaseListWorkItemsForRoomSQL, baseArgs, q5LiveTypes, s, a, tc.nonEmpty)
		if _, err := q.ListWorkItemsForRoom(ctx, tc.p); err != nil {
			t.Fatalf("Q5/%s direct call failed: %v", tc.name, err)
		}
	}

	q6Types := []string{"timestamptz", "timestamptz", "int"}
	type p6 = store.ListStrandedWaitingWorkItemsForWatchdogParams
	for _, tc := range []struct {
		name     string
		p        p6
		nonEmpty bool
	}{
		{"full_matrix", p6{Cutoff: zm6TS("2026-12-24T00:00:00Z"), Now: zm6TS("2026-12-28T00:00:00Z"), BatchLimit: 50}, true},
		{"limit_2_ties", p6{Cutoff: zm6TS("2026-12-24T00:00:00Z"), Now: zm6TS("2026-12-28T00:00:00Z"), BatchLimit: 2}, true},
		{"idle_cutoff_empty", p6{Cutoff: zm6TS("2026-01-01T00:00:00Z"), Now: zm6TS("2026-12-28T00:00:00Z"), BatchLimit: 50}, false},
	} {
		s, a := zm6SpySQL(func(sq *store.Queries) { _, _ = sq.ListStrandedWaitingWorkItemsForWatchdog(ctx, tc.p) })
		totalChecks += zm6AssertParityAllModes(t, conn, "Q6/"+tc.name, q6Types, zm6BaseListStrandedWaitingWorkItemsForWatchdogSQL, []any{tc.p.Cutoff, tc.p.Now, tc.p.BatchLimit}, q6Types, s, a, tc.nonEmpty)
		if _, err := q.ListStrandedWaitingWorkItemsForWatchdog(ctx, tc.p); err != nil {
			t.Fatalf("Q6/%s direct call failed: %v", tc.name, err)
		}
	}

	t.Logf("Differential parity passed: %d mode-case comparisons across all 6 queries", totalChecks)
}

func TestPG17ZeroMigSixQueriesExplainAndBench(t *testing.T) {
	pool := zm6SetupIsolatedPool(t, "zm6_bench")
	ctx := t.Context()

	scaleSeedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash) SELECT 'acct_' || g, 'u' || g || '@zm6.invalid', 'h' FROM generate_series(1, 20) g;
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'h_' || g, 't_' || ((g - 1) % 5 + 1), 'human', 'Human ' || g, 'acct_' || g, NULL FROM generate_series(1, 20) g
UNION ALL SELECT 'ag_' || g, 't_' || ((g - 1) % 5 + 1), 'agent', 'Agent ' || g, NULL, 'ag_' || g FROM generate_series(1, 100) g;
INSERT INTO local_computers(computer_id, owner_tenant_id, owner_actor_id, display_name, status)
SELECT 'comp_' || g, 't_' || ((g - 1) % 5 + 1), 'h_' || ((g - 1) % 20 + 1), 'Comp ' || g, 'online' FROM generate_series(1, 50) g;
INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, agent_type, created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id, computer_id, local_runtime_type, workspace_grant_id)
SELECT 'ag_' || g, 't_' || ((g - 1) % 5 + 1), 'mgmt_' || g, 'active', 'inst', 'm1', CASE WHEN g <= 20 THEN 'anotherme' ELSE 'general' END, 'h_' || ((g - 1) % 5 + 1),
       CASE WHEN g <= 20 THEN 'h_' || g ELSE NULL END, CASE WHEN g <= 20 THEN 'h_' || g ELSE NULL END, 'comp_' || ((g - 1) % 50 + 1), 'pi', 'wg_1' FROM generate_series(1, 100) g;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id, parent_room_id, root_message_id)
SELECT 'r_' || g, 't_' || ((g - 1) % 5 + 1), 'Room ' || g, 'h_' || ((g - 1) % 5 + 1), CASE WHEN g <= 20 THEN 'h_' || ((g - 1) % 5 + 1) ELSE NULL END,
       CASE WHEN g <= 20 THEN 'ag_' || g ELSE NULL END, CASE WHEN g > 120 THEN 'r_' || ((g - 121) % 25 + 1) ELSE NULL END, CASE WHEN g > 120 THEN 'm_root_' || g ELSE NULL END FROM generate_series(1, 160) g;
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ('r_quiet', 't_1', 'Quiet Room', 'h_1');
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'r_' || g, 't_' || ((g - 1) % 5 + 1), 'h_' || ((g - 1) % 5 + 1), 'owner', 'h_' || ((g - 1) % 5 + 1), 'ep_h_' || g FROM generate_series(1, 120) g
UNION ALL SELECT 'r_' || g, 't_' || ((g - 1) % 5 + 1), 'ag_' || ((g - 1) % 5 + 1), 'member', 'h_' || ((g - 1) % 5 + 1), 'ep_ag_' || g FROM generate_series(1, 120) g
UNION ALL VALUES ('r_quiet', 't_1', 'h_1', 'owner', 'h_1', 'ep_h_quiet');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, created_at, segments, message_kind, room_seq)
SELECT 'm_' || g, 't_' || (((g - 1) % 160) % 5 + 1), 'r_' || ((g - 1) % 160 + 1), 'h_' || (((g - 1) % 160) % 5 + 1),
       CASE WHEN g % 7 = 0 THEN 'commonword status update ' || g ELSE 'routine chat message ' || g END,
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '10 seconds'), '[{"type":"text","text":"x"}]'::jsonb, 'conversation', g FROM generate_series(1, 24000) g;
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind, task_id, document_id)
SELECT 'ctx_' || g, CASE WHEN g <= 20 THEN 't_1' ELSE 't_' || ((g - 1) % 5 + 1) END,
       CASE WHEN g <= 20 THEN 'ag_1' ELSE 'ag_' || (((g - 21) % 99) + 2) END, CASE WHEN g <= 20 THEN 'mgmt_1' ELSE 'mgmt_' || (((g - 21) % 99) + 2) END,
       CASE WHEN g <= 20 THEN 'meta' WHEN g % 10 = 0 THEN 'document' WHEN g % 10 = 9 THEN 'alter_ego' ELSE 'meta' END, 'active',
       CASE WHEN g <= 20 THEN 'r_' || g WHEN g % 10 IN (0, 9) THEN NULL ELSE 'r_' || ((((g - 21) / 99) * 10 + ((g - 21) % 10)) % 120 + 1) END,
       CASE WHEN g <= 20 THEN 'ep_ag_' || g WHEN g % 10 IN (0, 9) THEN NULL ELSE 'ep_ag_' || ((((g - 21) / 99) * 10 + ((g - 21) % 10)) % 120 + 1) END,
       CASE WHEN g <= 20 THEN 'collaboration' WHEN g % 10 IN (0, 9) THEN NULL ELSE 'collaboration' END,
       CASE WHEN g > 20 AND g % 10 = 9 THEN 'wi_' || g ELSE NULL END, CASE WHEN g > 20 AND g % 10 = 0 THEN 'doc_' || g ELSE NULL END FROM generate_series(1, 800) g;
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, visibility_kind)
SELECT 'run_' || g, CASE WHEN g <= 5000 THEN 'ctx_' || ((g - 1) % 20 + 1) ELSE 'ctx_' || ((g - 1) % 800 + 1) END,
       CASE WHEN g = 1 THEN 'running' WHEN g IN (2, 3) THEN 'queued' ELSE 'succeeded' END, CASE WHEN g IN (1, 2, 3) THEN NULL ELSE '{"ok":true}'::jsonb END,
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '1 second'), timestamptz '2026-12-01T00:00:00Z' + (g * interval '1 second'),
       CASE WHEN g IN (2, 3) THEN NULL ELSE timestamptz '2026-12-01T00:00:00Z' + (g * interval '1 second') END,
       CASE WHEN g IN (1, 2, 3) THEN NULL ELSE timestamptz '2026-12-01T00:00:05Z' + (g * interval '1 second') END,
       CASE WHEN g % 4 = 0 THEN 'foreground' WHEN g % 4 = 1 THEN 'starting' WHEN g % 4 = 2 THEN 'background_routine' ELSE 'background_proactive' END
FROM generate_series(1, 18000) g;
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, source_kind, status, payload, payload_hash)
SELECT r.context_key, 'inp_' || r.run_id, row_number() OVER (PARTITION BY r.context_key ORDER BY r.run_id), 'inbox', 'handled',
       CASE WHEN (substr(r.run_id, 5)::int % 3) = 0 THEN '{"acceptedNotification":{"messages":[{"messageKind":"conversation","authorType":"user","mentioned":"true"}]}}'::jsonb
            ELSE '{"acceptedNotification":{"messages":[{"messageKind":"agent_runtime","firedRoutine":"true"}]}}'::jsonb END,
       sha256('x'::bytea) FROM agent_local_runs r WHERE substr(r.run_id, 5)::int BETWEEN 6001 AND 8200;
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal)
SELECT r.run_id, r.context_key, 'inp_' || r.run_id, 'initial', 1 FROM agent_local_runs r WHERE substr(r.run_id, 5)::int BETWEEN 6001 AND 8200;
INSERT INTO agent_runtime_status_events(local_run_id, event_ordinal, command_id, event_type, payload, segment_id)
SELECT r.run_id, 1, 'cmd_' || r.run_id, 'presentation.output_created', '{"output_id":"o1"}'::jsonb, 'seg_1'
FROM agent_local_runs r WHERE substr(r.run_id, 5)::int BETWEEN 6001 AND 7200 AND r.visibility_kind = 'starting';
INSERT INTO agent_run_restart_recoveries(source_run_id, root_run_id, context_key, tenant_id, status_room_id, interrupted_cause, last_activity_at, attempt_number, recovery_state, next_eligible_at)
SELECT r.run_id, r.run_id, r.context_key, c.tenant_id, c.room_id, 'process_interrupted',
       timestamptz '2026-12-20T00:00:00Z' + ((substr(r.run_id, 5)::int - 6000) * interval '1 second'), 1,
       CASE WHEN substr(r.run_id, 5)::int <= 7800 THEN 'scheduled' ELSE 'resumed' END,
       CASE WHEN substr(r.run_id, 5)::int <= 6400 THEN NULL WHEN substr(r.run_id, 5)::int <= 7400 THEN timestamptz '2026-12-28T00:00:00Z'
            WHEN substr(r.run_id, 5)::int <= 7800 THEN timestamptz '2027-01-10T00:00:00Z' ELSE NULL END
FROM agent_local_runs r JOIN agent_execution_contexts c ON c.context_key = r.context_key WHERE substr(r.run_id, 5)::int BETWEEN 6001 AND 8200;
INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, provider_room_name, participant_identity, created_at, updated_at, closed_at, purpose, live_agent_actor_id, live_lease_until)
SELECT 'vs_' || g, 't_' || (((g - 1) % 120) % 5 + 1), 'r_' || ((g - 1) % 120 + 1), 'h_' || (((g - 1) % 120) % 5 + 1),
       'closed', 'pr_' || g, 'pi_' || g, timestamptz '2026-12-01T00:00:00Z' + (g * interval '1 minute'),
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '1 minute'), timestamptz '2026-12-01T00:05:00Z' + (g * interval '1 minute'),
       'chat_live', 'ag_' || (((g - 1) % 120) % 5 + 1), timestamptz '2026-12-01T00:04:00Z' + (g * interval '1 minute') FROM generate_series(1, 5000) g;
INSERT INTO work_items(id, tenant_id, number, kind, title, description, priority, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at, wait_reason, wake_source)
SELECT 'wi_' || g, 't_' || ((g - 1) % 5 + 1), g, CASE WHEN g % 3 = 0 THEN 'task' ELSE 'issue' END, 'WI ' || g, 'd', 'medium',
       CASE WHEN g % 10 = 0 THEN 'waiting' WHEN g % 10 IN (1, 2) THEN 'in_progress' WHEN g % 10 IN (3, 4, 5) THEN 'open' ELSE 'resolved' END,
       'h_' || ((g - 1) % 5 + 1), 'h_' || ((g - 1) % 5 + 1), timestamptz '2026-12-01T00:00:00Z' + (g * interval '30 seconds'),
       timestamptz '2026-12-01T00:00:00Z' + (g * interval '30 seconds'),
       CASE WHEN g % 10 = 0 THEN 'waiting external' ELSE NULL END, CASE WHEN g % 10 = 0 AND g % 20 = 0 THEN 'github:pr-' || g ELSE NULL END FROM generate_series(1, 8000) g;
INSERT INTO work_items(id, tenant_id, number, kind, title, description, priority, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at) VALUES
  ('wi_q1','t_1',90001,'issue','Q1','','medium','open','h_1','h_1',timestamptz '2026-12-04T00:01:00Z',timestamptz '2026-12-04T00:01:00Z'),('wi_q2','t_1',90002,'issue','Q2','','medium','open','h_1','h_1',timestamptz '2026-12-04T00:02:00Z',timestamptz '2026-12-04T00:02:00Z'),('wi_q3','t_1',90003,'issue','Q3','','medium','open','h_1','h_1',timestamptz '2026-12-04T00:03:00Z',timestamptz '2026-12-04T00:03:00Z');
INSERT INTO voice_live_tasks(work_item_id, room_id, owner_actor_id, home_room_id, ordinal, voice_session_id, goal, surface)
SELECT 'wi_' || g, 'r_' || ((g - 1) % 120 + 1), 'h_' || (((g - 1) % 120) % 5 + 1), 'r_' || ((g % 30) + 1), g, 'vs_' || g, 'g', 'workspace' FROM generate_series(1, 400) g;
INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
SELECT 'wi_' || g, 't_' || ((g - 1) % 5 + 1), 'origin', 'r_' || ((((g - 1) % 24) * 5) + ((g - 1) % 5) + 1), 'h_' || ((g - 1) % 5 + 1) FROM generate_series(1, 8000) g
UNION ALL VALUES ('wi_q1','t_1','origin','r_quiet','h_1'),('wi_q2','t_1','origin','r_quiet','h_1'),('wi_q3','t_1','origin','r_quiet','h_1');
INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id)
SELECT 'wi_' || g, 't_' || ((g - 1) % 5 + 1), CASE WHEN g <= 250 AND (g - 1) % 5 = 0 THEN 'ag_1' ELSE 'ag_' || ((((g - 1) % 20) * 5) + ((g - 1) % 5) + 1) END, 'h_' || ((g - 1) % 5 + 1) FROM generate_series(1, 4000) g;
INSERT INTO room_reminders(id, tenant_id, room_id, created_by_actor_id, instruction, cadence_kind, timezone, hour, minute, enabled, next_run_at, name, run_at, wait_event_source, wait_event_key, work_item_id)
SELECT 'rr_' || g, 't_' || ((g - 1) % 5 + 1), 'r_' || ((((g - 1) % 24) * 5) + ((g - 1) % 5) + 1), 'h_' || ((g - 1) % 5 + 1),
       'run', CASE WHEN g <= 120 THEN 'once_wait' ELSE 'daily' END, 'UTC', CASE WHEN g <= 120 THEN NULL ELSE 9 END, CASE WHEN g <= 120 THEN NULL ELSE 0 END,
       true, timestamptz '2027-01-01T00:00:00Z', 'r' || g, CASE WHEN g <= 120 THEN timestamptz '2027-01-01T00:00:00Z' ELSE NULL END,
       CASE WHEN g <= 120 THEN 'github' ELSE NULL END, CASE WHEN g <= 120 THEN 'pr-' || (g * 20) ELSE NULL END,
       CASE WHEN g BETWEEN 121 AND 220 THEN 'wi_' || ((g - 120) * 10) ELSE NULL END FROM generate_series(1, 2500) g;
INSERT INTO needs_you_inbox_snoozes(tenant_id, actor_id, item_kind, item_id, snoozed_until)
SELECT 't_' || ((g - 1) % 5 + 1), 'h_' || ((g - 1) % 5 + 1), 'work_item', 'wi_' || (g * 10),
       CASE WHEN g <= 150 THEN timestamptz '2027-01-01T00:00:00Z' ELSE timestamptz '2026-12-01T00:00:00Z' END FROM generate_series(1, 700) g;
COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, scaleSeedSQL); err != nil {
		t.Fatalf("seed scale db: %v", err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	type benchCase struct {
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
		requireAutoGen    bool
	}
	var cases []benchCase
	{
		p := store.ListAgentActiveRunBlockersParams{TenantID: "t_1", AgentActorID: "ag_1"}
		s, a := zm6SpySQL(func(q *store.Queries) { _, _ = q.ListAgentActiveRunBlockers(ctx, p) })
		ty := []string{"text", "text"}
		cases = append(cases, benchCase{"1. ListAgentActiveRunBlockers", ty, zm6BaseListAgentActiveRunBlockersSQL, []any{p.TenantID, p.AgentActorID}, ty, s, a, []string{"agent_local_runs"}, 200, 200, true})
	}
	{
		s, a := zm6SpySQL(func(q *store.Queries) { _, _ = q.GetVoiceLiveHandoverForContext(ctx, "ctx_1") })
		ty := []string{"text"}
		cases = append(cases, benchCase{"2. GetVoiceLiveHandoverForContext", ty, zm6BaseGetVoiceLiveHandoverForContextSQL, []any{"ctx_1"}, ty, s, a, []string{"voice_sessions"}, 400, 400, true})
	}
	for _, sc := range []struct {
		name string
		p    store.SearchVoiceLiveMessagesForAccountParams
		maxB int64
	}{
		{"3a. SearchVoiceLiveMessages (room_id)", store.SearchVoiceLiveMessagesForAccountParams{AccountID: "acct_1", TenantID: "t_1", RoomID: "r_1", Query: "commonword", PageLimit: 8}, 300},
		{"3b. SearchVoiceLiveMessages (room+cursor)", store.SearchVoiceLiveMessagesForAccountParams{AccountID: "acct_1", TenantID: "t_1", RoomID: "r_1", Query: "commonword", Cursor: "m_4801", PageLimit: 8}, 300},
		{"3c. SearchVoiceLiveMessages (all rooms)", store.SearchVoiceLiveMessagesForAccountParams{AccountID: "acct_1", TenantID: "t_1", Query: "commonword", PageLimit: 8}, 5100},
	} {
		s, a := zm6SpySQL(func(q *store.Queries) { _, _ = q.SearchVoiceLiveMessagesForAccount(ctx, sc.p) })
		ty := []string{"text", "text", "text", "text", "text", "int"}
		cases = append(cases, benchCase{sc.name, ty, zm6BaseSearchVoiceLiveMessagesForAccountSQL, []any{sc.p.AccountID, sc.p.TenantID, sc.p.RoomID, sc.p.Query, sc.p.Cursor, sc.p.PageLimit}, ty, s, a, []string{"messages"}, sc.maxB, sc.maxB, true})
	}
	for _, rc := range []struct {
		name, comp string
		maxB       int64
	}{
		{"4a. ListDueScheduledRestartRecoveries (all)", "", 4500},
		{"4b. ListDueScheduledRestartRecoveries (comp)", "comp_1", 900},
	} {
		p := store.ListDueScheduledRestartRecoveriesParams{Now: zm6TS("2026-12-29T00:00:00Z"), ComputerID: rc.comp, BatchLimit: 50}
		s, a := zm6SpySQL(func(q *store.Queries) { _, _ = q.ListDueScheduledRestartRecoveries(ctx, p) })
		ty := []string{"timestamptz", "text", "int"}
		cases = append(cases, benchCase{rc.name, ty, zm6BaseListDueScheduledRestartRecoveriesSQL, []any{p.Now, p.ComputerID, p.BatchLimit}, ty, s, a, []string{"agent_run_restart_recoveries"}, rc.maxB, rc.maxB, false})
	}
	{
		bt := []string{"text", "boolean", "text", "text", "text", "boolean", "int", "timestamptz", "text", "int"}
		lt := []string{"text", "boolean", "boolean", "int", "timestamptz", "text", "int", "text", "text", "text"}
		for _, wc := range []struct {
			name       string
			p          store.ListWorkItemsForRoomParams
			maxC, maxG int64
			autoGen    bool
		}{
			{"5a. ListWorkItemsForRoom (peer_actor_id)", store.ListWorkItemsForRoomParams{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_1", PeerActorID: "ag_1", PageLimit: 25}, 600, 600, true},
			{"5b. ListWorkItemsForRoom (quiet room)", store.ListWorkItemsForRoomParams{TenantID: "t_1", AccountID: "acct_1", RoomID: "r_quiet", PageLimit: 25}, 50, 300, false},
		} {
			s, a := zm6SpySQL(func(q *store.Queries) { _, _ = q.ListWorkItemsForRoom(ctx, wc.p) })
			cases = append(cases, benchCase{wc.name, bt, zm6BaseListWorkItemsForRoomSQL, []any{wc.p.TenantID, wc.p.IncludeArchived, wc.p.AccountID, wc.p.RoomID, wc.p.PeerActorID, wc.p.HasCursor, wc.p.CursorRank, wc.p.CursorUpdatedAt, wc.p.CursorID, wc.p.PageLimit}, lt, s, a, []string{"work_items"}, wc.maxC, wc.maxG, wc.autoGen})
		}
	}
	for _, dc := range []struct {
		name, cutoff string
		maxB         int64
		forbid       []string
		autoGen      bool
	}{
		{"6a. ListStrandedWaitingWatchdog (due)", "2026-12-25T00:00:00Z", 220, []string{"work_items", "room_reminders", "work_item_room_links"}, true},
		{"6b. ListStrandedWaitingWatchdog (idle)", "2026-01-01T00:00:00Z", 10, []string{"work_items", "room_reminders", "work_item_room_links", "needs_you_inbox_snoozes"}, false},
	} {
		p := store.ListStrandedWaitingWorkItemsForWatchdogParams{Cutoff: zm6TS(dc.cutoff), Now: zm6TS("2026-12-29T00:00:00Z"), BatchLimit: 50}
		s, a := zm6SpySQL(func(q *store.Queries) { _, _ = q.ListStrandedWaitingWorkItemsForWatchdog(ctx, p) })
		ty := []string{"timestamptz", "timestamptz", "int"}
		cases = append(cases, benchCase{dc.name, ty, zm6BaseListStrandedWaitingWorkItemsForWatchdogSQL, []any{p.Cutoff, p.Now, p.BatchLimit}, ty, s, a, dc.forbid, dc.maxB, dc.maxB, dc.autoGen})
	}

	medianExplain := func(mode, stmt string, types []string, sqlText string, args []any, warmup int) zm6ExplainStats {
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

	var report strings.Builder
	var errs []string
	report.WriteString("\n| Query | Mode | Before (buf / ms) | After (buf / ms) | Auto (gen/cust) |\n|---|---|---|---|---|\n")
	for idx, tc := range cases {
		zm6AssertParityAllModes(t, conn, "Scale/"+tc.name, tc.baseTypes, tc.baseSQL, tc.baseArgs, tc.liveTypes, tc.liveSQL, tc.liveArgs, false)
		bCust := medianExplain("force_custom_plan", fmt.Sprintf("b_c_%d", idx), tc.baseTypes, tc.baseSQL, tc.baseArgs, 1)
		lCust := medianExplain("force_custom_plan", fmt.Sprintf("l_c_%d", idx), tc.liveTypes, tc.liveSQL, tc.liveArgs, 1)
		bGen := medianExplain("force_generic_plan", fmt.Sprintf("b_g_%d", idx), tc.baseTypes, tc.baseSQL, tc.baseArgs, 1)
		lGen := medianExplain("force_generic_plan", fmt.Sprintf("l_g_%d", idx), tc.liveTypes, tc.liveSQL, tc.liveArgs, 1)
		bAuto := medianExplain("auto", fmt.Sprintf("b_a_%d", idx), tc.baseTypes, tc.baseSQL, tc.baseArgs, 6)
		lAuto := medianExplain("auto", fmt.Sprintf("l_a_%d", idx), tc.liveTypes, tc.liveSQL, tc.liveArgs, 6)
		_, _ = fmt.Fprintf(&report, "| %s | custom | %d / %.3f ms | %d / %.3f ms | - |\n", tc.name, bCust.Buffers, bCust.ExecMS, lCust.Buffers, lCust.ExecMS)
		_, _ = fmt.Fprintf(&report, "| %s | generic | %d / %.3f ms | %d / %.3f ms | - |\n", tc.name, bGen.Buffers, bGen.ExecMS, lGen.Buffers, lGen.ExecMS)
		_, _ = fmt.Fprintf(&report, "| %s | auto(7x) | %d / %.3f ms | %d / %.3f ms | %d / %d |\n", tc.name, bAuto.Buffers, bAuto.ExecMS, lAuto.Buffers, lAuto.ExecMS, lAuto.GenericPlans, lAuto.CustomPlans)
		if lCust.CustomPlans < 1 || lCust.GenericPlans != 0 || lGen.GenericPlans < 1 || lGen.CustomPlans != 0 {
			errs = append(errs, fmt.Sprintf("%s invalid plan counts custom=(%d/%d) generic=(%d/%d)", tc.name, lCust.GenericPlans, lCust.CustomPlans, lGen.GenericPlans, lGen.CustomPlans))
		}
		if tc.requireAutoGen && lAuto.GenericPlans < 1 {
			errs = append(errs, fmt.Sprintf("%s auto(7x) expected generic_plans>=1, got gen=%d cust=%d", tc.name, lAuto.GenericPlans, lAuto.CustomPlans))
		}
		if lCust.Buffers > tc.maxCustomBuf || lGen.Buffers > tc.maxGenericBuf {
			errs = append(errs, fmt.Sprintf("%s buffers exceeded: custom=%d(max %d) generic=%d(max %d)", tc.name, lCust.Buffers, tc.maxCustomBuf, lGen.Buffers, tc.maxGenericBuf))
		}
		for _, rel := range tc.forbidSeqScanRels {
			if zm6HasExecutedSeqScan(lCust.Root, rel) || zm6HasExecutedSeqScan(lGen.Root, rel) {
				errs = append(errs, fmt.Sprintf("%s had forbidden Seq Scan on %s", tc.name, rel))
			}
		}
	}
	t.Log(report.String())
	if len(errs) > 0 {
		t.Fatalf("EXPLAIN regression assertions failed:\n%s", strings.Join(errs, "\n"))
	}
}
