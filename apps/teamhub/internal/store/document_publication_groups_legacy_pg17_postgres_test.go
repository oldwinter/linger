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
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

// Verbatim pre-rewrite (#3547) SQL oracles for differential and buffer verification.
const (
	dpgLegacyBaselineByAccountSQL = `
SELECT d.id AS document_id,
       v.id AS document_version_id,
       v.filename,
       v.media_type,
       v.size_bytes,
       v.content_object_id,
       v.sha256,
       v.created_by_actor_id,
       v.source_invocation_id
FROM actors a
JOIN documents d
  ON d.tenant_id = a.tenant_id
JOIN document_versions v
  ON v.document_id = d.id AND v.tenant_id = d.tenant_id AND v.version_number = 1
JOIN LATERAL resolve_human_document_access_v2($1::text, d.id) access ON true
WHERE a.account_id = $1::text
  AND a.kind = 'human'
  AND NOT EXISTS (
    SELECT 1 FROM enterprise_memberships em
    WHERE em.tenant_id = a.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
  )
  AND d.status = 'active'
  AND access.tenant_id = d.tenant_id
  AND access.can_read
  AND v.source = 'agent_publication'
  AND v.source_invocation_id LIKE 'message-tree:%'
  AND NOT EXISTS (
    SELECT 1
    FROM document_publication_group_items pgi
    WHERE pgi.tenant_id = d.tenant_id
      AND pgi.document_id = d.id
      AND pgi.document_version_id = v.id
  )`

	dpgLegacyBaselineByRoomSQL = `
SELECT DISTINCT
       d.id AS document_id,
       v.id AS document_version_id,
       v.filename,
       v.media_type,
       v.size_bytes,
       v.content_object_id,
       v.sha256,
       v.created_by_actor_id,
       v.source_invocation_id
FROM actors a
JOIN rooms req_room
  ON req_room.id = $1::text
 AND req_room.tenant_id = a.tenant_id
 AND req_room.deleted_at IS NULL
 AND req_room.deletion_started_at IS NULL
 AND (req_room.side_chat_kind <> 'btw' OR req_room.owner_human_actor_id = a.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(req_room.parent_room_id, req_room.id)
 AND access_room.tenant_id = req_room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = a.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = access_room.tenant_id
 AND member.actor_id = a.id
LEFT JOIN room_member_states rms
  ON rms.room_id = access_room.id
 AND rms.actor_id = a.id
 AND rms.participation_epoch_id = member.membership_epoch_id
 AND rms.left_at IS NOT NULL
JOIN document_context_bindings b
  ON b.tenant_id = a.tenant_id
 AND b.binding_kind = 'room'
 AND b.status = 'active'
 AND b.room_id IN (req_room.id, access_room.id)
JOIN documents d
  ON d.id = b.document_id AND d.tenant_id = b.tenant_id
JOIN document_versions v
  ON v.document_id = d.id AND v.tenant_id = d.tenant_id AND v.version_number = 1
JOIN LATERAL resolve_human_document_access_v2($2::text, d.id) access ON true
WHERE a.account_id = $2::text
  AND a.kind = 'human'
  AND rms.room_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM enterprise_memberships em
    WHERE em.tenant_id = a.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
  )
  AND d.status = 'active'
  AND access.tenant_id = d.tenant_id
  AND access.can_read
  AND v.source = 'agent_publication'
  AND v.source_invocation_id LIKE 'message-tree:%'
  AND NOT EXISTS (
    SELECT 1
    FROM document_publication_group_items pgi
    WHERE pgi.tenant_id = d.tenant_id
      AND pgi.document_id = d.id
      AND pgi.document_version_id = v.id
  )`
)

type dpgLegacyRow struct {
	DocumentID         string
	DocumentVersionID  string
	Filename           string
	MediaType          string
	SizeBytes          int64
	ContentObjectID    string
	Sha256             string
	CreatedByActorID   string
	SourceInvocationID string
}

type dpgSQLCaptureSpy struct {
	sql string
}

func (s *dpgSQLCaptureSpy) Exec(_ context.Context, sql string, _ ...any) (pgconn.CommandTag, error) {
	s.sql = sql
	return pgconn.CommandTag{}, errors.New("spy")
}

func (s *dpgSQLCaptureSpy) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	s.sql = sql
	return nil, errors.New("spy")
}

func (s *dpgSQLCaptureSpy) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	s.sql = sql
	return dpgSpyRow{}
}

type dpgSpyRow struct{}

func (dpgSpyRow) Scan(_ ...any) error { return errors.New("spy") }

func dpgCaptureCompiledSQL(t *testing.T, fn func(*store.Queries)) string {
	t.Helper()
	spy := &dpgSQLCaptureSpy{}
	fn(store.New(spy))
	if strings.TrimSpace(spy.sql) == "" {
		t.Fatal("failed to capture compiled sqlc query text")
	}
	return spy.sql
}

func dpgSetupIsolatedPool(t *testing.T, prefix string) *pgxpool.Pool {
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

func dpgScanLegacyRows(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sqlText string, args ...any) []dpgLegacyRow {
	t.Helper()
	rows, err := pool.Query(ctx, sqlText, args...)
	if err != nil {
		t.Fatalf("query oracle: %v", err)
	}
	defer rows.Close()
	out := make([]dpgLegacyRow, 0)
	for rows.Next() {
		var r dpgLegacyRow
		var inv *string
		if err := rows.Scan(
			&r.DocumentID,
			&r.DocumentVersionID,
			&r.Filename,
			&r.MediaType,
			&r.SizeBytes,
			&r.ContentObjectID,
			&r.Sha256,
			&r.CreatedByActorID,
			&inv,
		); err != nil {
			t.Fatalf("scan oracle row: %v", err)
		}
		if inv != nil {
			r.SourceInvocationID = *inv
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("oracle rows err: %v", err)
	}
	dpgSortLegacyRows(out)
	return out
}

func dpgSortLegacyRows(rows []dpgLegacyRow) {
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].DocumentID != rows[j].DocumentID {
			return rows[i].DocumentID < rows[j].DocumentID
		}
		return rows[i].DocumentVersionID < rows[j].DocumentVersionID
	})
}

