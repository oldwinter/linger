package cache

import (
	"encoding/json"
	"path/filepath"
	"strings"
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

// Older clients could update a routine's payload and search entries without
// updating its room_id column. Never move such a row into either tenant.
func TestRoutineMigrationRejectsConflictingSources(t *testing.T) {
	ctx := t.Context()
	store, err := Open(ctx, filepath.Join(t.TempDir(), "v3.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.UpsertRooms(ctx, []api.RoomListItem{{ID: "a", TenantID: "one"}, {ID: "b", TenantID: "two"}}); err != nil {
		t.Fatal(err)
	}
	store.SetEmbedder("fixture", func(string) []float32 { return []float32{1, 0} })
	pages := RoutinePages{
		"a": {{ID: "first", RoomID: "a", Name: "alpha"}},
		"b": {{ID: "second", RoomID: "b", Name: "bravo"}, {ID: "conflict", RoomID: "b", Name: "otherteam"}},
	}
	if err := store.SyncRoutines(ctx, "fixture", pages, pages.Visible()); err != nil {
		t.Fatal(err)
	}
	if err := store.db.Transaction(ctx, []Statement{
		{SQL: "DELETE FROM schema_migrations WHERE version=4"},
		{SQL: "DROP TABLE routine_pages"},
		{SQL: "UPDATE routines SET room_id='a' WHERE routine_id='conflict'"},
		{SQL: `CREATE TRIGGER reject_v4 BEFORE INSERT ON schema_migrations WHEN NEW.version=4
			BEGIN SELECT RAISE(ABORT,'reject migration'); END`},
	}); err != nil {
		t.Fatal(err)
	}
	check := func(n, conflicting int) {
		t.Helper()
		stats, err := store.Stats(ctx)
		if err != nil || stats.Routines != int64(n) || stats.Embeddings != int64(n) {
			t.Errorf("expected %d routine rows and embeddings, got %+v, %v", n, stats, err)
		}
		hits, err := store.Search(ctx, "otherteam", 10)
		if err != nil || len(hits) != conflicting {
			t.Errorf("conflicting index entries=%d err=%v", len(hits), err)
		}
	}
	if err := store.migrate(ctx); err == nil {
		t.Fatal("expected v4 migration rollback")
	}
	check(3, 1)
	if err := store.db.Execute(ctx, "DROP TRIGGER reject_v4"); err != nil {
		t.Fatal(err)
	}
	if err := store.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	check(2, 0)
	for _, term := range []string{"alpha", "bravo"} {
		hits, err := store.Search(ctx, term, 10)
		if err != nil || len(hits) != 1 {
			t.Errorf("valid index missing for %q: %v %v", term, hits, err)
		}
	}
	for tenant, want := range map[string]string{"one": "first", "two": "second"} {
		saved, err := store.RoutinePages(ctx, tenant)
		rows := saved.Visible()
		if err != nil || len(rows) != 1 || rows[0].ID != want {
			t.Errorf("tenant=%s rows=%v err=%v", tenant, rows, err)
		}
	}
}

func TestSyncRoutinesSanitizesSensitiveCadenceBeforeSQLiteWrite(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "host.sqlite")
	store, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	rawWebhookID := "wh_0123456789abcdef0123456789abcdef"
	rawIngestPath := "/hooks/v1/wh_9999888877776666"
	rawSecretToken := "whsec_supersecretvalue12345"
	suggWebhook := rawWebhookID
	origCadence := json.RawMessage(`{
		"kind":"event_listener",
		"timezone":"UTC",
		"event_rules":[
			{"source":"webhook","event":"call","webhook_id":"` + rawWebhookID + `","contains":"alert ` + rawSecretToken + ` ` + rawIngestPath + `","big_id":9007199254740993}
		]
	}`)
	origPrevCadence := json.RawMessage(`{"kind":"once_wait","timezone":"UTC","wait_event_source":"webhook","wait_event_key":"` + rawWebhookID + `"}`)

	rt := api.Routine{
		ID:                          "rt_secret_cache",
		RoomID:                      "room_1",
		Name:                        "Deploy webhook listener",
		Instruction:                 "Handle webhook",
		Enabled:                     true,
		Revision:                    2,
		Cadence:                     origCadence,
		EventUpgradePreviousCadence: origPrevCadence,
		EventUpgradeSuggestion: &api.RoutineEventUpgradeSuggestion{
			WaitEventSource: "webhook",
			WaitEventKey:    rawWebhookID,
			MatchedTarget:   rawIngestPath,
			RecommendedEventRule: api.RoutineEventUpgradeRuleDescriptor{
				Source:    "webhook",
				Event:     "call",
				WebhookID: &suggWebhook,
			},
		},
	}

	pages := RoutinePages{"room_1": {rt}}
	if err := store.SyncRoutines(ctx, "ten_1", pages, pages.Visible()); err != nil {
		t.Fatalf("SyncRoutines: %v", err)
	}

	// Caller's in-memory routine must NOT be mutated by deep-copy sanitization.
	if !strings.Contains(string(rt.Cadence), rawWebhookID) {
		t.Fatalf("expected caller Cadence preserved untouched, got %s", string(rt.Cadence))
	}

	// Verify BOTH SQLite tables (`routine_pages` and `routines`) contain ZERO raw wh_ IDs or secrets.
	for _, tableQuery := range []struct {
		name string
		sql  string
	}{
		{name: "routine_pages", sql: `SELECT payload_json FROM routine_pages`},
		{name: "routines", sql: `SELECT payload_json FROM routines`},
	} {
		rows, err := store.db.Query(ctx, tableQuery.sql)
		if err != nil {
			t.Fatalf("query %s: %v", tableQuery.name, err)
		}
		if len(rows.Values) == 0 {
			t.Fatalf("expected persisted rows in %s", tableQuery.name)
		}
		for _, row := range rows.Values {
			payload := row[0].(string)
			for _, forbidden := range []string{rawWebhookID, "wh_0123456789", rawIngestPath, rawSecretToken} {
				if strings.Contains(payload, forbidden) {
					t.Fatalf("table %s persisted forbidden secret %q in %s", tableQuery.name, forbidden, payload)
				}
			}
			if !strings.Contains(payload, `"big_id":9007199254740993`) {
				t.Fatalf("table %s lost 64-bit int precision in %s", tableQuery.name, payload)
			}
		}
	}
}
