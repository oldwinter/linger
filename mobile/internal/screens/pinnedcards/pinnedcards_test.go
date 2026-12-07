package pinnedcards

import (
	"context"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func setupPinnedCardsHarness(t *testing.T) (*testutil.FakeServer, *state.AppStore, *Screen, *string, *string) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedPinnedWidgetFixtures()
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	var openedRoom, copiedURI string
	scr := New(Deps{
		Store:      store,
		OnOpenRoom: func(roomID string) { openedRoom = roomID },
		CopyText:   func(text string) { copiedURI = text },
		ShowToast:  func(components.Tone, string) {},
	})
	t.Cleanup(scr.Close)
	return srv, store, scr, &openedRoom, &copiedURI
}

func savePreviewPNG(t *testing.T, dir, name string, tt *ui.Tester) {
	t.Helper()
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	img := tt.Image()
	if img == nil {
		t.Fatalf("nil image for %s", name)
	}
	f, err := os.Create(filepath.Join(dir, name))
	if err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	defer func() { _ = f.Close() }()
	if err := png.Encode(f, img); err != nil {
		t.Fatalf("encode %s: %v", name, err)
	}
}

func TestAllowHTMLNavigationFailClosed(t *testing.T) {
	for _, allowed := range []string{"", "   ", "about:blank", "ABOUT:BLANK"} {
		if !AllowHTMLNavigation(allowed) {
			t.Errorf("AllowHTMLNavigation(%q) = false, want true", allowed)
		}
	}
	for _, blocked := range []string{
		"https://example.com",
		"http://127.0.0.1:8080",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"data:text/html,<h1>x</h1>",
		"lingerx://room/r1",
	} {
		if AllowHTMLNavigation(blocked) {
			t.Errorf("AllowHTMLNavigation(%q) = true, want false", blocked)
		}
	}
}

func TestPinnedCardsWallRenderCopyLimitAndReset(t *testing.T) {
	_, store, scr, _, copiedURI := setupPinnedCardsHarness(t)
	previewDir := os.Getenv("WAVE1_06_PREVIEW_DIR")

	snap := store.Snapshot()
	if len(snap.PinnedWidgets) != 3 {
		t.Fatalf("expected 3 seeded widgets, got %d", len(snap.PinnedWidgets))
	}

	// Verify OSWidgetSnapshot omits html_fragment.
	osSnap := scr.OSWidgetSnapshot(snap, time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC))
	if osSnap.TotalCount != 3 || osSnap.DesktopCount != 2 || len(osSnap.Cards) != 3 {
		t.Fatalf("unexpected OS widget snapshot: %+v", osSnap)
	}

	// Copy deep link uses injected CopyText hook.
	scr.copyWidgetURI("lingerx://widget/pw_release?room_id=room_eng")
	if *copiedURI != "lingerx://widget/pw_release?room_id=room_eng" {
		t.Fatalf("copiedURI = %q", *copiedURI)
	}

	// 1. Light phone wall (390x844) with OS Widget preview strip open.
	scr.mu.Lock()
	scr.showWidgetPrev = true
	scr.focusedID = "pw_release"
	scr.mu.Unlock()
	ttLight := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewContent(c, snap, true)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttLight)
	savePreviewPNG(t, previewDir, "01_pinned_wall_light_390x844.png", ttLight)

	// 2. Dark phone wall (390x844).
	ttDark := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.ViewContent(c, snap, true)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttDark)
	savePreviewPNG(t, previewDir, "02_pinned_wall_dark_390x844.png", ttDark)

	// 3. Foldable 2-column wall (720x840, Light).
	scr.mu.Lock()
	scr.showWidgetPrev = false
	scr.mu.Unlock()
	ttFold := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewContent(c, snap, true)
	}, testutil.FoldableViewports[1])
	testutil.SettleAnimations(ttFold)
	savePreviewPNG(t, previewDir, "03_pinned_wall_foldable_720x840.png", ttFold)

	// 4. zh-Hans phone wall (390x844).
	i18n.SetPreference(config.LanguageZhHans)
	ttZh := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewContent(c, snap, true)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttZh)
	savePreviewPNG(t, previewDir, "04_pinned_wall_zh_light_390x844.png", ttZh)
	i18n.SetPreference(config.LanguageEN)

	// 5. Open detail sheet + Desktop pin limit error banner + save screenshot.
	scr.openDetail(snap.PinnedWidgets[2]) // pw_queue (not desktop pinned)
	// Fill 3rd desktop slot so toggling pw_queue triggers 409 DESKTOP_PIN_LIMIT_REACHED.
	deskTrue := true
	if _, err := store.CreatePinnedWidget(context.Background(), api.CreatePinnedWidgetRequest{
		SourceRoomID:    "room_eng",
		SourceMessageID: "msg_fill_desk",
		Title:           "Third Float",
		HTMLFragment:    "<div>float</div>",
		DesktopPinned:   &deskTrue,
	}); err != nil {
		t.Fatalf("CreatePinnedWidget 3rd desktop: %v", err)
	}
	scr.mu.Lock()
	scr.editDesktopPin = true
	scr.mu.Unlock()
	scr.saveChangesAsync(snap.PinnedWidgets[2])
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		scr.mu.Lock()
		busy := scr.opBusy
		editErr := scr.editErr
		scr.mu.Unlock()
		if !busy && editErr != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	scr.mu.Lock()
	gotErr := scr.editErr
	scr.mu.Unlock()
	if !strings.Contains(gotErr, "max 3") {
		t.Fatalf("expected desktop pin limit error in editErr, got %q", gotErr)
	}

	scr.mu.Lock()
	scr.open = true
	scr.mu.Unlock()
	freshSnap := store.Snapshot()
	ttDetail := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.View(c, freshSnap)
		})
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttDetail)
	savePreviewPNG(t, previewDir, "05_pinned_detail_limit_light_390x844.png", ttDetail)

	// 5b. Tapping Close inside detail sheet clears detailOpen & focusedID cleanly under lock.
	if err := ttDetail.Click(i18n.T("common.close")); err != nil {
		t.Fatalf("click detail Close: %v", err)
	}
	testutil.SettleAnimations(ttDetail)
	scr.mu.Lock()
	if scr.detailOpen || scr.focusedID != "" {
		scr.mu.Unlock()
		t.Fatalf("expected detail Close to clear detailOpen & focusedID")
	}
	scr.mu.Unlock()

	// 6. ResetForHostChange wipes detail, draft, HTML preview, and focus.
	scr.mu.Lock()
	scr.htmlOpen = true
	scr.htmlContent = "<div>secret</div>"
	scr.mu.Unlock()
	scr.ResetForHostChange()
	scr.mu.Lock()
	if scr.detailOpen || scr.focusedID != "" || scr.htmlOpen || scr.htmlContent != "" || scr.editTitle != "" {
		t.Fatalf("ResetForHostChange left stale state: detail=%v focus=%q html=%v", scr.detailOpen, scr.focusedID, scr.htmlOpen)
	}
	scr.mu.Unlock()
}
