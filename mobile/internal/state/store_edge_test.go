package state_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestStoreEdgeOfflineEmergencyGroundingAndReconnectHandoffRelay(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	if err := store.SetEdgeAIEnabled(true); err != nil {
		t.Fatalf("SetEdgeAIEnabled: %v", err)
	}
	if !store.Snapshot().Prefs.EdgeAI.Enabled {
		t.Fatal("expected EdgeAI enabled in snapshot")
	}

	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// Seed local SQLite Memory + Wiki + Routine cache while connected.
	cs := store.Cache()
	if cs == nil {
		t.Fatal("expected SQLite cache store after connect")
	}
	now := time.Now().UTC()
	if err := cs.UpsertMemoryEntries(ctx, "ten_1", []api.PersonalMemoryEntryC2{
		{ID: "mem_tls", Kind: "daily", Title: "Companion Security Checklist", Summary: "Rotate TLS SPKI device tokens on Mondays", UpdatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
	if err := cs.UpsertWikiNodes(ctx, "ten_1", []api.WikiGraphNode{
		{ID: "wiki_rollout", Title: "Mobile Release Rollout", Category: "Project", Description: "Publish iOS and Android builds after verification", Body: "Run make check before release"},
	}); err != nil {
		t.Fatalf("UpsertWikiNodes: %v", err)
	}

	// Simulate Desktop going offline / asleep!
	store.SetOnline(false)

	// Scenario E: Ask Mini Emergency Another Me offline -> grounded strictly in local SQLite!
	ans, err := store.AskOfflineEmergency(ctx, "When should we rotate TLS device tokens?")
	if err != nil {
		t.Fatalf("AskOfflineEmergency: %v", err)
	}
	if !ans.Grounded || len(ans.Citations) == 0 || !strings.Contains(ans.Answer, "Companion Security Checklist") {
		t.Fatalf("expected grounded answer citing cached memory, got %+v", ans)
	}

	// Queue structured handoff while offline -> stays queued in SQLite outbox!
	relayedNow, err := store.QueueEmergencyHandoff(ctx, ans.Question, ans.HandoffMarkdown)
	if err != nil {
		t.Fatalf("QueueEmergencyHandoff: %v", err)
	}
	if relayedNow {
		t.Fatal("expected handoff to queue offline rather than relay immediately while offline")
	}
	if got := store.Snapshot().PendingHandoffs; got != 1 {
		t.Fatalf("expected PendingHandoffs=1 while offline, got %d", got)
	}

	// Desktop wakes up / reconnects -> SetOnline(true) or DrainEdgeHandoffOutbox relays to Another Me!
	store.SetOnline(true)
	sent, err := store.DrainEdgeHandoffOutbox(ctx)
	if err != nil {
		t.Fatalf("DrainEdgeHandoffOutbox: %v", err)
	}
	// Note: SetOnline(true) launches an async drain goroutine; either it or our direct drain delivered the 1 item.
	if sent > 1 {
		t.Fatalf("unexpected duplicate relay count: %d", sent)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && store.Snapshot().PendingHandoffs > 0 {
		time.Sleep(20 * time.Millisecond)
	}
	if got := store.Snapshot().PendingHandoffs; got != 0 {
		t.Fatalf("expected PendingHandoffs=0 after reconnect relay, got %d", got)
	}
}
