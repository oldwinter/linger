package work_test

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/work"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestScenarioAPocketVoiceStructureOfflineQueueAndSync(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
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
	store.SetEdgeAIEnabled(true)

	var online atomic.Bool
	online.Store(false) // Offline capture on commute

	scr := work.New(work.Deps{
		Store:    store,
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   func() bool { return online.Load() },
	})
	defer scr.Close()
	scr.SelectSegment(work.SegmentPocket)

	rawTranscript := "um like release checklist for mobile edge model, uh need to verify i18n keys and remember to run race tests before shipping #mobile #release"
	scr.SavePocketNoteDraft(rawTranscript)

	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}
	tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Tap Structure Note button in Pocket Notes while offline.
	structLabel := i18n.T("work.pocket.edge_structure_btn")
	if err := tt.Click(structLabel); err != nil {
		t.Fatalf("click %q: %v", structLabel, err)
	}

	// Wait for async on-device structuring preview card to appear.
	applyLabel := i18n.T("work.pocket.edge_apply_save")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if _, ok := tt.Find(applyLabel); ok {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, ok := tt.Find(applyLabel); !ok {
		t.Fatalf("expected structured preview action %q after clicking %q", applyLabel, structLabel)
	}

	// Click Apply & Save Offline -> writes structured Markdown into SQLite pocket_note.put outbox.
	if err := tt.Click(applyLabel); err != nil {
		t.Fatalf("click %q: %v", applyLabel, err)
	}
	tt.Frame()

	// Wait until SQLite outbox holds the structured pocket note.
	deadline = time.Now().Add(3 * time.Second)
	var outboxPayload string
	for time.Now().Before(deadline) {
		items, err := cs.ListOutbox(context.Background())
		if err == nil {
			for _, it := range items {
				if it.Kind == "pocket_note.put" && strings.Contains(it.PayloadJSON, "- [ ]") {
					outboxPayload = it.PayloadJSON
					break
				}
			}
		}
		if outboxPayload != "" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if outboxPayload == "" {
		t.Fatal("expected structured pocket note with todo checkboxes in offline SQLite outbox")
	}
	if !strings.Contains(outboxPayload, "#mobile") {
		t.Fatalf("expected structured tags in offline outbox payload, got: %s", outboxPayload)
	}

	// Reconnect and verify outbox drains cleanly to the server.
	online.Store(true)
	if err := scr.SyncPocketOutbox(context.Background()); err != nil {
		t.Fatalf("SyncPocketOutbox after reconnect: %v", err)
	}
	st, pending := scr.CurrentPocketState()
	if st != work.PocketStateSaved || pending != 0 {
		t.Fatalf("expected PocketStateSaved with 0 pending after sync, got state=%v pending=%d", st, pending)
	}
}
