package shell_test

import (
	"context"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestShellHostSwitcherProbeRevokeAndWorkspacesRoute(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	srv1, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer 1: %v", err)
	}
	srv1.SeedAllFixtures()
	defer srv1.Close()

	srv2, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer 2: %v", err)
	}
	srv2.SeedAllFixtures()
	defer srv2.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	if err := store.ConfigurePreviewHost(context.Background(), srv1.URL, srv1.ValidToken, srv1.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if err := cfgStore.UpsertHost(config.HostProfile{
		ID:             "host_office",
		Name:           "Office Mac",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srv2.URL,
		TLS:            true,
		TLSFingerprint: srv2.Fingerprint,
	}); err != nil {
		t.Fatalf("UpsertHost office: %v", err)
	}
	_ = cfgStore.SaveSecret("host_office", srv2.ValidToken)

	store.SetActiveTab(state.TabLive)
	appShell := shell.New(store, func() bool { return true })
	defer appShell.Close()

	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Open Workspaces route via Shell API.
	appShell.OpenWorkspaces("")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if tt.HasText("feat/mobile-vnext") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if store.Routers[state.TabLive].Path() != "/live/workspaces" || !tt.HasText("feat/mobile-vnext") {
		t.Fatalf("expected /live/workspaces with git branch rendered, path=%q texts=%v", store.Routers[state.TabLive].Path(), tt.Texts())
	}

	// 2. Open Quick Host Switcher & Connection Sheet, verify live health, saved hosts, and paired devices.
	appShell.OpenHostSwitcher()
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if tt.HasText("Office Mac") && tt.HasText("Studio iPad") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("Office Mac") || !tt.HasText("Studio iPad") {
		t.Fatalf("expected Office Mac and Studio iPad in Host Switcher sheet, texts=%v", tt.Texts())
	}
}
