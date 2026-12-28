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
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

// Verbatim baseline SQL oracles for differential parity and regression gates.
const (
	hrLegacyListAgentHistoryInboxesSQL = `
WITH candidates AS (
    SELECT 'room:'||room.id AS inbox_id,'room'::text AS kind,COALESCE(room.name,'')::text AS name FROM rooms room
    WHERE room.tenant_id=$1::text AND room.parent_room_id IS NULL
    UNION SELECT 'thread:'||thread.id,'thread',COALESCE(thread.name,'') FROM rooms thread
    WHERE thread.tenant_id=$1::text AND thread.parent_room_id IS NOT NULL
    UNION SELECT 'task:'||link.work_item_id,'task',COALESCE(task.title,'') FROM work_item_room_links link
    JOIN work_items task ON task.id=link.work_item_id AND task.tenant_id=link.tenant_id AND task.kind='task'
    WHERE link.tenant_id=$1::text AND link.link_type='work'
    UNION SELECT 'meta:'||inbox.agent_actor_id||':'||inbox.task_id,'meta',''::text FROM task_meta_inboxes inbox WHERE inbox.tenant_id=$1::text
    UNION SELECT 'taskmeta:'||callback.task_id,'taskmeta',''::text FROM task_meta_callbacks callback WHERE callback.tenant_id=$1::text
)
SELECT inbox_id::text AS inbox_id,kind,name FROM candidates
WHERE actor_can_read_inbox($1::text,$2::text,inbox_id)
ORDER BY inbox_id`

	hrLegacyReadUnscopedAgentHistoryMessagesSQL = `
SELECT message_id,inbox_id::text AS inbox_id,author_actor_id,author,author_kind,body,segments,
       message_kind,created_at,context_message_ids,resource_references
FROM agent_history_messages message
WHERE message.tenant_id=$1::text
  AND actor_can_read_inbox($1::text,$2::text,message.inbox_id)
  AND message.source_sequence<=actor_inbox_visible_through($1::text,$2::text,message.inbox_id)
  AND ($3::text='' OR message_id=$3::text)
  AND (cardinality($4::text[])=0 OR message_id=ANY($4::text[]))
  AND ($5::text='' OR strpos(lower(body),lower($5::text))>0)
  AND ($6::text='' OR (created_at,message_id)<($7::timestamptz,$6::text))
ORDER BY created_at DESC,message_id DESC
LIMIT $8::int`

	hrLegacyListSkillRehearsalSourcesSQL = `
WITH recent AS (
    SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status
    FROM agent_local_runs run
    JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
    WHERE ctx.agent_actor_id = $3::text
      AND ctx.tenant_id = $1::text
      AND run.status_room_id IS NOT NULL AND run.external_taint IS NULL
      AND run.status IN ('succeeded', 'failed', 'canceled')
    ORDER BY run.created_at DESC, run.run_id DESC
    LIMIT 200
), sources AS (
    SELECT recent.run_id, recent.status_room_id, recent.created_at, recent.status,
           jsonb_array_elements_text(
               jsonb_build_array(inp.source_message_id) ||
               CASE WHEN jsonb_typeof(inp.payload->'invocationMessageIds')='array'
                    THEN inp.payload->'invocationMessageIds' ELSE '[]'::jsonb END
           ) AS message_id
    FROM recent
    JOIN agent_local_run_inputs rel ON rel.run_id = recent.run_id AND rel.context_key = recent.context_key
    JOIN agent_runtime_inputs inp ON inp.context_key = rel.context_key AND inp.input_id = rel.input_id
    WHERE inp.source_kind = 'inbox'
)
SELECT DISTINCT src.run_id, src.created_at, src.status, r.id AS room_id,
       r.name AS room_name, m.id AS message_id
FROM sources src
JOIN messages m ON m.room_id = src.status_room_id AND m.id = src.message_id
JOIN rooms r ON r.id = m.room_id AND r.tenant_id = m.tenant_id
JOIN active_room_members member ON member.room_id = collaboration_membership_room_id(r.id)
    AND member.actor_id = m.author_actor_id
WHERE m.tenant_id = $1::text AND m.author_actor_id = $2::text
    AND m.message_kind = 'conversation' AND m.card_context_message_id IS NULL
    AND NOT m.external_trigger AND NOT m.external_non_owner
    AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL AND r.archived_at IS NULL
    AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = m.author_actor_id)
    AND room_actor_participating(r.id, m.author_actor_id)
ORDER BY src.created_at DESC, src.run_id DESC, m.id
LIMIT 50`
)

type hrCaptureDB struct {
	db       store.DBTX
	lastSQL  string
	lastArgs []any
}

func (c *hrCaptureDB) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	c.lastSQL = sql
	c.lastArgs = args
	return c.db.Exec(ctx, sql, args...)
}

func (c *hrCaptureDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	c.lastSQL = sql
	c.lastArgs = args
	return c.db.Query(ctx, sql, args...)
}

func (c *hrCaptureDB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	c.lastSQL = sql
	c.lastArgs = args
	return c.db.QueryRow(ctx, sql, args...)
}

type hrExplainResult struct {
	Envelope     explainJSONEnvelope
	RawJSON      string
	GenericPlans int64
	CustomPlans  int64
}

func hrSetupIsolatedPool(t *testing.T, prefix string) *pgxpool.Pool {
	t.Helper()
	if strings.TrimSpace(os.Getenv("TEST_DATABASE_URL")) == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlCfg, err := testdb.ControlConfig(ctx)
	if err != nil {
		t.Fatalf("validate managed test control database: %v", err)
	}
	controlURL := controlCfg.ConnString()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect test control database: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("generate db suffix: %v", err)
	}
	dbName := prefix + "_" + hex.EncodeToString(randBuf[:])
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated db %s: %v", dbName, err)
	}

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

func hrFormatPGArg(v any) (string, error) {
	switch x := v.(type) {
	case string:
		return quoteLiteral(x), nil
	case int:
		return fmt.Sprintf("%d", x), nil
	case int32:
		return fmt.Sprintf("%d", x), nil
	case int64:
		return fmt.Sprintf("%d", x), nil
	case []string:
		if len(x) == 0 {
			return "ARRAY[]::text[]", nil
		}
		parts := make([]string, len(x))
		for i, s := range x {
			parts[i] = quoteLiteral(s)
		}
		return "ARRAY[" + strings.Join(parts, ",") + "]::text[]", nil
	case pgtype.Timestamptz:
		if !x.Valid {
			return "NULL::timestamptz", nil
		}
		return "timestamptz " + quoteLiteral(x.Time.UTC().Format(time.RFC3339Nano)), nil
	default:
		return "", fmt.Errorf("unsupported PG literal type %T", v)
	}
}

func hrExplainPrepared(
	ctx context.Context,
	conn *pgxpool.Conn,
	planCacheMode string,
	stmtName string,
	paramTypes []string,
	querySQL string,
	args ...any,
) (hrExplainResult, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+planCacheMode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return hrExplainResult{}, fmt.Errorf("set plan_cache_mode=%s: %w", planCacheMode, err)
	}
	prepareSQL := fmt.Sprintf("PREPARE %s(%s) AS %s", stmtName, strings.Join(paramTypes, ", "), querySQL)
	if _, err := conn.Exec(ctx, prepareSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return hrExplainResult{}, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
	}()

	litArgs := make([]string, len(args))
	for i, arg := range args {
		lit, err := hrFormatPGArg(arg)
		if err != nil {
			return hrExplainResult{}, err
		}
		litArgs[i] = lit
	}
	var raw []byte
	execSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)", stmtName, strings.Join(litArgs, ", "))
	if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		return hrExplainResult{}, fmt.Errorf("explain %s (%s): %w", stmtName, planCacheMode, err)
	}
	var envelopes []explainJSONEnvelope
	if err := json.Unmarshal(raw, &envelopes); err != nil {
		return hrExplainResult{}, fmt.Errorf("decode explain json: %w", err)
	}
	if len(envelopes) == 0 {
		return hrExplainResult{}, fmt.Errorf("decode explain json: empty plan")
	}
	var genericPlans, customPlans int64
	statsSQL := fmt.Sprintf("SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = %s", quoteLiteral(stmtName))
	if err := conn.QueryRow(ctx, statsSQL, pgx.QueryExecModeSimpleProtocol).Scan(&genericPlans, &customPlans); err != nil {
		return hrExplainResult{}, fmt.Errorf("read pg_prepared_statements for %s: %w", stmtName, err)
	}
	return hrExplainResult{
		Envelope:     envelopes[0],
		RawJSON:      string(raw),
		GenericPlans: genericPlans,
		CustomPlans:  customPlans,
	}, nil
}

func hrAssertPlanCacheCounts(t *testing.T, label, mode string, res hrExplainResult) {
	t.Helper()
	if mode == "force_generic_plan" {
		if res.GenericPlans < 1 || res.CustomPlans != 0 {
			t.Fatalf("%s (%s): expected generic_plans>=1 custom_plans=0, got generic=%d custom=%d",
				label, mode, res.GenericPlans, res.CustomPlans)
		}
		if !strings.Contains(res.RawJSON, "$1") {
			t.Fatalf("%s (%s): generic plan JSON missing $1 parameter placeholder", label, mode)
		}
		return
	}
	if res.CustomPlans < 1 || res.GenericPlans != 0 {
		t.Fatalf("%s (%s): expected custom_plans>=1 generic_plans=0, got generic=%d custom=%d",
			label, mode, res.GenericPlans, res.CustomPlans)
	}
}

func hrNormalizeJSONDocRefs(t *testing.T, raw []byte) []string {
	t.Helper()
	var items []struct {
		DocumentID string `json:"document_id"`
	}
	if err := json.Unmarshal(raw, &items); err != nil {
		t.Fatalf("unmarshal resource_references %q: %v", string(raw), err)
	}
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.DocumentID
	}
	slices.Sort(out)
	return out
}

func hrAssertUnscopedRowsEqual(t *testing.T, label string, got, want []store.ReadUnscopedAgentHistoryMessagesRow) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: row count mismatch: got=%d want=%d\ngot=%+v\nwant=%+v", label, len(got), len(want), got, want)
	}
	for i := range got {
		g, w := got[i], want[i]
		gRefs := hrNormalizeJSONDocRefs(t, g.ResourceReferences)
		wRefs := hrNormalizeJSONDocRefs(t, w.ResourceReferences)
		g.ResourceReferences, w.ResourceReferences = nil, nil
		if !reflect.DeepEqual(g, w) || !slices.Equal(gRefs, wRefs) {
			t.Fatalf("%s row[%d] mismatch:\n  got:  %+v refs=%v\n  want: %+v refs=%v", label, i, g, gRefs, w, wRefs)
		}
	}
}