func dpgFromAccountRows(in []store.ListLegacyDocumentPublicationGroupItemsByAccountRow) []dpgLegacyRow {
	out := make([]dpgLegacyRow, len(in))
	for i, r := range in {
		out[i] = dpgLegacyRow{
			DocumentID:         r.DocumentID,
			DocumentVersionID:  r.DocumentVersionID,
			Filename:           r.Filename,
			MediaType:          r.MediaType,
			SizeBytes:          r.SizeBytes,
			ContentObjectID:    r.ContentObjectID,
			Sha256:             r.Sha256,
			CreatedByActorID:   r.CreatedByActorID,
			SourceInvocationID: r.SourceInvocationID.String,
		}
	}
	dpgSortLegacyRows(out)
	return out
}

func dpgFromRoomRows(in []store.ListLegacyDocumentPublicationGroupItemsByRoomRow) []dpgLegacyRow {
	out := make([]dpgLegacyRow, len(in))
	for i, r := range in {
		out[i] = dpgLegacyRow{
			DocumentID:         r.DocumentID,
			DocumentVersionID:  r.DocumentVersionID,
			Filename:           r.Filename,
			MediaType:          r.MediaType,
			SizeBytes:          r.SizeBytes,
			ContentObjectID:    r.ContentObjectID,
			Sha256:             r.Sha256,
			CreatedByActorID:   r.CreatedByActorID,
			SourceInvocationID: r.SourceInvocationID.String,
		}
	}
	dpgSortLegacyRows(out)
	return out
}

type dpgExplainNode struct {
	NodeType          string           `json:"Node Type"`
	IndexName         string           `json:"Index Name"`
	SharedHitBlocks   int64            `json:"Shared Hit Blocks"`
	SharedReadBlocks  int64            `json:"Shared Read Blocks"`
	TempReadBlocks    int64            `json:"Temp Read Blocks"`
	TempWrittenBlocks int64            `json:"Temp Written Blocks"`
	ActualRows        float64          `json:"Actual Rows"`
	Plans             []dpgExplainNode `json:"Plans"`
}

type dpgExplainJIT struct {
	Functions int `json:"Functions"`
}

type dpgExplainEnvelope struct {
	Plan          dpgExplainNode `json:"Plan"`
	JIT           *dpgExplainJIT `json:"JIT"`
	ExecutionTime float64        `json:"Execution Time"`
}

type dpgExplainResult struct {
	Buffers    int64
	TempBlocks int64
	JITFuncs   int
	ActualRows int64
	Indexes    map[string]bool
}

func dpgCollectExplainMetrics(n dpgExplainNode, indexes map[string]bool) (tempBlocks int64) {
	if n.IndexName != "" {
		indexes[n.IndexName] = true
	}
	tempBlocks = n.TempReadBlocks + n.TempWrittenBlocks
	for _, child := range n.Plans {
		tempBlocks += dpgCollectExplainMetrics(child, indexes)
	}
	return tempBlocks
}

func dpgExplainPrepared(t *testing.T, ctx context.Context, conn *pgxpool.Conn, stmtName, sqlText, argsLiteral, mode string) dpgExplainResult {
	t.Helper()
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("SET plan_cache_mode=%s: %v", mode, err)
	}
	if _, err := conn.Exec(ctx, "PREPARE "+stmtName+" AS "+sqlText, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("PREPARE %s (%s): %v", stmtName, mode, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
	}()
	execStmt := "EXECUTE " + stmtName + "(" + argsLiteral + ")"
	warmups := 1
	if mode == "auto" {
		warmups = 6
	}
	for i := 0; i < warmups; i++ {
		rows, err := conn.Query(ctx, execStmt, pgx.QueryExecModeSimpleProtocol)
		if err != nil {
			t.Fatalf("warmup %s (%s): %v", stmtName, mode, err)
		}
		for rows.Next() {
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			t.Fatalf("warmup rows.Err %s (%s): %v", stmtName, mode, err)
		}
		rows.Close()
	}
	var raw []byte
	if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execStmt, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		t.Fatalf("EXPLAIN %s (%s): %v", stmtName, mode, err)
	}
	var envelopes []dpgExplainEnvelope
	if err := json.Unmarshal(raw, &envelopes); err != nil || len(envelopes) == 0 {
		t.Fatalf("parse EXPLAIN JSON %s (%s): %v", stmtName, mode, err)
	}
	env := envelopes[0]
	indexes := make(map[string]bool)
	tempBlocks := dpgCollectExplainMetrics(env.Plan, indexes)
	jitFuncs := 0
	if env.JIT != nil {
		jitFuncs = env.JIT.Functions
	}
	return dpgExplainResult{
		Buffers:    env.Plan.SharedHitBlocks + env.Plan.SharedReadBlocks,
		TempBlocks: tempBlocks,
		JITFuncs:   jitFuncs,
		ActualRows: int64(env.Plan.ActualRows),
		Indexes:    indexes,
	}
}

func dpgMustExec(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sqlText string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(ctx, sqlText, args...); err != nil {
		t.Fatalf("exec failed: %v\nsql=%s", err, sqlText)
	}
}

