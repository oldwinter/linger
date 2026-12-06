package documents_test

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	documentfixture "github.com/simplexai-labs/linger/apps/teamhub/tests/integration/documents/fixture"
	"github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

type queryCounterTracer struct {
	mu      sync.Mutex
	queries []string
}

func (tracer *queryCounterTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	tracer.mu.Lock()
	tracer.queries = append(tracer.queries, strings.TrimSpace(data.SQL))
	tracer.mu.Unlock()
	return ctx
}

func (*queryCounterTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (tracer *queryCounterTracer) Reset() {
	tracer.mu.Lock()
	tracer.queries = tracer.queries[:0]
	tracer.mu.Unlock()
}

func (tracer *queryCounterTracer) SQLStatements() []string {
	tracer.mu.Lock()
	defer tracer.mu.Unlock()
	out := make([]string, 0, len(tracer.queries))
	for _, q := range tracer.queries {
		upper := strings.ToUpper(q)
		if upper == "BEGIN" || strings.HasPrefix(upper, "BEGIN ") || upper == "COMMIT" || upper == "ROLLBACK" {
			continue
		}
		out = append(out, q)
	}
	return out
}

func newQueryCountingPool(tb testing.TB, base *pgxpool.Pool) (*pgxpool.Pool, *queryCounterTracer) {
	tb.Helper()
	cfg := base.Config()
	tracer := &queryCounterTracer{}
	cfg.ConnConfig.Tracer = tracer
	cfg.MaxConns = 4
	pool, err := pgxpool.NewWithConfig(tb.Context(), cfg)
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(pool.Close)
	return pool, tracer
}

func seedBatchDocuments(tb testing.TB, ctx context.Context, pool *pgxpool.Pool, ownedCount, wikiCount int) {
	tb.Helper()
	seedSQL := fmt.Sprintf(`
		INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
		VALUES('room_document_a','tenant_document_a','actor_human_a','owner','actor_human_a')
		ON CONFLICT DO NOTHING;

		INSERT INTO documents(
			id,tenant_id,title,format,owner_actor_id,owner_actor_kind,
			creator_actor_id,creator_actor_kind,status,created_at,updated_at
		)
		SELECT
			'doc_batch_owned_' || lpad(i::text, 3, '0'),
			'tenant_document_a',
			'Batch Searchable Owned ' || lpad(i::text, 3, '0'),
			CASE WHEN i %% 2 = 0 THEN 'blocknote' ELSE 'plain_text' END,
			'actor_human_a','human','actor_human_a','human','active',
			now() - ((500 - i) || ' seconds')::interval,
			now() - ((500 - i) || ' seconds')::interval
		FROM generate_series(1, %d) AS i;

		INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids,updated_at)
		SELECT
			'doc_batch_owned_' || lpad(i::text, 3, '0'),
			1,'\x00','\x00',ARRAY[]::text[],ARRAY[]::text[],ARRAY['actor_human_a']::text[],
			now() - ((500 - i) || ' seconds')::interval
		FROM generate_series(1, %d) AS i
		WHERE i %% 2 = 0;

		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role)
		SELECT
			'bind_batch_room_' || lpad(i::text, 3, '0'),
			'tenant_document_a',
			'doc_batch_owned_' || lpad(i::text, 3, '0'),
			'room','room_document_a','active','editor'
		FROM generate_series(1, %d) AS i;

		INSERT INTO documents(
			id,tenant_id,title,format,owner_actor_id,owner_actor_kind,
			creator_actor_id,creator_actor_kind,status,created_at,updated_at
		)
		SELECT
			'doc_batch_wiki_' || lpad(i::text, 3, '0'),
			'tenant_document_a',
			'Batch Wiki Page ' || lpad(i::text, 3, '0'),
			'blocknote',
			'actor_agent_a','agent','actor_agent_a','agent','active',
			now() + (i || ' seconds')::interval,
			now() + (i || ' seconds')::interval
		FROM generate_series(1, %d) AS i;

		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role)
		SELECT
			'bind_batch_wiki_' || lpad(i::text, 3, '0'),
			'tenant_document_a',
			'doc_batch_wiki_' || lpad(i::text, 3, '0'),
			'wiki_page','wiki_document_a','active','viewer'
		FROM generate_series(1, %d) AS i;

		INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id)
		SELECT
			'wiki_document_a',
			'tenant_document_a',
			'pages/wiki-' || lpad(i::text, 3, '0') || '.md',
			'doc_batch_wiki_' || lpad(i::text, 3, '0')
		FROM generate_series(1, %d) AS i;
	`, ownedCount, ownedCount, ownedCount, wikiCount, wikiCount, wikiCount)
	if _, err := pool.Exec(ctx, seedSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		tb.Fatalf("seed batch documents: %v", err)
	}
}

func TestDocumentBatchHydrationEliminatesNPlusOne(t *testing.T) {
	ctx := t.Context()
	db, pool := newUnifiedDocumentDatabase(t, documentfixture.IdentitySQL)
	documentfixture.InsertContext(t, ctx, db)
	seedBatchDocuments(t, ctx, pool, 55, 60)

	tracedPool, tracer := newQueryCountingPool(t, pool)
	service := document.New(tracedPool)

	t.Run("List 50 owned documents runs in at most 3 SQL statements and matches Get", func(t *testing.T) {
		tracer.Reset()
		page, err := service.List(ctx, document.ListInput{
			AccountID: "account_document_a",
			View:      document.ViewOwned,
			Limit:     50,
		})
		if err != nil {
			t.Fatalf("List(ViewOwned): %v", err)
		}
		stmts := tracer.SQLStatements()
		if len(stmts) > 3 {
			t.Fatalf("List(ViewOwned, 50) executed %d SQL statements, want <= 3:\n%s", len(stmts), strings.Join(stmts, "\n---\n"))
		}
		if len(page.Items) != 50 || !page.HasMore || page.NextCursor == "" {
			t.Fatalf("List(ViewOwned, 50) got len=%d hasMore=%t cursor=%q", len(page.Items), page.HasMore, page.NextCursor)
		}
		for i, item := range page.Items {
			if item.From == nil {
				t.Fatalf("item %d (%s) has nil From slice", i, item.ID)
			}
		}
		// Spot-check first and last hydrated documents against single-document Get.
		for _, idx := range []int{0, 24, 49} {
			got := page.Items[idx]
			single, err := service.Get(ctx, "account_document_a", got.ID)
			if err != nil {
				t.Fatalf("Get(%s): %v", got.ID, err)
			}
			if got.Title != single.Title || got.Capabilities != single.Capabilities ||
				got.DraftCapability != single.DraftCapability || got.CanEditNativeContent != single.CanEditNativeContent ||
				!slices.Equal(got.From, single.From) {
				t.Fatalf("batch doc %s diverged from Get:\n batch=%+v\n single=%+v", got.ID, got, single)
			}
		}
	})

	t.Run("List ViewShareable filters wiki pages before LIMIT so page is never empty with HasMore", func(t *testing.T) {
		// All 60 wiki pages have timestamps newer than the owned documents; previously
		// LIMIT 51 selected only wiki pages and filtered them out in memory, returning
		// an empty page with HasMore=true.
		tracer.Reset()
		page, err := service.List(ctx, document.ListInput{
			AccountID: "account_document_a",
			View:      document.ViewShareable,
			Limit:     50,
		})
		if err != nil {
			t.Fatalf("List(ViewShareable): %v", err)
		}
		if stmts := tracer.SQLStatements(); len(stmts) > 3 {
			t.Fatalf("List(ViewShareable, 50) executed %d SQL statements, want <= 3", len(stmts))
		}
		if len(page.Items) != 50 || !page.HasMore {
			t.Fatalf("List(ViewShareable, 50) got len=%d hasMore=%t, want len=50 hasMore=true", len(page.Items), page.HasMore)
		}
		for _, item := range page.Items {
			if strings.HasPrefix(item.ID, "doc_batch_wiki_") {
				t.Fatalf("List(ViewShareable) leaked non-shareable wiki page %s", item.ID)
			}
		}
	})

	t.Run("ListRoom 50 documents runs in at most 4 SQL statements", func(t *testing.T) {
		tracer.Reset()
		page, err := service.ListRoom(ctx, document.ListRoomInput{
			AccountID: "account_document_a",
			RoomID:    "room_document_a",
			Limit:     50,
		})
		if err != nil {
			t.Fatalf("ListRoom: %v", err)
		}
		if stmts := tracer.SQLStatements(); len(stmts) > 4 {
			t.Fatalf("ListRoom(50) executed %d SQL statements, want <= 4", len(stmts))
		}
		if len(page.Items) != 50 || !page.HasMore {
			t.Fatalf("ListRoom(50) got len=%d hasMore=%t", len(page.Items), page.HasMore)
		}
		if len(page.Items[0].From) == 0 || page.Items[0].From[0].BindingKind != "room" {
			t.Fatalf("ListRoom item missing room binding source: %+v", page.Items[0].From)
		}
	})

	t.Run("ListPersonalWiki 50 documents runs in at most 4 SQL statements", func(t *testing.T) {
		tracer.Reset()
		page, err := service.ListPersonalWiki(ctx, document.ListPersonalWikiInput{
			AccountID: "account_document_a",
			TenantID:  "tenant_document_a",
			Limit:     50,
		})
		if err != nil {
			t.Fatalf("ListPersonalWiki: %v", err)
		}
		if stmts := tracer.SQLStatements(); len(stmts) > 4 {
			t.Fatalf("ListPersonalWiki(50) executed %d SQL statements, want <= 4", len(stmts))
		}
		if len(page.Items) != 50 || !page.HasMore {
			t.Fatalf("ListPersonalWiki(50) got len=%d hasMore=%t", len(page.Items), page.HasMore)
		}
		first := page.Items[0]
		if first.Capabilities != (document.Capabilities{Read: true}) || first.DraftCapability != "read" || first.CanEditNativeContent {
			t.Fatalf("wiki page capabilities wrong: caps=%+v draft=%q native=%t", first.Capabilities, first.DraftCapability, first.CanEditNativeContent)
		}
		if len(first.From) != 1 || first.From[0].BindingKind != "wiki_page" || first.From[0].PageKey == "" {
			t.Fatalf("wiki page source wrong: %+v", first.From)
		}
	})

	t.Run("Search 50 documents runs in at most 4 SQL statements and preserves SearchMatch", func(t *testing.T) {
		tracer.Reset()
		page, err := service.Search(ctx, document.SearchInput{
			AccountID: "account_document_a",
			TenantID:  "tenant_document_a",
			Query:     "Batch Searchable Owned",
			Limit:     50,
		})
		if err != nil {
			t.Fatalf("Search: %v", err)
		}
		if stmts := tracer.SQLStatements(); len(stmts) > 4 {
			t.Fatalf("Search(50) executed %d SQL statements, want <= 4", len(stmts))
		}
		if len(page.Items) != 50 || !page.HasMore {
			t.Fatalf("Search(50) got len=%d hasMore=%t", len(page.Items), page.HasMore)
		}
		for i, item := range page.Items {
			if item.SearchMatch == nil {
				t.Fatalf("Search item %d (%s) missing SearchMatch", i, item.ID)
			}
			if item.From == nil {
				t.Fatalf("Search item %d (%s) has nil From slice", i, item.ID)
			}
		}
	})
}

func TestRecomputeTaskAllActorAccessBatchesQueriesAndDisconnectsExactPairs(t *testing.T) {
	ctx := t.Context()
	db, pool := newUnifiedDocumentDatabase(t, documentfixture.IdentitySQL)
	documentfixture.InsertContext(t, ctx, db)

	// Create 1 resolved task with 8 bound documents (7 regular + 1 wiki page) and
	// 5 additional actors (3 active agents + 2 revoked agents assigned/granted on the task),
	// plus 1 unbound task to verify the zero-bound-document fast path.
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_items(
			id,tenant_id,number,kind,title,state,resolution,created_by_actor_id,updated_by_actor_id
		) VALUES
			('task_batch_access','tenant_document_a',201,'task','Resolved task','resolved','completed','actor_human_a','actor_human_a'),
			('task_unbound_fast','tenant_document_a',202,'task','Unbound task','resolved','completed','actor_human_a','actor_human_a');

		INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
			('actor_agent_active_1','tenant_document_a','agent','Active 1',NULL,'active-1'),
			('actor_agent_active_2','tenant_document_a','agent','Active 2',NULL,'active-2'),
			('actor_agent_revoked_1','tenant_document_a','agent','Revoked 1',NULL,'revoked-1'),
			('actor_agent_revoked_2','tenant_document_a','agent','Revoked 2',NULL,'revoked-2');

		INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id
		) VALUES
			('actor_agent_active_1','tenant_document_a','mgmt_active_1','active','i','m','actor_human_a','c','codex','g1'),
			('actor_agent_active_2','tenant_document_a','mgmt_active_2','active','i','m','actor_human_a','c','codex','g2'),
			('actor_agent_revoked_1','tenant_document_a','mgmt_revoked_1','revoked','i','m','actor_human_a','c','codex','g3'),
			('actor_agent_revoked_2','tenant_document_a','mgmt_revoked_2','revoked','i','m','actor_human_a','c','codex','g4');

		INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id) VALUES
			('task_batch_access','tenant_document_a','actor_agent_a','actor_human_a'),
			('task_batch_access','tenant_document_a','actor_agent_active_1','actor_human_a'),
			('task_batch_access','tenant_document_a','actor_agent_active_2','actor_human_a'),
			('task_batch_access','tenant_document_a','actor_agent_revoked_1','actor_human_a');

		INSERT INTO work_item_access_grants(work_item_id,tenant_id,actor_id,granted_by_actor_id) VALUES
			('task_batch_access','tenant_document_a','actor_agent_revoked_2','actor_human_a');

		INSERT INTO documents(
			id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status
		)
		SELECT
			'doc_task_access_' || lpad(i::text, 2, '0'),
			'tenant_document_a',
			'Task Doc ' || lpad(i::text, 2, '0'),
			'blocknote',
			'actor_human_a','human','actor_human_a','human','active'
		FROM generate_series(1, 8) AS i;

		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,work_item_id,status,role)
		SELECT
			'bind_task_access_' || lpad(i::text, 2, '0'),
			'tenant_document_a',
			'doc_task_access_' || lpad(i::text, 2, '0'),
			'task','task_batch_access','active','editor'
		FROM generate_series(1, 8) AS i;

		-- Make doc_task_access_08 a read-only wiki page (no actor can write to it).
		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role)
		VALUES('bind_task_access_wiki_08','tenant_document_a','doc_task_access_08','wiki_page','wiki_document_a','active','viewer');
	`); err != nil {
		t.Fatalf("seed task access fixture: %v", err)
	}

	tracedPool, tracer := newQueryCountingPool(t, pool)

	// Unbound task fast path: returns immediately in 1 query.
	t.Run("unbound task exits in 1 query", func(t *testing.T) {
		tx, err := tracedPool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		tracer.Reset()
		if err := document.RecomputeTaskAllActorAccess(ctx, tx, "tenant_document_a", "task_unbound_fast", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(unbound): %v", err)
		}
		if stmts := tracer.SQLStatements(); len(stmts) > 1 {
			t.Fatalf("unbound task executed %d queries, want <= 1", len(stmts))
		}
	})

	// 8 bound docs x 6 actors (actor_human_a + 3 active agents + 2 revoked agents):
	// - Regular docs (7): revoked_1 and revoked_2 cannot write -> 7 * 2 = 14 disconnects.
	// - Wiki page doc (1): none of the 6 actors can write -> 1 * 6 = 6 disconnects.
	// Total disconnects = 20.
	// Old implementation ran 1 + 6 * (2 + 8 * 4) + 20*2 = 245+ statements.
	// New implementation runs 8 fixed batch queries + 20 disconnect inserts = 28 statements.
	tx, err := tracedPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)

	tracer.Reset()
	if err := document.RecomputeTaskAllActorAccess(ctx, tx, "tenant_document_a", "task_batch_access", "actor_human_a"); err != nil {
		t.Fatalf("RecomputeTaskAllActorAccess: %v", err)
	}
	stmts := tracer.SQLStatements()
	// Base batch queries (<= 8) + 20 River disconnect inserts.
	if len(stmts) > 35 {
		t.Fatalf("RecomputeTaskAllActorAccess executed %d SQL statements, want <= 35 (was O(actors*docs*4))", len(stmts))
	}

	var eventCount, minPermCount, maxPermCount, disconnectCount int
	if err := tx.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM document_events WHERE document_id LIKE 'doc_task_access_%' AND event_type='document.access_invalidated'),
		(SELECT min(permission_count) FROM document_permission_counts WHERE document_id LIKE 'doc_task_access_%'),
		(SELECT max(permission_count) FROM document_permission_counts WHERE document_id LIKE 'doc_task_access_%'),
		(SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'document_id' LIKE 'doc_task_access_%')
	`).Scan(&eventCount, &minPermCount, &maxPermCount, &disconnectCount); err != nil {
		t.Fatal(err)
	}
	if eventCount != 8 {
		t.Fatalf("document.access_invalidated event count = %d, want 8 (1 per document)", eventCount)
	}
	if minPermCount != 1 || maxPermCount != 1 {
		t.Fatalf("permission_count range = [%d, %d], want [1, 1]", minPermCount, maxPermCount)
	}
	if disconnectCount != 20 {
		t.Fatalf("runtime_disconnect job count = %d, want 20", disconnectCount)
	}

	// Verify active agents and human owner were NOT disconnected on regular docs,
	// while revoked agents WERE disconnected on every doc.
	var unexpectedDisconnects, revokedDisconnects int
	if err := tx.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect'
			AND args->>'document_id' IN ('doc_task_access_01','doc_task_access_02','doc_task_access_03','doc_task_access_04','doc_task_access_05','doc_task_access_06','doc_task_access_07')
			AND args->>'actor_id' IN ('actor_human_a','actor_agent_a','actor_agent_active_1','actor_agent_active_2')),
		(SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect'
			AND args->>'document_id' LIKE 'doc_task_access_%'
			AND args->>'actor_id' IN ('actor_agent_revoked_1','actor_agent_revoked_2'))
	`).Scan(&unexpectedDisconnects, &revokedDisconnects); err != nil {
		t.Fatal(err)
	}
	if unexpectedDisconnects != 0 {
		t.Fatalf("active actors had %d unexpected disconnects on writable documents", unexpectedDisconnects)
	}
	if revokedDisconnects != 16 {
		t.Fatalf("revoked actors had %d disconnects across 8 documents, want 16", revokedDisconnects)
	}
}

func BenchmarkDocumentList50(b *testing.B) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		b.Skip("integration benchmarks require the managed test database runner")
	}
	ctx := b.Context()
	controlCfg, err := database.ControlConfig(ctx)
	if err != nil {
		b.Fatal(err)
	}
	controlPool, err := pgxpool.New(ctx, controlCfg.ConnString())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(controlPool.Close)
	dbName := fmt.Sprintf("teamhub_bench_doc_%d", time.Now().UnixNano())
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})
	dbURL, err := database.WithDatabase(controlCfg.ConnString(), dbName)
	if err != nil {
		b.Fatal(err)
	}
	if err := migrations.Up(ctx, dbURL); err != nil {
		b.Fatal(err)
	}
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(pool.Close)
	if _, err := pool.Exec(ctx, documentfixture.IdentitySQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		b.Fatal(err)
	}
	if _, err := pool.Exec(ctx, documentfixture.ContextSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		b.Fatal(err)
	}
	seedBatchDocuments(b, ctx, pool, 60, 20)
	service := document.New(pool)
	input := document.ListInput{
		AccountID: "account_document_a",
		View:      document.ViewOwned,
		Limit:     50,
	}
	b.ResetTimer()
	for b.Loop() {
		page, err := service.List(ctx, input)
		if err != nil {
			b.Fatal(err)
		}
		if len(page.Items) != 50 {
			b.Fatalf("len(page.Items) = %d, want 50", len(page.Items))
		}
	}
}
