package library_test

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/library"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestWave2LibraryDebouncedAutoSearchAndWikiPhoneDefault(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewC2FakeServer(true)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	scr, _, _, _ := newTestLibraryScreen(t, srv)

	// 1. Wiki defaults to readable Wiki Pages on narrow phone (<600dp) and Knowledge Graph on wide screens.
	scr.SelectSegment(library.SegmentWiki)
	ttPhone := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	ttPhone.Frame()

	if !ttPhone.HasText("projects/linger-mobile") || !ttPhone.HasText(i18n.T("library.wiki.view_graph")) {
		t.Fatalf("expected readable Wiki Pages default on 390px phone, texts=%v", ttPhone.Texts())
	}
	if ttPhone.HasText("4 nodes · 3 links") {
		t.Fatal("expected Knowledge Graph not shown by default on narrow 390px phone")
	}

	// 2. Global search removes cramped "Search Live" button and automatically fires debounced live search.
	if ttPhone.HasText("Search Live") {
		t.Fatal("expected manual Search Live button removed from Library search bar")
	}
	if err := ttPhone.Click(i18n.T("library.search.a11y")); err != nil {
		t.Fatalf("focus Library search field: %v", err)
	}
	ttPhone.Type("TLS")
	ttPhone.Frame()

	// Wait past the 300ms debounce window for live results to arrive automatically without clicking any Search button.
	waitUntil(t, 3*time.Second, func() bool {
		ttPhone.Frame()
		return ttPhone.HasText("Live") && ttPhone.HasText("Product Launch")
	})
}