func TestLegacyDocumentPublicationGroupQueriesDifferentialAndAuthzPG17(t *testing.T) {
	pool := dpgSetupIsolatedPool(t, "dpg_legacy_diff")
	ctx := t.Context()
	queries := store.New(pool)

	// Seed multi-tenant differential dataset covering:
	// - ten_large (300 docs: 210 unindexed legacy, 10 indexed, 5 trashed, 75 ordinary)
	//   crosses both > 64 hybrid threshold and > 200 resolve_human_documents_access_v2 branch
	// - ten_small (30 docs: <= 200 small-tenant fast path, 6 legacy unindexed + 2 indexed + 22 ordinary)
	// - ten_edge200 (200 active docs, 64 legacy unindexed -> exact upper edge of small tenant & <= 64 gate)
	// - ten_edge201 (201 active docs, 65 legacy unindexed -> exact lower edge of large tenant & > 64 gate)
	// - Security cases: departed room member, /btw non-owner, deleted room, thread room,
	//   suspended enterprise membership (by actor_id and by account_id), and active capture_sessions.
	for _, stmt := range []string{
		`INSERT INTO accounts(id, email, password_hash) VALUES
		   ('acc_lg_alice', 'lg_alice@t.test', 'x'),
		   ('acc_lg_bob', 'lg_bob@t.test', 'x'),
		   ('acc_lg_departed', 'lg_dep@t.test', 'x'),
		   ('acc_lg_suspended_actor', 'lg_sus_a@t.test', 'x'),
		   ('acc_lg_suspended_acct', 'lg_sus_c@t.test', 'x'),
		   ('acc_sm_alice', 'sm_alice@t.test', 'x'),
		   ('acc_sm_bob', 'sm_bob@t.test', 'x'),
		   ('acc_e200', 'e200@t.test', 'x'),
		   ('acc_e200_other', 'e200_o@t.test', 'x'),
		   ('acc_e201', 'e201@t.test', 'x'),
		   ('acc_e201_other', 'e201_o@t.test', 'x')`,
		`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		   ('act_lg_alice', 'ten_large', 'human', 'LG Alice', 'acc_lg_alice', NULL),
		   ('act_lg_bob', 'ten_large', 'human', 'LG Bob', 'acc_lg_bob', NULL),
		   ('act_lg_departed', 'ten_large', 'human', 'LG Departed', 'acc_lg_departed', NULL),
		   ('act_lg_suspended_actor', 'ten_large', 'human', 'LG SusActor', 'acc_lg_suspended_actor', NULL),
		   ('act_lg_suspended_acct', 'ten_large', 'human', 'LG SusAcct', 'acc_lg_suspended_acct', NULL),
		   ('act_lg_ag', 'ten_large', 'agent', 'LG Agent', NULL, 'lg-ag'),
		   ('act_sm_alice', 'ten_small', 'human', 'SM Alice', 'acc_sm_alice', NULL),
		   ('act_sm_bob', 'ten_small', 'human', 'SM Bob', 'acc_sm_bob', NULL),
		   ('act_sm_ag', 'ten_small', 'agent', 'SM Agent', NULL, 'sm-ag'),
		   ('act_e200', 'ten_edge200', 'human', 'E200', 'acc_e200', NULL),
		   ('act_e200_other', 'ten_edge200', 'human', 'E200 Other', 'acc_e200_other', NULL),
		   ('act_e201', 'ten_edge201', 'human', 'E201', 'acc_e201', NULL),
		   ('act_e201_other', 'ten_edge201', 'human', 'E201 Other', 'acc_e201_other', NULL)`,
		`INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status) VALUES
		   ('org_lg', 'ten_large', 'lg-org', 'LG Org', 'active')`,
		`INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, offboarded_at) VALUES
		   ('em_sus_actor', 'org_lg', 'ten_large', 'acc_lg_suspended_actor', 'act_lg_suspended_actor', 'member', 'suspended', false, NULL),
		   ('em_sus_acct', 'org_lg', 'ten_large', 'acc_lg_suspended_acct', NULL, 'member', 'offboarded', false, now())`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_kind, owner_human_actor_id) VALUES
		   ('rm_lg_main', 'ten_large', 'LG Main', 'act_lg_alice', 'standard', NULL)`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_kind, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id) VALUES
		   ('rm_lg_deleted', 'ten_large', 'LG Deleted', 'act_lg_alice', 'standard', now(), 'act_lg_alice', now(), 'act_lg_alice')`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications) VALUES
		   ('rm_lg_btw', 'ten_large', 'LG BTW', 'act_lg_alice', 'rm_lg_main', 'btw', 'act_lg_alice', true, true)`,
		`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, delivery_mode) VALUES
		   ('msg_lg_root', 'ten_large', 'rm_lg_main', 'act_lg_alice', 'root', '[{"type":"text","text":"root"}]'::jsonb, 'conversation', 'queue')`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES
		   ('rm_lg_thread', 'ten_large', 'LG Thread', 'act_lg_alice', 'rm_lg_main', 'msg_lg_root')`,
		`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
		   ('rm_lg_main', 'ten_large', 'act_lg_alice', 'owner', 'act_lg_alice'),
		   ('rm_lg_main', 'ten_large', 'act_lg_bob', 'member', 'act_lg_alice'),
		   ('rm_lg_main', 'ten_large', 'act_lg_departed', 'member', 'act_lg_alice'),
		   ('rm_lg_main', 'ten_large', 'act_lg_suspended_actor', 'member', 'act_lg_alice'),
		   ('rm_lg_main', 'ten_large', 'act_lg_suspended_acct', 'member', 'act_lg_alice'),
		   ('rm_lg_btw', 'ten_large', 'act_lg_alice', 'owner', 'act_lg_alice'),
		   ('rm_lg_btw', 'ten_large', 'act_lg_bob', 'member', 'act_lg_alice'),
		   ('rm_lg_deleted', 'ten_large', 'act_lg_alice', 'owner', 'act_lg_alice')`,
		`INSERT INTO room_member_states(room_id, actor_id, left_at, participation_epoch_id)
		 SELECT 'rm_lg_main', 'act_lg_departed', now(), rm.membership_epoch_id
		 FROM room_members rm
		 WHERE rm.room_id = 'rm_lg_main' AND rm.actor_id = 'act_lg_departed'`,
		// Seed a voice_session + capture_session in ten_large so resolve_human_documents_access_v2 takes its hardened capture-aware branch.
		`INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, closed_at, provider_room_name, participant_identity, purpose) VALUES
		   ('vs_lg_1', 'ten_large', 'rm_lg_main', 'act_lg_alice', 'closed', now(), 'lk_lg_1', 'p_lg_1', 'chat_dictation')`,
		`INSERT INTO capture_sessions(id, tenant_id, room_id, voice_session_id, created_by_actor_id, status, requested_transcript_start_offset_ms) VALUES
		   ('cap_lg_1', 'ten_large', 'rm_lg_main', 'vs_lg_1', 'act_lg_alice', 'finalized', 0)`,
		// ten_large documents (300 total; docs 221..225 are trashed after creation)
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_lg_' || lpad(g::text, 3, '0'), 'ten_large', 'LG Doc ' || g, 'pdf',
		        CASE WHEN g <= 90 THEN 'act_lg_alice' ELSE 'act_lg_bob' END, 'human',
		        'act_lg_alice', 'human', 'active'
		 FROM generate_series(1, 300) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, source_invocation_id)
		 SELECT 'ver_lg_' || lpad(g::text, 3, '0'), 'ten_large', 'doc_lg_' || lpad(g::text, 3, '0'), 1,
		        'lg_' || g || '.pdf', 'pdf', 'application/pdf', 1024 + g, repeat('a', 64), 'obj_lg_' || g,
		        CASE WHEN g <= 225 THEN 'agent_publication' ELSE 'ordinary_upload' END,
		        'act_lg_ag',
		        CASE WHEN g <= 225 THEN 'message-tree:lg_' || (g / 10) ELSE NULL END
		 FROM generate_series(1, 300) g`,
		`UPDATE documents SET status = 'trashed', trashed_at = now()
		 WHERE tenant_id = 'ten_large' AND id BETWEEN 'doc_lg_221' AND 'doc_lg_225'`,
		// Index docs 211..220 in document_publication_group_items so they must be excluded
		`INSERT INTO document_publication_groups(id, tenant_id, room_id, root_path, created_by_actor_id) VALUES
		   ('pg_lg_1', 'ten_large', 'rm_lg_main', '/out', 'act_lg_ag')`,
		`INSERT INTO document_publication_group_items(publication_group_id, tenant_id, ordinal, relative_path, document_id, document_version_id, excerpt)
		 SELECT 'pg_lg_1', 'ten_large', g - 211, 'idx_' || g || '.pdf',
		        'doc_lg_' || lpad(g::text, 3, '0'), 'ver_lg_' || lpad(g::text, 3, '0'), ''
		 FROM generate_series(211, 220) g`,
		// Bind docs 1..80 + 211..225 to rm_lg_main, docs 75..85 to rm_lg_thread (overlap 75..80 tests DISTINCT!),
		// docs 1..5 to rm_lg_btw and rm_lg_deleted.
		`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		 SELECT 'bnd_lg_main_' || g, 'ten_large', 'doc_lg_' || lpad(g::text, 3, '0'), 'room', 'rm_lg_main', 'editor', 'active'
		 FROM generate_series(1, 80) g
		 UNION ALL
		 SELECT 'bnd_lg_main_i_' || g, 'ten_large', 'doc_lg_' || lpad(g::text, 3, '0'), 'room', 'rm_lg_main', 'editor', 'active'
		 FROM generate_series(211, 225) g
		 UNION ALL
		 SELECT 'bnd_lg_thr_' || g, 'ten_large', 'doc_lg_' || lpad(g::text, 3, '0'), 'room', 'rm_lg_thread', 'editor', 'active'
		 FROM generate_series(75, 85) g
		 UNION ALL
		 SELECT 'bnd_lg_btw_' || g, 'ten_large', 'doc_lg_' || lpad(g::text, 3, '0'), 'room', 'rm_lg_btw', 'editor', 'active'
		 FROM generate_series(1, 5) g
		 UNION ALL
		 SELECT 'bnd_lg_del_' || g, 'ten_large', 'doc_lg_' || lpad(g::text, 3, '0'), 'room', 'rm_lg_deleted', 'editor', 'active'
		 FROM generate_series(1, 5) g`,
		// ten_small (30 docs)
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_sm_' || lpad(g::text, 3, '0'), 'ten_small', 'SM ' || g, 'pdf',
		        CASE WHEN g <= 10 THEN 'act_sm_alice' ELSE 'act_sm_bob' END, 'human', 'act_sm_alice', 'human', 'active'
		 FROM generate_series(1, 30) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, source_invocation_id)
		 SELECT 'ver_sm_' || lpad(g::text, 3, '0'), 'ten_small', 'doc_sm_' || lpad(g::text, 3, '0'), 1,
		        'sm_' || g || '.pdf', 'pdf', 'application/pdf', 512, repeat('b', 64), 'obj_sm_' || g,
		        CASE WHEN g <= 8 OR g BETWEEN 11 AND 13 THEN 'agent_publication' ELSE 'ordinary_upload' END, 'act_sm_ag',
		        CASE WHEN g <= 8 OR g BETWEEN 11 AND 13 THEN 'message-tree:sm_1' ELSE NULL END
		 FROM generate_series(1, 30) g`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ('rm_sm_1', 'ten_small', 'SM Rm', 'act_sm_alice')`,
		`INSERT INTO document_publication_groups(id, tenant_id, room_id, root_path, created_by_actor_id) VALUES
		   ('pg_sm_1', 'ten_small', 'rm_sm_1', '/out', 'act_sm_ag')`,
		`INSERT INTO document_publication_group_items(publication_group_id, tenant_id, ordinal, relative_path, document_id, document_version_id, excerpt)
		 SELECT 'pg_sm_1', 'ten_small', g - 7, 'sm_i_' || g || '.pdf',
		        'doc_sm_' || lpad(g::text, 3, '0'), 'ver_sm_' || lpad(g::text, 3, '0'), ''
		 FROM generate_series(7, 8) g`,
		// ten_edge200 (200 active docs, 64 legacy) & ten_edge201 (201 active docs, 65 legacy)
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_e200_' || lpad(g::text, 3, '0'), 'ten_edge200', 'E200 ' || g, 'pdf',
		        CASE WHEN g <= 12 THEN 'act_e200' ELSE 'act_e200_other' END, 'human', 'act_e200', 'human', 'active'
		 FROM generate_series(1, 200) g
		 UNION ALL
		 SELECT 'doc_e201_' || lpad(g::text, 3, '0'), 'ten_edge201', 'E201 ' || g, 'pdf',
		        CASE WHEN g <= 15 THEN 'act_e201' ELSE 'act_e201_other' END, 'human', 'act_e201', 'human', 'active'
		 FROM generate_series(1, 201) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, source_invocation_id)
		 SELECT 'ver_e200_' || lpad(g::text, 3, '0'), 'ten_edge200', 'doc_e200_' || lpad(g::text, 3, '0'), 1,
		        'e200_' || g || '.pdf', 'pdf', 'application/pdf', 256, repeat('c', 64), 'obj_e200_' || g,
		        CASE WHEN g <= 64 THEN 'agent_publication' ELSE 'ordinary_upload' END, 'act_e200',
		        CASE WHEN g <= 64 THEN 'message-tree:e200' ELSE NULL END
		 FROM generate_series(1, 200) g
		 UNION ALL
		 SELECT 'ver_e201_' || lpad(g::text, 3, '0'), 'ten_edge201', 'doc_e201_' || lpad(g::text, 3, '0'), 1,
		        'e201_' || g || '.pdf', 'pdf', 'application/pdf', 256, repeat('d', 64), 'obj_e201_' || g,
		        CASE WHEN g <= 65 THEN 'agent_publication' ELSE 'ordinary_upload' END, 'act_e201',
		        CASE WHEN g <= 65 THEN 'message-tree:e201' ELSE NULL END
		 FROM generate_series(1, 201) g`,
		`ANALYZE`,
	} {
		dpgMustExec(t, ctx, pool, stmt)
	}

	accountCases := []struct {
		accountID string
		wantCount int
	}{
		{"acc_lg_alice", 90},
		{"acc_lg_bob", 205},
		{"acc_lg_departed", 0},
		{"acc_lg_suspended_actor", 0},
		{"acc_lg_suspended_acct", 0},
		{"acc_sm_alice", 6},
		{"acc_sm_bob", 3},
		{"acc_e200", 12},
		{"acc_e201", 15},
		{"acc_missing", 0},
	}
	for _, tc := range accountCases {
		gotRaw, err := queries.ListLegacyDocumentPublicationGroupItemsByAccount(ctx, tc.accountID)
		if err != nil {
			t.Fatalf("ByAccount(%s): %v", tc.accountID, err)
		}
		got := dpgFromAccountRows(gotRaw)
		want := dpgScanLegacyRows(t, ctx, pool, dpgLegacyBaselineByAccountSQL, tc.accountID)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("ByAccount(%s) mismatch: got=%d rows want=%d rows", tc.accountID, len(got), len(want))
		}
		if len(got) != tc.wantCount {
			t.Fatalf("ByAccount(%s) count=%d want=%d", tc.accountID, len(got), tc.wantCount)
		}
	}

	roomCases := []struct {
		roomID    string
		accountID string
		wantCount int
	}{
		{"rm_lg_main", "acc_lg_alice", 80},
		{"rm_lg_main", "acc_lg_bob", 80},
		{"rm_lg_main", "acc_lg_departed", 0},
		{"rm_lg_main", "acc_lg_suspended_actor", 0},
		{"rm_lg_main", "acc_lg_suspended_acct", 0},
		{"rm_lg_thread", "acc_lg_alice", 85}, // 80 from parent + 5 distinct extra in thread
		{"rm_lg_btw", "acc_lg_alice", 5},
		{"rm_lg_btw", "acc_lg_bob", 0}, // /btw non-owner denied
		{"rm_lg_deleted", "acc_lg_alice", 0},
		{"rm_lg_missing", "acc_lg_alice", 0},
	}
	for _, tc := range roomCases {
		gotRaw, err := queries.ListLegacyDocumentPublicationGroupItemsByRoom(ctx, store.ListLegacyDocumentPublicationGroupItemsByRoomParams{
			RoomID:    tc.roomID,
			AccountID: tc.accountID,
		})
		if err != nil {
			t.Fatalf("ByRoom(%s, %s): %v", tc.roomID, tc.accountID, err)
		}
		got := dpgFromRoomRows(gotRaw)
		want := dpgScanLegacyRows(t, ctx, pool, dpgLegacyBaselineByRoomSQL, tc.roomID, tc.accountID)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("ByRoom(%s, %s) mismatch: got=%d rows want=%d rows", tc.roomID, tc.accountID, len(got), len(want))
		}
		if len(got) != tc.wantCount {
			t.Fatalf("ByRoom(%s, %s) count=%d want=%d", tc.roomID, tc.accountID, len(got), tc.wantCount)
		}
	}
}

