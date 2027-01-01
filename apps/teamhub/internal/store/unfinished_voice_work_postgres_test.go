package store_test

import (
	"encoding/json"
	"maps"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// The pool owns a fresh database. Use ordinary tables on a pinned connection
// so plans can use parallel workers and account for shared buffer visits.
func voiceWorkFixture(t testing.TB, pool *pgxpool.Pool) *pgxpool.Conn {
	t.Helper()
	conn, err := pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(conn.Release)
	voiceWorkExec(t, conn, `
CREATE SCHEMA voice_work;
SET search_path = voice_work;
CREATE TABLE voice_sessions (LIKE public.voice_sessions INCLUDING ALL);
CREATE TABLE capture_sessions (LIKE public.capture_sessions INCLUDING ALL);`)
	return conn
}

func voiceWorkExec(t testing.TB, conn *pgxpool.Conn, sql string) {
	t.Helper()
	if _, err := conn.Exec(t.Context(), sql); err != nil {
		t.Fatal(err)
	}
}

func seedVoiceWork(t testing.TB, conn *pgxpool.Conn) {
	t.Helper()
	voiceWorkExec(t, conn, `
INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,provider_room_name,participant_identity,purpose,closed_at)
SELECT 'v'||i,'tenant','room','actor','closed',
       'room'||i,'participant'||i,'hardware_control',now()
FROM generate_series(1,10000) i;
INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
 requested_transcript_start_offset_ms,staging_deleted_at,document_id,document_version_id,transcript_document_id,transcript_document_version_id)
SELECT 'c'||i,'tenant','room','actor','finalized','v'||i,0,now(),'d'||i,'dv'||i,'tr'||i,'tv'||i
FROM generate_series(1,10000) i;
ANALYZE voice_sessions;
ANALYZE capture_sessions;`)
}

func addVoiceWork(t testing.TB, conn *pgxpool.Conn) {
	t.Helper()
	voiceWorkExec(t, conn, `
UPDATE voice_sessions SET status=s.state,closed_at=NULL
FROM (VALUES ('v1','closing'),('v2','provisioning'),('v3','connected'),('v4','reconnecting')) AS s(voice_id,state)
WHERE id=s.voice_id;
INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
 requested_transcript_start_offset_ms,stop_requested_at,materialize_requested_at,transcript_recovery_status,transcript_recovery_total_ms,quick_notes_state,staging_deleted_at)
VALUES
 ('start','tenant','room','actor','starting','v1',0,now(),now(),NULL,NULL,NULL,NULL),
 ('record','tenant','room','actor','recording','v2',0,now(),now(),NULL,NULL,NULL,NULL),
 ('stop','tenant','room','actor','finalizing','v3',0,now(),now(),NULL,NULL,NULL,NULL),
 ('retry','tenant','room','actor','recovering','v4',0,now(),now(),'running',100,NULL,now()),
 ('notes','tenant','room','actor','recovering','v5',0,NULL,NULL,'pending',100,'pending',NULL),
 ('clean','tenant','room','actor','failed','v6',0,now(),now(),'running',100,NULL,NULL),
 ('done','tenant','room','actor','failed','v7',0,NULL,NULL,NULL,NULL,NULL,now()),
 ('recovered','tenant','room','actor','recovering','v8',0,NULL,NULL,'running',100,'failed',NULL),
 ('succeeded','tenant','room','actor','recovering','v9',0,NULL,NULL,'succeeded',100,'failed',NULL),
 ('no-document','tenant','room','actor','finalized','v10',0,now(),now(),'pending',100,NULL,NULL),
 ('no-stop','tenant','room','actor','finalizing','v11',0,NULL,NULL,NULL,NULL,NULL,NULL),
 ('transcribed','tenant','room','actor','recovering','v12',0,NULL,now(),NULL,NULL,NULL,NULL),
 ('completion-failed','tenant','room','actor','recovering','v13',0,NULL,now(),NULL,NULL,NULL,NULL),
 ('recovery-failed','tenant','room','actor','recovering','v14',0,NULL,NULL,'failed',100,NULL,NULL),
 ('ready','tenant','room','actor','recovering','v15',0,NULL,NULL,'pending',100,NULL,NULL);
UPDATE capture_sessions SET quick_notes_state='ready',quick_notes='{}' WHERE id='ready';
UPDATE capture_sessions SET transcript_document_id='tr',transcript_document_version_id='tv' WHERE id='transcribed';
UPDATE capture_sessions SET transcript_recovered_at=now() WHERE id='recovered';
UPDATE capture_sessions SET transcript_document_id=NULL,transcript_document_version_id=NULL WHERE id IN ('c1','c2','c3');
UPDATE capture_sessions SET staging_deleted_at=NULL WHERE id='c2';
UPDATE capture_sessions SET voice_completion_failed_at=now(),voice_completion_failure_code='terminal' WHERE id IN ('c3','completion-failed');
ANALYZE voice_sessions;
ANALYZE capture_sessions;`)
}

func seedRecoveringVoiceWork(t testing.TB, conn *pgxpool.Conn) {
	t.Helper()
	voiceWorkExec(t, conn, `
TRUNCATE capture_sessions;
INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
 requested_transcript_start_offset_ms,transcript_recovery_status,transcript_recovery_total_ms,quick_notes_state)
SELECT 'c'||i,'tenant','room','actor','recovering','v'||(1+(i-1)%10000),0,'succeeded',100,'failed'
FROM generate_series(1,100000) i;
ANALYZE capture_sessions;`)
}

func TestListUnfinishedVoiceWorkTranscriptOnlyPostgres(t *testing.T) {
	conn := voiceWorkFixture(t, zm6SetupIsolatedPool(t, "voice_transcript_only"))
	// Keep the restart cases separate from the plan and benchmark fixtures.
	// Only the synthetic no-input row lacks both audio and a frozen end.
	voiceWorkExec(t, conn, `
INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,provider_room_name,participant_identity,purpose,closed_at)
SELECT 'v'||i,'tenant','room','actor','closed','room'||i,'participant'||i,'hardware_control',now()
FROM generate_series(1,8) i;
INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
 requested_transcript_start_offset_ms,transcript_start_offset_ms,transcript_end_offset_ms,staging_deleted_at)
VALUES
 ('pending-clean','tenant','room','actor','finalized','v1',0,0,1000,now()),
 ('pending','tenant','room','actor','finalized','v2',0,0,1000,NULL),
 ('delivered-clean','tenant','room','actor','finalized','v3',0,0,1000,now()),
 ('delivered','tenant','room','actor','finalized','v4',0,0,1000,NULL),
 ('terminal-clean','tenant','room','actor','finalized','v5',0,0,1000,now()),
 ('terminal','tenant','room','actor','finalized','v6',0,0,1000,NULL),
 ('failed','tenant','room','actor','failed','v7',0,0,1000,NULL),
 ('no-input','tenant','room','actor','finalized','v8',0,0,NULL,now());
UPDATE capture_sessions SET transcript_document_id='tr-'||id,transcript_document_version_id='tv-'||id
WHERE id IN ('delivered-clean','delivered');
UPDATE capture_sessions SET voice_completion_attempts=1,voice_completion_failed_at=now(),voice_completion_failure_code='retry_exhausted'
WHERE id IN ('terminal-clean','terminal');`)
	rows, err := store.New(conn).ListUnfinishedVoiceWork(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	got := map[store.ListUnfinishedVoiceWorkRow]int{}
	for _, row := range rows {
		got[row]++
	}
	want := map[store.ListUnfinishedVoiceWorkRow]int{
		{Kind: "completion", ID: "pending-clean"}:  1,
		{Kind: "completion", ID: "pending"}:        1,
		{Kind: "staging_cleanup", ID: "pending"}:   1,
		{Kind: "staging_cleanup", ID: "delivered"}: 1,
		{Kind: "staging_cleanup", ID: "terminal"}:  1,
		{Kind: "staging_cleanup", ID: "failed"}:    1,
	}
	if !maps.Equal(got, want) {
		t.Fatalf("transcript-only work = %v, want %v", got, want)
	}
}

func TestListUnfinishedVoiceWorkPostgres(t *testing.T) {
	ctx := t.Context()
	conn := voiceWorkFixture(t, zm6SetupIsolatedPool(t, "voice_work"))
	q := store.New(conn)
	if rows, err := q.ListUnfinishedVoiceWork(ctx); err != nil || len(rows) != 0 {
		t.Fatalf("empty tables: got %d jobs, err=%v", len(rows), err)
	}
	seedVoiceWork(t, conn)
	checkVoiceWorkPlan(t, conn, 0)
	addVoiceWork(t, conn)
	rows, err := q.ListUnfinishedVoiceWork(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := map[store.ListUnfinishedVoiceWorkRow]int{}
	for _, row := range rows {
		got[row]++
	}
	want := map[store.ListUnfinishedVoiceWorkRow]int{
		{Kind: "session", ID: "v2"}:                    1,
		{Kind: "session", ID: "v3"}:                    1,
		{Kind: "session", ID: "v4"}:                    1,
		{Kind: "capture", ID: "no-stop"}:               1,
		{Kind: "materialize", ID: "transcribed"}:       1,
		{Kind: "materialize", ID: "completion-failed"}: 1,
		{Kind: "completion", ID: "recovery-failed"}:    1,
		{Kind: "transcript_recovery", ID: "ready"}:     1,
		{Kind: "session", ID: "v1"}:                    1,
		{Kind: "capture", ID: "start"}:                 1,
		{Kind: "capture", ID: "record"}:                1,
		{Kind: "capture", ID: "stop"}:                  1,
		{Kind: "stop", ID: "stop"}:                     1,
		{Kind: "materialize", ID: "stop"}:              1,
		{Kind: "materialize", ID: "retry"}:             1,
		{Kind: "transcript_recovery", ID: "retry"}:     1,
		{Kind: "completion", ID: "retry"}:              1,
		{Kind: "transcript_recovery", ID: "notes"}:     1,
		{Kind: "staging_cleanup", ID: "clean"}:         1,
		{Kind: "staging_cleanup", ID: "no-document"}:   1,
		{Kind: "completion", ID: "c1"}:                 1,
		{Kind: "completion", ID: "c2"}:                 1,
		{Kind: "staging_cleanup", ID: "c2"}:            1,
	}
	if !maps.Equal(got, want) {
		t.Fatalf("unfinished work = %v, want %v", got, want)
	}

	checkVoiceWorkPlan(t, conn, len(rows))

	// An all-recovering history can pass a terminal-only filter without
	// producing any work. It must not reach job expansion.
	voiceWorkExec(t, conn, "UPDATE voice_sessions SET status='closed',closed_at=now() WHERE status<>'closed'; ANALYZE voice_sessions;")
	seedRecoveringVoiceWork(t, conn)
	checkVoiceWorkPlan(t, conn, 0)
}

type voiceWorkPlan struct {
	Kind     string `json:"Node Type"`
	Relation string `json:"Relation Name"`
	Rows     int64  `json:"Actual Rows"`
	Loops    int64  `json:"Actual Loops"`
	Estimate int64  `json:"Plan Rows"`
	Plans    []voiceWorkPlan
}

func checkVoiceWorkPlan(t *testing.T, conn *pgxpool.Conn, jobs int) {
	t.Helper()
	ctx := t.Context()
	// Charge hits as well as reads. A second pass over Capture history must
	// fail even on a warm cache, independent of elapsed time or scan type.
	sql, _ := zm6SpySQL(func(q *store.Queries) { _, _ = q.ListUnfinishedVoiceWork(ctx) })
	var raw []byte
	if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	// Root counters already include all child nodes.
	var plan []struct {
		Plan struct {
			voiceWorkPlan
			SharedHits  int64 `json:"Shared Hit Blocks"`
			SharedReads int64 `json:"Shared Read Blocks"`
			LocalHits   int64 `json:"Local Hit Blocks"`
			LocalReads  int64 `json:"Local Read Blocks"`
			TempReads   int64 `json:"Temp Read Blocks"`
			TempWrites  int64 `json:"Temp Written Blocks"`
		}
	}
	if err := json.Unmarshal(raw, &plan); err != nil {
		t.Fatal(err)
	}
	var pages int64
	if err := conn.QueryRow(ctx, `SELECT (pg_relation_size('voice_sessions')+pg_relation_size('capture_sessions')) / current_setting('block_size')::bigint`).Scan(&pages); err != nil {
		t.Fatal(err)
	}
	root := plan[0].Plan
	blocks := root.SharedHits + root.SharedReads + root.LocalHits + root.LocalReads + root.TempReads + root.TempWrites
	t.Logf("%d jobs, %d estimated, %d buffer visits for %d heap pages", root.Rows, root.Estimate, blocks, pages)
	// Allow two orders of magnitude for selectivity and set-size estimates.
	// A near-table-sized estimate for a handful of jobs hides parallel plans.
	if root.Rows != int64(jobs) || root.Estimate > 100*max(1, int64(jobs)) {
		t.Errorf("expected %d jobs, got %d, estimated %d", jobs, root.Rows, root.Estimate)
	}
	// Count logical scans, not workers. Bound the rows crossing each edge,
	// allowing for rounding of per-loop averages on parallel plans.
	scans := 0
	var visit func(voiceWorkPlan)
	visit = func(node voiceWorkPlan) {
		if node.Relation == "capture_sessions" {
			scans++
		}
		if node.Rows*node.Loops > int64(jobs)+node.Loops/2 {
			t.Errorf("%s passed %d rows x %d loops for %d jobs", node.Kind, node.Rows, node.Loops, jobs)
		}
		for _, child := range node.Plans {
			visit(child)
		}
	}
	visit(root.voiceWorkPlan)
	if scans > 1 {
		t.Errorf("expected a single capture scan, got %d", scans)
	}
	if blocks == 0 || blocks > pages*5/4 {
		t.Fatalf("expected at most one pass plus 25%% headroom: %s", raw)
	}
}

func BenchmarkListUnfinishedVoiceWorkPostgres(b *testing.B) {
	conn := voiceWorkFixture(b, setupIsolatedQuietWakeBenchPool(b))
	seedVoiceWork(b, conn)
	addVoiceWork(b, conn)
	benchmarkVoiceWork(b, conn, 23)
}

func BenchmarkListUnfinishedVoiceWorkRecoveringPostgres(b *testing.B) {
	conn := voiceWorkFixture(b, setupIsolatedQuietWakeBenchPool(b))
	seedVoiceWork(b, conn)
	seedRecoveringVoiceWork(b, conn)
	benchmarkVoiceWork(b, conn, 0)
}

func benchmarkVoiceWork(b *testing.B, conn *pgxpool.Conn, want int) {
	b.Helper()
	q := store.New(conn)
	ctx := b.Context()
	b.ReportAllocs()
	for b.Loop() {
		rows, err := q.ListUnfinishedVoiceWork(ctx)
		if err != nil || len(rows) != want {
			b.Fatalf("got %d jobs, want %d, err=%v", len(rows), want, err)
		}
	}
}
