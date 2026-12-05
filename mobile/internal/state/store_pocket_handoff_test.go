package state_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestQuickAskConcurrentDrainDedupIdempotencyKeyAndPoisonPillIsolation(t *testing.T) {
	ctx := context.Background()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// Go offline and queue 2 valid utterances plus 1 corrupt poison-pill entry directly in SQLite.
	store.SetOnline(false)
	cs := store.Cache()
	if cs == nil {
		t.Fatal("expected SQLite cache store open")
	}
	if err := cs.EnqueueOutbox(ctx, "qa_corrupt_1", state.OutboxKindQuickAsk, srv.TenantID, "{not-valid-json"); err != nil {
		t.Fatalf("EnqueueOutbox corrupt: %v", err)
	}
	if _, err := store.QueueQuickAsk(ctx, "First queued ask", "mobile"); err != nil {
		t.Fatalf("QueueQuickAsk 1: %v", err)
	}
	if _, err := store.QueueQuickAsk(ctx, "Second queued ask", "action_button"); err != nil {
		t.Fatalf("QueueQuickAsk 2: %v", err)
	}

	// Reconnect and fire 6 concurrent DrainQuickAskOutbox calls simultaneously.
	store.SetOnline(true)
	var wg sync.WaitGroup
	var mu sync.Mutex
	totalSent := 0
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sent, dErr := store.DrainQuickAskOutbox(ctx)
			if dErr != nil && !errors.Is(dErr, cache.ErrPermanentOutboxFailure) {
				t.Errorf("unexpected non-permanent drain error: %v", dErr)
			}
			mu.Lock()
			totalSent += sent
			mu.Unlock()
		}()
	}
	wg.Wait()

	// Exactly 2 requests must arrive on FakeServer (zero duplicates, corrupt item quarantined without blocking).
	reqs := srv.SnapshotQuickAskRequests()
	keys := srv.SnapshotQuickAskIdempotencyKeys()
	if len(reqs) != 2 {
		t.Fatalf("expected exactly 2 delivered quick-ask requests across concurrent drains, got %d (%+v)", len(reqs), reqs)
	}
	if len(keys) != 2 || keys[0] == "" || keys[1] == "" || keys[0] == keys[1] {
		t.Fatalf("expected distinct non-empty Idempotency-Key headers on quick-ask drains, got %+v", keys)
	}
	if remaining := store.PendingQuickAskItems(ctx); len(remaining) != 0 {
		t.Fatalf("expected 0 pending quick-ask items after drain, got %+v", remaining)
	}
	if totalSent > 2 {
		t.Fatalf("expected cumulative sent <= 2 across callers, got %d", totalSent)
	}
}

func TestInMemoryOutboxFallbacksAreBounded(t *testing.T) {
	ctx := context.Background()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	// No host connected -> no SQLite cache open -> exercises in-memory fallback slices.
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	for i := range 80 {
		if _, err := store.QueueQuickAsk(ctx, fmt.Sprintf("ask-%d", i), "mobile"); err != nil {
			t.Fatalf("QueueQuickAsk(%d): %v", i, err)
		}
		if _, err := store.QueueEmergencyHandoff(ctx, fmt.Sprintf("q-%d", i), fmt.Sprintf("# Handoff %d", i)); err != nil {
			t.Fatalf("QueueEmergencyHandoff(%d): %v", i, err)
		}
	}

	items := store.PendingQuickAskItems(ctx)
	if len(items) != 64 {
		t.Fatalf("expected in-memory QuickAsk fallback capped at 64, got %d", len(items))
	}
	if items[0].Utterance != "ask-16" || items[len(items)-1].Utterance != "ask-79" {
		t.Fatalf("expected oldest in-memory QuickAsks evicted cleanly, first=%q last=%q", items[0].Utterance, items[len(items)-1].Utterance)
	}
	if got := store.Snapshot().PendingQuickAsks; got != 64 {
		t.Fatalf("expected Snapshot.PendingQuickAsks=64, got %d", got)
	}
	if got := store.Snapshot().PendingHandoffs; got != 64 {
		t.Fatalf("expected Snapshot.PendingHandoffs=64, got %d", got)
	}
}
