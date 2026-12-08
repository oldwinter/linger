package shell_test

import (
	"context"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestShellHandlesWidgetDeepLink(t *testing.T) {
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

	sh := shell.New(store, nil)
	t.Cleanup(sh.Close)

	// Malformed traversal deep link fails closed.
	if sh.HandleDeepLink("lingerx://widget/../etc") {
		t.Fatal("expected traversal widget deep link to be rejected")
	}
	if sh.PinnedCardsScreen().IsOpen() {
		t.Fatal("pinned cards sheet should remain closed on rejected deep link")
	}

	// Valid deep link opens the Pinned Live Cards Wall.
	if !sh.HandleDeepLink("lingerx://widget/pw_release?room_id=room_eng") {
		t.Fatal("expected valid widget deep link to be handled")
	}
	if !sh.PinnedCardsScreen().IsOpen() {
		t.Fatal("expected pinned cards sheet to open for lingerx://widget/pw_release")
	}

	sh.Close()
	if sh.PinnedCardsScreen().IsOpen() {
		t.Fatal("expected pinned cards sheet closed after Shell.Close")
	}
}
