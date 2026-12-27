package cache

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"pgregory.net/rapid"
)

// Covers commits: 90caac2ec, b43871516
// Bug classes:
// - mobile-outbox-poison-pill-drain
// - cache-tenant-pocket-notes-and-outbox-kind-isolation

func TestProperty_OutboxPoisonPillDrain_90caac2ec(t *testing.T) {
	t.Parallel()
	// PermanentOutboxError(nil) == nil and idempotent wrapping.
	if PermanentOutboxError(nil) != nil {
		t.Fatalf("PermanentOutboxError(nil) != nil")
	}

	rapid.Check(t, func(t *rapid.T) {
		ctx := context.Background()
		store, err := Open(ctx, ":memory:")
		if err != nil {
			t.Fatalf("Open(:memory:): %v", err)
		}
		defer store.Close()

		// Check PermanentOutboxError wrapping idempotency.
		baseErr := errors.New(rapid.StringMatching(`[a-z ]{1,20}`).Draw(t, "errMsg"))
		w1 := PermanentOutboxError(baseErr)
		if !errors.Is(w1, ErrPermanentOutboxFailure) {
			t.Fatalf("PermanentOutboxError does not wrap ErrPermanentOutboxFailure")
		}
		w2 := PermanentOutboxError(w1)
		if !errors.Is(w2, ErrPermanentOutboxFailure) || w2.Error() != w1.Error() {
			t.Fatalf("PermanentOutboxError is not idempotent on already-permanent error: w1=%q w2=%q", w1.Error(), w2.Error())
		}

		// Generate a sequence of outbox items with per-item outcome:
		// 0 = succeed, 1 = permanent error, 2 = transient error.
		n := rapid.IntRange(1, 8).Draw(t, "nItems")
		outcomes := make([]int, n)
		for i := 0; i < n; i++ {
			outcomes[i] = rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("outcome_%d", i))
			key := fmt.Sprintf("key_%d", i)
			if err := store.EnqueueOutbox(ctx, key, "quick_ask.submit", fmt.Sprintf("t_%d", i), map[string]int{"i": i}); err != nil {
				t.Fatalf("EnqueueOutbox: %v", err)
			}
		}

		// Run up to n*MaxOutboxAttempts+1 drain passes and verify exact state transitions.
		maxPasses := n*MaxOutboxAttempts + 1
		delivered := make(map[string]bool)
		attemptsByKey := make(map[string]int)
		outcomeByKey := make(map[string]int)
		for i := 0; i < n; i++ {
			outcomeByKey[fmt.Sprintf("key_%d", i)] = outcomes[i]
		}

		for pass := 0; pass < maxPasses; pass++ {
			before, err := store.ListOutbox(ctx)
			if err != nil {
				t.Fatalf("ListOutbox: %v", err)
			}
			if len(before) == 0 {
				break
			}

			var visitedOrder []string
			sent, _ := store.DrainOutbox(ctx, func(_ context.Context, item OutboxItem) error {
				visitedOrder = append(visitedOrder, item.IdempotencyKey)
				switch outcomeByKey[item.IdempotencyKey] {
				case 0:
					delivered[item.IdempotencyKey] = true
					return nil
				case 1:
					return PermanentOutboxError(errors.New("400 bad request"))
				default:
					return errors.New("503 temporary outage")
				}
			})

			// Simulate expected single-pass behavior on `before`.
			wantSent := 0
			var wantRemaining []string
			halted := false
			for _, item := range before {
				if halted {
					wantRemaining = append(wantRemaining, item.IdempotencyKey)
					continue
				}
				switch outcomeByKey[item.IdempotencyKey] {
				case 0:
					wantSent++
				case 1:
					// Permanent failure removes item and continues draining subsequent items.
				default:
					if item.Attempts+1 >= MaxOutboxAttempts {
						// Poison pill hits MaxOutboxAttempts -> evicted and drain continues!
					} else {
						attemptsByKey[item.IdempotencyKey] = item.Attempts + 1
						wantRemaining = append(wantRemaining, item.IdempotencyKey)
						halted = true
					}
				}
			}
			if sent != wantSent {
				t.Fatalf("pass %d: sent=%d, want %d (visited=%v)", pass, sent, wantSent, visitedOrder)
			}

			after, err := store.ListOutbox(ctx)
			if err != nil {
				t.Fatalf("ListOutbox after: %v", err)
			}
			gotRemaining := make([]string, len(after))
			for idx, it := range after {
				gotRemaining[idx] = it.IdempotencyKey
				if wantAtt, ok := attemptsByKey[it.IdempotencyKey]; ok && it.Attempts != wantAtt {
					t.Fatalf("pass %d: item %s attempts=%d, want %d", pass, it.IdempotencyKey, it.Attempts, wantAtt)
				}
			}
			if !slices.Equal(gotRemaining, wantRemaining) {
				t.Fatalf("pass %d: remaining=%v, want %v", pass, gotRemaining, wantRemaining)
			}
		}

		// After MaxOutboxAttempts passes, every permanent/exhausted poison pill is evicted and EVERY valid item succeeded.
		finalItems, err := store.ListOutbox(ctx)
		if err != nil {
			t.Fatalf("ListOutbox final: %v", err)
		}
		if len(finalItems) != 0 {
			t.Fatalf("outbox not empty after %d passes: %+v", MaxOutboxAttempts+1, finalItems)
		}
		for i := 0; i < n; i++ {
			k := fmt.Sprintf("key_%d", i)
			if outcomes[i] == 0 && !delivered[k] {
				t.Fatalf("valid item %s was permanently head-of-line blocked", k)
			}
		}
	})
}

