package cache

import (
	"path/filepath"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestRoutineIndexesAndIsolation(t *testing.T) {
	for _, driver := range []string{"memory", "sqlite"} {
		t.Run(driver, func(t *testing.T) {
			ctx := t.Context()
			path := ":memory:"
			if driver == "sqlite" {
				path = filepath.Join(t.TempDir(), "host.sqlite")
			}
			store, err := Open(ctx, path)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			store.SetEmbedder("test", func(string) []float32 { return []float32{1, 0} })
			pages := RoutinePages{
				"a": {{ID: "shared", RoomID: "a", Name: "older"}, {ID: "gone", RoomID: "a", Name: "revoked"}},
				"b": {{ID: "shared", RoomID: "a", Name: "retained", Revision: 2}},
			}
			syncPages := func() {
				t.Helper()
				if err := store.SyncRoutines(ctx, "tenant", pages, pages.Visible()); err != nil {
					t.Fatal(err)
				}
			}
			syncPages()
			if stats, err := store.Stats(ctx); err != nil || stats.Embeddings != 2 {
				t.Fatalf("initial embeddings: %d, %v", stats.Embeddings, err)
			}
			delete(pages, "a")
			syncPages()
			hits, err := store.VectorSearch(ctx, []float32{1, 0}, 10)
			if err != nil || len(hits) != 1 || hits[0].Title != "retained" {
				t.Fatalf("vector hits=%v err=%v", hits, err)
			}
			if hits, err := store.Search(ctx, "revoked", 10); err != nil || len(hits) != 0 {
				t.Fatalf("stale FTS hits=%v err=%v", hits, err)
			}
			if err := store.Clear(ctx); err != nil {
				t.Fatal(err)
			}
			if pages, err := store.RoutinePages(ctx, "tenant"); err != nil || len(pages) != 0 {
				t.Fatalf("retained source pages after clear: %v %v", pages, err)
			}
		})
	}
}

func TestRoutineMigrationAndRollback(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "host.sqlite")
	store, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertRooms(ctx, []api.RoomListItem{{ID: "room", TenantID: "tenant"}}); err != nil {
		t.Fatal(err)
	}
	if err := store.db.Transaction(ctx, []Statement{
		{SQL: "DELETE FROM schema_migrations WHERE version=4"},
		{SQL: "DROP TABLE routine_pages"},
		{SQL: `INSERT INTO routines VALUES ('old','room','legacy','',1,'{"id":"old","room_id":"room","name":"legacy"}','')`},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	check := func() {
		t.Helper()
		pages, err := store.RoutinePages(ctx, "tenant")
		if err != nil || len(pages["room"]) != 1 || pages["room"][0].ID != "old" {
			t.Fatalf("missing migrated page: %v %v", pages, err)
		}
	}
	check()
	if err := store.db.Execute(ctx, `CREATE TRIGGER fail_delete BEFORE DELETE ON routines BEGIN SELECT RAISE(ABORT,'test'); END`); err != nil {
		t.Fatal(err)
	}
	if err := store.SyncRoutines(ctx, "tenant", RoutinePages{}, nil); err == nil {
		t.Fatal("expected transaction failure")
	}
	check()
}