func hrQueryLegacyInboxes(ctx context.Context, conn *pgxpool.Conn, tenantID, actorID string) ([]store.ListAgentHistoryInboxesRow, error) {
	rows, err := conn.Query(ctx, hrLegacyListAgentHistoryInboxesSQL, tenantID, actorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []store.ListAgentHistoryInboxesRow{}
	for rows.Next() {
		var r store.ListAgentHistoryInboxesRow
		if err := rows.Scan(&r.InboxID, &r.Kind, &r.Name); err != nil {
			return nil, err
		}
		items = append(items, r)
	}
	return items, rows.Err()
}

func hrQueryLegacyUnscoped(ctx context.Context, conn *pgxpool.Conn, p store.ReadUnscopedAgentHistoryMessagesParams) ([]store.ReadUnscopedAgentHistoryMessagesRow, error) {
	rows, err := conn.Query(ctx, hrLegacyReadUnscopedAgentHistoryMessagesSQL,
		p.TenantID, p.ActorID, p.MessageID, p.MessageIds, p.Query, p.CursorID, p.CursorTime, p.PageLimit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []store.ReadUnscopedAgentHistoryMessagesRow{}
	for rows.Next() {
		var r store.ReadUnscopedAgentHistoryMessagesRow
		if err := rows.Scan(
			&r.MessageID, &r.InboxID, &r.AuthorActorID, &r.Author, &r.AuthorKind,
			&r.Body, &r.Segments, &r.MessageKind, &r.CreatedAt,
			&r.ContextMessageIds, &r.ResourceReferences,
		); err != nil {
			return nil, err
		}
		items = append(items, r)
	}
	return items, rows.Err()
}

func hrQueryLegacyRehearsal(ctx context.Context, conn *pgxpool.Conn, tenantID, actorID, agentID string) ([]store.ListSkillRehearsalSourcesRow, error) {
	rows, err := conn.Query(ctx, hrLegacyListSkillRehearsalSourcesSQL, tenantID, actorID, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []store.ListSkillRehearsalSourcesRow{}
	for rows.Next() {
		var r store.ListSkillRehearsalSourcesRow
		if err := rows.Scan(&r.RunID, &r.CreatedAt, &r.Status, &r.RoomID, &r.RoomName, &r.MessageID); err != nil {
			return nil, err
		}
		items = append(items, r)
	}
	return items, rows.Err()
}

func hrQueryPreparedRehearsal(
	ctx context.Context,
	conn *pgxpool.Conn,
	planCacheMode string,
	stmtName string,
	querySQL string,
	tenantID, actorID, agentID string,
	warmupRuns int,
) ([]store.ListSkillRehearsalSourcesRow, int64, int64, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+planCacheMode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return nil, 0, 0, fmt.Errorf("set plan_cache_mode=%s: %w", planCacheMode, err)
	}
	prepareSQL := fmt.Sprintf("PREPARE %s(text, text, text) AS %s", stmtName, querySQL)
	if _, err := conn.Exec(ctx, prepareSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return nil, 0, 0, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
	}()

	execSQL := fmt.Sprintf("EXECUTE %s(%s, %s, %s)", stmtName, quoteLiteral(tenantID), quoteLiteral(actorID), quoteLiteral(agentID))
	for range warmupRuns {
		rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
		if err != nil {
			return nil, 0, 0, fmt.Errorf("warmup %s (%s): %w", stmtName, planCacheMode, err)
		}
		for rows.Next() {
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, 0, 0, fmt.Errorf("warmup scan %s (%s): %w", stmtName, planCacheMode, err)
		}
		rows.Close()
	}

	rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
	if err != nil {
		return nil, 0, 0, fmt.Errorf("execute %s (%s): %w", stmtName, planCacheMode, err)
	}
	items := []store.ListSkillRehearsalSourcesRow{}
	for rows.Next() {
		var r store.ListSkillRehearsalSourcesRow
		if err := rows.Scan(&r.RunID, &r.CreatedAt, &r.Status, &r.RoomID, &r.RoomName, &r.MessageID); err != nil {
			rows.Close()
			return nil, 0, 0, err
		}
		items = append(items, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, 0, 0, err
	}
	rows.Close()

	var genericPlans, customPlans int64
	statsSQL := fmt.Sprintf("SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = %s", quoteLiteral(stmtName))
	if err := conn.QueryRow(ctx, statsSQL, pgx.QueryExecModeSimpleProtocol).Scan(&genericPlans, &customPlans); err != nil {
		return nil, 0, 0, fmt.Errorf("read pg_prepared_statements for %s: %w", stmtName, err)
	}
	return items, genericPlans, customPlans, nil
}

func TestHistoryAndRehearsalDifferentialParityPostgres(t *testing.T) {
	pool := hrSetupIsolatedPool(t, "hr_parity")
	ctx := t.Context()

	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;

INSERT INTO accounts(id, email, password_hash) VALUES
  ('acct_h1', 'h1@parity.invalid', 'h'),
  ('acct_h2', 'h2@parity.invalid', 'h'),
  ('acct_hb', 'hb@parity.invalid', 'h');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('h_a1', 'tenant_a', 'human', 'Human A1', 'acct_h1', NULL),
  ('h_a2', 'tenant_a', 'human', 'Human A2', 'acct_h2', NULL),
  ('h_b1', 'tenant_b', 'human', 'Human B1', 'acct_hb', NULL),
  ('ag_a1', 'tenant_a', 'agent', 'Agent A1', NULL, 'ag_a1'),
  ('ag_a2', 'tenant_a', 'agent', 'Agent A2', NULL, 'ag_a2'),
  ('ag_tie', 'tenant_a', 'agent', 'Agent Tie', NULL, 'ag_tie'),
  ('ag_single', 'tenant_a', 'agent', 'Agent Single', NULL, 'ag_single'),
  ('ag_cutoff200', 'tenant_a', 'agent', 'Agent Cutoff 200', NULL, 'ag_cutoff200'),
  ('ag_empty', 'tenant_a', 'agent', 'Agent Empty', NULL, 'ag_empty'),
  ('ag_b1', 'tenant_b', 'agent', 'Agent B1', NULL, 'ag_b1');

INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, computer_id, local_runtime_type, workspace_grant_id
) VALUES
  ('ag_a1', 'tenant_a', 'agm_a1', 'active', 'test', 'local/qwen', 'h_a1', 'general', 'c1', 'pi', 'g1'),
  ('ag_a2', 'tenant_a', 'agm_a2', 'active', 'test', 'local/qwen', 'h_a1', 'general', 'c1', 'pi', 'g1'),
  ('ag_tie', 'tenant_a', 'agm_tie', 'active', 'test', 'local/qwen', 'h_a1', 'general', 'c1', 'pi', 'g1'),
  ('ag_single', 'tenant_a', 'agm_single', 'active', 'test', 'local/qwen', 'h_a1', 'general', 'c1', 'pi', 'g1'),
  ('ag_cutoff200', 'tenant_a', 'agm_cutoff200', 'active', 'test', 'local/qwen', 'h_a1', 'general', 'c1', 'pi', 'g1'),
  ('ag_empty', 'tenant_a', 'agm_empty', 'active', 'test', 'local/qwen', 'h_a1', 'general', 'c1', 'pi', 'g1'),
  ('ag_b1', 'tenant_b', 'agm_b1', 'active', 'test', 'local/qwen', 'h_b1', 'general', 'c1', 'pi', 'g1');

-- Rooms covering live, left, deleted, deleting, archived, btw side-chats, task work rooms, and tenant_b.
INSERT INTO rooms(
  id, tenant_id, name, created_by_actor_id,
  deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id,
  archived_at, archived_by_actor_id, side_chat_kind, owner_human_actor_id, side_chat_of_room_id,
  memory_excluded, mute_notifications
) VALUES
  ('r_live',      'tenant_a', 'Live Room',     'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_left',      'tenant_a', 'Left Room',     'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_unauth',    'tenant_a', 'Unauth Room',   'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_deleted',   'tenant_a', 'Deleted Room',  'h_a1', now() - interval '2h', 'h_a1', now() - interval '1h', 'h_a1', NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_deleting',  'tenant_a', 'Deleting Room', 'h_a1', now() - interval '1m', 'h_a1', NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_archived',  'tenant_a', 'Archived Room', 'h_a1', NULL, NULL, NULL, NULL, now() - interval '1h', 'h_a1', 'standard', NULL, NULL, false, false),
  ('r_btw_h1',    'tenant_a', 'BTW H1',        'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'btw', 'h_a1', 'r_live', true, true),
  ('r_btw_h2',    'tenant_a', 'BTW H2',        'h_a2', NULL, NULL, NULL, NULL, NULL, NULL, 'btw', 'h_a2', 'r_live', true, true),
  ('r_task_ok',   'tenant_a', 'Task OK Room',  'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_task_left', 'tenant_a', 'Task Left Room','h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_task_coord','tenant_a', 'Task Coord Rm', 'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_task_asgn', 'tenant_a', 'Task Asgn Rm',  'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_task_part', 'tenant_a', 'Task Part Rm',  'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_task_stale','tenant_a', 'Task Stale Rm', 'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_task_multi','tenant_a', 'Task Multi Rm', 'h_a1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false),
  ('r_b_live',    'tenant_b', 'Tenant B Room', 'h_b1', NULL, NULL, NULL, NULL, NULL, NULL, 'standard', NULL, NULL, false, false);

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT format('r_tie_%s', lpad(c::text, 2, '0')), 'tenant_a', format('Tie Room %s', c), 'h_a1'
FROM generate_series(1, 20) c
UNION ALL
SELECT format('r_c200_%s', lpad(c::text, 2, '0')), 'tenant_a', format('Cutoff Room %s', c), 'h_a1'
FROM generate_series(1, 20) c;

-- Thread rooms covering every parent/thread leave-state combination.
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at, room_seq) VALUES
  ('m_root_live',     'tenant_a', 'r_live',     'h_a1', 'Root live',     '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:01Z', 1),
  ('m_root_live2',    'tenant_a', 'r_live',     'h_a1', 'Root live 2',   '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:01.5Z', 6),
  ('m_root_left',     'tenant_a', 'r_left',     'h_a1', 'Root left',     '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:02Z', 1),
  ('m_root_left2',    'tenant_a', 'r_left',     'h_a1', 'Root left 2',   '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:03Z', 2),
  ('m_root_left3',    'tenant_a', 'r_left',     'h_a1', 'Root left 3',   '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:03.2Z', 3),
  ('m_root_left4',    'tenant_a', 'r_left',     'h_a1', 'Root left 4',   '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:03.4Z', 4),
  ('m_root_deleting', 'tenant_a', 'r_deleting', 'h_a1', 'Root deleting', '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:04Z', 1),
  ('m_root_deleted',  'tenant_a', 'r_deleted',  'h_a1', 'Root deleted',  '[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:05Z', 1),
  ('m_root_deleted2', 'tenant_a', 'r_deleted',  'h_a1', 'Root deleted 2','[{"type":"text","content":"r"}]', 'conversation', '2026-03-01T00:00:05.5Z', 2);

INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_root_live',     'tenant_a', 'r_live',     1, 'message.created', 'h_a1', 'm_root_live',     '{}'),
  ('ev_root_live2',    'tenant_a', 'r_live',     6, 'message.created', 'h_a1', 'm_root_live2',    '{}'),
  ('ev_root_left',     'tenant_a', 'r_left',     1, 'message.created', 'h_a1', 'm_root_left',     '{}'),
  ('ev_root_left2',    'tenant_a', 'r_left',     2, 'message.created', 'h_a1', 'm_root_left2',    '{}'),
  ('ev_root_left3',    'tenant_a', 'r_left',     3, 'message.created', 'h_a1', 'm_root_left3',    '{}'),
  ('ev_root_left4',    'tenant_a', 'r_left',     4, 'message.created', 'h_a1', 'm_root_left4',    '{}'),
  ('ev_root_deleting', 'tenant_a', 'r_deleting', 1, 'message.created', 'h_a1', 'm_root_deleting', '{}'),
  ('ev_root_deleted',  'tenant_a', 'r_deleted',  1, 'message.created', 'h_a1', 'm_root_deleted',  '{}'),
  ('ev_root_deleted2', 'tenant_a', 'r_deleted',  2, 'message.created', 'h_a1', 'm_root_deleted2', '{}');

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES
  ('th_live',            'tenant_a', 'Live Thread',         'h_a1', 'r_live',     'm_root_live'),
  ('th_pa_tl',           'tenant_a', 'ParentActive ThLeft', 'h_a1', 'r_live',     'm_root_live2'),
  ('th_left_with_state', 'tenant_a', 'Left Thread State',   'h_a1', 'r_left',     'm_root_left'),
  ('th_left_no_state',   'tenant_a', 'Left Thread NoState', 'h_a1', 'r_left',     'm_root_left2'),
  ('th_left_active_row', 'tenant_a', 'Left Thread ActRow',  'h_a1', 'r_left',     'm_root_left3'),
  ('th_left_stale_ep',   'tenant_a', 'Left Thread StaleEp', 'h_a1', 'r_left',     'm_root_left4'),
  ('th_deleting_parent', 'tenant_a', 'Deleting Parent Th',  'h_a1', 'r_deleting', 'm_root_deleting'),
  ('th_deleted_parent',  'tenant_a', 'Deleted Parent Th',   'h_a1', 'r_deleted',  'm_root_deleted'),
  ('th_deleted_p_left',  'tenant_a', 'Deleted Parent Left', 'h_a1', 'r_deleted',  'm_root_deleted2');

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('r_live',            'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_live'),
  ('r_left',            'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_left'),
  ('r_archived',        'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_arch'),
  ('r_btw_h1',          'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_btw1'),
  ('r_btw_h2',          'tenant_a', 'h_a1',  'member', 'h_a2', 'ep_h1_btw2'),
  ('r_btw_h2',          'tenant_a', 'h_a2',  'owner',  'h_a2', 'ep_h2_btw2'),
  ('r_deleted',         'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_del'),
  ('r_deleting',        'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_deling'),
  ('th_deleted_parent', 'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_thdel'),
  ('th_deleted_p_left', 'tenant_a', 'h_a1',  'owner',  'h_a1', 'ep_h1_thdell'),
  ('r_live',            'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_live'),
  ('r_left',            'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_left'),
  ('r_deleted',         'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_del'),
  ('r_deleting',        'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_deling'),
  ('r_archived',        'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_arch'),
  ('r_task_ok',         'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_tok'),
  ('r_task_left',       'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_tleft'),
  ('r_task_multi',      'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_tmulti'),
  ('th_deleted_parent', 'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_thdel'),
  ('th_deleted_p_left', 'tenant_a', 'ag_a1', 'member', 'h_a1', 'ep_a1_thdell'),
  ('r_b_live',          'tenant_b', 'h_b1',  'owner',  'h_b1', 'ep_hb_live'),
  ('r_b_live',          'tenant_b', 'ag_b1', 'member', 'h_b1', 'ep_ab_live');

INSERT INTO room_member_states(room_id, actor_id, participation_epoch_id, left_at, left_room_seq) VALUES
  ('th_pa_tl',           'ag_a1', 'ep_a1_live',   now() - interval '5m', 2),
  ('th_pa_tl',           'h_a1',  'ep_h1_live',   now() - interval '5m', 2),
  ('r_left',             'ag_a1', 'ep_a1_left',   now() - interval '5m', 5),
  ('th_left_with_state', 'ag_a1', 'ep_a1_left',   now() - interval '5m', 2),
  ('th_left_active_row', 'ag_a1', 'ep_a1_left',   NULL, 0),
  ('th_left_stale_ep',   'ag_a1', 'ep_stale_old', now() - interval '5m', 2),
  ('th_deleted_p_left',  'ag_a1', 'ep_a1_thdell', now() - interval '5m', 1),
  ('r_task_left',        'ag_a1', 'ep_a1_tleft',  now() - interval '5m', 100),
  ('r_left',             'h_a1',  'ep_h1_left',   now() - interval '5m', 5);

-- Tasks covering every authorization path, including one task authorized by all 4 paths + origin link.
INSERT INTO work_items(
  id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id, state,
  task_execution_generation, task_execution_status, task_execution_revision,
  task_desired_control, task_control_revision, task_control_settled_revision,
  task_execution_updated_at, task_next_reconcile_at, task_lease_generation
) VALUES
  ('t_ok',    'tenant_a', 1, 'task', 'Task OK',    'h_a1', 'h_a1', 'in_progress', 1, 'idle', 1, 'run', 0, 0, now(), now(), 0),
  ('t_left',  'tenant_a', 2, 'task', 'Task Left',  'h_a1', 'h_a1', 'in_progress', 1, 'idle', 1, 'run', 0, 0, now(), now(), 0),
  ('t_coord', 'tenant_a', 3, 'task', 'Task Coord', 'h_a1', 'h_a1', 'in_progress', 1, 'idle', 1, 'run', 0, 0, now(), now(), 0),
  ('t_asgn',  'tenant_a', 4, 'task', 'Task Asgn',  'h_a1', 'h_a1', 'in_progress', 1, 'idle', 1, 'run', 0, 0, now(), now(), 0),
  ('t_part',  'tenant_a', 5, 'task', 'Task Part',  'h_a1', 'h_a1', 'in_progress', 1, 'idle', 1, 'run', 0, 0, now(), now(), 0),
  ('t_stale', 'tenant_a', 6, 'task', 'Task Stale', 'h_a1', 'h_a1', 'in_progress', 2, 'idle', 1, 'run', 0, 0, now(), now(), 0),
  ('t_multi', 'tenant_a', 7, 'task', 'Task Multi', 'h_a1', 'h_a1', 'in_progress', 1, 'idle', 1, 'run', 0, 0, now(), now(), 0);

INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id) VALUES
  ('t_ok',    'tenant_a', 'work',   'r_task_ok',    'h_a1'),
  ('t_left',  'tenant_a', 'work',   'r_task_left',  'h_a1'),
  ('t_coord', 'tenant_a', 'work',   'r_task_coord', 'h_a1'),
  ('t_asgn',  'tenant_a', 'work',   'r_task_asgn',  'h_a1'),
  ('t_part',  'tenant_a', 'work',   'r_task_part',  'h_a1'),
  ('t_stale', 'tenant_a', 'work',   'r_task_stale', 'h_a1'),
  ('t_multi', 'tenant_a', 'work',   'r_task_multi', 'h_a1'),
  ('t_multi', 'tenant_a', 'origin', 'r_live',       'h_a1');

INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id) VALUES
  ('t_asgn',  'tenant_a', 'ag_a1', 'h_a1'),
  ('t_multi', 'tenant_a', 'ag_a1', 'h_a1');

INSERT INTO task_execution_generations(
  task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash,
  coordinator_actor_id, coordinator_context_key
) VALUES
  ('t_ok',    'tenant_a', 1, 'ag_a2', '{}', decode(repeat('10', 32), 'hex'), 'ag_a2', 'ctx_coord_a2'),
  ('t_left',  'tenant_a', 1, 'ag_a2', '{}', decode(repeat('10', 32), 'hex'), 'ag_a2', 'ctx_coord_a2'),
  ('t_coord', 'tenant_a', 1, 'ag_a2', '{}', decode(repeat('10', 32), 'hex'), 'ag_a1', 'ctx_coord_a1'),
  ('t_asgn',  'tenant_a', 1, 'ag_a2', '{}', decode(repeat('10', 32), 'hex'), 'ag_a2', 'ctx_coord_a2'),
  ('t_part',  'tenant_a', 1, 'ag_a1', '{}', decode(repeat('10', 32), 'hex'), 'ag_a2', 'ctx_coord_a2'),
  ('t_stale', 'tenant_a', 1, 'ag_a1', '{}', decode(repeat('10', 32), 'hex'), 'ag_a1', 'ctx_coord_a1'),
  ('t_stale', 'tenant_a', 2, 'ag_a2', '{}', decode(repeat('10', 32), 'hex'), 'ag_a2', 'ctx_coord_a2'),
  ('t_multi', 'tenant_a', 1, 'ag_a1', '{}', decode(repeat('10', 32), 'hex'), 'ag_a1', 'ctx_coord_a1');

INSERT INTO task_execution_participants(
  task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref
) VALUES
  ('t_ok',    'tenant_a', 1, 'ag_a2', 'agm_a2', '{}'),
  ('t_left',  'tenant_a', 1, 'ag_a2', 'agm_a2', '{}'),
  ('t_coord', 'tenant_a', 1, 'ag_a2', 'agm_a2', '{}'),
  ('t_asgn',  'tenant_a', 1, 'ag_a2', 'agm_a2', '{}'),
  ('t_part',  'tenant_a', 1, 'ag_a1', 'agm_a1', '{}'),
  ('t_stale', 'tenant_a', 1, 'ag_a1', 'agm_a1', '{}'),
  ('t_stale', 'tenant_a', 2, 'ag_a2', 'agm_a2', '{}'),
  ('t_multi', 'tenant_a', 1, 'ag_a1', 'agm_a1', '{}');

INSERT INTO task_meta_inboxes(task_id, tenant_id, agent_actor_id, through_seq) VALUES
  ('t_coord', 'tenant_a', 'ag_a2', 2),
  ('t_part',  'tenant_a', 'ag_a1', 2),
  ('t_stale', 'tenant_a', 'ag_a1', 2);

INSERT INTO task_meta_callbacks(task_id, tenant_id, generation, coordinator_actor_id, coordinator_context_key, through_seq) VALUES
  ('t_coord', 'tenant_a', 1, 'ag_a1', 'ctx_coord_a1', 2),
  ('t_stale', 'tenant_a', 1, 'ag_a1', 'ctx_coord_a1', 2);

-- Messages covering every kind, timestamp tie, cutoff, context_message_ids, and document refs.
INSERT INTO messages(
  id, tenant_id, room_id, author_actor_id, body, segments, attachments, message_kind, notice,
  created_at, room_seq, context_message_ids, external_trigger, external_non_owner
) VALUES
  ('m_live_1',   'tenant_a', 'r_live', 'h_a1', 'Alpha Needle one', '[{"type":"document","content":"d","document_id":"doc_1"},{"type":"document","content":"d","document_id":"doc_2"}]', '[{"id":"att_1","document_id":"doc_1","document_version_id":"dv_1"},{"id":"att_2","document_id":"doc_3","document_version_id":"dv_2"}]', 'conversation', NULL, '2026-03-02T00:00:00Z', 2, ARRAY['m_root_live'], false, false),
  ('m_live_2',   'tenant_a', 'r_live', 'ag_a1', 'Alpha needle tie', '[{"type":"text","content":"t"}]', '[]', 'agent_runtime', NULL, '2026-03-02T00:00:00Z', 3, ARRAY['m_live_1','m_root_live'], false, false),
  ('m_live_notice','tenant_a','r_live','h_a1', 'Room notice needle', '[{"type":"text","content":"n"}]', '[]', 'room_notice', '{"type":"member_added"}'::jsonb, '2026-03-02T00:00:01Z', 4, '{}', false, false),
  ('m_live_noev','tenant_a', 'r_live', 'h_a1', 'Unpublished needle', '[{"type":"text","content":"u"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:02Z', NULL, '{}', false, false),
  ('m_live_ext', 'tenant_a', 'r_live', 'h_a1', 'External trigger msg', '[{"type":"text","content":"e"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:03Z', 5, '{}', true, false),
  ('m_left_ok',  'tenant_a', 'r_left', 'h_a1', 'Left visible needle', '[{"type":"text","content":"ok"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:04Z', 5, '{}', false, false),
  ('m_left_hi',  'tenant_a', 'r_left', 'h_a1', 'Left hidden needle',  '[{"type":"text","content":"hi"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:05Z', 6, '{}', false, false),
  ('m_th_live',  'tenant_a', 'th_live', 'h_a1', 'Thread live needle', '[{"type":"text","content":"tl"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:06Z', 1, '{}', false, false),
  ('m_th_pa_lo', 'tenant_a', 'th_pa_tl', 'h_a1', 'ParentActive ThreadLeft seq2 needle', '[{"type":"text","content":"pa2"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:06.1Z', 2, '{}', false, false),
  ('m_th_pa_hi', 'tenant_a', 'th_pa_tl', 'h_a1', 'ParentActive ThreadLeft seq4 needle', '[{"type":"text","content":"pa4"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:06.2Z', 4, '{}', false, false),
  ('m_th_lo',    'tenant_a', 'th_left_with_state', 'h_a1', 'Thread left ok needle', '[{"type":"text","content":"tlo"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:07Z', 2, '{}', false, false),
  ('m_th_hi',    'tenant_a', 'th_left_with_state', 'h_a1', 'Thread left hi needle', '[{"type":"text","content":"thi"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:08Z', 3, '{}', false, false),
  ('m_th_nost',  'tenant_a', 'th_left_no_state',   'h_a1', 'Thread nostate needle', '[{"type":"text","content":"tns"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:09Z', 1, '{}', false, false),
  ('m_th_actr',  'tenant_a', 'th_left_active_row', 'h_a1', 'Thread actrow needle',  '[{"type":"text","content":"tar"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:09.2Z', 1, '{}', false, false),
  ('m_th_stle',  'tenant_a', 'th_left_stale_ep',   'h_a1', 'Thread staleep needle', '[{"type":"text","content":"tse"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:09.4Z', 1, '{}', false, false),
  ('m_th_deling','tenant_a', 'th_deleting_parent', 'h_a1', 'Thread deling needle',  '[{"type":"text","content":"tdg"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:10Z', 1, '{}', false, false),
  ('m_th_delp',  'tenant_a', 'th_deleted_parent',  'h_a1', 'Thread delp needle',    '[{"type":"text","content":"tdp"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:11Z', 1, '{}', false, false),
  ('m_th_dpl_lo','tenant_a', 'th_deleted_p_left',  'h_a1', 'Thread delpleft1 needle','[{"type":"text","content":"dpl1"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:11.2Z', 1, '{}', false, false),
  ('m_th_dpl_hi','tenant_a', 'th_deleted_p_left',  'h_a1', 'Thread delpleft2 needle','[{"type":"text","content":"dpl2"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:11.4Z', 2, '{}', false, false),
  ('m_tok',      'tenant_a', 'r_task_ok',    'h_a1', 'Task ok needle',    '[{"type":"text","content":"tok"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:12Z', 1, '{}', false, false),
  ('m_tleft',    'tenant_a', 'r_task_left',  'h_a1', 'Task left needle',  '[{"type":"text","content":"tlf"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:13Z', 1, '{}', false, false),
  ('m_tcoord',   'tenant_a', 'r_task_coord', 'h_a1', 'Task coord needle', '[{"type":"text","content":"tcd"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:14Z', 1, '{}', false, false),
  ('m_tasgn',    'tenant_a', 'r_task_asgn',  'h_a1', 'Task asgn needle',  '[{"type":"text","content":"tas"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:15Z', 1, '{}', false, false),
  ('m_tpart',    'tenant_a', 'r_task_part',  'h_a1', 'Task part needle',  '[{"type":"text","content":"tpt"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:16Z', 1, '{}', false, false),
  ('m_tstale',   'tenant_a', 'r_task_stale', 'h_a1', 'Task stale needle', '[{"type":"text","content":"tst"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:17Z', 1, '{}', false, false),
  ('m_tmulti',   'tenant_a', 'r_task_multi', 'h_a1', 'Task multi needle', '[{"type":"text","content":"tmu"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:17.5Z', 1, '{}', false, false),
  ('m_dup_ev',   'tenant_a', 'r_live',       'h_a1', 'Dup event needle',  '[{"type":"text","content":"dup"}]', '[]', 'conversation', NULL, '2026-03-02T00:00:17.8Z', 7, '{}', false, false),
  ('m_unauth',   'tenant_a', 'r_unauth',     'h_a1', 'Unauth needle',     '[{"type":"text","content":"un"}]',  '[]', 'conversation', NULL, '2026-03-02T00:00:18Z', 1, '{}', false, false),
  ('m_arch',     'tenant_a', 'r_archived',   'h_a1', 'Archived needle',   '[{"type":"text","content":"ar"}]',  '[]', 'conversation', NULL, '2026-03-02T00:00:19Z', 1, '{}', false, false),
  ('m_btw1',     'tenant_a', 'r_btw_h1',     'h_a1', 'BTW own msg',       '[{"type":"text","content":"b1"}]',  '[]', 'conversation', NULL, '2026-03-02T00:00:20Z', 1, '{}', false, false),
  ('m_btw2',     'tenant_a', 'r_btw_h2',     'h_a1', 'BTW other msg',     '[{"type":"text","content":"b2"}]',  '[]', 'conversation', NULL, '2026-03-02T00:00:21Z', 1, '{}', false, false),
  ('m_b_live',   'tenant_b', 'r_b_live',     'h_b1', 'Tenant B needle',   '[{"type":"text","content":"tb"}]',  '[]', 'conversation', NULL, '2026-03-02T00:00:22Z', 1, '{}', false, false);

INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload)
SELECT 'ev_' || id, tenant_id, room_id, room_seq, 'message.created', author_actor_id, id, '{}'
FROM messages
WHERE room_seq IS NOT NULL AND id NOT LIKE 'm_root_%'
UNION ALL
VALUES ('ev_m_dup_ev_2', 'tenant_a', 'r_live', 8, 'message.created', 'h_a1', 'm_dup_ev', '{}'::jsonb);

INSERT INTO task_meta_messages(id, tenant_id, task_id, agent_actor_id, meta_seq, author_actor_id, body, segments, created_at, source) VALUES
  ('tmm_coord', 'tenant_a', 't_coord', 'ag_a2', 1, 'h_a1', 'Meta coord needle', '[{"type":"document","content":"m","document_id":"doc_m1"},{"type":"document","content":"m","document_id":"doc_m1"}]', '2026-03-02T00:01:00Z', 'message'),
  ('tmm_part',  'tenant_a', 't_part',  'ag_a1', 1, 'h_a1', 'Meta part needle',  '[{"type":"text","content":"mp"}]', '2026-03-02T00:01:01Z', 'message'),
  ('tmm_stale', 'tenant_a', 't_stale', 'ag_a1', 1, 'h_a1', 'Meta stale needle', '[{"type":"text","content":"ms"}]', '2026-03-02T00:01:02Z', 'message');

INSERT INTO task_meta_callback_messages(id, task_id, tenant_id, generation, meta_seq, author_actor_id, body, segments, created_at) VALUES
  ('tmc_coord', 't_coord', 'tenant_a', 1, 1, 'ag_a2', 'Callback coord needle', '[{"type":"document","content":"c","document_id":"doc_c1"}]', '2026-03-02T00:02:00Z'),
  ('tmc_stale', 't_stale', 'tenant_a', 1, 1, 'ag_a1', 'Callback stale needle', '[{"type":"text","content":"cs"}]', '2026-03-02T00:02:01Z');

-- Skill rehearsal contexts and runs covering >12 overflow, repeated-timestamp 12/200 boundaries,
-- single-context skew, parent-active/thread-left, tainted/queued/null-room, btw/archived/left/thread, dup invocationMessageIds.
INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
) VALUES
  ('ctx_r_live',  'tenant_a', 'ag_a1',     'agm_a1',     'meta', 'active', 'r_live',    'ep_a1_live', 'collaboration'),
  ('ctx_r_left',  'tenant_a', 'ag_a1',     'agm_a1',     'meta', 'active', 'r_left',    'ep_a1_left', 'collaboration'),
  ('ctx_r_arch',  'tenant_a', 'ag_a1',     'agm_a1',     'meta', 'active', 'r_archived','ep_a1_arch', 'collaboration'),
  ('ctx_r_btw1',  'tenant_a', 'ag_a1',     'agm_a1',     'meta', 'active', 'r_btw_h1',  'ep_a1_live', 'collaboration'),
  ('ctx_r_btw2',  'tenant_a', 'ag_a1',     'agm_a1',     'meta', 'active', 'r_btw_h2',  'ep_a1_live', 'collaboration'),
  ('ctx_single',  'tenant_a', 'ag_single', 'agm_single', 'meta', 'active', 'r_live',    'ep_h1_live', 'collaboration'),
  ('ctx_r_b',     'tenant_b', 'ag_b1',     'agm_b1',     'meta', 'active', 'r_b_live',  'ep_ab_live', 'collaboration')
