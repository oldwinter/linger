package cache

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestCorebridgeFTSSnippetUnicodeCaseLengthChange(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := builtinDefaultOpener(ctx, ":memory:", 0)
	if err != nil {
		t.Fatalf("builtinDefaultOpener: %v", err)
	}
	defer func() { _ = db.Close() }()

	store, err := OpenWith(ctx, ":memory:", func(context.Context, string, time.Duration) (DB, error) {
		return db, nil
	})
	if err != nil {
		t.Fatalf("OpenWith: %v", err)
	}

	// U+023A 'Ⱥ' (2 bytes) expands on ToLower to U+2C65 'ⱥ' (3 bytes).
	// Previously sliced trimmed[:12] on len 11 and panicked.
	if err := db.Execute(ctx,
		`INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('message', ?, ?, ?, ?)`,
		"msg_expand", "room_1", "expand", "ȺȺȺȺabc",
	); err != nil {
		t.Fatalf("insert expand row: %v", err)
	}
	hits, err := store.Search(ctx, "abc", 10)
	if err != nil {
		t.Fatalf("Search(abc): %v", err)
	}
	if len(hits) != 1 {
		t.Fatalf("expected 1 hit for abc, got %d (%+v)", len(hits), hits)
	}
	if !utf8.ValidString(hits[0].Snippet) || !strings.Contains(hits[0].Snippet, "[abc]") {
		t.Fatalf("unexpected snippet for case-expanded body: %q", hits[0].Snippet)
	}

	// U+0130 'İ' (2 bytes) contracts on ToLower to 'i' (1 byte); previously split
	// inside a 3-byte CJK rune and produced invalid UTF-8.
	const cjkContractBody = "İ\u4e2d\u6587\u6d4b\u8bd5target"
	const cjkContractWant = "İ\u4e2d\u6587\u6d4b\u8bd5[target]"
	if err := db.Execute(ctx,
		`INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('message', ?, ?, ?, ?)`,
		"msg_contract", "room_1", "contract", cjkContractBody,
	); err != nil {
		t.Fatalf("insert contract row: %v", err)
	}
	hits2, err := store.Search(ctx, "target", 10)
	if err != nil {
		t.Fatalf("Search(target): %v", err)
	}
	if len(hits2) != 1 {
		t.Fatalf("expected 1 hit for target, got %d (%+v)", len(hits2), hits2)
	}
	if !utf8.ValidString(hits2[0].Snippet) || hits2[0].Snippet != cjkContractWant {
		t.Fatalf("unexpected snippet for case-contracted CJK body: %q (validUTF8=%v)", hits2[0].Snippet, utf8.ValidString(hits2[0].Snippet))
	}
}

func TestCorebridgeMemoryPocketDraftReplacementUsesScopedDelete(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, err := OpenWorkspace(ctx, ":memory:", "ten_1", nil, func(context.Context) bool { return true })
	if err != nil {
		t.Fatalf("OpenWorkspace: %v", err)
	}
	defer store.Close()

	note := api.PocketNote{NoteDate: "2026-12-24", Body: "first"}
	if err := store.QueuePocketDraft(ctx, "ten_1", note, 0, "pocket-1", "pocket_note.put", note); err != nil {
		t.Fatalf("QueuePocketDraft initial: %v", err)
	}
	initial, err := store.ListOutbox(ctx)
	if err != nil || len(initial) != 1 {
		t.Fatalf("initial outbox: %+v (%v)", initial, err)
	}

	note.Body = "second"
	if err := store.QueuePocketDraft(ctx, "ten_1", note, initial[0].ID, "pocket-2", "pocket_note.put", note); err != nil {
		t.Fatalf("QueuePocketDraft replacement: %v", err)
	}
	got, err := store.ListOutbox(ctx)
	if err != nil || len(got) != 1 || got[0].IdempotencyKey != "pocket-2" || got[0].TargetID != "ten_1" {
		t.Fatalf("replacement outbox: %+v (%v)", got, err)
	}
}

func TestCorebridgeClearOutboxAndTransactionRollback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := builtinDefaultOpener(ctx, ":memory:", 0)
	if err != nil {
		t.Fatalf("builtinDefaultOpener: %v", err)
	}
	defer func() { _ = db.Close() }()

	if err := db.Execute(ctx,
		`INSERT OR IGNORE INTO outbox_queue(idempotency_key, kind, target_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`,
		"idem_1", "send_message", "room_1", `{"text":"hi"}`, "2026-12-08T00:00:00Z",
	); err != nil {
		t.Fatalf("insert outbox: %v", err)
	}
	if err := db.Execute(ctx, `DELETE FROM outbox_queue`); err != nil {
		t.Fatalf("DELETE FROM outbox_queue: %v", err)
	}
	rows, err := db.Query(ctx, `SELECT COUNT(*) FROM outbox_queue`)
	if err != nil {
		t.Fatalf("count outbox_queue: %v", err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != int64(0) {
		t.Fatalf("expected 0 outbox rows after DELETE FROM outbox_queue, got %+v", rows.Values)
	}
	// outboxKeys must also have been cleared so the same idempotency key can be enqueued again.
	if err := db.Execute(ctx,
		`INSERT OR IGNORE INTO outbox_queue(idempotency_key, kind, target_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`,
		"idem_1", "send_message", "room_1", `{"text":"hi again"}`, "2026-12-08T00:01:00Z",
	); err != nil {
		t.Fatalf("re-insert outbox: %v", err)
	}
	rows, err = db.Query(ctx, `SELECT COUNT(*) FROM outbox_queue`)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != int64(1) {
		t.Fatalf("expected 1 outbox row after re-insert, got %+v (%v)", rows.Values, err)
	}

	// Failed transaction must roll back earlier statements in the same batch.
	txErr := db.Transaction(ctx, []Statement{
		{
			SQL:  `INSERT INTO local_models_snapshot(computer_id, payload_json, updated_at) VALUES (?, ?, ?)`,
			Args: []any{"comp_rollback", `{"models":[]}`, "2026-12-08T00:00:00Z"},
		},
		{
			SQL: `THIS IS NOT VALID SQL`,
		},
	})
	if txErr == nil {
		t.Fatal("expected Transaction error on unsupported SQL")
	}
	got, err := db.Query(ctx, `SELECT payload_json FROM local_models_snapshot WHERE computer_id = ?`, "comp_rollback")
	if err != nil {
		t.Fatalf("query local_models_snapshot: %v", err)
	}
	if len(got.Values) != 0 {
		t.Fatalf("expected rolled-back transaction to leave 0 rows, got %+v", got.Values)
	}
}
