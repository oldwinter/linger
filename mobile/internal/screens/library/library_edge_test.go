package library_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/library"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestScenarioBLibraryOfflineHybridSemanticSearch(t *testing.T) {
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = cs.Close() }()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	_ = store.SetEdgeAIEnabled(true)

	// Attach pure-Go edge embedder to SQLite vector store and seed offline records.
	cs.SetEmbedder(string(edgemodel.ModelEmbedMultilingual), func(text string) []float32 {
		vec, err := store.EdgeModel().EmbedText(context.Background(), text)
		if err != nil {
			return nil
		}
		return vec
	})

	ctx := context.Background()
	now := time.Now().UTC()
	if err := cs.UpsertDocuments(ctx, []api.Document{
		{
			ID:        "doc_pinning",
			TenantID:  "ten_offline",
			Title:     "TLS Certificate Pinning Architecture",
			Format:    "markdown",
			UpdatedAt: now,
		},
	}); err != nil {
		t.Fatalf("UpsertDocuments: %v", err)
	}
	if err := cs.UpsertMemoryEntries(ctx, "ten_offline", []api.PersonalMemoryEntryC2{
		{
			ID:        "mem_battery",
			Kind:      "daily",
			Title:     "Low Battery Guardrail Decision",
			Summary:   "Throttle heavy local inference when phone power drops below twenty percent.",
			UpdatedAt: now,
		},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
	if err := cs.UpsertWikiNodes(ctx, "ten_offline", []api.WikiGraphNode{
		{
			ID:          "wiki_deploy",
			Title:       "Production Release Runbook",
			Category:    "ops",
			Description: "Blue green rollout checklist and rollback verification steps.",
			Body:        "Verify TLS SPKI certificate pinning before shipping production builds.",
		},
	}); err != nil {
		t.Fatalf("UpsertWikiNodes: %v", err)
	}

	// Offline Library screen (Client: nil simulates disconnected Desktop host).
	scr := library.New(library.Deps{
		Store:    store,
		Client:   nil,
		Cache:    cs,
		TenantID: "ten_offline",
	})
	defer scr.Close()

	// Semantic query ("security encryption auth") shares concepts with TLS pinning even without exact word overlap.
	scr.SetSearchQuery("security encryption auth", false)

	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}
	tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])

	waitUntil(t, 3*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("TLS Certificate Pinning Architecture")
	})

	// Verify Hybrid RRF badge is shown when Edge AI semantic search is active.
	hybridBadge := i18n.T("library.search.hybrid_badge")
	if !tt.HasText(hybridBadge) {
		t.Fatalf("expected hybrid RRF badge %q in offline global search results", hybridBadge)
	}

	// Also verify offline Memory search matches appear cleanly.
	scr.SetSearchQuery("battery power throttle", false)
	waitUntil(t, 3*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Low Battery Guardrail Decision")
	})

	for _, node := range tt.AccessAll() {
		if strings.Contains(strings.ToLower(node.Name), "connection refused") {
			t.Fatalf("unexpected network error in offline hybrid search: %q", node.Name)
		}
	}
}