func TestLegacyDocumentPublicationGroupQueriesPlanAndBufferPG17(t *testing.T) {
	pool := dpgSetupIsolatedPool(t, "dpg_legacy_plan")
	ctx := t.Context()

	compiledByAccountSQL := dpgCaptureCompiledSQL(t, func(q *store.Queries) {
		_, _ = q.ListLegacyDocumentPublicationGroupItemsByAccount(ctx, "probe")
	})
	compiledByRoomSQL := dpgCaptureCompiledSQL(t, func(q *store.Queries) {
		_, _ = q.ListLegacyDocumentPublicationGroupItemsByRoom(ctx, store.ListLegacyDocumentPublicationGroupItemsByRoomParams{
			RoomID:    "rm_probe",
			AccountID: "probe",
		})
	})

	// Seed multi-tenant scale fixture:
	// - ten_hm: 2,000 docs (1,000 unauthorized unindexed legacy + 1,000 ordinary), 1 dense room (200 legacy + 200 ordinary)
	// - ten_nc: 2,000 docs (100 indexed legacy + 1,900 ordinary), 2,000 room bindings + 1 tiny room (0 bindings)
	// - ten_sm: 30 ordinary docs (small tenant inside multi-tenant DB)
	for _, stmt := range []string{
		`INSERT INTO accounts(id, email, password_hash) VALUES
		   ('acc_hm_unauth', 'hm_u@t.test', 'x'),
		   ('acc_hm_owner', 'hm_o@t.test', 'x'),
		   ('acc_nc_owner', 'nc_o@t.test', 'x'),
		   ('acc_sm_owner', 'sm_o@t.test', 'x')`,
		`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		   ('act_hm_unauth', 'ten_hm', 'human', 'HM Unauth', 'acc_hm_unauth', NULL),
		   ('act_hm_owner', 'ten_hm', 'human', 'HM Owner', 'acc_hm_owner', NULL),
		   ('act_hm_ag', 'ten_hm', 'agent', 'HM Ag', NULL, 'hm-ag'),
		   ('act_nc_owner', 'ten_nc', 'human', 'NC Owner', 'acc_nc_owner', NULL),
		   ('act_nc_ag', 'ten_nc', 'agent', 'NC Ag', NULL, 'nc-ag'),
		   ('act_sm_owner', 'ten_sm', 'human', 'SM Owner', 'acc_sm_owner', NULL)`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
		   ('rm_hm_dense', 'ten_hm', 'HM Dense', 'act_hm_owner'),
		   ('rm_nc_all', 'ten_nc', 'NC All', 'act_nc_owner'),
		   ('rm_nc_tiny', 'ten_nc', 'NC Tiny', 'act_nc_owner')`,
		`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
		   ('rm_hm_dense', 'ten_hm', 'act_hm_owner', 'owner', 'act_hm_owner'),
		   ('rm_nc_all', 'ten_nc', 'act_nc_owner', 'owner', 'act_nc_owner'),
		   ('rm_nc_tiny', 'ten_nc', 'act_nc_owner', 'owner', 'act_nc_owner')`,
		`INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, closed_at, provider_room_name, participant_identity, purpose) VALUES
		   ('vs_hm_1', 'ten_hm', 'rm_hm_dense', 'act_hm_owner', 'closed', now(), 'lk_hm_1', 'p_hm_1', 'chat_dictation'),
		   ('vs_nc_1', 'ten_nc', 'rm_nc_all', 'act_nc_owner', 'closed', now(), 'lk_nc_1', 'p_nc_1', 'chat_dictation')`,
		`INSERT INTO capture_sessions(id, tenant_id, room_id, voice_session_id, created_by_actor_id, status, requested_transcript_start_offset_ms) VALUES
		   ('cap_hm_1', 'ten_hm', 'rm_hm_dense', 'vs_hm_1', 'act_hm_owner', 'finalized', 0),
		   ('cap_nc_1', 'ten_nc', 'rm_nc_all', 'vs_nc_1', 'act_nc_owner', 'finalized', 0)`,
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_hm_' || lpad(g::text, 4, '0'), 'ten_hm', 'HM ' || g, 'pdf',
		        CASE WHEN g BETWEEN 1001 AND 1005 THEN 'act_hm_unauth' ELSE 'act_hm_owner' END, 'human', 'act_hm_owner', 'human', 'active'
		 FROM generate_series(1, 2000) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, source_invocation_id)
		 SELECT 'ver_hm_' || lpad(g::text, 4, '0'), 'ten_hm', 'doc_hm_' || lpad(g::text, 4, '0'), 1,
		        'hm_' || g || '.pdf', 'pdf', 'application/pdf', 1024, repeat('a', 64), 'obj_hm_' || g,
		        CASE WHEN g <= 1000 THEN 'agent_publication' ELSE 'ordinary_upload' END, 'act_hm_ag',
		        CASE WHEN g <= 1000 THEN 'message-tree:hm_' || (g / 10) ELSE NULL END
		 FROM generate_series(1, 2000) g`,
		`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		 SELECT 'bnd_hm_l_' || g, 'ten_hm', 'doc_hm_' || lpad(g::text, 4, '0'), 'room', 'rm_hm_dense', 'editor', 'active'
		 FROM generate_series(1, 200) g
		 UNION ALL
		 SELECT 'bnd_hm_o_' || g, 'ten_hm', 'doc_hm_' || lpad((1000 + g)::text, 4, '0'), 'room', 'rm_hm_dense', 'editor', 'active'
		 FROM generate_series(1, 200) g`,
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_nc_' || lpad(g::text, 4, '0'), 'ten_nc', 'NC ' || g, 'pdf', 'act_nc_owner', 'human', 'act_nc_owner', 'human', 'active'
		 FROM generate_series(1, 2000) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, source_invocation_id)
		 SELECT 'ver_nc_' || lpad(g::text, 4, '0'), 'ten_nc', 'doc_nc_' || lpad(g::text, 4, '0'), 1,
		        'nc_' || g || '.pdf', 'pdf', 'application/pdf', 1024, repeat('b', 64), 'obj_nc_' || g,
		        CASE WHEN g <= 100 THEN 'agent_publication' ELSE 'ordinary_upload' END, 'act_nc_ag',
		        CASE WHEN g <= 100 THEN 'message-tree:nc_' || (g / 10) ELSE NULL END
		 FROM generate_series(1, 2000) g`,
		`INSERT INTO document_publication_groups(id, tenant_id, room_id, root_path, created_by_actor_id) VALUES
		   ('pg_nc_1', 'ten_nc', 'rm_nc_all', '/out', 'act_nc_ag')`,
		`INSERT INTO document_publication_group_items(publication_group_id, tenant_id, ordinal, relative_path, document_id, document_version_id, excerpt)
		 SELECT 'pg_nc_1', 'ten_nc', g - 1, 'nc_' || g || '.pdf',
		        'doc_nc_' || lpad(g::text, 4, '0'), 'ver_nc_' || lpad(g::text, 4, '0'), ''
		 FROM generate_series(1, 100) g`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
		 SELECT 'rm_nc_bg_' || lpad(g::text, 2, '0'), 'ten_nc', 'NC BG ' || g, 'act_nc_owner'
		 FROM generate_series(1, 20) g`,
		`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		 SELECT 'bnd_nc_' || g, 'ten_nc', 'doc_nc_' || lpad(g::text, 4, '0'), 'room', 'rm_nc_bg_' || lpad((1 + (g % 20))::text, 2, '0'), 'editor', 'active'
		 FROM generate_series(1, 2000) g`,
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_sm_' || lpad(g::text, 3, '0'), 'ten_sm', 'SM ' || g, 'pdf', 'act_sm_owner', 'human', 'act_sm_owner', 'human', 'active'
		 FROM generate_series(1, 30) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
		 SELECT 'ver_sm_' || lpad(g::text, 3, '0'), 'ten_sm', 'doc_sm_' || lpad(g::text, 3, '0'), 1,
		        'sm_' || g || '.pdf', 'pdf', 'application/pdf', 512, repeat('c', 64), 'obj_sm_' || g, 'ordinary_upload', 'act_sm_owner'
		 FROM generate_series(1, 30) g`,
		// Also seed a third large tenant (2,000 docs) so documents_agent_list_owner_idx selectivity matches realistic multi-tenant DBs.
		`INSERT INTO accounts(id, email, password_hash) VALUES ('acc_bg_owner', 'bg_o@t.test', 'x')`,
		`INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ('act_bg_owner', 'ten_bg', 'human', 'BG Owner', 'acc_bg_owner')`,
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_bg_' || lpad(g::text, 4, '0'), 'ten_bg', 'BG ' || g, 'pdf', 'act_bg_owner', 'human', 'act_bg_owner', 'human', 'active'
		 FROM generate_series(1, 2000) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
		 SELECT 'ver_bg_' || lpad(g::text, 4, '0'), 'ten_bg', 'doc_bg_' || lpad(g::text, 4, '0'), 1,
		        'bg_' || g || '.pdf', 'pdf', 'application/pdf', 1024, repeat('d', 64), 'obj_bg_' || g, 'ordinary_upload', 'act_bg_owner'
		 FROM generate_series(1, 2000) g`,
		`VACUUM ANALYZE`,
	} {
		dpgMustExec(t, ctx, pool, stmt)
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	type perfCase struct {
		name           string
		baseSQL        string
		newSQL         string
		argsLiteral    string
		minBufferRatio float64
		requireIndex   string
	}
	cases := []perfCase{
		{
			name:           "ByAccount_high_match_unauth",
			baseSQL:        dpgLegacyBaselineByAccountSQL,
			newSQL:         compiledByAccountSQL,
			argsLiteral:    `'acc_hm_unauth'`,
			minBufferRatio: 4.0,
		},
		{
			name:           "ByAccount_nocand_indexed",
			baseSQL:        dpgLegacyBaselineByAccountSQL,
			newSQL:         compiledByAccountSQL,
			argsLiteral:    `'acc_nc_owner'`,
			minBufferRatio: 4.0,
		},
		{
			name:           "ByAccount_small_tenant",
			baseSQL:        dpgLegacyBaselineByAccountSQL,
			newSQL:         compiledByAccountSQL,
			argsLiteral:    `'acc_sm_owner'`,
			minBufferRatio: 1.5,
		},
		{
			name:           "ByRoom_tiny_in_dense_tenant",
			baseSQL:        dpgLegacyBaselineByRoomSQL,
			newSQL:         compiledByRoomSQL,
			argsLiteral:    `'rm_nc_tiny', 'acc_nc_owner'`,
			minBufferRatio: 3.0,
			requireIndex:   "document_bindings_room_list_idx",
		},
		{
			name:           "ByRoom_dense_200_legacy",
			baseSQL:        dpgLegacyBaselineByRoomSQL,
			newSQL:         compiledByRoomSQL,
			argsLiteral:    `'rm_hm_dense', 'acc_hm_owner'`,
			minBufferRatio: 2.0,
			requireIndex:   "document_bindings_room_list_idx",
		},
	}

	modes := []string{"force_custom_plan", "force_generic_plan", "auto"}
	for ci, tc := range cases {
		for mi, mode := range modes {
			baseRes := dpgExplainPrepared(t, ctx, conn, fmt.Sprintf("dpg_base_%d_%d", ci, mi), tc.baseSQL, tc.argsLiteral, mode)
			newRes := dpgExplainPrepared(t, ctx, conn, fmt.Sprintf("dpg_new_%d_%d", ci, mi), tc.newSQL, tc.argsLiteral, mode)
			if newRes.ActualRows != baseRes.ActualRows {
				t.Fatalf("%s (%s) row mismatch: new=%d base=%d", tc.name, mode, newRes.ActualRows, baseRes.ActualRows)
			}
			if newRes.TempBlocks != 0 {
				t.Fatalf("%s (%s) unexpected temp spill: %d blocks", tc.name, mode, newRes.TempBlocks)
			}
			if newRes.JITFuncs != 0 {
				t.Fatalf("%s (%s) unexpected JIT compilation: %d functions", tc.name, mode, newRes.JITFuncs)
			}
			if tc.requireIndex != "" && !newRes.Indexes[tc.requireIndex] {
				t.Fatalf("%s (%s) missing expected index %q (saw %v)", tc.name, mode, tc.requireIndex, newRes.Indexes)
			}
			ratio := float64(baseRes.Buffers) / float64(max(newRes.Buffers, 1))
			if ratio < tc.minBufferRatio {
				t.Fatalf("%s (%s) buffer reduction %.2fx < %.2fx (base=%d new=%d)", tc.name, mode, ratio, tc.minBufferRatio, baseRes.Buffers, newRes.Buffers)
			}
		}
	}
}

