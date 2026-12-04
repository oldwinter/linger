package rooms_test

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/rooms"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestRunWatchActivityFiltersExpandAllAndRunHistory(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if err := store.SyncRunPresentation(context.Background(), "room_general", "run_1"); err != nil {
		t.Fatalf("SyncRunPresentation: %v", err)
	}

	ctl := rooms.NewController(store, rooms.NavigationHooks{})
	defer ctl.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.ViewRunWatch(c, store.Snapshot(), "room_general", "run_1")
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Expand All expands tool blocks and switches button to Collapse All.
	if err := tt.Click(i18n.T("run.expand_all")); err != nil {
		t.Fatalf("click Expand All: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("run.collapse_all")) {
		t.Fatalf("expected Collapse All after clicking Expand All, texts=%v", tt.Texts())
	}

	// 2. Filtering to Failed hides succeeded tool calls and displays filtered empty message.
	if err := tt.Click(i18n.T("run.filter.failed")); err != nil {
		t.Fatalf("click Failed filter: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("run.activities_filter_empty")) {
		t.Fatalf("expected empty activity filter message when filtering Failed")
	}

	// Reset back to All.
	if err := tt.Click(i18n.T("live.runs.filter_reset")); err != nil {
		t.Fatalf("click Reset Filter: %v", err)
	}
	tt.Frame()

	// 3. Open Run History sheet via the overflow Run Actions menu and verify historical runs populate.
	if err := tt.Click(i18n.T("run.more_actions_a11y")); err != nil {
		t.Fatalf("click More run actions: %v", err)
	}
	for range 4 {
		tt.Frame()
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}
	if err := tt.Click(i18n.T("run.history_btn")); err != nil {
		t.Fatalf("click Run History: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if tt.HasText("run_prev_0") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("run_prev_0") {
		t.Fatalf("expected run_prev_0 in Run History sheet, texts=%v", tt.Texts())
	}
}
