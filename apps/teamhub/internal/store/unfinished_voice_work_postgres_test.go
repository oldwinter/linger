package store_test

import (
	"context"
	"encoding/json"
	"maps"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Keep the migrated row layout, checks and indexes without creating accounts,
// documents and rooms for thousands of already settled recordings.
func voiceWorkFixture(t testing.TB, pool *pgxpool.Pool) pgx.Tx {
	t.Helper()
	ctx := t.Context()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := tx.Rollback(context.Background()); err != nil {
			t.Error(err)
		}
	})
	_, err = tx.Exec(ctx, `
CREATE TEMP TABLE voice_sessions (LIKE public.voice_sessions INCLUDING ALL);
CREATE TEMP TABLE capture_sessions (LIKE public.capture_sessions INCLUDING ALL);
INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,provider_room_name,participant_identity,purpose,closed_at)
SELECT 'v'||i,'tenant','room','actor',CASE WHEN i=1 THEN 'closing' ELSE 'closed' END,
       'room'||i,'participant'||i,'hardware_control',CASE WHEN i<>1 THEN now() END
FROM generate_series(1,10000) i;
INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
 requested_transcript_start_offset_ms,staging_deleted_at,document_id,document_version_id,transcript_document_id,transcript_document_version_id)
SELECT 'c'||i,'tenant','room','actor','finalized','v'||i,0,now(),'d'||i,'dv'||i,'tr'||i,'tv'||i
FROM generate_series(1,10000) i;
INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
 requested_transcript_start_offset_ms,stop_requested_at,materialize_requested_at,transcript_recovery_status,transcript_recovery_total_ms,quick_notes_state,staging_deleted_at)
VALUES
 ('start','tenant','room','actor','starting','v1',0,NULL,NULL,NULL,NULL,NULL,NULL),
 ('record','tenant','room','actor','recording','v2',0,now(),now(),NULL,NULL,NULL,NULL),
 ('stop','tenant','room','actor','finalizing','v3',0,now(),now(),NULL,NULL,NULL,NULL),
 ('retry','tenant','room','actor','recovering','v4',0,now(),now(),'running',100,NULL,now()),
 ('notes','tenant','room','actor','recovering','v5',0,NULL,NULL,'pending',100,'pending',NULL),
 ('clean','tenant','room','actor','failed','v6',0,now(),now(),NULL,NULL,NULL,NULL),
 ('done','tenant','room','actor','failed','v7',0,NULL,NULL,NULL,NULL,NULL,now()),
 ('recovered','tenant','room','actor','recovering','v8',0,NULL,NULL,'running',100,'failed',NULL),
 ('succeeded','tenant','room','actor','recovering','v9',0,NULL,NULL,'succeeded',100,'failed',NULL),
 ('no-document','tenant','room','actor','finalized','v10',0,now(),now(),NULL,NULL,NULL,NULL);
UPDATE capture_sessions SET transcript_recovered_at=now() WHERE id='recovered';
UPDATE capture_sessions SET transcript_document_id=NULL,transcript_document_version_id=NULL WHERE id IN ('c1','c2','c3');
UPDATE capture_sessions SET staging_deleted_at=NULL WHERE id='c2';
UPDATE capture_sessions SET voice_completion_failed_at=now(),voice_completion_failure_code='terminal' WHERE id='c3';
ANALYZE voice_sessions;
ANALYZE capture_sessions;`)
	if err != nil {
		t.Fatal(err)
	}
	return tx
}

func TestListUnfinishedVoiceWorkPostgres(t *testing.T) {
	ctx := t.Context()
	tx := voiceWorkFixture(t, searchPostgresSuite.Pool(t))
	rows, err := store.New(tx).ListUnfinishedVoiceWork(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := map[store.ListUnfinishedVoiceWorkRow]int{}
	for _, row := range rows {
		got[row]++
	}
	want := map[store.ListUnfinishedVoiceWorkRow]int{
		{Kind: "session", ID: "v1"}:                  1,
		{Kind: "capture", ID: "start"}:               1,
		{Kind: "capture", ID: "record"}:              1,
		{Kind: "capture", ID: "stop"}:                1,
		{Kind: "stop", ID: "stop"}:                   1,
		{Kind: "materialize", ID: "stop"}:            1,
		{Kind: "materialize", ID: "retry"}:           1,
		{Kind: "transcript_recovery", ID: "retry"}:   1,
		{Kind: "completion", ID: "retry"}:            1,
		{Kind: "transcript_recovery", ID: "notes"}:   1,
		{Kind: "staging_cleanup", ID: "clean"}:       1,
		{Kind: "staging_cleanup", ID: "no-document"}: 1,
		{Kind: "completion", ID: "c1"}:               1,
		{Kind: "completion", ID: "c2"}:               1,
		{Kind: "staging_cleanup", ID: "c2"}:          1,
	}
	if !maps.Equal(got, want) {
		t.Fatalf("unfinished work = %v, want %v", got, want)
	}

	// Charge hits as well as reads. A second pass over Capture history must
	// fail even on a warm cache, independent of elapsed time or scan type.
	sql, _ := zm6SpySQL(func(q *store.Queries) { _, _ = q.ListUnfinishedVoiceWork(ctx) })
	var raw []byte
	if err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	// Root counters already include all child nodes.
	var plan []struct {
		Plan struct {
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
	if err := tx.QueryRow(ctx, `SELECT (pg_relation_size('voice_sessions')+pg_relation_size('capture_sessions')) / current_setting('block_size')::bigint`).Scan(&pages); err != nil {
		t.Fatal(err)
	}
	root := plan[0].Plan
	blocks := root.SharedHits + root.SharedReads + root.LocalHits + root.LocalReads + root.TempReads + root.TempWrites
	t.Logf("%d jobs, %d buffer visits for %d heap pages", len(rows), blocks, pages)
	if blocks == 0 || blocks > pages*5/4 {
		t.Fatalf("expected at most one pass plus 25%% headroom: %s", raw)
	}
}

func BenchmarkListUnfinishedVoiceWorkPostgres(b *testing.B) {
	tx := voiceWorkFixture(b, setupIsolatedQuietWakeBenchPool(b))
	benchmarkVoiceWork(b, tx, 15)
}

// Every capture passes the terminal-history filter but none owes a job.
func BenchmarkListUnfinishedVoiceWorkRecoveringPostgres(b *testing.B) {
	tx := voiceWorkFixture(b, setupIsolatedQuietWakeBenchPool(b))
	_, err := tx.Exec(b.Context(), `
UPDATE pg_temp.voice_sessions SET status='closed',closed_at=now() WHERE status<>'closed';
TRUNCATE pg_temp.capture_sessions;
INSERT INTO pg_temp.capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
 requested_transcript_start_offset_ms,transcript_recovery_status,transcript_recovery_total_ms,quick_notes_state)
SELECT 'c'||i,'tenant','room','actor','recovering','v'||(1+(i-1)%10000),0,'succeeded',100,'failed'
FROM generate_series(1,100000) i;
ANALYZE pg_temp.voice_sessions;
ANALYZE pg_temp.capture_sessions;`)
	if err != nil {
		b.Fatal(err)
	}
	benchmarkVoiceWork(b, tx, 0)
}

func benchmarkVoiceWork(b *testing.B, tx pgx.Tx, want int) {
	b.Helper()
	q := store.New(tx)
	ctx := b.Context()
	b.ReportAllocs()
	for b.Loop() {
		rows, err := q.ListUnfinishedVoiceWork(ctx)
		if err != nil || len(rows) != want {
			b.Fatalf("got %d jobs, want %d, err=%v", len(rows), want, err)
		}
	}
}