func TestLegacyDocumentPublicationGroupQueriesConcurrentMutationsPG17(t *testing.T) {
	pool := dpgSetupIsolatedPool(t, "dpg_legacy_conc")
	ctx := t.Context()
	queries := store.New(pool)

	for _, stmt := range []string{
		`INSERT INTO accounts(id, email, password_hash) VALUES ('acc_c_alice', 'c_alice@t.test', 'x')`,
		`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		   ('act_c_alice', 'ten_conc', 'human', 'Conc Alice', 'acc_c_alice', NULL),
		   ('act_c_ag', 'ten_conc', 'agent', 'Conc Ag', NULL, 'conc-ag')`,
		`INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status) VALUES
		   ('org_c', 'ten_conc', 'conc-org', 'Conc Org', 'active')`,
		`INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status) VALUES
		   ('em_c_alice', 'org_c', 'ten_conc', 'acc_c_alice', 'act_c_alice', 'member', 'active')`,
		`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
		   ('rm_c_main', 'ten_conc', 'Conc Main', 'act_c_alice')`,
		`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
		   ('rm_c_main', 'ten_conc', 'act_c_alice', 'owner', 'act_c_alice')`,
		`INSERT INTO document_publication_groups(id, tenant_id, room_id, root_path, created_by_actor_id) VALUES
		   ('pg_c_1', 'ten_conc', 'rm_c_main', '/out', 'act_c_ag')`,
		`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		 SELECT 'doc_c_' || lpad(g::text, 3, '0'), 'ten_conc', 'C ' || g, 'pdf', 'act_c_alice', 'human', 'act_c_alice', 'human', 'active'
		 FROM generate_series(1, 80) g`,
		`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, source_invocation_id)
		 SELECT 'ver_c_' || lpad(g::text, 3, '0'), 'ten_conc', 'doc_c_' || lpad(g::text, 3, '0'), 1,
		        'c_' || g || '.pdf', 'pdf', 'application/pdf', 512, repeat('e', 64), 'obj_c_' || g,
		        'agent_publication', 'act_c_ag', 'message-tree:conc_1'
		 FROM generate_series(1, 80) g`,
		`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		 SELECT 'bnd_c_' || g, 'ten_conc', 'doc_c_' || lpad(g::text, 3, '0'), 'room', 'rm_c_main', 'editor', 'active'
		 FROM generate_series(1, 80) g`,
	} {
		dpgMustExec(t, ctx, pool, stmt)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	stopCh := make(chan struct{})

	// Concurrent ByAccount and ByRoom readers verify no duplicate document_ids and clean execution.
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
				}
				if worker%2 == 0 {
					rows, err := queries.ListLegacyDocumentPublicationGroupItemsByAccount(ctx, "acc_c_alice")
					if err != nil {
						errCh <- fmt.Errorf("ByAccount worker %d: %w", worker, err)
						return
					}
					seen := make(map[string]struct{}, len(rows))
					for _, row := range rows {
						if _, dup := seen[row.DocumentID]; dup {
							errCh <- fmt.Errorf("ByAccount worker %d saw duplicate %s", worker, row.DocumentID)
							return
						}
						seen[row.DocumentID] = struct{}{}
					}
				} else {
					rows, err := queries.ListLegacyDocumentPublicationGroupItemsByRoom(ctx, store.ListLegacyDocumentPublicationGroupItemsByRoomParams{
						RoomID:    "rm_c_main",
						AccountID: "acc_c_alice",
					})
					if err != nil {
						errCh <- fmt.Errorf("ByRoom worker %d: %w", worker, err)
						return
					}
					seen := make(map[string]struct{}, len(rows))
					for _, row := range rows {
						if _, dup := seen[row.DocumentID]; dup {
							errCh <- fmt.Errorf("ByRoom worker %d saw duplicate %s", worker, row.DocumentID)
							return
						}
						seen[row.DocumentID] = struct{}{}
					}
				}
			}
		}(r)
	}

	// Concurrent mutations: toggle publication group index membership & enterprise membership status.
	for iter := 0; iter < 15; iter++ {
		if _, err := pool.Exec(ctx, `
			INSERT INTO document_publication_group_items(publication_group_id, tenant_id, ordinal, relative_path, document_id, document_version_id, excerpt)
			VALUES ('pg_c_1', 'ten_conc', 0, 'c_1.pdf', 'doc_c_001', 'ver_c_001', '')
			ON CONFLICT (publication_group_id, ordinal) DO NOTHING`); err != nil {
			t.Fatalf("insert pgi iter %d: %v", iter, err)
		}
		if _, err := pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'suspended' WHERE id = 'em_c_alice'`); err != nil {
			t.Fatalf("suspend em iter %d: %v", iter, err)
		}
		if _, err := pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'active' WHERE id = 'em_c_alice'`); err != nil {
			t.Fatalf("reactivate em iter %d: %v", iter, err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM document_publication_group_items WHERE publication_group_id = 'pg_c_1' AND ordinal = 0`); err != nil {
			t.Fatalf("delete pgi iter %d: %v", iter, err)
		}
	}
	close(stopCh)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	// Final deterministic check: suspending enterprise membership immediately hides all rows.
	dpgMustExec(t, ctx, pool, `UPDATE enterprise_memberships SET status = 'suspended' WHERE id = 'em_c_alice'`)
	acctRows, err := queries.ListLegacyDocumentPublicationGroupItemsByAccount(ctx, "acc_c_alice")
	if err != nil {
		t.Fatalf("post-suspend ByAccount: %v", err)
	}
	roomRows, err := queries.ListLegacyDocumentPublicationGroupItemsByRoom(ctx, store.ListLegacyDocumentPublicationGroupItemsByRoomParams{
		RoomID:    "rm_c_main",
		AccountID: "acc_c_alice",
	})
	if err != nil {
		t.Fatalf("post-suspend ByRoom: %v", err)
	}
	if len(acctRows) != 0 || len(roomRows) != 0 {
		t.Fatalf("post-suspend rows leaked: acct=%d room=%d", len(acctRows), len(roomRows))
	}
}
