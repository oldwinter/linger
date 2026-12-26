package state_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestStorePinnedWidgetsRAMOnlyAndHostReset(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedPinnedWidgetFixtures()
	t.Cleanup(srv.Close)

	dataDir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     dataDir,
	})
	t.Cleanup(store.Disconnect)

	ctx := context.Background()
	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	snap := store.Snapshot()
	if len(snap.PinnedWidgets) != 3 || snap.PinnedWidgetsDesktopCount != 2 {
		t.Fatalf("expected 3 seeded widgets (2 desktop), got %d (%d)", len(snap.PinnedWidgets), snap.PinnedWidgetsDesktopCount)
	}
	if found, ok := snap.FindPinnedWidgetBySource("room_eng", "msg_card_release"); !ok || found.ID != "pw_release" {
		t.Fatalf("FindPinnedWidgetBySource failed: (%+v, %v)", found, ok)
	}

	// Create a card containing a unique HTML sentinel and verify it never touches disk / SQLite.
	sentinel := "UNIQUE_EPHEMERAL_HTML_FRAGMENT_NEVER_ON_DISK_9981"
	created, err := store.CreatePinnedWidget(ctx, api.CreatePinnedWidgetRequest{
		SourceRoomID:    "room_eng",
		SourceMessageID: "msg_ram_only",
		Title:           "RAM Only Card",
		HTMLFragment:    "<div>" + sentinel + "</div>",
		SummaryJSON:     &api.PinnedWidgetSummary{Headline: "Ephemeral"},
	})
	if err != nil {
		t.Fatalf("CreatePinnedWidget: %v", err)
	}
	if len(store.Snapshot().PinnedWidgets) != 4 {
		t.Fatalf("expected 4 widgets after create, got %d", len(store.Snapshot().PinnedWidgets))
	}

	// Update desktop pin toggle & title.
	deskTrue := true
	renamed := "RAM Only Card v2"
	if _, err := store.UpdatePinnedWidget(ctx, created.ID, api.UpdatePinnedWidgetRequest{
		Title:         &renamed,
		DesktopPinned: &deskTrue,
	}); err != nil {
		t.Fatalf("UpdatePinnedWidget: %v", err)
	}
	if got := store.Snapshot().PinnedWidgetsDesktopCount; got != 3 {
		t.Fatalf("desktop count = %d, want 3", got)
	}

	// Scan every file in DataDir to guarantee zero persistence of html_fragment.
	err = filepath.WalkDir(dataDir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		raw, rErr := os.ReadFile(path)
		if rErr != nil {
			return rErr
		}
		if strings.Contains(string(raw), sentinel) {
			t.Fatalf("pinned widget html_fragment sentinel persisted to %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk dataDir: %v", err)
	}

	// Delete card.
	if err := store.DeletePinnedWidget(ctx, created.ID, ""); err != nil {
		t.Fatalf("DeletePinnedWidget: %v", err)
	}
	if len(store.Snapshot().PinnedWidgets) != 3 || store.Snapshot().PinnedWidgetsDesktopCount != 2 {
		t.Fatalf("unexpected counts after delete: %+v", store.Snapshot().PinnedWidgets)
	}

	// Disconnect immediately wipes RAM state.
	store.Disconnect()
	after := store.Snapshot()
	if len(after.PinnedWidgets) != 0 || after.PinnedWidgetsDesktopCount != 0 {
		t.Fatalf("expected pinned widgets wiped on Disconnect, got %d (%d)", len(after.PinnedWidgets), after.PinnedWidgetsDesktopCount)
	}
}