UNION ALL
SELECT format('ctx_tie_%s', lpad(c::text, 2, '0')), 'tenant_a', 'ag_tie', 'agm_tie', 'meta', 'active', format('r_tie_%s', lpad(c::text, 2, '0')), format('ep_tie_%s', c), 'collaboration'
FROM generate_series(1, 20) c
UNION ALL
SELECT format('ctx_c200_%s', lpad(c::text, 2, '0')), 'tenant_a', 'ag_cutoff200', 'agm_cutoff200', 'meta', 'active', format('r_c200_%s', lpad(c::text, 2, '0')), format('ep_c200_%s', c), 'collaboration'
FROM generate_series(1, 20) c;

-- 25 runs in ctx_r_live, 6 special runs (including th_pa_tl), 505 same-timestamp runs for ag_tie (crossing 12th and 200th),
-- 260 single-context runs for ag_single, and 221 runs across 20 contexts for ag_cutoff200 where ONLY global rank 200
-- (run_c200_z_in_200, position #31 in overflowing ctx_c200_01) and rank 201 (run_c200_a_out_201, position #10 in ctx_c200_02)
-- share an identical timestamp and are eligible in r_live while ranks 1..199 and 202..221 occupy r_archived.
INSERT INTO agent_local_runs(
  run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at,
  attempt_count, status_room_id, external_taint
)
SELECT
  format('run_live_%s', lpad(i::text, 2, '0')),
  'ctx_r_live',
  CASE WHEN i = 25 THEN 'running' WHEN i % 3 = 0 THEN 'failed' WHEN i % 5 = 0 THEN 'canceled' ELSE 'succeeded' END,
  CASE WHEN i = 25 THEN NULL ELSE '{"type":"succeeded"}'::jsonb END,
  timestamptz '2026-03-03T00:00:00Z' + (i * interval '1 minute'),
  timestamptz '2026-03-03T00:00:01Z' + (i * interval '1 minute'),
  timestamptz '2026-03-03T00:00:00Z' + (i * interval '1 minute'),
  CASE WHEN i = 25 THEN NULL ELSE timestamptz '2026-03-03T00:00:01Z' + (i * interval '1 minute') END,
  1,
  CASE WHEN i = 24 THEN NULL WHEN i = 22 THEN 'th_live' ELSE 'r_live' END,
  CASE WHEN i = 23 THEN '{"reason":"tainted"}'::jsonb ELSE NULL END
FROM generate_series(1, 25) i
UNION ALL
VALUES
  ('run_left',  'ctx_r_left', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-03-03T01:00:00Z', timestamptz '2026-03-03T01:00:01Z', timestamptz '2026-03-03T01:00:00Z', timestamptz '2026-03-03T01:00:01Z', 1, 'r_left',            NULL::jsonb),
  ('run_arch',  'ctx_r_arch', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-03-03T01:01:00Z', timestamptz '2026-03-03T01:01:01Z', timestamptz '2026-03-03T01:01:00Z', timestamptz '2026-03-03T01:01:01Z', 1, 'r_archived',        NULL::jsonb),
  ('run_btw1',  'ctx_r_btw1', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-03-03T01:02:00Z', timestamptz '2026-03-03T01:02:01Z', timestamptz '2026-03-03T01:02:00Z', timestamptz '2026-03-03T01:02:01Z', 1, 'r_btw_h1',          NULL::jsonb),
  ('run_btw2',  'ctx_r_btw2', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-03-03T01:03:00Z', timestamptz '2026-03-03T01:03:01Z', timestamptz '2026-03-03T01:03:00Z', timestamptz '2026-03-03T01:03:01Z', 1, 'r_btw_h2',          NULL::jsonb),
  ('run_thdel', 'ctx_r_live', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-03-03T01:04:00Z', timestamptz '2026-03-03T01:04:01Z', timestamptz '2026-03-03T01:04:00Z', timestamptz '2026-03-03T01:04:01Z', 1, 'th_deleted_parent', NULL::jsonb),
  ('run_patl',  'ctx_r_live', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-03-03T01:05:00Z', timestamptz '2026-03-03T01:05:01Z', timestamptz '2026-03-03T01:05:00Z', timestamptz '2026-03-03T01:05:01Z', 1, 'th_pa_tl',          NULL::jsonb),
  ('run_c200_z_in_200',  'ctx_c200_01', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-06-01T00:00:00Z', timestamptz '2026-06-01T00:00:01Z', timestamptz '2026-06-01T00:00:00Z', timestamptz '2026-06-01T00:00:01Z', 1, 'r_live', NULL::jsonb),
  ('run_c200_a_out_201', 'ctx_c200_02', 'succeeded', '{"type":"succeeded"}'::jsonb, timestamptz '2026-06-01T00:00:00Z', timestamptz '2026-06-01T00:00:01Z', timestamptz '2026-06-01T00:00:00Z', timestamptz '2026-06-01T00:00:01Z', 1, 'r_live', NULL::jsonb)
UNION ALL
SELECT format('z_tie_c01_%s', lpad(i::text, 3, '0')), 'ctx_tie_01',
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-05-01T00:00:00Z', timestamptz '2026-05-01T00:00:01Z',
       timestamptz '2026-05-01T00:00:00Z', timestamptz '2026-05-01T00:00:01Z',
       1, 'r_live', NULL::jsonb
FROM generate_series(1, 30) i
UNION ALL
SELECT format('m_tie_%s_c%s', lpad(i::text, 3, '0'), lpad(c::text, 2, '0')), format('ctx_tie_%s', lpad(c::text, 2, '0')),
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-05-01T00:00:00Z', timestamptz '2026-05-01T00:00:01Z',
       timestamptz '2026-05-01T00:00:00Z', timestamptz '2026-05-01T00:00:01Z',
       1, 'r_live', NULL::jsonb
FROM generate_series(2, 20) c CROSS JOIN generate_series(1, 25) i
UNION ALL
SELECT format('run_single_%s', lpad(i::text, 3, '0')), 'ctx_single',
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-04-01T00:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-04-01T00:00:01Z' + (i * interval '1 second'),
       timestamptz '2026-04-01T00:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-04-01T00:00:01Z' + (i * interval '1 second'),
       1, 'r_live', NULL::jsonb
FROM generate_series(1, 260) i
UNION ALL
-- ag_cutoff200: 30 runs in ctx_c200_01 (ranks 1..30), 9x18=162 runs in ctx_c200_02..19 (ranks 31..192),
-- 7 runs in ctx_c200_20 (ranks 193..199), plus 20 older tail runs (ranks 202..221) so probe1 fills 200 rows.
SELECT format('run_c200_top01_%s', lpad(i::text, 2, '0')), 'ctx_c200_01',
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-06-02T00:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-06-02T00:00:01Z' + (i * interval '1 second'),
       timestamptz '2026-06-02T00:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-06-02T00:00:01Z' + (i * interval '1 second'),
       1, 'r_archived', NULL::jsonb
FROM generate_series(1, 30) i
UNION ALL
SELECT format('run_c200_mid_%s_%s', lpad(c::text, 2, '0'), lpad(i::text, 2, '0')), format('ctx_c200_%s', lpad(c::text, 2, '0')),
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-06-01T12:00:00Z' + ((c * 100 + i) * interval '1 second'),
       timestamptz '2026-06-01T12:00:01Z' + ((c * 100 + i) * interval '1 second'),
       timestamptz '2026-06-01T12:00:00Z' + ((c * 100 + i) * interval '1 second'),
       timestamptz '2026-06-01T12:00:01Z' + ((c * 100 + i) * interval '1 second'),
       1, 'r_archived', NULL::jsonb
FROM generate_series(2, 19) c CROSS JOIN generate_series(1, 9) i
UNION ALL
SELECT format('run_c200_c20_hi_%s', lpad(i::text, 2, '0')), 'ctx_c200_20',
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-06-01T06:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-06-01T06:00:01Z' + (i * interval '1 second'),
       timestamptz '2026-06-01T06:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-06-01T06:00:01Z' + (i * interval '1 second'),
       1, 'r_archived', NULL::jsonb
FROM generate_series(1, 7) i
UNION ALL
SELECT format('run_c200_old_%s', lpad(c::text, 2, '0')), format('ctx_c200_%s', lpad(c::text, 2, '0')),
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-05-15T00:00:00Z' + (c * interval '1 second'),
       timestamptz '2026-05-15T00:00:01Z' + (c * interval '1 second'),
       timestamptz '2026-05-15T00:00:00Z' + (c * interval '1 second'),
       timestamptz '2026-05-15T00:00:01Z' + (c * interval '1 second'),
       1, 'r_archived', NULL::jsonb
FROM generate_series(3, 19) c
UNION ALL
SELECT format('run_c200_c20_old_%s', lpad(i::text, 2, '0')), 'ctx_c200_20',
       'succeeded', '{"type":"succeeded"}'::jsonb,
       timestamptz '2026-05-15T00:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-05-15T00:00:01Z' + (i * interval '1 second'),
       timestamptz '2026-05-15T00:00:00Z' + (i * interval '1 second'),
       timestamptz '2026-05-15T00:00:01Z' + (i * interval '1 second'),
       1, 'r_archived', NULL::jsonb
FROM generate_series(1, 3) i;

INSERT INTO agent_runtime_inputs(
  context_key, input_id, input_sequence, payload, payload_hash,
  source_kind, source_message_id, source_inbox_id, status
)
SELECT
  'ctx_r_live', format('inp_live_%s', i), i,
  CASE
    WHEN i = 20 THEN '{"invocationMessageIds":["m_live_1","m_live_1","m_root_live","m_live_2","m_live_ext"]}'::jsonb
    WHEN i = 19 THEN '{"invocationMessageIds":"not_an_array"}'::jsonb
    ELSE '{}'::jsonb
  END,
  decode(repeat('33', 32), 'hex'),
  CASE WHEN i = 18 THEN 'internal' ELSE 'inbox' END,
  CASE WHEN i = 22 THEN 'm_th_live' WHEN i = 21 THEN NULL ELSE 'm_live_1' END,
  'room:r_live', 'handled'
FROM generate_series(1, 25) i
UNION ALL
VALUES
  ('ctx_r_left', 'inp_left',  1,  '{}'::jsonb, decode(repeat('33', 32), 'hex'), 'inbox', 'm_left_ok',  'room:r_left',            'handled'),
  ('ctx_r_arch', 'inp_arch',  1,  '{}'::jsonb, decode(repeat('33', 32), 'hex'), 'inbox', 'm_arch',     'room:r_archived',        'handled'),
  ('ctx_r_btw1', 'inp_btw1',  1,  '{}'::jsonb, decode(repeat('33', 32), 'hex'), 'inbox', 'm_btw1',     'room:r_btw_h1',          'handled'),
  ('ctx_r_btw2', 'inp_btw2',  1,  '{}'::jsonb, decode(repeat('33', 32), 'hex'), 'inbox', 'm_btw2',     'room:r_btw_h2',          'handled'),
  ('ctx_r_live', 'inp_thdel', 99, '{}'::jsonb, decode(repeat('33', 32), 'hex'), 'inbox', 'm_th_delp',  'thread:th_deleted_parent','handled'),
  ('ctx_r_live', 'inp_patl',  100,'{}'::jsonb, decode(repeat('33', 32), 'hex'), 'inbox', 'm_th_pa_hi', 'thread:th_pa_tl',        'handled')
UNION ALL
SELECT context_key, 'inp_' || run_id, row_number() OVER (PARTITION BY context_key ORDER BY run_id),
       '{}'::jsonb, decode(repeat('33', 32), 'hex'), 'inbox',
       CASE WHEN status_room_id = 'r_archived' THEN 'm_arch' ELSE 'm_live_1' END,
       'room:' || status_room_id, 'handled'
FROM agent_local_runs
WHERE context_key LIKE 'ctx_tie_%' OR context_key = 'ctx_single' OR context_key LIKE 'ctx_c200_%';

INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal)
SELECT format('run_live_%s', lpad(i::text, 2, '0')), 'ctx_r_live', format('inp_live_%s', i), 'initial', 0
FROM generate_series(1, 25) i
UNION ALL
VALUES
  ('run_left',  'ctx_r_left', 'inp_left',  'initial', 0),
  ('run_arch',  'ctx_r_arch', 'inp_arch',  'initial', 0),
  ('run_btw1',  'ctx_r_btw1', 'inp_btw1',  'initial', 0),
  ('run_btw2',  'ctx_r_btw2', 'inp_btw2',  'initial', 0),
  ('run_thdel', 'ctx_r_live', 'inp_thdel', 'initial', 0),
  ('run_patl',  'ctx_r_live', 'inp_patl',  'initial', 0)
UNION ALL
SELECT run_id, context_key, 'inp_' || run_id, 'initial', 0
FROM agent_local_runs
WHERE context_key LIKE 'ctx_tie_%' OR context_key = 'ctx_single' OR context_key LIKE 'ctx_c200_%';

COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed parity dataset: %v", err)
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "SET plan_cache_mode = default", pgx.QueryExecModeSimpleProtocol)
		conn.Release()
	}()

	queries := store.New(conn)
	zeroTime := pgtype.Timestamptz{Time: time.Unix(0, 0).UTC(), Valid: true}
	tieTime := pgtype.Timestamptz{Time: time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC), Valid: true}

	// Verify baseline authoritative visibility functions for every parent/thread leave-state combination.
	for _, visCase := range []struct {
		inboxID  string
		wantRead bool
		wantSeq  int64
	}{
		{"thread:th_pa_tl", true, 9223372036854775807},
		{"thread:th_left_with_state", true, 2},
		{"thread:th_left_no_state", true, 0},
		{"thread:th_left_active_row", true, 0},
		{"thread:th_left_stale_ep", true, 0},
		{"thread:th_deleted_parent", true, 9223372036854775807},
		{"thread:th_deleted_p_left", true, 1},
		{"thread:th_deleting_parent", false, 0},
	} {
		var canRead bool
		var visThrough int64
		if err := conn.QueryRow(ctx,
			"SELECT actor_can_read_inbox('tenant_a', 'ag_a1', $1), actor_inbox_visible_through('tenant_a', 'ag_a1', $1)",
			visCase.inboxID,
		).Scan(&canRead, &visThrough); err != nil {
			t.Fatalf("query authoritative visibility for %s: %v", visCase.inboxID, err)
		}
		if canRead != visCase.wantRead || visThrough != visCase.wantSeq {
			t.Fatalf("authoritative visibility(%s) = (%v, %d), want (%v, %d)",
				visCase.inboxID, canRead, visThrough, visCase.wantRead, visCase.wantSeq)
		}
	}

	// Verify task execution fixture satisfies real FK and unique constraints
	// (task_execution_generations_result_participant_fk) without altering ag_a1's 4 isolated auth paths.
	var missingResultParticipants int
	if err := conn.QueryRow(ctx, `
		SELECT count(*)
		FROM task_execution_generations g
		WHERE NOT EXISTS (
			SELECT 1
			FROM task_execution_participants p
			WHERE p.task_id = g.task_id
			  AND p.tenant_id = g.tenant_id
			  AND p.generation = g.generation
			  AND p.actor_id = g.result_agent_actor_id
		)`).Scan(&missingResultParticipants); err != nil {
		t.Fatalf("check task_execution_generations_result_participant_fk: %v", err)
	}
	if missingResultParticipants != 0 {
		t.Fatalf("fixture has %d task_execution_generations rows missing result_agent_actor_id in task_execution_participants", missingResultParticipants)
	}
	for _, authPath := range []struct {
		taskID             string
		wantMember         bool
		wantParticipating  bool
		wantAssigned       bool
		wantCoordinator    bool
		wantParticipant    bool
		wantCanReadForAgA1 bool
	}{
		{"t_ok", true, true, false, false, false, true},
		{"t_left", true, false, false, false, false, false},
		{"t_asgn", false, true, true, false, false, true},
		{"t_coord", false, true, false, true, false, true},
		{"t_part", false, true, false, false, true, true},
		{"t_multi", true, true, true, true, true, true},
	} {
		var isMem, isParting, isAsgn, isCoord, isPart, canRead bool
		if err := conn.QueryRow(ctx, `
			SELECT
				EXISTS(SELECT 1 FROM active_room_members m JOIN work_item_room_links l ON l.room_id = m.room_id AND l.work_item_id = $1 AND l.link_type = 'work' WHERE m.actor_id = 'ag_a1'),
				room_actor_participating((SELECT room_id FROM work_item_room_links WHERE work_item_id = $1 AND link_type = 'work'), 'ag_a1'),
				EXISTS(SELECT 1 FROM work_item_assignments a WHERE a.work_item_id = $1 AND a.actor_id = 'ag_a1'),
				EXISTS(SELECT 1 FROM task_execution_generations g JOIN work_items wi ON wi.id = g.task_id AND wi.task_execution_generation = g.generation WHERE g.task_id = $1 AND g.coordinator_actor_id = 'ag_a1'),
				EXISTS(SELECT 1 FROM task_execution_participants p JOIN work_items wi ON wi.id = p.task_id AND wi.task_execution_generation = p.generation WHERE p.task_id = $1 AND p.actor_id = 'ag_a1'),
				actor_can_read_inbox('tenant_a', 'ag_a1', 'task:' || $1)`,
			authPath.taskID,
		).Scan(&isMem, &isParting, &isAsgn, &isCoord, &isPart, &canRead); err != nil {
			t.Fatalf("verify 4-path fixture isolation for %s: %v", authPath.taskID, err)
		}
		if isMem != authPath.wantMember || isParting != authPath.wantParticipating ||
			isAsgn != authPath.wantAssigned || isCoord != authPath.wantCoordinator ||
			isPart != authPath.wantParticipant || canRead != authPath.wantCanReadForAgA1 {
			t.Fatalf("task %s ag_a1 auth-path fixture drifted: got (mem=%v,parting=%v,asgn=%v,coord=%v,part=%v,read=%v), want (%v,%v,%v,%v,%v,%v)",
				authPath.taskID, isMem, isParting, isAsgn, isCoord, isPart, canRead,
				authPath.wantMember, authPath.wantParticipating, authPath.wantAssigned, authPath.wantCoordinator, authPath.wantParticipant, authPath.wantCanReadForAgA1)
		}
	}

	// Verify exported sqlc parameter struct field order matches baseline ($1..$8).
	paramsType := reflect.TypeOf(store.ReadUnscopedAgentHistoryMessagesParams{})
	wantParamFields := []string{"TenantID", "ActorID", "MessageID", "MessageIds", "Query", "CursorID", "CursorTime", "PageLimit"}
	gotParamFields := make([]string, paramsType.NumField())
	for i := range paramsType.NumField() {
		gotParamFields[i] = paramsType.Field(i).Name
	}
	if !slices.Equal(gotParamFields, wantParamFields) {
		t.Fatalf("ReadUnscopedAgentHistoryMessagesParams field order = %v, want %v", gotParamFields, wantParamFields)
	}

	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		t.Run(mode, func(t *testing.T) {
			if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("set plan_cache_mode=%s: %v", mode, err)
			}

			// 1. ListAgentHistoryInboxes parity across agent, human, empty, multi-path task dedup, and cross-tenant actors.
			for _, tc := range []struct {
				name     string
				tenantID string
				actorID  string
			}{
				{"agent_all_branches", "tenant_a", "ag_a1"},
				{"agent_coordinator_other", "tenant_a", "ag_a2"},
				{"human_excludes_meta", "tenant_a", "h_a1"},
				{"empty_agent", "tenant_a", "ag_empty"},
				{"cross_tenant_agent", "tenant_a", "ag_b1"},
				{"tenant_b_agent", "tenant_b", "ag_b1"},
			} {
				got, err := queries.ListAgentHistoryInboxes(ctx, store.ListAgentHistoryInboxesParams{
					TenantID: tc.tenantID,
					ActorID:  tc.actorID,
				})
				if err != nil {
					t.Fatalf("ListAgentHistoryInboxes(%s): %v", tc.name, err)
				}
				want, err := hrQueryLegacyInboxes(ctx, conn, tc.tenantID, tc.actorID)
				if err != nil {
					t.Fatalf("legacy ListAgentHistoryInboxes(%s): %v", tc.name, err)
				}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("ListAgentHistoryInboxes(%s) mismatch:\n  got:  %+v\n  want: %+v", tc.name, got, want)
				}
				if tc.name == "agent_all_branches" {
					multiTaskCount := 0
					for _, row := range got {
						if row.InboxID == "task:t_multi" {
							multiTaskCount++
						}
					}
					if multiTaskCount != 1 {
						t.Fatalf("ListAgentHistoryInboxes(%s) expected exactly 1 task:t_multi row across 4 auth paths, got %d", tc.name, multiTaskCount)
					}
				}
			}

			// 2. ReadUnscopedAgentHistoryMessages parity across direct ID, batch IDs, search, browse, cursor, multiplicity, and isolation.
			unscopedCases := []struct {
				name   string
				params store.ReadUnscopedAgentHistoryMessagesParams
			}{
				{"single_room_msg", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_live_1", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_thread_msg", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_live", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_parent_active_thread_left_seq2", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_pa_lo", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_parent_active_thread_left_seq4", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_pa_hi", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_deleted_parent_thread", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_delp", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_deleted_parent_thread_left_ok", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_dpl_lo", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_deleted_parent_thread_left_hi", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_dpl_hi", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_deleting_parent_thread_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_deling", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_left_room_before_cutoff", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_left_ok", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_left_room_after_cutoff", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_left_hi", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_left_thread_before_cutoff", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_lo", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_left_thread_after_cutoff", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_hi", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_left_thread_missing_state_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_nost", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_left_thread_active_row_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_actr", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_left_thread_stale_epoch_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_th_stle", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_task_work_room_left_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_tleft", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_task_multi_auth_allowed", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_tmulti", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_dup_room_event_multiplicity", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_dup_ev", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_task_coord_allowed", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_tcoord", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_meta_and_human_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "h_a1", MessageID: "tmm_part", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_meta_agent_allowed", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "tmm_coord", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_taskmeta_allowed", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "tmc_coord", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_taskmeta_stale_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "tmc_stale", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_notice_and_unpublished", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_live_notice", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"single_cross_tenant_denied", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_b_live", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"both_message_id_and_ids_match", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_live_1", MessageIds: []string{"m_live_1", "m_live_2"}, CursorTime: zeroTime, PageLimit: 5}},
				{"both_message_id_and_ids_disjoint", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageID: "m_live_1", MessageIds: []string{"m_live_2"}, CursorTime: zeroTime, PageLimit: 5}},
				{"batch_ids_plus_query_and_dups", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{"m_th_pa_lo", "m_th_pa_hi", "m_th_lo", "m_th_hi", "m_th_nost", "m_th_actr", "m_th_stle", "m_th_dpl_lo", "m_th_dpl_hi", "m_dup_ev", "m_dup_ev", "m_tmulti"}, Query: "needle", CursorTime: zeroTime, PageLimit: 50}},
				{"batch_mixed_all_inbox_kinds", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{"m_live_1", "m_live_1", "m_live_2", "m_live_noev", "m_left_ok", "m_left_hi", "m_th_live", "m_th_pa_lo", "m_th_pa_hi", "m_th_delp", "m_th_dpl_lo", "m_th_dpl_hi", "m_tok", "m_tleft", "m_tcoord", "m_tasgn", "m_tpart", "m_tstale", "m_tmulti", "m_dup_ev", "m_unauth", "tmm_coord", "tmm_part", "tmm_stale", "tmc_coord", "tmc_stale", "m_b_live"}, CursorTime: zeroTime, PageLimit: 50}},
				{"nil_message_ids_slice", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: nil, Query: "needle", CursorTime: zeroTime, PageLimit: 50}},
				{"search_agent_all_canonical", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{}, Query: "NEEDLE", CursorTime: zeroTime, PageLimit: 50}},
				{"search_zero_match", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{}, Query: "no_such_token_xyz", CursorTime: zeroTime, PageLimit: 20}},
				{"search_human", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "h_a1", MessageIds: []string{}, Query: "needle", CursorTime: zeroTime, PageLimit: 50}},
				{"search_empty_actor", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_empty", MessageIds: []string{}, Query: "needle", CursorTime: zeroTime, PageLimit: 20}},
				{"search_cursor_timestamp_tie", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{}, Query: "alpha", CursorID: "m_live_2", CursorTime: tieTime, PageLimit: 10}},
				{"browse_unscoped_first_page", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 5}},
				{"browse_unscoped_full_page", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 100}},
				{"browse_unscoped_limit_zero", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 0}},
				{"browse_unscoped_cursor_tie", store.ReadUnscopedAgentHistoryMessagesParams{TenantID: "tenant_a", ActorID: "ag_a1", MessageIds: []string{}, CursorID: "m_live_2", CursorTime: tieTime, PageLimit: 10}},
			}
			for _, tc := range unscopedCases {
				got, err := queries.ReadUnscopedAgentHistoryMessages(ctx, tc.params)
				if err != nil {
					t.Fatalf("ReadUnscopedAgentHistoryMessages(%s): %v", tc.name, err)
				}
				want, err := hrQueryLegacyUnscoped(ctx, conn, tc.params)
				if err != nil {
					t.Fatalf("legacy ReadUnscopedAgentHistoryMessages(%s): %v", tc.name, err)
				}
				hrAssertUnscopedRowsEqual(t, tc.name, got, want)
				if tc.name == "single_dup_room_event_multiplicity" && len(got) != 2 {
					t.Fatalf("expected dup room_events multiplicity=2, got %d", len(got))
				}
			}

			// 3. ListSkillRehearsalSources parity across owner, tied 12th/200th boundaries, single-context skew, non-owner btw, empty agent, and cross-tenant actors.
			for _, tc := range []struct {
				name     string
				tenantID string
				actorID  string
				agentID  string
			}{
				{"owner_overflow_and_filters", "tenant_a", "h_a1", "ag_a1"},
				{"repeated_timestamps_across_12_and_200", "tenant_a", "h_a1", "ag_tie"},
				{"single_context_over_200", "tenant_a", "h_a1", "ag_single"},
				{"deterministic_rank_200_in_201_out", "tenant_a", "h_a1", "ag_cutoff200"},
				{"other_human_no_authored_msgs", "tenant_a", "h_a2", "ag_a1"},
				{"empty_agent", "tenant_a", "h_a1", "ag_empty"},
				{"cross_tenant_actor", "tenant_a", "h_b1", "ag_a1"},
			} {
				got, err := queries.ListSkillRehearsalSources(ctx, store.ListSkillRehearsalSourcesParams{
					TenantID: tc.tenantID,
					ActorID:  tc.actorID,
					AgentID:  tc.agentID,
				})
				if err != nil {
					t.Fatalf("ListSkillRehearsalSources(%s): %v", tc.name, err)
				}
				want, err := hrQueryLegacyRehearsal(ctx, conn, tc.tenantID, tc.actorID, tc.agentID)
				if err != nil {
					t.Fatalf("legacy ListSkillRehearsalSources(%s): %v", tc.name, err)
				}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("ListSkillRehearsalSources(%s) mismatch:\n  got:  %+v\n  want: %+v", tc.name, got, want)
				}
				if tc.name == "deterministic_rank_200_in_201_out" {
					if len(got) != 1 || got[0].RunID != "run_c200_z_in_200" {
						t.Fatalf("ListSkillRehearsalSources(%s, %s): want exactly [run_c200_z_in_200], got %+v", tc.name, mode, got)
					}
				}
			}
		})
	}

	// Verify deterministic global rank 200 vs 201 cutoff explicitly via prepared statements
	// across force_custom_plan, force_generic_plan, and warm auto (7 executions).
	capture := &hrCaptureDB{db: conn}
	if _, err := store.New(capture).ListSkillRehearsalSources(ctx, store.ListSkillRehearsalSourcesParams{
		TenantID: "tenant_a", ActorID: "h_a1", AgentID: "ag_cutoff200",
	}); err != nil {
		t.Fatalf("capture live ListSkillRehearsalSources SQL: %v", err)
	}
	liveRehearsalSQL := capture.lastSQL
	wantCutoff200, err := hrQueryLegacyRehearsal(ctx, conn, "tenant_a", "h_a1", "ag_cutoff200")
	if err != nil {
		t.Fatalf("legacy ag_cutoff200: %v", err)
	}
	if len(wantCutoff200) != 1 || wantCutoff200[0].RunID != "run_c200_z_in_200" {
		t.Fatalf("legacy ag_cutoff200 oracle expected [run_c200_z_in_200], got %+v", wantCutoff200)
	}
	for _, prepCase := range []struct {
		mode       string
		warmupRuns int
		wantGenMin int64
		wantCusMin int64
		wantTotal  int64
	}{
		{"force_custom_plan", 0, 0, 1, 1},
		{"force_generic_plan", 0, 1, 0, 1},
		{"auto", 6, 1, 1, 7},
	} {
		got, genPlans, custPlans, err := hrQueryPreparedRehearsal(
			ctx, conn, prepCase.mode, "hr_c200_"+prepCase.mode, liveRehearsalSQL,
			"tenant_a", "h_a1", "ag_cutoff200", prepCase.warmupRuns,
		)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("ag_cutoff200 (%s): rows=%d run_id=%v generic_plans=%d custom_plans=%d",
			prepCase.mode, len(got), func() string {
				if len(got) > 0 {
					return got[0].RunID
				}
				return ""
			}(), genPlans, custPlans)
		if !reflect.DeepEqual(got, wantCutoff200) {
			t.Fatalf("ag_cutoff200 (%s) mismatch:\n  got:  %+v\n  want: %+v", prepCase.mode, got, wantCutoff200)
		}
		if len(got) != 1 || got[0].RunID != "run_c200_z_in_200" {
			t.Fatalf("ag_cutoff200 (%s): expected rank 200 in and rank 201 out, got %+v", prepCase.mode, got)
		}
		if genPlans+custPlans != prepCase.wantTotal || genPlans < prepCase.wantGenMin || custPlans < prepCase.wantCusMin {
			t.Fatalf("ag_cutoff200 (%s): plan cache counts generic=%d custom=%d, want total=%d gen>=%d cust>=%d",
				prepCase.mode, genPlans, custPlans, prepCase.wantTotal, prepCase.wantGenMin, prepCase.wantCusMin)
		}
	}
}