func TestProperty_TenantPocketNotesOutboxKindIsolationAndClear_b43871516(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		ctx := context.Background()
		store, err := Open(ctx, ":memory:")
		if err != nil {
			t.Fatalf("Open(:memory:): %v", err)
		}
		defer store.Close()

		// 1. Multi-tenant pocket_notes sharing identical calendar dates never overwrite each other.
		date := fmt.Sprintf("2026-%02d-%02d", rapid.IntRange(1, 12).Draw(t, "mo"), rapid.IntRange(1, 28).Draw(t, "dy"))
		tokA := "alpha" + rapid.StringMatching(`[a-z0-9]{4,10}`).Draw(t, "tokA")
		tokB := "bravo" + rapid.StringMatching(`[a-z0-9]{4,10}`).Draw(t, "tokB")
		now := time.Now().UTC()

		if err := store.UpsertPocketNotes(ctx, "tenantA", []api.PocketNote{{NoteDate: date, Body: tokA, UpdatedAt: now}}); err != nil {
			t.Fatalf("UpsertPocketNotes A: %v", err)
		}
		if err := store.UpsertPocketNotes(ctx, "tenantB", []api.PocketNote{{NoteDate: date, Body: tokB, UpdatedAt: now}}); err != nil {
			t.Fatalf("UpsertPocketNotes B: %v", err)
		}

		notesA, err := store.ListPocketNotes(ctx, "tenantA")
		if err != nil || len(notesA) != 1 || notesA[0].Body != tokA {
			t.Fatalf("tenantA pocket notes corrupted: %+v err=%v", notesA, err)
		}
		notesB, err := store.ListPocketNotes(ctx, "tenantB")
		if err != nil || len(notesB) != 1 || notesB[0].Body != tokB {
			t.Fatalf("tenantB pocket notes corrupted: %+v err=%v", notesB, err)
		}
		hitsA, err := store.Search(ctx, tokA, 10)
		if err != nil || len(hitsA) == 0 {
			t.Fatalf("tenantA FTS entry missing after tenantB upsert on same date: hits=%+v err=%v", hitsA, err)
		}
		hitsB, err := store.Search(ctx, tokB, 10)
		if err != nil || len(hitsB) == 0 {
			t.Fatalf("tenantB FTS entry missing: hits=%+v err=%v", hitsB, err)
		}

		// 2. DrainOutboxByKind replays ONLY kindA in FIFO order without touching kindB.
		nOps := rapid.IntRange(2, 10).Draw(t, "nOps")
		var wantA, wantB []string
		for i := 0; i < nOps; i++ {
			k := fmt.Sprintf("item_%d", i)
			if rapid.Bool().Draw(t, fmt.Sprintf("isA_%d", i)) {
				wantA = append(wantA, k)
				if err := store.EnqueueOutbox(ctx, k, "kindA", "t", map[string]int{"i": i}); err != nil {
					t.Fatalf("EnqueueOutbox A: %v", err)
				}
			} else {
				wantB = append(wantB, k)
				if err := store.EnqueueOutbox(ctx, k, "kindB", "t", map[string]int{"i": i}); err != nil {
					t.Fatalf("EnqueueOutbox B: %v", err)
				}
			}
		}

		var gotA []string
		sent, err := store.DrainOutboxByKind(ctx, "kindA", func(_ context.Context, item OutboxItem) error {
			if item.Kind != "kindA" {
				t.Errorf("DrainOutboxByKind(kindA) dispatched wrong kind %q", item.Kind)
			}
			gotA = append(gotA, item.IdempotencyKey)
			return nil
		})
		if err != nil || sent != len(wantA) || !slices.Equal(gotA, wantA) {
			t.Fatalf("DrainOutboxByKind(kindA) mismatch: sent=%d got=%v want=%v err=%v", sent, gotA, wantA, err)
		}

		remB, err := store.ListOutboxByKind(ctx, "kindB")
		if err != nil {
			t.Fatalf("ListOutboxByKind(kindB): %v", err)
		}
		gotB := make([]string, len(remB))
		for i, it := range remB {
			gotB[i] = it.IdempotencyKey
		}
		if !slices.Equal(gotB, wantB) {
			t.Fatalf("kindB outbox mutated by DrainOutboxByKind(kindA): got=%v want=%v", gotB, wantB)
		}

		// 3. Clear() empties all cache tables (including local_models_snapshot and search_fts) while preserving pending outbox.
		if err := store.SaveLocalModelsSnapshot(ctx, "comp-1", api.LocalModelsView{}); err != nil {
			t.Fatalf("SaveLocalModelsSnapshot: %v", err)
		}
		if err := store.Clear(ctx); err != nil {
			t.Fatalf("Clear: %v", err)
		}
		stats, err := store.Stats(ctx)
		if err != nil {
			t.Fatalf("Stats: %v", err)
		}
		if stats.PocketNotes != 0 || stats.Rooms != 0 || stats.Messages != 0 || stats.Documents != 0 {
			t.Fatalf("Clear did not empty cache tables: %+v", stats)
		}
		if stats.Outbox != int64(len(wantB)) {
			t.Fatalf("Clear should preserve pending outbox items (%d), got %d", len(wantB), stats.Outbox)
		}
		if _, found, err := store.LoadLocalModelsSnapshot(ctx, "comp-1"); err != nil || found {
			t.Fatalf("Clear did not empty local_models_snapshot: found=%v err=%v", found, err)
		}
		postHits, err := store.Search(ctx, tokA, 10)
		if err != nil || len(postHits) != 0 {
			t.Fatalf("Clear did not empty search_fts: hits=%+v err=%v", postHits, err)
		}
	})
}
