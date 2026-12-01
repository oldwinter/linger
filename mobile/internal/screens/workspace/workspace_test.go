package workspace_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/workspace"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func setupConnectedStore(t *testing.T) (*state.AppStore, *testutil.FakeServer) {
	t.Helper()
	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(fs.Close)
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)
	if err := store.ConfigurePreviewHost(context.Background(), fs.URL, fs.ValidToken, fs.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	return store, fs
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("condition not satisfied within %v", timeout)
}

func TestWorkspaceChangesDiffFilesAndCommitsFlow(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	store, _ := setupConnectedStore(t)
	scr := workspace.New(workspace.Deps{
		Store:    store,
		OnNotify: store.Notify,
	})
	defer scr.Close()

	scr.Refresh(context.Background())

	vp := testutil.StandardMobileViewports[1]
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.View(c)
	}, vp)

	// 1. Changes tab renders branch, dirty file, and diff click.
	tt.Frame()
	if !tt.HasText("feat/mobile-vnext") {
		t.Fatalf("expected git branch feat/mobile-vnext on Changes view, texts=%v", tt.Texts())
	}
	if !tt.HasText("mobile/main.go") {
		t.Fatalf("expected modified file mobile/main.go on Changes view")
	}

	if err := tt.Click("mobile/main.go"); err != nil {
		t.Fatalf("click mobile/main.go: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("@@ -1,3 +1,5 @@") || tt.HasText("diff --git")
	})

	if err := tt.Click(i18n.T("ws.back_to_changes")); err != nil {
		t.Fatalf("click back to changes: %v", err)
	}
	tt.Frame()

	// 2. Switch to Files segment, verify .env restricted badge, open README.md.
	if err := tt.Click(i18n.T("ws.tab.files")); err != nil {
		t.Fatalf("click Files tab: %v", err)
	}
	tt.Frame()

	if !tt.HasText("README.md") {
		t.Fatalf("expected README.md in workspace root listing, texts=%v", tt.Texts())
	}
	if !tt.HasText(".env") {
		t.Fatalf("expected .env entry with restricted lock indicator")
	}

	// Clicking restricted .env displays notice without opening file viewer.
	if err := tt.Click(".env"); err != nil {
		t.Fatalf("click .env: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.Tf("ws.files.restricted_notice", map[string]any{"name": ".env"})) {
		t.Fatalf("expected restricted file notice banner when clicking .env")
	}

	// Open README.md read-only viewer.
	if err := tt.Click("README.md"); err != nil {
		t.Fatalf("click README.md: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("# Linger") || tt.HasText("Human and agent collaboration.")
	})

	if err := tt.Click(i18n.T("ws.back_to_files")); err != nil {
		t.Fatalf("click back to files: %v", err)
	}
	tt.Frame()

	// 3. Switch to Commits segment and verify commit history renders.
	if err := tt.Click(i18n.T("ws.tab.commits")); err != nil {
		t.Fatalf("click Commits tab: %v", err)
	}
	tt.Frame()
	if !tt.HasText("a1b2c3d4") {
		t.Fatalf("expected commit short SHA a1b2c3d4 in Commits segment, texts=%v", tt.Texts())
	}
}

func TestWorkspaceFocusByPathAndResponsiveThemes(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })

	store, _ := setupConnectedStore(t)
	scr := workspace.New(workspace.Deps{Store: store})
	defer scr.Close()

	scr.Refresh(context.Background())
	scr.FocusByPath("/Users/dev/docs")

	for _, tc := range []struct {
		name   string
		vp     testutil.MobileViewport
		dark   bool
		locale config.LanguagePreference
	}{
		{"compact_light_en", testutil.StandardMobileViewports[0], false, config.LanguageEN},
		{"phone_dark_zh", testutil.StandardMobileViewports[1], true, config.LanguageZhHans},
		{"tablet_light_zh", testutil.FoldableViewports[1], false, config.LanguageZhHans},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i18n.SetPreference(tc.locale)
			tt := testutil.NewPhoneTester(func(c *ui.Context) {
				if tc.dark {
					c.SetTheme(theme.TownDark())
				} else {
					c.SetTheme(theme.TownLight())
				}
				scr.View(c)
			}, tc.vp)
			tt.Frame()
			if tc.locale == config.LanguageZhHans {
				if !strings.Contains(i18n.T("ws.tab.changes"), "\u53d8\u66f4") {
					t.Fatalf("expected zh-Hans ws.tab.changes label")
				}
			}
		})
	}
}

func TestWorkspaceUnpairedEmptyState(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{ConfigStore: cfgStore})
	defer store.Disconnect()

	openCalled := false
	scr := workspace.New(workspace.Deps{
		Store:         store,
		OnOpenConnect: func() { openCalled = true },
	})
	defer scr.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click(i18n.T("rooms.open_hub")); err != nil {
		t.Fatalf("click Open Connection Hub: %v", err)
	}
	if !openCalled {
		t.Fatalf("expected OnOpenConnect callback to fire")
	}
}