func TestHistoryAndRehearsalPG17PlanRegressionPostgres(t *testing.T) {
	pool := hrSetupIsolatedPool(t, "hr_plan")
	ctx := t.Context()

	// Seed multi-tenant scale dataset (520 top-level rooms, 30 threads, 60 tasks,
	// 12,030 messages, 15,200 runs across 20 uniform contexts + 1 hot / 30 cold
	// skewed contexts + 400x13 fan-out contexts) so planner cliffs reproduce
	// deterministically within a few seconds.
	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;

INSERT INTO accounts(id, email, password_hash) VALUES
  ('acct_pa1', 'pa1@plan.invalid', 'h'),
  ('acct_pb1', 'pb1@plan.invalid', 'h');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('h_pa1', 'tenant_a', 'human', 'Human PA1', 'acct_pa1', NULL),
  ('h_pb1', 'tenant_b', 'human', 'Human PB1', 'acct_pb1', NULL),
  ('ag_sparse', 'tenant_a', 'agent', 'Sparse Agent', NULL, 'ag_sparse'),
  ('ag_dense',  'tenant_a', 'agent', 'Dense Agent',  NULL, 'ag_dense'),
  ('ag_heavy',  'tenant_a', 'agent', 'Heavy Agent',  NULL, 'ag_heavy'),
  ('ag_skew',   'tenant_a', 'agent', 'Skew Agent',   NULL, 'ag_skew'),
  ('ag_fanout', 'tenant_a', 'agent', 'Fanout Agent', NULL, 'ag_fanout'),
  ('ag_empty',  'tenant_a', 'agent', 'Empty Agent',  NULL, 'ag_empty');

INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, computer_id, local_runtime_type, workspace_grant_id
)
SELECT id, tenant_id, 'agm_' || id, 'active', 'plan', 'local/qwen', 'h_pa1', 'general', 'c1', 'pi', 'g1'
FROM actors WHERE kind = 'agent';

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT format('rp_a_%s', lpad(r::text, 3, '0')), 'tenant_a', format('Room A %s', r), 'h_pa1'
FROM generate_series(1, 100) r
UNION ALL
SELECT format('rp_fo_%s', lpad(r::text, 3, '0')), 'tenant_a', format('Fanout Room %s', r), 'h_pa1'
FROM generate_series(1, 400) r
UNION ALL
SELECT format('rp_b_%s', lpad(r::text, 3, '0')), 'tenant_b', format('Room B %s', r), 'h_pb1'
FROM generate_series(1, 20) r;

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at, room_seq)
SELECT format('mp_root_%s', lpad(r::text, 3, '0')), 'tenant_a', format('rp_a_%s', lpad(r::text, 3, '0')),
       'h_pa1', 'root', '[{"type":"text","content":"r"}]', 'conversation',
       timestamptz '2026-01-01T00:00:00Z' + (r * interval '1 second'), 1
