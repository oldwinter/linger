package rooms

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestPinHTMLFragmentAsyncScrubsAndDeduplicates(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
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

	var openedWidgetID string
	ctl := NewController(store, NavigationHooks{
		OnOpenPinnedCards: func(id string) { openedWidgetID = id },
	})
	t.Cleanup(ctl.Close)

	html := `<script>alert("xss")</script><div>Build 42 passed using token sk-proj-secret123456789012345678 at /Users/dev/key</div>`
	ctl.pinHTMLFragmentAsync("room_1", "msg_html_1", "Build 42 Card", html)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := store.Snapshot().FindPinnedWidgetBySource("room_1", "msg_html_1"); ok {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	w, ok := store.Snapshot().FindPinnedWidgetBySource("room_1", "msg_html_1")
	if !ok {
		t.Fatal("expected html_fragment message card to be pinned in store snapshot")
	}
	for _, leak := range []string{"alert(", "sk-proj-", "/Users/dev"} {
		if strings.Contains(w.SummaryJSON.Headline, leak) {
			t.Fatalf("pinned summary headline leaked %q: %q", leak, w.SummaryJSON.Headline)
		}
	}
	if openedWidgetID != "" {
		t.Fatalf("unexpected OnOpenPinnedCards during pin create: %q", openedWidgetID)
	}
}
