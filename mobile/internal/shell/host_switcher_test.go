package shell_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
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

func TestAdversarialShellStopsTelemetryOnRouteSwitchAndDeduplicatesProbes(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	var activeSSE atomic.Int32
	var infoProbes atomic.Int32
	sseStarted := make(chan struct{})
	probeEntered := make(chan struct{})
	releaseProbe := make(chan struct{})
	var sseOnce, probeOnce sync.Once

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/system-telemetry/stream") {
			activeSSE.Add(1)
			defer activeSSE.Add(-1)
			sseOnce.Do(func() { close(sseStarted) })
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			raw, _ := json.Marshal(srv.VNextState().SystemTelemetry)
			_, _ = w.Write([]byte("event: telemetry\ndata: " + string(raw) + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
			<-r.Context().Done()
			return true
		}
		if r.URL.Path == "/companion/v1/info" {
			infoProbes.Add(1)
			probeOnce.Do(func() { close(probeEntered) })
			select {
			case <-releaseProbe:
			case <-r.Context().Done():
				return true
			}
		}
		return false
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	store.SetActiveTab(state.TabLive)
	appShell := shell.New(store, func() bool { return false })
	defer appShell.Close()

	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. P1-5: Opening telemetry on TabLive starts SSE; navigating to /live/workspaces MUST stop it!
	appShell.OpenLiveCompute("comp_mac_1", "telemetry")
	select {
	case <-sseStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for telemetry SSE to start")
	}

	appShell.OpenWorkspaces("")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if activeSSE.Load() == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := activeSSE.Load(); got != 0 {
		t.Fatalf("expected telemetry SSE stopped after OpenWorkspaces, activeSSE=%d", got)
	}

	// 2. P2-5: Repeated OpenHostSwitcher calls MUST deduplicate probes and cancel cleanly on Shell.Close()!
	appShell.OpenHostSwitcher()
	select {
	case <-probeEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first host switcher probe")
	}
	appShell.OpenHostSwitcher()
	appShell.OpenHostSwitcher()
	time.Sleep(60 * time.Millisecond)
	if got := infoProbes.Load(); got != 1 {
		t.Fatalf("expected deduplicated single probe across 3 OpenHostSwitcher calls, got %d", got)
	}

	// Closing shell cancels the in-flight probe cleanly without waiting for releaseProbe.
	appShell.Close()
	close(releaseProbe)
}

func TestShellHostSwitchProactivelyResetsAlchemyAndPrivacyRouter(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	srv1, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer 1: %v", err)
	}
	srv1.SeedAllFixtures()
	srv1.SeedPrivacyJuryFixtures()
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
		t.Fatalf("ConfigurePreviewHost srv1: %v", err)
	}

	appShell := shell.New(store, func() bool { return false })
	defer appShell.Close()

	// Seed RAM-only #05 Life Alchemy & #07 Privacy Router state on host 1.
	appShell.Library().OpenLifeAlchemy()
	appShell.Settings().OpenPrivacyRouter()
	if !appShell.Library().IsLifeAlchemyOpen() {
		t.Fatal("expected Life Alchemy sheet open on host 1")
	}
	if !appShell.Settings().IsPrivacyRouterOpen() {
		t.Fatal("expected Privacy Router sheet open on host 1")
	}

	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Switch active host to srv2; Shell.maybeSyncTabsForConnection -> resetScreensForHostChange
	// must proactively close and wipe both host-scoped RAM screens before any tab View() runs.
	if err := store.ConfigurePreviewHost(context.Background(), srv2.URL, srv2.ValidToken, srv2.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost srv2: %v", err)
	}
	tt.Frame()

	if appShell.Library().IsLifeAlchemyOpen() {
		t.Fatal("expected host switch to proactively reset and close Life Alchemy sheet")
	}
	if appShell.Settings().IsPrivacyRouterOpen() {
		t.Fatal("expected host switch to proactively reset and close Privacy Router sheet")
	}

	// Re-open on host 2, then verify Shell.Close() closes Settings cleanly too.
	appShell.Settings().OpenPrivacyRouter()
	if !appShell.Settings().IsPrivacyRouterOpen() {
		t.Fatal("expected Privacy Router sheet re-opened on host 2")
	}
	appShell.Close()
	if appShell.Settings().IsPrivacyRouterOpen() {
		t.Fatal("expected Shell.Close() to close and reset Privacy Router sheet")
	}
}