FROM generate_series(1, 30) r;

INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload)
SELECT format('evp_root_%s', lpad(r::text, 3, '0')), 'tenant_a', format('rp_a_%s', lpad(r::text, 3, '0')),
       1, 'message.created', 'h_pa1', format('mp_root_%s', lpad(r::text, 3, '0')), '{}'
FROM generate_series(1, 30) r;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
SELECT format('thp_a_%s', lpad(r::text, 3, '0')), 'tenant_a', format('Thread %s', r), 'h_pa1',
       format('rp_a_%s', lpad(r::text, 3, '0')), format('mp_root_%s', lpad(r::text, 3, '0'))
FROM generate_series(1, 30) r;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT format('rp_a_%s', lpad(r::text, 3, '0')), 'tenant_a', 'h_pa1', 'owner', 'h_pa1', format('ep_h_%s', r)
FROM generate_series(1, 100) r
UNION ALL
SELECT format('rp_fo_%s', lpad(r::text, 3, '0')), 'tenant_a', 'h_pa1', 'owner', 'h_pa1', format('ep_hfo_%s', r)
FROM generate_series(1, 400) r
UNION ALL
SELECT format('rp_a_%s', lpad(r::text, 3, '0')), 'tenant_a', 'ag_sparse', 'member', 'h_pa1', format('ep_s_%s', r)
FROM generate_series(1, 4) r
UNION ALL
SELECT format('rp_a_%s', lpad(r::text, 3, '0')), 'tenant_a', 'ag_dense', 'member', 'h_pa1', format('ep_d_%s', r)
FROM generate_series(1, 70) r
UNION ALL
SELECT format('rp_a_%s', lpad(r::text, 3, '0')), 'tenant_a', 'ag_heavy', 'member', 'h_pa1', format('ep_hv_%s', r)
FROM generate_series(1, 20) r
UNION ALL
SELECT format('rp_a_%s', lpad(r::text, 3, '0')), 'tenant_a', 'ag_skew', 'member', 'h_pa1', format('ep_sk_%s', r)
FROM generate_series(1, 31) r;

