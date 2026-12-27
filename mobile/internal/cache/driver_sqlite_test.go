package cache

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestSQLiteCloseWaitsForActiveWriter(t *testing.T) {
	t.Parallel()
	db, err := builtinDefaultOpener(t.Context(), filepath.Join(t.TempDir(), "host.sqlite"), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	pool := db.(sqliteDB).DB
	tx, err := pool.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec("CREATE TABLE pending (id INTEGER)"); err != nil {
		t.Fatal(err)
	}

	closed := make(chan error, 1)
	go func() { closed <- db.Close() }()
	for pool.Stats().WaitCount == 0 {
		select {
		case err := <-closed:
			t.Fatalf("close returned with an active writer: %v", err)
		case <-t.Context().Done():
			t.Fatal("close did not wait for the active writer")
		case <-time.After(time.Millisecond):
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
}

func TestSQLiteBusyTimeoutFeaturesAndSpecialPaths(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	// Verify URI-escaped paths containing spaces, '#', and '?' open cleanly.
	dir := filepath.Join(t.TempDir(), "dir with spaces", "#cache?v=1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(dir, "host #1.sqlite")

	db, err := builtinDefaultOpener(ctx, dbPath, 2500*time.Millisecond)
	if err != nil {
		t.Fatalf("builtinDefaultOpener(%q): %v", dbPath, err)
	}
	defer db.Close()

	rows, err := db.Query(ctx, "PRAGMA busy_timeout")
	if err != nil || len(rows.Values) != 1 {
		t.Fatalf("PRAGMA busy_timeout: rows=%v err=%v", rows.Values, err)
	}
	if got, ok := rows.Values[0][0].(int64); !ok || got != 2500 {
		t.Fatalf("busy_timeout=%v (%T), want int64(2500)", rows.Values[0][0], rows.Values[0][0])
	}

	if sqliteDriverName == "sqlite3" {
		tsRows, err := db.Query(ctx, "PRAGMA temp_store")
		if err != nil || len(tsRows.Values) != 1 {
			t.Fatalf("PRAGMA temp_store: rows=%v err=%v", tsRows.Values, err)
		}
		if got, ok := tsRows.Values[0][0].(int64); !ok || got != 2 {
			t.Fatalf("temp_store=%v (%T), want int64(2) (MEMORY)", tsRows.Values[0][0], tsRows.Values[0][0])
		}
	}

	// Verify JSON1 functions required by schema v4 migration.
	jRows, err := db.Query(ctx, `SELECT json_valid('{"id":"r1"}'), json_extract('{"id":"r1"}', '$.id'), json_group_array(json('{"id":"r1"}'))`)
	if err != nil || len(jRows.Values) != 1 {
		t.Fatalf("JSON1 query: rows=%v err=%v", jRows.Values, err)
	}
	if valid, _ := jRows.Values[0][0].(int64); valid != 1 {
		t.Fatalf("json_valid=%v, want 1", jRows.Values[0][0])
	}
	if id, _ := jRows.Values[0][1].(string); id != "r1" {
		t.Fatalf("json_extract=%v (%T), want \"r1\"", jRows.Values[0][1], jRows.Values[0][1])
	}
	if arr, _ := jRows.Values[0][2].(string); arr != `[{"id":"r1"}]` {
		t.Fatalf("json_group_array=%v (%T), want `[{\"id\":\"r1\"}]`", jRows.Values[0][2], jRows.Values[0][2])
	}

	// Verify BLOB copy isolation across multiple scanned rows.
	if err := db.Execute(ctx, `CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(ctx, []Statement{
		{SQL: `INSERT INTO blobs(id, data) VALUES (1, ?)`, Args: []any{[]byte{1, 2, 3, 4}}},
		{SQL: `INSERT INTO blobs(id, data) VALUES (2, ?)`, Args: []any{[]byte{9, 8, 7, 6}}},
	}); err != nil {
		t.Fatal(err)
	}
	bRows, err := db.Query(ctx, `SELECT data FROM blobs ORDER BY id ASC`)
	if err != nil || len(bRows.Values) != 2 {
		t.Fatalf("blob query: rows=%v err=%v", bRows.Values, err)
	}
	b1, ok1 := bRows.Values[0][0].([]byte)
	b2, ok2 := bRows.Values[1][0].([]byte)
	if !ok1 || !ok2 || len(b1) != 4 || b1[0] != 1 || len(b2) != 4 || b2[0] != 9 {
		t.Fatalf("unexpected blob rows: b1=%v (%v) b2=%v (%v)", b1, ok1, b2, ok2)
	}
}

func TestSQLiteStorePersistsAcrossReopen(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "persist.sqlite")

	store, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open 1: %v", err)
	}
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	seq := int64(1)
	human := api.ActorRef{ID: "act_1", TenantID: "ten_1", Kind: "human", DisplayName: "Alex"}
	if err := store.UpsertRooms(ctx, []api.RoomListItem{
		{ID: "room_1", TenantID: "ten_1", Name: "APK Shrink", Kind: "group", LatestRoomSeq: 1, CreatedBy: human, CreatedAt: now, UpdatedAt: now},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertMessages(ctx, []api.Message{
		{ID: "msg_1", TenantID: "ten_1", RoomID: "room_1", RoomSeq: &seq, Author: human, MessageKind: "conversation", RawMessage: "CGo SQLite FTS5 durability check", CreatedAt: now},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.EnqueueOutbox(ctx, "k1", "message.create", "room_1", map[string]string{"text": "queued"}); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("Close 1: %v", err)
	}

	reopened, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open 2: %v", err)
	}
	defer reopened.Close()

	rooms, err := reopened.ListRooms(ctx, "ten_1")
	if err != nil || len(rooms) != 1 || rooms[0].Name != "APK Shrink" {
		t.Fatalf("reopened ListRooms: %+v (%v)", rooms, err)
	}
	hits, err := reopened.Search(ctx, "durability", 10)
	if err != nil || len(hits) != 1 || hits[0].EntityID != "msg_1" {
		t.Fatalf("reopened Search: %+v (%v)", hits, err)
	}
	outbox, err := reopened.ListOutbox(ctx)
	if err != nil || len(outbox) != 1 || outbox[0].IdempotencyKey != "k1" {
		t.Fatalf("reopened ListOutbox: %+v (%v)", outbox, err)
	}
}
