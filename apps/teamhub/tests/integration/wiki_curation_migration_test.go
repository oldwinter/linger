//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestWikiPageCurationMigration verifies migration 00946 creates
// wiki_page_display_states, wiki_page_annotations, and
// memory_source.wiki_page_display_states with CHECK constraints and cascades,
// and cleanly supports Down and Up.
func TestWikiPageCurationMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "wiki_page_curation")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 945); err != nil {
		t.Fatalf("goose UpTo 945: %v", err)
	}
	if _, err := provider.UpTo(ctx, 946); err != nil {
		t.Fatalf("goose UpTo 946: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	assertObjectExists := func(name string, want bool, phase string) {
		t.Helper()
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, name).Scan(&exists); err != nil {
			t.Fatalf("%s: check %s: %v", phase, name, err)
		}
		if exists != want {
			t.Fatalf("%s: %s exists=%v, want %v", phase, name, exists, want)
		}
	}

	assertObjectExists("public.wiki_page_display_states", true, "after UpTo 946")
	assertObjectExists("public.wiki_page_annotations", true, "after UpTo 946")
	assertObjectExists("memory_source.wiki_page_display_states", true, "after UpTo 946")

	if _, err := pool.Exec(ctx, `INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_946', 'ten_946', 'human', 'User 946')`); err != nil {
		t.Fatalf("seed actor: %v", err)
	}

	// Invalid display state violates CHECK.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.wiki_page_display_states (tenant_id, owner_actor_id, page_key, state)
		VALUES ('ten_946', 'act_946', 'projects/alpha', 'delete')`); err == nil {
		t.Fatal("expected CHECK constraint failure for unsupported display state")
	}

	// Valid display state is readable via memory_source.wiki_page_display_states.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.wiki_page_display_states (tenant_id, owner_actor_id, page_key, state)
		VALUES ('ten_946', 'act_946', 'projects/alpha', 'hidden')`); err != nil {
		t.Fatalf("insert display state: %v", err)
	}
	var viewState string
	if err := pool.QueryRow(ctx, `
		SELECT state FROM memory_source.wiki_page_display_states
		WHERE tenant_id = 'ten_946' AND owner_actor_id = 'act_946' AND page_key = 'projects/alpha'`).Scan(&viewState); err != nil {
		t.Fatalf("query memory_source view: %v", err)
	}
	if viewState != "hidden" {
		t.Fatalf("view state=%q, want hidden", viewState)
	}

	// Invalid annotation kind violates CHECK.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.wiki_page_annotations (id, tenant_id, owner_actor_id, page_key, kind, content, created_by_actor_id)
		VALUES ('wanno_bad', 'ten_946', 'act_946', 'projects/alpha', 'unknown', 'note', 'act_946')`); err == nil {
		t.Fatal("expected CHECK constraint failure for unsupported annotation kind")
	}

	// Valid annotation inserts cleanly.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.wiki_page_annotations (id, tenant_id, owner_actor_id, page_key, kind, target_section, content, created_by_actor_id)
		VALUES ('wanno_ok', 'ten_946', 'act_946', 'projects/alpha', 'pinned_fact', 'Overview', 'Runs on Apple Silicon.', 'act_946')`); err != nil {
		t.Fatalf("insert annotation: %v", err)
	}

	// Deleting the owning actor cascades to both curation tables.
	if _, err := pool.Exec(ctx, `DELETE FROM public.actors WHERE id = 'act_946' AND tenant_id = 'ten_946'`); err != nil {
		t.Fatalf("delete actor cascade: %v", err)
	}
	var remainingStates, remainingAnnotations int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.wiki_page_display_states WHERE tenant_id = 'ten_946'`).Scan(&remainingStates); err != nil {
		t.Fatalf("count remaining states: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.wiki_page_annotations WHERE tenant_id = 'ten_946'`).Scan(&remainingAnnotations); err != nil {
		t.Fatalf("count remaining annotations: %v", err)
	}
	if remainingStates != 0 || remainingAnnotations != 0 {
		t.Fatalf("expected ON DELETE CASCADE, remaining states=%d annotations=%d", remainingStates, remainingAnnotations)
	}

	// Down cleanly drops view and tables; Up reapplies idempotently.
	if _, err := provider.DownTo(ctx, 945); err != nil {
		t.Fatalf("goose DownTo 945: %v", err)
	}
	assertObjectExists("memory_source.wiki_page_display_states", false, "after DownTo 945")
	assertObjectExists("public.wiki_page_annotations", false, "after DownTo 945")
	assertObjectExists("public.wiki_page_display_states", false, "after DownTo 945")

	if _, err := provider.UpTo(ctx, 946); err != nil {
		t.Fatalf("reapply goose UpTo 946: %v", err)
	}
	assertObjectExists("public.wiki_page_display_states", true, "after reapply UpTo 946")
	assertObjectExists("public.wiki_page_annotations", true, "after reapply UpTo 946")
	assertObjectExists("memory_source.wiki_page_display_states", true, "after reapply UpTo 946")
}