INSERT INTO work_items(
  id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id, state,
  task_execution_generation, task_execution_status, task_execution_revision,
  task_desired_control, task_control_revision, task_control_settled_revision,
  task_execution_updated_at, task_next_reconcile_at, task_lease_generation
)
SELECT format('tp_a_%s', lpad(k::text, 3, '0')), 'tenant_a', k, 'task', format('Task %s', k),
       'h_pa1', 'h_pa1', 'in_progress', 1, 'idle', 1, 'run', 0, 0, now(), now(), 0
FROM generate_series(1, 60) k;

INSERT INTO work_item_room_links(work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
SELECT format('tp_a_%s', lpad(k::text, 3, '0')), 'tenant_a', 'work', format('rp_a_%s', lpad((40 + k)::text, 3, '0')), 'h_pa1'
FROM generate_series(1, 60) k;

INSERT INTO task_execution_generations(
  task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash,
  coordinator_actor_id, coordinator_context_key
)
SELECT format('tp_a_%s', lpad(k::text, 3, '0')), 'tenant_a', 1,
       CASE WHEN k <= 3 THEN 'ag_sparse' ELSE 'ag_dense' END,
       '{}', decode(repeat('12', 32), 'hex'),
       CASE WHEN k <= 2 THEN 'ag_sparse' ELSE 'ag_dense' END,
       'ctx_coord'
FROM generate_series(1, 60) k;

INSERT INTO task_execution_participants(
  task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref
)
SELECT format('tp_a_%s', lpad(k::text, 3, '0')), 'tenant_a', 1,
       CASE WHEN k <= 3 THEN 'ag_sparse' ELSE 'ag_dense' END,
       CASE WHEN k <= 3 THEN 'agm_ag_sparse' ELSE 'agm_ag_dense' END,
       '{}'
FROM generate_series(1, 60) k;

INSERT INTO task_meta_inboxes(task_id, tenant_id, agent_actor_id, through_seq)
SELECT format('tp_a_%s', lpad(k::text, 3, '0')), 'tenant_a',
       CASE WHEN k <= 3 THEN 'ag_sparse' ELSE 'ag_dense' END, 2
FROM generate_series(1, 60) k;

INSERT INTO task_meta_callbacks(task_id, tenant_id, generation, coordinator_actor_id, coordinator_context_key, through_seq)
SELECT format('tp_a_%s', lpad(k::text, 3, '0')), 'tenant_a', 1,
       CASE WHEN k <= 2 THEN 'ag_sparse' ELSE 'ag_dense' END, 'ctx_coord', 2
FROM generate_series(1, 60) k;

-- 12,000 messages (100 msgs x 100 tenant_a rooms + 100 msgs x 20 tenant_b rooms)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at, room_seq)
SELECT
  format('mp_a_r%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 4, '0')),
  'tenant_a', format('rp_a_%s', lpad(r::text, 3, '0')), 'h_pa1',
  CASE WHEN i = 50 THEN format('Quarterly needle room %s', r) ELSE format('Message %s-%s', r, i) END,
  '[{"type":"text","content":"m"}]'::jsonb, 'conversation',
  timestamptz '2026-02-01T00:00:00Z' + ((r * 200 + i) * interval '1 second'),
  i + 1
FROM generate_series(1, 100) r
CROSS JOIN generate_series(1, 100) i
UNION ALL
SELECT
  format('mp_b_r%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 4, '0')),
  'tenant_b', format('rp_b_%s', lpad(r::text, 3, '0')), 'h_pb1',
  format('Tenant B needle %s-%s', r, i),
  '[{"type":"text","content":"b"}]'::jsonb, 'conversation',
  timestamptz '2026-02-01T00:00:00Z' + ((r * 200 + i) * interval '1 second'),
  i + 1
FROM generate_series(1, 20) r
CROSS JOIN generate_series(1, 100) i;

INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload)
SELECT 'evp_' || id, tenant_id, room_id, room_seq, 'message.created', author_actor_id, id, '{}'
FROM messages
WHERE id LIKE 'mp_a_%' OR id LIKE 'mp_b_%';

-- 15,200 runs: ag_heavy (20x400=8,000), ag_skew (1x1,400 + 30x20=2,000), ag_fanout (400x13=5,200).
INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
)
SELECT format('ctxp_hv_%s', lpad(r::text, 3, '0')), 'tenant_a', 'ag_heavy', 'agm_ag_heavy',
       'meta', 'active', format('rp_a_%s', lpad(r::text, 3, '0')), format('ep_hv_%s', r), 'collaboration'
