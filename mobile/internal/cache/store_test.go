package cache_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

func TestCacheMigrationsFTS5AndOutboxDrain(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "host_1.sqlite")

	store, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer store.Close()

	// Opening again proves migrations are idempotent.
	store2, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("second cache.Open: %v", err)
	}
	_ = store2.Close()

	now := time.Date(2026, 11, 24, 15, 0, 0, 0, time.UTC)
	seq1 := int64(1)
	human := api.ActorRef{ID: "act_1", TenantID: "ten_1", Kind: "human", DisplayName: "Alex"}
	desc := "Release coordination and verification"

	if err := store.UpsertRooms(ctx, []api.RoomListItem{
		{ID: "room_1", TenantID: "ten_1", Name: "Release Launch", Kind: "group", Description: &desc, LatestRoomSeq: 1, CreatedBy: human, CreatedAt: now, UpdatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertRooms: %v", err)
	}
	if err := store.UpsertMessages(ctx, []api.Message{
		{ID: "msg_1", TenantID: "ten_1", RoomID: "room_1", RoomSeq: &seq1, Author: human, MessageKind: "conversation", RawMessage: "Verify SPKI TLS pinning and \u4f60\u597d multilingual search", CreatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	if err := store.UpsertWorkItems(ctx, []api.WorkItem{
		{ID: "wi_1", TenantID: "ten_1", Number: 7, Title: "Audit mDNS discovery", Description: "Confirm TXT fp and pair keys", State: "open", Priority: "high", CreatedBy: human, UpdatedBy: human, CreatedAt: now, UpdatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertWorkItems: %v", err)
	}
	if err := store.UpsertPocketNotes(ctx, "ten_1", []api.PocketNote{
		{NoteDate: "2026-11-24", Body: "Remember to rotate device token", UpdatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertPocketNotes: %v", err)
	}
	if err := store.UpsertDocuments(ctx, []api.Document{
		{ID: "doc_1", TenantID: "ten_1", Title: "Companion Wire Protocol", Format: "markdown", CreatedAt: now, UpdatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertDocuments: %v", err)
	}
	if err := store.SaveLocalModelsSnapshot(ctx, "comp_1", api.LocalModelsView{
		Available: true,
		Computer:  api.LocalModelsComputer{ComputerID: "comp_1", DisplayName: "Studio Mac", Status: "online"},
	}); err != nil {
		t.Fatalf("SaveLocalModelsSnapshot: %v", err)
	}

	// Verify offline cache reads.
	rooms, err := store.ListRooms(ctx, "ten_1")
	if err != nil || len(rooms) != 1 || rooms[0].Name != "Release Launch" {
		t.Fatalf("ListRooms: %+v (%v)", rooms, err)
	}
	msgs, err := store.ListMessages(ctx, "room_1", 10)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("ListMessages: %+v (%v)", msgs, err)
	}
	snap, ok, err := store.LoadLocalModelsSnapshot(ctx, "comp_1")
	if err != nil || !ok || snap.Computer.DisplayName != "Studio Mac" {
		t.Fatalf("LoadLocalModelsSnapshot: %+v ok=%v err=%v", snap, ok, err)
	}

	// Verify instant FTS5 search across English and escaped Unicode text.
	hits, err := store.Search(ctx, "SPKI pinning", 10)
	if err != nil || len(hits) != 1 || hits[0].EntityType != "message" || hits[0].EntityID != "msg_1" {
		t.Fatalf("Search('SPKI pinning'): %+v (%v)", hits, err)
	}
	cjkHits, err := store.Search(ctx, "\u4f60\u597d", 10)
	if err != nil || len(cjkHits) != 1 || cjkHits[0].EntityID != "msg_1" {
		t.Fatalf("Search(unicode): %+v (%v)", cjkHits, err)
	}
	wiHits, err := store.Search(ctx, "mDNS", 10)
	if err != nil || len(wiHits) != 1 || wiHits[0].EntityType != "work_item" {
		t.Fatalf("Search('mDNS'): %+v (%v)", wiHits, err)
	}

	// Verify outbox enqueue idempotency, retry recording, and FIFO drain.
	if err := store.EnqueueOutbox(ctx, "idem_1", "message.create", "room_1", map[string]string{"raw_message": "First"}); err != nil {
		t.Fatalf("EnqueueOutbox 1: %v", err)
	}
	if err := store.EnqueueOutbox(ctx, "idem_1", "message.create", "room_1", map[string]string{"raw_message": "Duplicate"}); err != nil {
		t.Fatalf("EnqueueOutbox duplicate: %v", err)
	}
	if err := store.EnqueueOutbox(ctx, "idem_2", "message.create", "room_1", map[string]string{"raw_message": "Second"}); err != nil {
		t.Fatalf("EnqueueOutbox 2: %v", err)
	}

	queued, err := store.ListOutbox(ctx)
	if err != nil || len(queued) != 2 {
		t.Fatalf("expected 2 outbox items, got %d (%v)", len(queued), err)
	}

	// First drain fails on item 2 -> item 1 acked, item 2 remains with attempts=1.
	calls := 0
	sent, drainErr := store.DrainOutbox(ctx, func(_ context.Context, item cache.OutboxItem) error {
		calls++
		if item.IdempotencyKey == "idem_2" {
			return errors.New("temporary offline")
		}
		return nil
	})
	if drainErr == nil || sent != 1 {
		t.Fatalf("expected partial drain sent=1 err!=nil, got sent=%d err=%v", sent, drainErr)
	}
	remaining, err := store.ListOutbox(ctx)
	if err != nil || len(remaining) != 1 || remaining[0].Attempts != 1 || remaining[0].LastError != "temporary offline" {
		t.Fatalf("unexpected remaining outbox: %+v (%v)", remaining, err)
	}

	// Second drain succeeds for remaining item.
	sent, drainErr = store.DrainOutbox(ctx, func(_ context.Context, _ cache.OutboxItem) error { return nil })
	if drainErr != nil || sent != 1 {
		t.Fatalf("expected final drain sent=1 err=nil, got sent=%d err=%v", sent, drainErr)
	}
	stats, err := store.Stats(ctx)
	if err != nil || stats.Rooms != 1 || stats.Messages != 1 || stats.WorkItems != 1 || stats.Outbox != 0 {
		t.Fatalf("unexpected cache stats: %+v (%v)", stats, err)
	}

	// P1-1: DrainOutboxByKind must never delete or ack other outbox kinds.
	if err := store.EnqueueOutbox(ctx, "msg_k1", "message.create", "room_1", map[string]string{"raw_message": "Queued chat"}); err != nil {
		t.Fatalf("EnqueueOutbox message.create: %v", err)
	}
	if err := store.EnqueueOutbox(ctx, "pn_k1", "pocket_note.put", "ten_1", map[string]string{"text": "Pocket draft"}); err != nil {
		t.Fatalf("EnqueueOutbox pocket_note.put: %v", err)
	}
	drainedPocket, err := store.DrainOutboxByKind(ctx, "pocket_note.put", func(_ context.Context, item cache.OutboxItem) error {
		if item.Kind != "pocket_note.put" {
			t.Fatalf("DrainOutboxByKind yielded wrong kind %q", item.Kind)
		}
		return nil
	})
	if err != nil || drainedPocket != 1 {
		t.Fatalf("DrainOutboxByKind pocket_note.put: sent=%d err=%v", drainedPocket, err)
	}
	stillQueued, err := store.ListOutbox(ctx)
	if err != nil || len(stillQueued) != 1 || stillQueued[0].Kind != "message.create" {
		t.Fatalf("expected message.create outbox entry preserved after pocket drain, got %+v (%v)", stillQueued, err)
	}

	// P1-3: Pocket notes use composite PRIMARY KEY (tenant_id, note_date), preventing cross-tenant overwrites.
	if err := store.UpsertPocketNotes(ctx, "ten_1", []api.PocketNote{{NoteDate: "2026-11-24", Body: "Tenant 1 note", UpdatedAt: now}}); err != nil {
		t.Fatalf("UpsertPocketNotes ten_1: %v", err)
	}
	if err := store.UpsertPocketNotes(ctx, "ten_2", []api.PocketNote{{NoteDate: "2026-11-24", Body: "Tenant 2 note", UpdatedAt: now}}); err != nil {
		t.Fatalf("UpsertPocketNotes ten_2: %v", err)
	}
	n1, err := store.ListPocketNotes(ctx, "ten_1")
	if err != nil || len(n1) != 1 || n1[0].Body != "Tenant 1 note" {
		t.Fatalf("ten_1 pocket note corrupted: %+v (%v)", n1, err)
	}
	n2, err := store.ListPocketNotes(ctx, "ten_2")
	if err != nil || len(n2) != 1 || n2[0].Body != "Tenant 2 note" {
		t.Fatalf("ten_2 pocket note corrupted: %+v (%v)", n2, err)
	}

	// Enqueue an unsynced offline Pocket Note alongside the queued message before Clear().
	if err := store.EnqueueOutbox(ctx, "pn_preserve_1", "pocket_note.put", "ten_1", map[string]string{
		"tenant_id": "ten_1",
		"date":      "2026-11-24",
		"text":      "Unsynced offline Pocket Note must survive Clear",
	}); err != nil {
		t.Fatalf("EnqueueOutbox pocket_note.put preserve: %v", err)
	}

	// Clear() must wipe cached read tables, search_fts, and local_models_snapshot
	// while preserving pending outbox_queue rows so offline user work is never lost.
	if err := store.Clear(ctx); err != nil {
		t.Fatalf("Clear() failed: %v", err)
	}
	clearedStats, err := store.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats after Clear: %v", err)
	}
	wantCleared := cache.CacheStats{Outbox: 2}
	if clearedStats != wantCleared {
		t.Fatalf("expected cleared stats %+v (outbox preserved), got %+v", wantCleared, clearedStats)
	}
	preserved, err := store.ListOutbox(ctx)
	if err != nil || len(preserved) != 2 {
		t.Fatalf("expected 2 preserved outbox rows after Clear, got %+v (%v)", preserved, err)
	}
	foundPocket := false
	for _, item := range preserved {
		if item.Kind == "pocket_note.put" && item.IdempotencyKey == "pn_preserve_1" {
			foundPocket = true
		}
	}
	if !foundPocket {
		t.Fatalf("expected unsynced pocket_note.put outbox entry preserved after Clear, got %+v", preserved)
	}
	if hitsAfterClear, err := store.Search(ctx, "SPKI", 10); err != nil || len(hitsAfterClear) != 0 {
		t.Fatalf("expected empty FTS5 index after Clear, got %+v (%v)", hitsAfterClear, err)
	}
	if _, ok, err := store.LoadLocalModelsSnapshot(ctx, "comp_1"); err != nil || ok {
		t.Fatalf("expected local_models_snapshot cleared, got ok=%v err=%v", ok, err)
	}
}

func TestOutboxPoisonPillQuarantineAndMaxAttempts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, err := cache.Open(ctx, ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer store.Close()

	// 1. Permanent failure on poison_1 must quarantine/drop poison_1 and still deliver good_1 in the same drain.
	if err := store.EnqueueOutbox(ctx, "poison_1", "pocket_handoff.quick_ask", "ten_1", map[string]string{"text": "bad"}); err != nil {
		t.Fatalf("EnqueueOutbox poison_1: %v", err)
	}
	if err := store.EnqueueOutbox(ctx, "good_1", "pocket_handoff.quick_ask", "ten_1", map[string]string{"text": "ok"}); err != nil {
		t.Fatalf("EnqueueOutbox good_1: %v", err)
	}

	var delivered []string
	sent, drainErr := store.DrainOutboxByKind(ctx, "pocket_handoff.quick_ask", func(_ context.Context, item cache.OutboxItem) error {
		if item.IdempotencyKey == "poison_1" {
			return cache.PermanentOutboxError(errors.New("400 invalid payload"))
		}
		delivered = append(delivered, item.IdempotencyKey)
		return nil
	})
	if sent != 1 || !errors.Is(drainErr, cache.ErrPermanentOutboxFailure) {
		t.Fatalf("expected sent=1 with permanent failure reported, got sent=%d err=%v", sent, drainErr)
	}
	if len(delivered) != 1 || delivered[0] != "good_1" {
		t.Fatalf("expected good_1 delivered despite preceding poison pill, got %v", delivered)
	}
	if rem, _ := store.ListOutboxByKind(ctx, "pocket_handoff.quick_ask"); len(rem) != 0 {
		t.Fatalf("expected poison_1 removed after quarantine, remaining=%+v", rem)
	}

	// 2. Transient failure retries up to MaxOutboxAttempts, then quarantines and unblocks good_2.
	if err := store.EnqueueOutbox(ctx, "flaky_1", "pocket_handoff.quick_ask", "ten_1", map[string]string{"text": "flaky"}); err != nil {
		t.Fatalf("EnqueueOutbox flaky_1: %v", err)
	}
	if err := store.EnqueueOutbox(ctx, "good_2", "pocket_handoff.quick_ask", "ten_1", map[string]string{"text": "after flaky"}); err != nil {
		t.Fatalf("EnqueueOutbox good_2: %v", err)
	}
	for attempt := 1; attempt < cache.MaxOutboxAttempts; attempt++ {
		s, e := store.DrainOutboxByKind(ctx, "pocket_handoff.quick_ask", func(_ context.Context, item cache.OutboxItem) error {
			if item.IdempotencyKey == "flaky_1" {
				return errors.New("503 service unavailable")
			}
			t.Fatalf("attempt %d: good_2 should wait in FIFO order until flaky_1 succeeds or reaches max attempts", attempt)
			return nil
		})
		if s != 0 || e == nil {
			t.Fatalf("attempt %d: expected transient failure with sent=0, got sent=%d err=%v", attempt, s, e)
		}
	}
	// Final (MaxOutboxAttempts-th) failure quarantines flaky_1 and delivers good_2!
	delivered = nil
	sent, drainErr = store.DrainOutboxByKind(ctx, "pocket_handoff.quick_ask", func(_ context.Context, item cache.OutboxItem) error {
		if item.IdempotencyKey == "flaky_1" {
			return errors.New("503 service unavailable")
		}
		delivered = append(delivered, item.IdempotencyKey)
		return nil
	})
	if sent != 1 || drainErr == nil || len(delivered) != 1 || delivered[0] != "good_2" {
		t.Fatalf("expected flaky_1 quarantined on attempt %d and good_2 delivered, sent=%d err=%v delivered=%v", cache.MaxOutboxAttempts, sent, drainErr, delivered)
	}
	if rem, _ := store.ListOutboxByKind(ctx, "pocket_handoff.quick_ask"); len(rem) != 0 {
		t.Fatalf("expected empty outbox after quarantine, remaining=%+v", rem)
	}
}

func TestPocketDraftReplacementRollsBackOnInsertFailure(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, err := cache.Open(ctx, filepath.Join(t.TempDir(), "host.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	note := api.PocketNote{NoteDate: "2026-11-24", Body: "original"}
	if err := store.QueuePocketDraft(ctx, "ten_1", note, 0, "first", "pocket_note.put", note); err != nil {
		t.Fatal(err)
	}
	initial, err := store.ListOutbox(ctx)
	if err != nil || len(initial) != 1 {
		t.Fatalf("initial: %v %v", initial, err)
	}
	if err := store.EnqueueOutbox(ctx, "used", "other", "ten_2", nil); err != nil {
		t.Fatal(err)
	}
	note.Body = "new version"
	if err := store.QueuePocketDraft(ctx, "ten_1", note, initial[0].ID, "used", "pocket_note.put", note); err == nil {
		t.Fatal("expected duplicate key error")
	}
	got, err := store.ListOutbox(ctx)
	if err != nil || len(got) != 2 || got[0] != initial[0] {
		t.Fatalf("outbox: %v %v", got, err)
	}
	notes, err := store.ListPocketNotes(ctx, "ten_1")
	if err != nil || len(notes) != 1 || notes[0].Body != "original" {
		t.Fatalf("notes: %v %v", notes, err)
	}
}