FROM generate_series(1, 20) r
UNION ALL
SELECT format('ctxp_sk_%s', lpad(r::text, 3, '0')), 'tenant_a', 'ag_skew', 'agm_ag_skew',
       'meta', 'active', format('rp_a_%s', lpad(r::text, 3, '0')), format('ep_sk_%s', r), 'collaboration'
FROM generate_series(1, 31) r
UNION ALL
SELECT format('ctxp_fo_%s', lpad(r::text, 3, '0')), 'tenant_a', 'ag_fanout', 'agm_ag_fanout',
       'meta', 'active', format('rp_fo_%s', lpad(r::text, 3, '0')), format('ep_fo_%s', r), 'collaboration'
FROM generate_series(1, 400) r;

INSERT INTO agent_local_runs(
  run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at,
  attempt_count, status_room_id, external_taint
)
SELECT
  format('runp_hv_%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 4, '0')),
  format('ctxp_hv_%s', lpad(r::text, 3, '0')),
  'succeeded', '{"type":"succeeded"}'::jsonb,
  timestamptz '2026-02-01T00:00:00Z' + ((i * 30 + r) * interval '1 second'),
  timestamptz '2026-02-01T00:00:05Z' + ((i * 30 + r) * interval '1 second'),
  timestamptz '2026-02-01T00:00:00Z' + ((i * 30 + r) * interval '1 second'),
  timestamptz '2026-02-01T00:00:05Z' + ((i * 30 + r) * interval '1 second'),
  1, format('rp_a_%s', lpad(r::text, 3, '0')), NULL::jsonb
FROM generate_series(1, 20) r
CROSS JOIN generate_series(1, 400) i
UNION ALL
SELECT
  format('runp_sk_hot_%s', lpad(i::text, 4, '0')),
  'ctxp_sk_001',
  'succeeded', '{"type":"succeeded"}'::jsonb,
  timestamptz '2026-02-10T00:00:00Z' + (i * interval '10 seconds'),
  timestamptz '2026-02-10T00:00:05Z' + (i * interval '10 seconds'),
  timestamptz '2026-02-10T00:00:00Z' + (i * interval '10 seconds'),
  timestamptz '2026-02-10T00:00:05Z' + (i * interval '10 seconds'),
  1, 'rp_a_001', NULL::jsonb
FROM generate_series(1, 1400) i
UNION ALL
SELECT
  format('runp_sk_cold_%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 2, '0')),
  format('ctxp_sk_%s', lpad(r::text, 3, '0')),
  'succeeded', '{"type":"succeeded"}'::jsonb,
  timestamptz '2026-01-15T00:00:00Z' + ((r * 100 + i) * interval '10 seconds'),
  timestamptz '2026-01-15T00:00:05Z' + ((r * 100 + i) * interval '10 seconds'),
  timestamptz '2026-01-15T00:00:00Z' + ((r * 100 + i) * interval '10 seconds'),
  timestamptz '2026-01-15T00:00:05Z' + ((r * 100 + i) * interval '10 seconds'),
  1, format('rp_a_%s', lpad(r::text, 3, '0')), NULL::jsonb
FROM generate_series(2, 31) r
CROSS JOIN generate_series(1, 20) i
UNION ALL
SELECT
  format('runp_fo_%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 2, '0')),
  format('ctxp_fo_%s', lpad(r::text, 3, '0')),
  'succeeded', '{"type":"succeeded"}'::jsonb,
  timestamptz '2026-02-05T00:00:00Z' + ((i * 1000 + r) * interval '1 second'),
  timestamptz '2026-02-05T00:00:05Z' + ((i * 1000 + r) * interval '1 second'),
  timestamptz '2026-02-05T00:00:00Z' + ((i * 1000 + r) * interval '1 second'),
  timestamptz '2026-02-05T00:00:05Z' + ((i * 1000 + r) * interval '1 second'),
  1, format('rp_a_%s', lpad(((r - 1) % 100 + 1)::text, 3, '0')), NULL::jsonb
FROM generate_series(1, 400) r
CROSS JOIN generate_series(1, 13) i;

INSERT INTO agent_runtime_inputs(
  context_key, input_id, input_sequence, payload, payload_hash,
  source_kind, source_message_id, source_inbox_id, status
)
SELECT
  format('ctxp_hv_%s', lpad(r::text, 3, '0')),
  format('inpp_hv_%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 4, '0')),
  i, '{}'::jsonb, decode(repeat('44', 32), 'hex'), 'inbox',
  format('mp_a_r%s_%s', lpad(r::text, 3, '0'), lpad(((i % 90) + 1)::text, 4, '0')),
  format('room:rp_a_%s', lpad(r::text, 3, '0')), 'handled'
FROM generate_series(1, 20) r
CROSS JOIN generate_series(380, 400) i
UNION ALL
SELECT
  'ctxp_sk_001',
  format('inpp_sk_%s', lpad(i::text, 4, '0')),
  i, '{}'::jsonb, decode(repeat('44', 32), 'hex'), 'inbox',
  format('mp_a_r001_%s', lpad(((i % 90) + 1)::text, 4, '0')),
  'room:rp_a_001', 'handled'
FROM generate_series(1200, 1400) i
UNION ALL
SELECT
  format('ctxp_fo_%s', lpad(r::text, 3, '0')),
  format('inpp_fo_%s_13', lpad(r::text, 3, '0')),
  13, '{}'::jsonb, decode(repeat('44', 32), 'hex'), 'inbox',
  format('mp_a_r%s_0001', lpad(((r - 1) % 100 + 1)::text, 3, '0')),
  format('room:rp_a_%s', lpad(((r - 1) % 100 + 1)::text, 3, '0')), 'handled'
FROM generate_series(1, 400) r;

INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal)
SELECT format('runp_hv_%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 4, '0')),
       format('ctxp_hv_%s', lpad(r::text, 3, '0')),
       format('inpp_hv_%s_%s', lpad(r::text, 3, '0'), lpad(i::text, 4, '0')),
       'initial', 0
FROM generate_series(1, 20) r
CROSS JOIN generate_series(380, 400) i
UNION ALL
SELECT format('runp_sk_hot_%s', lpad(i::text, 4, '0')),
       'ctxp_sk_001',
       format('inpp_sk_%s', lpad(i::text, 4, '0')),
       'initial', 0
FROM generate_series(1200, 1400) i
UNION ALL
SELECT format('runp_fo_%s_13', lpad(r::text, 3, '0')),
       format('ctxp_fo_%s', lpad(r::text, 3, '0')),
       format('inpp_fo_%s_13', lpad(r::text, 3, '0')),
       'initial', 0
FROM generate_series(1, 400) r;

COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed scale dataset: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE"); err != nil {
		t.Fatalf("VACUUM ANALYZE: %v", err)
	}

	// Capture live SQL and generated argument order directly from store.Queries.
	capture := &hrCaptureDB{db: pool}
	capturedQ := store.New(capture)
	zeroTime := pgtype.Timestamptz{Time: time.Unix(0, 0).UTC(), Valid: true}

	if _, err := capturedQ.ListAgentHistoryInboxes(ctx, store.ListAgentHistoryInboxesParams{
		TenantID: "tenant_a", ActorID: "ag_sparse",
	}); err != nil {
		t.Fatalf("capture ListAgentHistoryInboxes: %v", err)
	}
	liveQ1SQL := capture.lastSQL

	if _, err := capturedQ.ReadUnscopedAgentHistoryMessages(ctx, store.ReadUnscopedAgentHistoryMessagesParams{
		TenantID: "tenant_a", ActorID: "ag_sparse", MessageID: "mp_a_r001_0050",
		MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 3,
	}); err != nil {
		t.Fatalf("capture ReadUnscopedAgentHistoryMessages: %v", err)
	}
	liveQ2SQL := capture.lastSQL

	if _, err := capturedQ.ListSkillRehearsalSources(ctx, store.ListSkillRehearsalSourcesParams{
		TenantID: "tenant_a", ActorID: "h_pa1", AgentID: "ag_heavy",
	}); err != nil {
		t.Fatalf("capture ListSkillRehearsalSources: %v", err)
	}
	liveQ3SQL := capture.lastSQL

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "SET plan_cache_mode = default", pgx.QueryExecModeSimpleProtocol)
		conn.Release()
	}()

	// 1. ListAgentHistoryInboxes: assert legacy breaches buffer gate and live stays well below.
	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		oldRes, err := hrExplainPrepared(ctx, conn, mode, "hr_q1_old", []string{"text", "text"},
			hrLegacyListAgentHistoryInboxesSQL, "tenant_a", "ag_sparse")
		if err != nil {
			t.Fatal(err)
		}
		newRes, err := hrExplainPrepared(ctx, conn, mode, "hr_q1_new", []string{"text", "text"},
			liveQ1SQL, "tenant_a", "ag_sparse")
		if err != nil {
			t.Fatal(err)
		}
		hrAssertPlanCacheCounts(t, "ListAgentHistoryInboxes", mode, newRes)
		oldBuf := oldRes.Envelope.Plan.SharedHitBlks + oldRes.Envelope.Plan.SharedReadBlks
		newBuf := newRes.Envelope.Plan.SharedHitBlks + newRes.Envelope.Plan.SharedReadBlks
		t.Logf("Q1 ListAgentHistoryInboxes (%s): old=%dms/%dbuf -> new=%dms/%dbuf (gen=%d cust=%d)",
			mode, int(oldRes.Envelope.ExecutionTime), oldBuf, int(newRes.Envelope.ExecutionTime), newBuf, newRes.GenericPlans, newRes.CustomPlans)
		if oldBuf <= 1500 {
			t.Fatalf("Q1 legacy oracle did not reproduce expected cliff (%s): oldBuf=%d <= 1500", mode, oldBuf)
		}
		if newBuf > 300 {
			t.Fatalf("Q1 candidate exceeded buffer budget (%s): newBuf=%d > 300\nplan=%s", mode, newBuf, newRes.RawJSON)
		}
	}

	// 2. ReadUnscopedAgentHistoryMessages: direct single-ID lookup under generic plan must avoid Seq Scan on messages.
	q2ParamTypes := []string{"text", "text", "text", "text[]", "text", "text", "timestamptz", "int"}
	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		oldRes, err := hrExplainPrepared(ctx, conn, mode, "hr_q2_old", q2ParamTypes,
			hrLegacyReadUnscopedAgentHistoryMessagesSQL,
			"tenant_a", "ag_sparse", "mp_a_r001_0050", []string{}, "", "", zeroTime, int32(3))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := capturedQ.ReadUnscopedAgentHistoryMessages(ctx, store.ReadUnscopedAgentHistoryMessagesParams{
			TenantID: "tenant_a", ActorID: "ag_sparse", MessageID: "mp_a_r001_0050",
			MessageIds: []string{}, CursorTime: zeroTime, PageLimit: 3,
		}); err != nil {
			t.Fatal(err)
		}
		newRes, err := hrExplainPrepared(ctx, conn, mode, "hr_q2_new", q2ParamTypes, liveQ2SQL, capture.lastArgs...)
		if err != nil {
			t.Fatal(err)
		}
		hrAssertPlanCacheCounts(t, "ReadUnscopedAgentHistoryMessages.single_id", mode, newRes)
		oldBuf := oldRes.Envelope.Plan.SharedHitBlks + oldRes.Envelope.Plan.SharedReadBlks
		newBuf := newRes.Envelope.Plan.SharedHitBlks + newRes.Envelope.Plan.SharedReadBlks
		t.Logf("Q2 ReadUnscoped single_id (%s): old=%.2fms/%dbuf -> new=%.2fms/%dbuf (gen=%d cust=%d)",
			mode, oldRes.Envelope.ExecutionTime, oldBuf, newRes.Envelope.ExecutionTime, newBuf, newRes.GenericPlans, newRes.CustomPlans)
		if mode == "force_generic_plan" {
			if len(findSeqScansOnRelation(oldRes.Envelope.Plan, "messages")) == 0 || oldBuf <= 300 {
				t.Fatalf("Q2 legacy generic oracle did not reproduce Seq Scan cliff: buf=%d", oldBuf)
			}
			if hits := findSeqScansOnRelation(newRes.Envelope.Plan, "messages"); len(hits) > 0 {
				// Direct ID lookup must never execute a Seq Scan on messages (inactive branches must have loops=0).
				if hrExecutedSeqScanOn(newRes.Envelope.Plan, "messages") {
					t.Fatalf("Q2 candidate executed Seq Scan on messages for direct ID lookup (%s):\n%s", mode, newRes.RawJSON)
				}
			}
		}
		if newBuf > 120 {
			t.Fatalf("Q2 single_id candidate exceeded buffer budget (%s): newBuf=%d > 120\nplan=%s", mode, newBuf, newRes.RawJSON)
		}

		// Dense global search must eliminate per-row authorization cliff.
		oldSearch, err := hrExplainPrepared(ctx, conn, mode, "hr_q2s_old", q2ParamTypes,
			hrLegacyReadUnscopedAgentHistoryMessagesSQL,
			"tenant_a", "ag_dense", "", []string{}, "needle", "", zeroTime, int32(21))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := capturedQ.ReadUnscopedAgentHistoryMessages(ctx, store.ReadUnscopedAgentHistoryMessagesParams{
			TenantID: "tenant_a", ActorID: "ag_dense", MessageIds: []string{},
			Query: "needle", CursorTime: zeroTime, PageLimit: 21,
		}); err != nil {
			t.Fatal(err)
		}
		newSearch, err := hrExplainPrepared(ctx, conn, mode, "hr_q2s_new", q2ParamTypes, liveQ2SQL, capture.lastArgs...)
		if err != nil {
			t.Fatal(err)
		}
		hrAssertPlanCacheCounts(t, "ReadUnscopedAgentHistoryMessages.search_dense", mode, newSearch)
		oldSBuf := oldSearch.Envelope.Plan.SharedHitBlks + oldSearch.Envelope.Plan.SharedReadBlks
		newSBuf := newSearch.Envelope.Plan.SharedHitBlks + newSearch.Envelope.Plan.SharedReadBlks
		t.Logf("Q2 ReadUnscoped search_dense (%s): old=%.2fms/%dbuf -> new=%.2fms/%dbuf",
			mode, oldSearch.Envelope.ExecutionTime, oldSBuf, newSearch.Envelope.ExecutionTime, newSBuf)
		if oldSBuf <= 3000 {
			t.Fatalf("Q2 legacy dense search did not reproduce cliff (%s): oldSBuf=%d <= 3000", mode, oldSBuf)
		}
		if newSBuf*3 > oldSBuf {
			t.Fatalf("Q2 dense search expected >=3x buffer reduction (%s): old=%d new=%d", mode, oldSBuf, newSBuf)
		}

		// Sparse unscoped browse (empty IDs and query) must stay strictly bounded vs baseline.
		if _, err := capturedQ.ReadUnscopedAgentHistoryMessages(ctx, store.ReadUnscopedAgentHistoryMessagesParams{
			TenantID: "tenant_a", ActorID: "ag_sparse", MessageIds: []string{},
			CursorTime: zeroTime, PageLimit: 21,
		}); err != nil {
			t.Fatal(err)
		}
		newBrowse, err := hrExplainPrepared(ctx, conn, mode, "hr_q2b_new", q2ParamTypes, liveQ2SQL, capture.lastArgs...)
		if err != nil {
			t.Fatal(err)
		}
		hrAssertPlanCacheCounts(t, "ReadUnscopedAgentHistoryMessages.browse_sparse", mode, newBrowse)
		newBBuf := newBrowse.Envelope.Plan.SharedHitBlks + newBrowse.Envelope.Plan.SharedReadBlks
		t.Logf("Q2 ReadUnscoped browse_sparse (%s): new=%.2fms/%dbuf (gen=%d cust=%d)",
			mode, newBrowse.Envelope.ExecutionTime, newBBuf, newBrowse.GenericPlans, newBrowse.CustomPlans)
		if newBBuf > 1200 {
			t.Fatalf("Q2 sparse browse exceeded buffer budget (%s): newBBuf=%d > 1200", mode, newBBuf)
		}
	}

	// 3. ListSkillRehearsalSources: assert zero Seq Scan on agent_local_runs and messages, and bounded buffers
	// across uniform, single-hot skew, and 400x13 high-context fan-out.
	for _, agentCase := range []struct {
		name      string
		agentID   string
		maxNewBuf int64
	}{
		{"heavy_20ctx", "ag_heavy", 900},
		{"skew_hot1_cold30", "ag_skew", 1200},
		{"fanout_400ctx_13runs", "ag_fanout", 2500},
	} {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
			oldRes, err := hrExplainPrepared(ctx, conn, mode, "hr_q3_old", []string{"text", "text", "text"},
				hrLegacyListSkillRehearsalSourcesSQL, "tenant_a", "h_pa1", agentCase.agentID)
			if err != nil {
				t.Fatal(err)
			}
			newRes, err := hrExplainPrepared(ctx, conn, mode, "hr_q3_new", []string{"text", "text", "text"},
				liveQ3SQL, "tenant_a", "h_pa1", agentCase.agentID)
			if err != nil {
				t.Fatal(err)
			}
			hrAssertPlanCacheCounts(t, "ListSkillRehearsalSources."+agentCase.name, mode, newRes)
			oldBuf := oldRes.Envelope.Plan.SharedHitBlks + oldRes.Envelope.Plan.SharedReadBlks
			newBuf := newRes.Envelope.Plan.SharedHitBlks + newRes.Envelope.Plan.SharedReadBlks
			t.Logf("Q3 ListSkillRehearsalSources %s (%s): old=%.2fms/%dbuf -> new=%.2fms/%dbuf (gen=%d cust=%d)",
				agentCase.name, mode, oldRes.Envelope.ExecutionTime, oldBuf, newRes.Envelope.ExecutionTime, newBuf, newRes.GenericPlans, newRes.CustomPlans)
			if oldBuf <= 1500 {
				t.Fatalf("Q3 legacy oracle %s (%s) did not reproduce cliff: oldBuf=%d <= 1500", agentCase.name, mode, oldBuf)
			}
			if hrExecutedSeqScanOn(newRes.Envelope.Plan, "agent_local_runs") {
				t.Fatalf("Q3 candidate executed Seq Scan on agent_local_runs (%s, %s):\n%s", agentCase.name, mode, newRes.RawJSON)
			}
			if hrExecutedSeqScanOn(newRes.Envelope.Plan, "messages") {
				t.Fatalf("Q3 candidate executed Seq Scan on messages (%s, %s):\n%s", agentCase.name, mode, newRes.RawJSON)
			}
			if newBuf > agentCase.maxNewBuf {
				t.Fatalf("Q3 candidate exceeded buffer budget (%s, %s): newBuf=%d > %d\nplan=%s",
					agentCase.name, mode, newBuf, agentCase.maxNewBuf, newRes.RawJSON)
			}
		}
	}

	// 4. Verify real prepared execution under default plan_cache_mode=auto across
	// 7 executions (past PG's 5-execution custom->generic decision threshold).
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = auto", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("set plan_cache_mode=auto: %v", err)
	}
	for _, autoCase := range []struct {
		name           string
		paramTypes     []string
		sql            string
		args           []any
		maxBuf         int64
		requireGeneric bool
	}{
		{"hr_auto_q1", []string{"text", "text"}, liveQ1SQL, []any{"tenant_a", "ag_sparse"}, 300, true},
		{"hr_auto_q2_single", q2ParamTypes, liveQ2SQL, []any{"tenant_a", "ag_sparse", "mp_a_r001_0050", []string{}, "", "", zeroTime, int32(3)}, 120, false},
		{"hr_auto_q2_search", q2ParamTypes, liveQ2SQL, []any{"tenant_a", "ag_dense", "", []string{}, "needle", "", zeroTime, int32(21)}, 1500, false},
		{"hr_auto_q3_heavy", []string{"text", "text", "text"}, liveQ3SQL, []any{"tenant_a", "h_pa1", "ag_heavy"}, 900, true},
		{"hr_auto_q3_fanout", []string{"text", "text", "text"}, liveQ3SQL, []any{"tenant_a", "h_pa1", "ag_fanout"}, 2500, true},
	} {
		if _, err := conn.Exec(ctx, fmt.Sprintf("PREPARE %s(%s) AS %s", autoCase.name, strings.Join(autoCase.paramTypes, ", "), autoCase.sql), pgx.QueryExecModeSimpleProtocol); err != nil {
			t.Fatalf("prepare %s: %v", autoCase.name, err)
		}
		litArgs := make([]string, len(autoCase.args))
		for i, a := range autoCase.args {
			lit, err := hrFormatPGArg(a)
			if err != nil {
				t.Fatal(err)
			}
			litArgs[i] = lit
		}
		execSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)", autoCase.name, strings.Join(litArgs, ", "))
		var lastEnv explainJSONEnvelope
		for range 7 {
			var raw []byte
			if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
				t.Fatalf("auto execute %s: %v", autoCase.name, err)
			}
			var envs []explainJSONEnvelope
			if err := json.Unmarshal(raw, &envs); err != nil || len(envs) == 0 {
				t.Fatalf("decode auto explain %s: %v", autoCase.name, err)
			}
			lastEnv = envs[0]
		}
		var genPlans, custPlans int64
		if err := conn.QueryRow(ctx, fmt.Sprintf("SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = %s", quoteLiteral(autoCase.name)), pgx.QueryExecModeSimpleProtocol).Scan(&genPlans, &custPlans); err != nil {
			t.Fatalf("stats %s: %v", autoCase.name, err)
		}
		_, _ = conn.Exec(ctx, "DEALLOCATE "+autoCase.name, pgx.QueryExecModeSimpleProtocol)
		buf := lastEnv.Plan.SharedHitBlks + lastEnv.Plan.SharedReadBlks
		t.Logf("auto prepared %s: custom_plans=%d generic_plans=%d final_buf=%d", autoCase.name, custPlans, genPlans, buf)
		if custPlans+genPlans != 7 {
			t.Fatalf("auto prepared %s expected 7 total executions, got custom=%d generic=%d",
				autoCase.name, custPlans, genPlans)
		}
		if autoCase.requireGeneric && (custPlans < 1 || genPlans < 1) {
			t.Fatalf("auto prepared %s expected custom_plans>=1 and generic_plans>=1 after 7 runs, got custom=%d generic=%d",
				autoCase.name, custPlans, genPlans)
		}
		if buf > autoCase.maxBuf {
			t.Fatalf("auto prepared %s final buf=%d > %d", autoCase.name, buf, autoCase.maxBuf)
		}
	}

	// 5. Verify 400x13 fan-out (ag_fanout) result parity, exact 50-row cardinality,
	// and strict descending order across force_custom_plan, force_generic_plan,
	// and warm auto (7 executions).
	wantFanout, err := hrQueryLegacyRehearsal(ctx, conn, "tenant_a", "h_pa1", "ag_fanout")
	if err != nil {
		t.Fatalf("legacy ag_fanout: %v", err)
	}
	if len(wantFanout) != 50 {
		t.Fatalf("legacy ag_fanout oracle expected 50 rows, got %d", len(wantFanout))
	}
	for _, prepCase := range []struct {
		mode       string
		warmupRuns int
		wantGenMin int64
		wantCusMin int64
		wantTotal  int64
	}{
		{"force_custom_plan", 0, 0, 1, 1},
		{"force_generic_plan", 0, 1, 0, 1},
		{"auto", 6, 1, 1, 7},
	} {
		got, genPlans, custPlans, err := hrQueryPreparedRehearsal(
			ctx, conn, prepCase.mode, "hr_fanout_res_"+prepCase.mode, liveQ3SQL,
			"tenant_a", "h_pa1", "ag_fanout", prepCase.warmupRuns,
		)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 50 {
			t.Fatalf("ag_fanout (%s): expected 50 rows, got %d", prepCase.mode, len(got))
		}
		t.Logf("ag_fanout result parity (%s): rows=%d first=%s last=%s generic_plans=%d custom_plans=%d",
			prepCase.mode, len(got), got[0].RunID, got[len(got)-1].RunID, genPlans, custPlans)
		if !reflect.DeepEqual(got, wantFanout) {
			t.Fatalf("ag_fanout (%s) result mismatch vs legacy:\n  got:  %+v\n  want: %+v", prepCase.mode, got, wantFanout)
		}
		for i, row := range got {
			wantRunID := fmt.Sprintf("runp_fo_%03d_13", 400-i)
			if row.RunID != wantRunID {
				t.Fatalf("ag_fanout (%s) row[%d]: got run_id=%s, want %s", prepCase.mode, i, row.RunID, wantRunID)
			}
			if i > 0 {
				prev := got[i-1]
				if prev.CreatedAt.Time.Before(row.CreatedAt.Time) ||
					(prev.CreatedAt.Time.Equal(row.CreatedAt.Time) && prev.RunID <= row.RunID) {
					t.Fatalf("ag_fanout (%s) order violation at row[%d]: prev=(%v,%s) cur=(%v,%s)",
						prepCase.mode, i, prev.CreatedAt.Time, prev.RunID, row.CreatedAt.Time, row.RunID)
				}
			}
		}
		if genPlans+custPlans != prepCase.wantTotal || genPlans < prepCase.wantGenMin || custPlans < prepCase.wantCusMin {
			t.Fatalf("ag_fanout (%s): plan cache counts generic=%d custom=%d, want total=%d gen>=%d cust>=%d",
				prepCase.mode, genPlans, custPlans, prepCase.wantTotal, prepCase.wantGenMin, prepCase.wantCusMin)
		}
	}
}

func hrExecutedSeqScanOn(node explainPlanNode, relation string) bool {
	if node.NodeType == "Seq Scan" && node.RelationName == relation && node.ActualLoops > 0 {
		return true
	}
	for _, child := range node.Plans {
		if hrExecutedSeqScanOn(child, relation) {
			return true
		}
	}
	return false
}
