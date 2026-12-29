package state

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func TestAppStoreSetSuspendedDiscoveryHygiene(t *testing.T) {
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.StopDiscovery()
	defer store.Disconnect()

	// 1. When discovery was never started (Phase 1 default startDiscovery=false),
	// suspending and resuming MUST NOT spuriously start mDNS browsing.
	if store.DiscoveryActive() {
		t.Fatal("expected discovery inactive by default")
	}
	store.SetSuspended(true)
	if store.DiscoveryActive() {
		t.Fatal("expected discovery inactive while suspended")
	}
	store.SetSuspended(false)
	if store.DiscoveryActive() {
		t.Fatal("expected SetSuspended(false) not to spuriously start discovery when it was never active")
	}

	// 2. When discovery IS active, SetSuspended(true) stops the mDNS browser and
	// SetSuspended(false) resumes it only while still desired.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	store.StartDiscovery(ctx)
	if !store.DiscoveryActive() {
		t.Fatal("expected discovery active after StartDiscovery")
	}

	store.SetSuspended(true)
	if store.DiscoveryActive() {
		t.Fatal("expected SetSuspended(true) to stop active mDNS discovery")
	}

	store.SetSuspended(false)
	if !store.DiscoveryActive() {
		t.Fatal("expected SetSuspended(false) to resume previously active mDNS discovery")
	}

	// 3. After StopDiscovery(), suspend/resume cycles must keep discovery stopped.
	store.StopDiscovery()
	if store.DiscoveryActive() {
		t.Fatal("expected discovery inactive after StopDiscovery")
	}
	store.SetSuspended(true)
	store.SetSuspended(false)
	if store.DiscoveryActive() {
		t.Fatal("expected discovery to stay stopped across suspend/resume after StopDiscovery")
	}

	// 4. Starting discovery while already suspended defers until SetSuspended(false).
	store.SetSuspended(true)
	store.StartDiscovery(ctx)
	if store.DiscoveryActive() {
		t.Fatal("expected StartDiscovery while suspended to defer until foreground resume")
	}
	store.SetSuspended(false)
	if !store.DiscoveryActive() {
		t.Fatal("expected deferred discovery to activate on SetSuspended(false)")
	}
	store.StopDiscovery()
}

func TestAppStoreSetSuspendedPropagatesToRelayTransport(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	client, err := api.NewClient(api.ClientConfig{
		Mode:            api.AuthModeRelay,
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		RelayURLs:       []string{"wss://relay.example.invalid"},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	store.mu.Lock()
	store.client = client
	store.mu.Unlock()

	tr := client.RelayTransport()
	if tr == nil {
		t.Fatal("expected non-nil RelayTransport on relay client")
	}
	if tr.Suspended() {
		t.Fatal("expected RelayTransport initially not suspended")
	}

	store.SetSuspended(true)
	if !tr.Suspended() {
		t.Fatal("expected AppStore.SetSuspended(true) to suspend RelayTransport")
	}

	store.SetSuspended(false)
	if tr.Suspended() {
		t.Fatal("expected AppStore.SetSuspended(false) to resume RelayTransport")
	}

	// Verify SetSuspended(true) also works cleanly when a plain HTTP client has no relay transport.
	plainClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        "http://127.0.0.1:1",
		AllowPlainHTTP: true,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
	})
	if err != nil {
		t.Fatalf("NewClient plain: %v", err)
	}
	defer func() { _ = plainClient.Close() }()
	store.mu.Lock()
	store.client = plainClient
	store.mu.Unlock()
	store.SetSuspended(true)
	store.SetSuspended(false)
}

func TestAppStoreConcurrentSetSuspendedAndClientAttachConverges(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	const clientSwaps = 80
	clients := make([]*api.Client, 0, clientSwaps)
	for range clientSwaps {
		c, cErr := api.NewClient(api.ClientConfig{
			Mode:            api.AuthModeRelay,
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			RelayURLs:       []string{"wss://relay.example.invalid"},
		})
		if cErr != nil {
			t.Fatalf("NewClient: %v", cErr)
		}
		clients = append(clients, c)
	}
	defer func() {
		for _, c := range clients {
			_ = c.Close()
		}
	}()

	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(3)

	// Goroutine 1: simulates connectHost / PairWithRelayURI installing fresh clients
	// and syncing suspend targets concurrently with SetSuspended edges.
	go func() {
		defer wg.Done()
		<-start
		for _, c := range clients {
			store.mu.Lock()
			store.client = c
			store.suspendSeq++
			store.mu.Unlock()
			store.syncSuspendTargets()
		}
	}()

	// Goroutines 2 & 3: rapid concurrent SetSuspended(true/false) storms.
	for worker := range 2 {
		go func(offset int) {
			defer wg.Done()
			<-start
			for i := range clientSwaps * 2 {
				store.SetSuspended((i+offset)%2 == 0)
			}
		}(worker)
	}

	close(start)
	wg.Wait()

	store.mu.RLock()
	activeClient := store.client
	store.mu.RUnlock()
	if activeClient == nil {
		t.Fatal("expected non-nil active client after concurrent swaps")
	}
	if store.Suspended() != activeClient.RelaySuspended() {
		t.Fatalf("store/client suspend state diverged after storm: store=%v client.RelaySuspended()=%v",
			store.Suspended(), activeClient.RelaySuspended())
	}

	// Verify explicit final resume AND explicit final suspend both converge identically.
	store.SetSuspended(false)
	if store.Suspended() || activeClient.RelaySuspended() {
		t.Fatalf("expected foreground convergence: store=%v client=%v", store.Suspended(), activeClient.RelaySuspended())
	}
	store.SetSuspended(true)
	if !store.Suspended() || !activeClient.RelaySuspended() {
		t.Fatalf("expected suspended convergence: store=%v client=%v", store.Suspended(), activeClient.RelaySuspended())
	}
}

func newResumeLANStore(t *testing.T, handler http.HandlerFunc) *AppStore {
	t.Helper()
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	lanProbe := httptest.NewServer(handler)
	t.Cleanup(lanProbe.Close)

	lanNoiseURL := "ws" + lanProbe.URL[len("http"):]
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             "host_lan_guard",
		Name:           "Studio",
		PrimaryURL:     lanProbe.URL,
		LANNoiseURLs:   []string{lanNoiseURL},
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		PreferredRoute: config.RoutePreferenceAuto,
		RelayURLs:      []string{"wss://relay.example.invalid"},
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	relayClient, err := api.NewClient(api.ClientConfig{
		Mode:            api.AuthModeRelay,
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		LANNoiseURLs:    []string{lanNoiseURL},
		RelayURLs:       []string{"wss://relay.example.invalid"},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Close)

	store.mu.Lock()
	store.client = relayClient
	store.identityHostID = host.ID
	store.phase = PhaseConnected
	store.mu.Unlock()
	return store
}

// Suspend while the resume worker is blocked either before its first check
// or inside the LAN handler. Join the worker before inspecting the dial count.
func suspendDuringResumeLAN(t *testing.T, store *AppStore, requested <-chan struct{}, release chan struct{}) {
	t.Helper()
	started := make(chan context.Context, 1)
	done := make(chan struct{})
	store.testBeforeResumeLANUpgrade = func(ctx context.Context) func() {
		started <- ctx
		if requested == nil {
			<-release
		}
		return func() { close(done) }
	}
	store.SetSuspended(true)
	store.SetSuspended(false)
	var resumeCtx context.Context
	select {
	case resumeCtx = <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("resume did not schedule a LAN upgrade")
	}
	if requested != nil {
		select {
		case <-requested:
		case <-time.After(5 * time.Second):
			close(release)
			t.Fatal("foreground resume did not reach LAN")
		}
	}
	if store.Suspended() || resumeCtx.Err() != nil {
		t.Error("expected a live foreground probe")
	}
	store.SetSuspended(true)
	if resumeCtx.Err() != context.Canceled {
		t.Error("Suspend did not cancel the pending resume context")
	}
	close(release)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("canceled resume worker did not finish")
	}
}

func TestAppStoreRapidResumeThenSuspendCancelsAndSkipsLANUpgrade(t *testing.T) {
	var lanDialAttempts atomic.Int32
	store := newResumeLANStore(t, func(w http.ResponseWriter, r *http.Request) {
		lanDialAttempts.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	suspendDuringResumeLAN(t, store, nil, make(chan struct{}))

	// Direct TryLANUpgrade while suspended must return false immediately without dialing LAN.
	if store.TryLANUpgrade(context.Background()) {
		t.Fatal("TryLANUpgrade returned true while suspended")
	}

	// Verify resumeCancel was cleared and no background LAN probe ran while suspended.
	store.mu.RLock()
	hasResumeCancel := store.resumeCancel != nil
	store.mu.RUnlock()
	if hasResumeCancel {
		t.Fatal("expected resumeCancel to be cleared after SetSuspended(true)")
	}
	if attempts := lanDialAttempts.Load(); attempts != 0 {
		t.Fatalf("expected 0 LAN dial attempts while suspended, got %d", attempts)
	}
}

func TestAppStoreSuspendCancelsInFlightResumeLANUpgrade(t *testing.T) {
	// Exercise the opposite ordering: the first dial reached LAN in the
	// foreground, but its response arrives only after the store is suspended.
	requested, respond := make(chan struct{}), make(chan struct{})
	var attempts atomic.Int32
	store := newResumeLANStore(t, func(w http.ResponseWriter, r *http.Request) {
		if attempts.Add(1) == 1 {
			close(requested)
		}
		<-respond
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	suspendDuringResumeLAN(t, store, requested, respond)
	if attempts.Load() != 1 || store.Snapshot().ActiveRouteTier == relaytransport.RouteLAN {
		t.Fatal("suspended worker retried LAN or published a LAN route")
	}
}

func TestAppStoreTryLANUpgradeCancelledDuringSuspendOrResumeCycleNeverInstallsRoute(t *testing.T) {
	// Case 1: Companion HTTP probe racing SetSuspended(true) AND SetSuspended(true)->SetSuspended(false).
	for _, resumeAfterSuspend := range []bool{false, true} {
		name := "suspend_only"
		if resumeAfterSuspend {
			name = "suspend_then_resume"
		}
		t.Run("http_"+name, func(t *testing.T) {
			var (
				failPrimary atomic.Bool
				pauseProbe  atomic.Bool
				probeHit    = make(chan struct{}, 2)
				release     = make(chan struct{})
			)
			failPrimary.Store(true)

			lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if failPrimary.Load() {
					// Simulate unreachable LAN (transport drop) so api.Client fails over to fallback.
					if hj, ok := w.(http.Hijacker); ok {
						if conn, _, hErr := hj.Hijack(); hErr == nil {
							_ = conn.Close()
							return
						}
					}
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				if pauseProbe.Load() {
					select {
					case probeHit <- struct{}{}:
					default:
					}
					<-release
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"host_id":"host_http_lan","host_name":"Studio","protocol_version":1}`))
			}))
			defer lanSrv.Close()

			fallbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"host_id":"host_http_lan","host_name":"Studio","protocol_version":1}`))
			}))
			defer fallbackSrv.Close()

			client, err := api.NewClient(api.ClientConfig{
				BaseURL:        lanSrv.URL,
				FallbackURL:    fallbackSrv.URL,
				AllowPlainHTTP: true,
				PreferredRoute: relaytransport.RouteAuto,
				Mode:           api.AuthModeCompanion,
				Token:          "tok",
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			defer func() { _ = client.Close() }()

			// Failover onto fallback (Tailscale tier) first.
			if _, err := client.ProbeAndSelectEndpoint(context.Background(), 500*time.Millisecond); err != nil {
				t.Fatalf("initial failover ProbeAndSelectEndpoint: %v", err)
			}
			if tier := client.ActiveRouteTier(); tier == relaytransport.RouteLAN {
				t.Fatalf("expected client on fallback tier before probe, got %q", tier)
			}

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			host := config.HostProfile{
				ID:             "host_http_lan",
				Name:           "Studio",
				PrimaryURL:     lanSrv.URL,
				TailscaleURL:   fallbackSrv.URL,
				PreferredRoute: config.RoutePreferenceAuto,
			}
			if err := cfgStore.UpsertHost(host); err != nil {
				t.Fatalf("UpsertHost: %v", err)
			}
			if err := cfgStore.SetActiveHost(host.ID); err != nil {
				t.Fatalf("SetActiveHost: %v", err)
			}

			store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
			defer store.Disconnect()

			store.mu.Lock()
			store.client = client
			store.identityHostID = host.ID
			store.phase = PhaseConnected
			store.syncClientRouteLocked(client)
			store.mu.Unlock()

			// Bring LAN back online, paused mid-response so we can race suspend / suspend->resume.
			failPrimary.Store(false)
			pauseProbe.Store(true)

			probeDone := make(chan bool, 1)
			go func() {
				probeDone <- store.TryLANUpgrade(context.Background())
			}()

			select {
			case <-probeHit:
			case <-time.After(2 * time.Second):
				close(release)
				t.Fatal("timed out waiting for LAN HTTP probe to reach server")
			}

			store.SetSuspended(true)
			if resumeAfterSuspend {
				// Prevent the fresh resume goroutine's probe from upgrading LAN while we verify
				// the cancelled pre-suspend probe cannot install its route.
				failPrimary.Store(true)
				store.SetSuspended(false)
			}
			close(release)

			upgraded := <-probeDone
			if upgraded {
				t.Fatalf("expected cancelled/superseded TryLANUpgrade to return false")
			}
			if client.ActiveVia() == "primary" || client.ActiveRouteTier() == relaytransport.RouteLAN {
				t.Fatalf("cancelled LAN probe mutated client route: via=%q tier=%q", client.ActiveVia(), client.ActiveRouteTier())
			}
			if snap := store.Snapshot(); snap.ActiveRouteTier == relaytransport.RouteLAN {
				t.Fatalf("cancelled LAN probe mutated store route: tier=%q", snap.ActiveRouteTier)
			}
		})
	}
}

func TestAppStoreTryLANUpgradeSuspendBetweenClientCommitAndRoutePublishEmitsZeroStaleRoute(t *testing.T) {
	var failPrimary atomic.Bool
	failPrimary.Store(true)

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failPrimary.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_cb_guard","host_name":"Studio","protocol_version":1}`))
	}))
	defer lanSrv.Close()

	fallbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_cb_guard","host_name":"Studio","protocol_version":1}`))
	}))
	defer fallbackSrv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             "host_cb_guard",
		Name:           "Studio",
		PrimaryURL:     lanSrv.URL,
		TailscaleURL:   fallbackSrv.URL,
		PreferredRoute: config.RoutePreferenceAuto,
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	var (
		routeEvents atomic.Int32
		notifies    atomic.Int32
	)
	store := NewAppStore(Options{
		ConfigStore:  cfgStore,
		DataDir:      t.TempDir(),
		OnNotify:     func() { notifies.Add(1) },
		OnRouteEvent: func(relaytransport.RouteEvent) { routeEvents.Add(1) },
	})
	defer store.Disconnect()

	// Wire client with real production OnRouteChanged / OnRouteEvent callbacks.
	const myGen = uint64(1)
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        lanSrv.URL,
		FallbackURL:    fallbackSrv.URL,
		AllowPlainHTTP: true,
		PreferredRoute: relaytransport.RouteAuto,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		OnRouteChanged: func(via, ep string) { store.handleRouteChanged(myGen, via, ep) },
		OnRouteEvent:   func(ev relaytransport.RouteEvent) { store.handleRouteEvent(myGen, ev) },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 500*time.Millisecond); err != nil {
		t.Fatalf("initial failover ProbeAndSelectEndpoint: %v", err)
	}
	if tier := client.ActiveRouteTier(); tier != relaytransport.RouteTailscale {
		t.Fatalf("expected tailscale tier before upgrade, got %q", tier)
	}

	store.mu.Lock()
	store.connGen = myGen
	store.client = client
	store.identityHostID = host.ID
	store.phase = PhaseConnected
	store.syncClientRouteLocked(client)
	store.mu.Unlock()

	routeEvents.Store(0)
	notifies.Store(0)

	// Bring LAN online and inject SetSuspended(true) right between client LAN commit
	// and AppStore route publication.
	failPrimary.Store(false)
	var notifiesAfterSuspend atomic.Int32
	store.mu.Lock()
	store.testBeforeLANRoutePublish = func() {
		store.SetSuspended(true)
		notifiesAfterSuspend.Store(notifies.Load())
	}
	store.mu.Unlock()

	upgraded := store.TryLANUpgrade(context.Background())
	if upgraded {
		t.Fatal("expected TryLANUpgrade to return false when SetSuspended(true) landed before route publish")
	}
	if gotTier := store.Snapshot().ActiveRouteTier; gotTier != relaytransport.RouteTailscale {
		t.Fatalf("expected AppStore route to stay tailscale after suspended publish, got %q", gotTier)
	}
	if gotEv := routeEvents.Load(); gotEv != 0 {
		t.Fatalf("expected 0 stale OnRouteEvent callbacks after suspend, got %d", gotEv)
	}
	if gotNotifies := notifies.Load(); gotNotifies != notifiesAfterSuspend.Load() {
		t.Fatalf("expected 0 stale UI notifies after SetSuspended(true), before=%d after=%d", notifiesAfterSuspend.Load(), gotNotifies)
	}
}

func TestR4SnapshotConsistency(t *testing.T) {
	var failPrimary atomic.Bool
	failPrimary.Store(true)

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failPrimary.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_diag_cons","host_name":"Studio","protocol_version":1}`))
	}))
	defer lanSrv.Close()

	fallbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_diag_cons","host_name":"Studio","protocol_version":1}`))
	}))
	defer fallbackSrv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             "host_diag_cons",
		Name:           "Studio",
		PrimaryURL:     lanSrv.URL,
		TailscaleURL:   fallbackSrv.URL,
		PreferredRoute: config.RoutePreferenceAuto,
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	const myGen = uint64(1)
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        lanSrv.URL,
		FallbackURL:    fallbackSrv.URL,
		AllowPlainHTTP: true,
		PreferredRoute: relaytransport.RouteAuto,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		OnRouteChanged: func(via, ep string) { store.handleRouteChanged(myGen, via, ep) },
		OnRouteEvent:   func(ev relaytransport.RouteEvent) { store.handleRouteEvent(myGen, ev) },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 500*time.Millisecond); err != nil {
		t.Fatalf("initial failover ProbeAndSelectEndpoint: %v", err)
	}
	store.mu.Lock()
	store.connGen = myGen
	store.client = client
	store.identityHostID = host.ID
	store.phase = PhaseConnected
	store.syncClientRouteLocked(client)
	store.mu.Unlock()

	// Bring LAN online and inject SetSuspended(true) right between client LAN commit and publish.
	failPrimary.Store(false)
	store.mu.Lock()
	store.testBeforeLANRoutePublish = func() {
		store.SetSuspended(true)
	}
	store.mu.Unlock()
	if upgraded := store.TryLANUpgrade(context.Background()); upgraded {
		t.Fatal("expected TryLANUpgrade == false when suspended before publish")
	}

	// While suspended after rejected publish: public route tier AND RouteDiagnostics MUST agree on tailscale!
	snapSuspended := store.Snapshot()
	if !snapSuspended.Suspended {
		t.Fatal("expected snapSuspended.Suspended == true")
	}
	if snapSuspended.ActiveRouteTier != relaytransport.RouteTailscale {
		t.Fatalf("expected public routeTier=tailscale, got %q", snapSuspended.ActiveRouteTier)
	}
	if snapSuspended.RouteDiagnostics.ActiveTier != relaytransport.RouteTailscale {
		t.Fatalf("expected committed diagTier=tailscale (no LAN leak), got %q", snapSuspended.RouteDiagnostics.ActiveTier)
	}
	if snapSuspended.RouteDiagnostics.UpgradeCount != 0 {
		t.Fatalf("expected committed UpgradeCount=0, got %d", snapSuspended.RouteDiagnostics.UpgradeCount)
	}
	if snapSuspended.RouteDiagnostics.LastTransition != nil && snapSuspended.RouteDiagnostics.LastTransition.Reason == "try_lan_upgrade" {
		t.Fatalf("committed diagnostics leaked rejected try_lan_upgrade transition: %+v", snapSuspended.RouteDiagnostics.LastTransition)
	}

	// On resume, AppStore reconciles the already-LAN client cleanly so public tier and diagnostics match!
	store.mu.Lock()
	store.testBeforeLANRoutePublish = nil
	store.mu.Unlock()
	store.SetSuspended(false)
	snapResumed := store.Snapshot()
	if snapResumed.Suspended {
		t.Fatal("expected snapResumed.Suspended == false")
	}
	if snapResumed.ActiveRouteTier != relaytransport.RouteLAN {
		t.Fatalf("expected reconciled ActiveRouteTier=lan on resume, got %q", snapResumed.ActiveRouteTier)
	}
	if snapResumed.RouteDiagnostics.ActiveTier != relaytransport.RouteLAN {
		t.Fatalf("expected reconciled RouteDiagnostics.ActiveTier=lan on resume, got %q", snapResumed.RouteDiagnostics.ActiveTier)
	}
	if snapResumed.RouteDiagnostics.UpgradeCount < 1 {
		t.Fatalf("expected reconciled UpgradeCount >= 1 on resume, got %d", snapResumed.RouteDiagnostics.UpgradeCount)
	}
}

func TestR5LockedResume(t *testing.T) {
	var failPrimary atomic.Bool
	failPrimary.Store(true)

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failPrimary.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_locked_resume","host_name":"Studio","protocol_version":1}`))
	}))
	defer lanSrv.Close()

	fallbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_locked_resume","host_name":"Studio","protocol_version":1}`))
	}))
	defer fallbackSrv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	prefs := cfgStore.Preferences()
	prefs.BiometricLock = true
	if err := cfgStore.SetPreferences(prefs); err != nil {
		t.Fatalf("SetPreferences: %v", err)
	}
	host := config.HostProfile{
		ID:             "host_locked_resume",
		Name:           "Studio",
		PrimaryURL:     lanSrv.URL,
		TailscaleURL:   fallbackSrv.URL,
		PreferredRoute: config.RoutePreferenceAuto,
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()
	store.SetBiometricLocked(false)

	const myGen = uint64(1)
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        lanSrv.URL,
		FallbackURL:    fallbackSrv.URL,
		AllowPlainHTTP: true,
		PreferredRoute: relaytransport.RouteAuto,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		OnRouteChanged: func(via, ep string) { store.handleRouteChanged(myGen, via, ep) },
		OnRouteEvent:   func(ev relaytransport.RouteEvent) { store.handleRouteEvent(myGen, ev) },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 500*time.Millisecond); err != nil {
		t.Fatalf("initial failover ProbeAndSelectEndpoint: %v", err)
	}
	store.mu.Lock()
	store.connGen = myGen
	store.client = client
	store.identityHostID = host.ID
	store.phase = PhaseConnected
	store.syncClientRouteLocked(client)
	store.mu.Unlock()

	// Bring LAN online and inject SetSuspended(true) (which also engages BiometricLock)
	// right between client LAN commit and AppStore route publication.
	failPrimary.Store(false)
	store.mu.Lock()
	store.testBeforeLANRoutePublish = func() {
		store.SetSuspended(true)
	}
	store.mu.Unlock()
	if upgraded := store.TryLANUpgrade(context.Background()); upgraded {
		t.Fatal("expected TryLANUpgrade == false when suspended+locked before publish")
	}
	store.mu.Lock()
	store.testBeforeLANRoutePublish = nil
	store.mu.Unlock()

	// Resume while STILL biometric-locked: LAN reconciliation must remain deferred while locked.
	store.SetSuspended(false)
	snapLockedResumed := store.Snapshot()
	if snapLockedResumed.Suspended {
		t.Fatal("expected snapLockedResumed.Suspended == false")
	}
	if !snapLockedResumed.BiometricLocked {
		t.Fatal("expected snapLockedResumed.BiometricLocked == true")
	}
	if client.ActiveRouteTier() != relaytransport.RouteLAN {
		t.Fatalf("expected underlying client already on lan, got %q", client.ActiveRouteTier())
	}

	// Unlock after 100ms: SetBiometricLocked(false) MUST reconcile the already-LAN client
	// so both public ActiveRouteTier and committed RouteDiagnostics promote to lan!
	time.Sleep(100 * time.Millisecond)
	store.SetBiometricLocked(false)
	snapUnlocked := store.Snapshot()
	if snapUnlocked.Suspended {
		t.Fatal("expected snapUnlocked.Suspended == false")
	}
	if snapUnlocked.BiometricLocked {
		t.Fatal("expected snapUnlocked.BiometricLocked == false")
	}
	if snapUnlocked.ActiveRouteTier != relaytransport.RouteLAN {
		t.Fatalf("expected reconciled ActiveRouteTier=lan after unlock, got %q", snapUnlocked.ActiveRouteTier)
	}
	if snapUnlocked.RouteDiagnostics.ActiveTier != relaytransport.RouteLAN {
		t.Fatalf("expected reconciled RouteDiagnostics.ActiveTier=lan after unlock, got %q", snapUnlocked.RouteDiagnostics.ActiveTier)
	}
	if snapUnlocked.RouteDiagnostics.UpgradeCount < 1 {
		t.Fatalf("expected reconciled UpgradeCount >= 1 after unlock, got %d", snapUnlocked.RouteDiagnostics.UpgradeCount)
	}
}

func TestR6PublishUpgradedRouteConcurrentFallbackToTailscale(t *testing.T) {
	var failPrimary atomic.Bool
	failPrimary.Store(true)

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failPrimary.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_fallback_race","host_name":"Studio","protocol_version":1}`))
	}))
	defer lanSrv.Close()

	fallbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_fallback_race","host_name":"Studio","protocol_version":1}`))
	}))
	defer fallbackSrv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	prefs := cfgStore.Preferences()
	prefs.BiometricLock = true
	if err := cfgStore.SetPreferences(prefs); err != nil {
		t.Fatalf("SetPreferences: %v", err)
	}
	host := config.HostProfile{
		ID:             "host_fallback_race",
		Name:           "Studio",
		PrimaryURL:     lanSrv.URL,
		TailscaleURL:   fallbackSrv.URL,
		PreferredRoute: config.RoutePreferenceAuto,
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	var staleToLANCallbacks atomic.Int32
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			if ev.ToTier == relaytransport.RouteLAN {
				staleToLANCallbacks.Add(1)
			}
		},
	})
	defer store.Disconnect()
	store.SetBiometricLocked(false)

	const myGen = uint64(1)
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        lanSrv.URL,
		FallbackURL:    fallbackSrv.URL,
		AllowPlainHTTP: true,
		PreferredRoute: relaytransport.RouteAuto,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
		OnRouteChanged: func(via, ep string) { store.handleRouteChanged(myGen, via, ep) },
		OnRouteEvent:   func(ev relaytransport.RouteEvent) { store.handleRouteEvent(myGen, ev) },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 500*time.Millisecond); err != nil {
		t.Fatalf("initial failover ProbeAndSelectEndpoint: %v", err)
	}
	store.mu.Lock()
	store.connGen = myGen
	store.client = client
	store.identityHostID = host.ID
	store.phase = PhaseConnected
	store.syncClientRouteLocked(client)
	store.mu.Unlock()

	setHook := func(fn func()) {
		store.mu.Lock()
		store.testBeforeLANRoutePublish = fn
		store.mu.Unlock()
	}

	// Scenario A: TryLANUpgrade commits LAN on client, then right before
	// publishUpgradedRoute acquires s.mu, LAN fails and a concurrent reprobe
	// falls back to Tailscale!
	failPrimary.Store(false)
	var scenarioAFired atomic.Bool
	var scenarioAErr atomic.Pointer[error]
	setHook(func() {
		if !scenarioAFired.CompareAndSwap(false, true) {
			return
		}
		failPrimary.Store(true)
		if _, pErr := client.ProbeAndSelectEndpoint(context.Background(), 500*time.Millisecond); pErr != nil {
			errCopy := pErr
			scenarioAErr.Store(&errCopy)
		}
	})
	if upgraded := store.TryLANUpgrade(context.Background()); upgraded {
		t.Fatal("expected TryLANUpgrade == false when concurrent reprobe fell back to Tailscale")
	}
	setHook(nil)
	if errPtr := scenarioAErr.Load(); errPtr != nil {
		t.Fatalf("concurrent reprobe fallback failed: %v", *errPtr)
	}
	if !scenarioAFired.Load() {
		t.Fatal("expected Scenario A testBeforeLANRoutePublish hook to fire")
	}

	if got := staleToLANCallbacks.Load(); got != 0 {
		t.Fatalf("expected 0 stale to=lan callbacks after concurrent Tailscale fallback, got %d", got)
	}
	liveSnap := client.RouteStateSnapshot()
	if liveSnap.Tier != relaytransport.RouteTailscale {
		t.Fatalf("expected liveTier=tailscale, got %q", liveSnap.Tier)
	}
	publicSnap := store.Snapshot()
	store.mu.RLock()
	committedTier := store.activeRouteTier
	committedDiag := store.routeDiag
	store.mu.RUnlock()
	if committedTier != relaytransport.RouteTailscale || publicSnap.ActiveRouteTier != relaytransport.RouteTailscale {
		t.Fatalf("expected committedTier=publicTier=tailscale, got committed=%q public=%q", committedTier, publicSnap.ActiveRouteTier)
	}
	if committedDiag.ActiveTier != relaytransport.RouteTailscale || publicSnap.RouteDiagnostics.ActiveTier != relaytransport.RouteTailscale {
		t.Fatalf("expected committedDiag=publicDiag=tailscale, got committed=%q public=%q", committedDiag.ActiveTier, publicSnap.RouteDiagnostics.ActiveTier)
	}
	if committedDiag.LastTransition == nil || committedDiag.LastTransition.ToTier != relaytransport.RouteTailscale {
		t.Fatalf("expected committedDiag.LastTransition.ToTier=tailscale (not stale lan), got %+v", committedDiag.LastTransition)
	}
	if publicSnap.RouteDiagnostics.LastTransition == nil || publicSnap.RouteDiagnostics.LastTransition.ToTier != relaytransport.RouteTailscale {
		t.Fatalf("expected publicSnap.RouteDiagnostics.LastTransition.ToTier=tailscale, got %+v", publicSnap.RouteDiagnostics.LastTransition)
	}

	// Scenario B: Same race during SetBiometricLocked(false) unlock reconciliation:
	// client upgraded to LAN while suspended+locked, resumed while locked, then
	// right before SetBiometricLocked(false)'s publishUpgradedRoute acquires s.mu,
	// reprobe falls back to Tailscale -> ZERO stale to=lan callback and consistent Tailscale!
	failPrimary.Store(false)
	var suspendHookFired atomic.Bool
	setHook(func() {
		if suspendHookFired.CompareAndSwap(false, true) {
			store.SetSuspended(true)
		}
	})
	if upgraded := store.TryLANUpgrade(context.Background()); upgraded {
		t.Fatal("expected TryLANUpgrade == false when suspended+locked")
	}
	setHook(nil)
	store.SetSuspended(false) // still biometric-locked; client holds RouteLAN

	var scenarioBFired atomic.Bool
	var scenarioBErr atomic.Pointer[error]
	setHook(func() {
		if !scenarioBFired.CompareAndSwap(false, true) {
			return
		}
		failPrimary.Store(true)
		if _, pErr := client.ProbeAndSelectEndpoint(context.Background(), 500*time.Millisecond); pErr != nil {
			errCopy := pErr
			scenarioBErr.Store(&errCopy)
		}
	})
	store.SetBiometricLocked(false)
	setHook(nil)
	if errPtr := scenarioBErr.Load(); errPtr != nil {
		t.Fatalf("concurrent unlock reprobe fallback failed: %v", *errPtr)
	}
	if !scenarioBFired.Load() {
		t.Fatal("expected Scenario B testBeforeLANRoutePublish hook to fire")
	}

	if got := staleToLANCallbacks.Load(); got != 0 {
		t.Fatalf("expected 0 stale to=lan callbacks on unlock fallback race, got %d", got)
	}
	publicSnap2 := store.Snapshot()
	store.mu.RLock()
	committedTier2 := store.activeRouteTier
	committedDiag2 := store.routeDiag
	store.mu.RUnlock()
	if client.RouteStateSnapshot().Tier != relaytransport.RouteTailscale ||
		committedTier2 != relaytransport.RouteTailscale ||
		publicSnap2.ActiveRouteTier != relaytransport.RouteTailscale ||
		committedDiag2.ActiveTier != relaytransport.RouteTailscale ||
		publicSnap2.RouteDiagnostics.ActiveTier != relaytransport.RouteTailscale {
		t.Fatalf("expected all route tiers and diagnostics to agree on tailscale after unlock fallback race: live=%q committed=%q public=%q committedDiag=%q publicDiag=%q",
			client.RouteStateSnapshot().Tier, committedTier2, publicSnap2.ActiveRouteTier, committedDiag2.ActiveTier, publicSnap2.RouteDiagnostics.ActiveTier)
	}
}

func startTestNoiseRelayServer(t *testing.T, hostKey relaytransport.KeyPair) *httptest.Server {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite: relaytransport.CipherSuite,
			Pattern:     noise.HandshakeXK,
			Initiator:   false,
			Prologue:    relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{
				Private: hostKey.Private,
				Public:  hostKey.Public,
			},
		})
		if err != nil {
			return
		}
		first, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), second); err != nil {
			return
		}
		third, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		_, _, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_mixed_seq",
			Name:    "Companion Studio",
		})
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), welcomeCT); err != nil {
			return
		}
		// Keep socket open until client closes or disconnects.
		for {
			if _, err := wire.Read(r.Context()); err != nil {
				return
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func TestR7SharedRouteSeqClockMixedCompanion(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	var failLAN atomic.Bool
	var failTailscale atomic.Bool
	failLAN.Store(true)
	failTailscale.Store(true)

	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_mixed_seq","host_name":"Studio","protocol_version":1}`))
	})
	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failLAN.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		okHandler(w, r)
	}))
	defer lanSrv.Close()

	tsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failTailscale.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		okHandler(w, r)
	}))
	defer tsSrv.Close()

	relaySrv := startTestNoiseRelayServer(t, hostKey)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             "host_mixed_seq",
		Name:           "Studio",
		PrimaryURL:     lanSrv.URL,
		TailscaleURL:   tsSrv.URL,
		RelayURL:       relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		PreferredRoute: config.RoutePreferenceAuto,
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	var staleToLAN atomic.Int32
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			if ev.ToTier == relaytransport.RouteLAN {
				staleToLAN.Add(1)
			}
		},
	})
	defer store.Disconnect()

	const myGen = uint64(1)
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:         lanSrv.URL,
		FallbackURL:     tsSrv.URL,
		RelayURL:        relayWS,
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		AllowPlainHTTP:  true,
		PreferredRoute:  relaytransport.RouteAuto,
		Mode:            api.AuthModeCompanion,
		Token:           "tok",
		OnRouteChanged:  func(via, ep string) { store.handleRouteChanged(myGen, via, ep) },
		OnRouteEvent:    func(ev relaytransport.RouteEvent) { store.handleRouteEvent(myGen, ev) },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	store.mu.Lock()
	store.connGen = myGen
	store.client = client
	store.identityHostID = host.ID
	store.phase = PhaseConnected
	store.syncClientRouteLocked(client)
	store.mu.Unlock()

	// Repro 1: Two Relay probes followed by TryLANUpgrade -> seq MUST strictly increase
	// and TryLANUpgrade MUST return true with live == committed == public == lan!
	var prevSeq uint64
	for i := range 2 {
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 300*time.Millisecond); err != nil {
			t.Fatalf("relay probe %d: %v", i, err)
		}
		s := client.RouteStateSnapshot()
		if s.Tier != relaytransport.RouteRelay {
			t.Fatalf("relay probe %d expected tier=relay, got %q", i, s.Tier)
		}
		if s.Seq <= prevSeq {
			t.Fatalf("routeSeq regressed on relay probe %d: prev=%d cur=%d", i, prevSeq, s.Seq)
		}
		prevSeq = s.Seq
	}

	failLAN.Store(false)
	if upgraded := store.TryLANUpgrade(context.Background()); !upgraded {
		t.Fatal("expected TryLANUpgrade == true after 2 relay probes (no routeSeq regression)")
	}
	lanSnap := client.RouteStateSnapshot()
	if lanSnap.Seq <= prevSeq {
		t.Fatalf("routeSeq regressed on Relay -> LAN upgrade: prev=%d cur=%d", prevSeq, lanSnap.Seq)
	}
	prevSeq = lanSnap.Seq
	pub1 := store.Snapshot()
	store.mu.RLock()
	commTier1 := store.activeRouteTier
	store.mu.RUnlock()
	if lanSnap.Tier != relaytransport.RouteLAN || commTier1 != relaytransport.RouteLAN || pub1.ActiveRouteTier != relaytransport.RouteLAN {
		t.Fatalf("expected live=committed=public=lan after upgrade, got live=%q committed=%q public=%q",
			lanSnap.Tier, commTier1, pub1.ActiveRouteTier)
	}

	// Repro 2: Three Relay probes, then TryLANUpgrade with pre-publish Tailscale reprobe ->
	// seq strictly monotonic across Relay -> LAN -> Tailscale, committed == public == diag == tailscale,
	// publicRelayEncrypted == liveRelayEncrypted == false, 0 stale to=lan callbacks!
	failLAN.Store(true)
	failTailscale.Store(true)
	for i := range 3 {
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 300*time.Millisecond); err != nil {
			t.Fatalf("second-phase relay probe %d: %v", i, err)
		}
		s := client.RouteStateSnapshot()
		if s.Tier != relaytransport.RouteRelay {
			t.Fatalf("second-phase relay probe %d expected tier=relay, got %q", i, s.Tier)
		}
		if s.Seq <= prevSeq {
			t.Fatalf("routeSeq regressed on second-phase relay probe %d: prev=%d cur=%d", i, prevSeq, s.Seq)
		}
		prevSeq = s.Seq
	}
	staleToLAN.Store(0)

	failLAN.Store(false)
	failTailscale.Store(false)
	var hookFired atomic.Bool
	var hookErr atomic.Pointer[error]
	var seqAtLAN uint64
	store.mu.Lock()
	store.testBeforeLANRoutePublish = func() {
		if !hookFired.CompareAndSwap(false, true) {
			return
		}
		seqAtLAN = client.RouteStateSnapshot().Seq
		failLAN.Store(true)
		if _, pErr := client.ProbeAndSelectEndpoint(context.Background(), 300*time.Millisecond); pErr != nil {
			errCopy := pErr
			hookErr.Store(&errCopy)
		}
	}
	store.mu.Unlock()

	if upgraded := store.TryLANUpgrade(context.Background()); upgraded {
		t.Fatal("expected TryLANUpgrade == false when pre-publish reprobe fell back to Tailscale")
	}
	store.mu.Lock()
	store.testBeforeLANRoutePublish = nil
	store.mu.Unlock()
	if errPtr := hookErr.Load(); errPtr != nil {
		t.Fatalf("pre-publish Tailscale reprobe failed: %v", *errPtr)
	}
	if !hookFired.Load() {
		t.Fatal("expected pre-publish hook to fire")
	}
	tsSnap := client.RouteStateSnapshot()
	if seqAtLAN <= prevSeq || tsSnap.Seq <= seqAtLAN {
		t.Fatalf("expected strictly monotonic seq Relay(%d) < LAN(%d) < Tailscale(%d)", prevSeq, seqAtLAN, tsSnap.Seq)
	}
	if staleToLAN.Load() != 0 {
		t.Fatalf("expected 0 stale to=lan callbacks, got %d", staleToLAN.Load())
	}
	pub2 := store.Snapshot()
	store.mu.RLock()
	commTier2 := store.activeRouteTier
	store.mu.RUnlock()
	if tsSnap.Tier != relaytransport.RouteTailscale ||
		commTier2 != relaytransport.RouteTailscale ||
		pub2.ActiveRouteTier != relaytransport.RouteTailscale ||
		pub2.RouteDiagnostics.ActiveTier != relaytransport.RouteTailscale {
		t.Fatalf("expected live=committed=public=diag=tailscale, got live=%q committed=%q public=%q diag=%q",
			tsSnap.Tier, commTier2, pub2.ActiveRouteTier, pub2.RouteDiagnostics.ActiveTier)
	}
	if tsSnap.RelayEncrypted || pub2.RelayEncrypted {
		t.Fatalf("expected liveRelayEncrypted=publicRelayEncrypted=false, got live=%v public=%v",
			tsSnap.RelayEncrypted, pub2.RelayEncrypted)
	}
}

func TestR7SnapshotSameTierEndpointCoherence(t *testing.T) {
	var failVPNA atomic.Bool
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_vpn_coh","host_name":"Studio","protocol_version":1}`))
	})
	vpnASrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failVPNA.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		okHandler(w, r)
	}))
	defer vpnASrv.Close()
	vpnBSrv := httptest.NewServer(okHandler)
	defer vpnBSrv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             "host_vpn_coh",
		Name:           "Studio",
		PrimaryURL:     vpnASrv.URL,
		PreferredRoute: config.RoutePreferenceAuto,
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	// Do NOT wire OnRouteChanged -> store.handleRouteChanged so VPN A -> VPN B
	// simulates the exact window where client switched endpoints while OnRouteChanged is pending!
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        vpnASrv.URL,
		VPNNoiseURLs:   []string{vpnASrv.URL, vpnBSrv.URL},
		AllowPlainHTTP: true,
		PreferredRoute: relaytransport.RouteVPN,
		Mode:           api.AuthModeCompanion,
		Token:          "tok",
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 300*time.Millisecond); err != nil {
		t.Fatalf("initial VPN A probe: %v", err)
	}
	store.mu.Lock()
	store.connGen = 1
	store.client = client
	store.identityHostID = host.ID
	store.phase = PhaseConnected
	store.syncClientRouteLocked(client)
	store.mu.Unlock()

	snapA := store.Snapshot()
	if snapA.ActiveEndpoint != vpnASrv.URL || snapA.RouteDiagnostics.ActiveEndpoint != vpnASrv.URL {
		t.Fatalf("expected both public and diag endpoint on VPN A (%q), got public=%q diag=%q",
			vpnASrv.URL, snapA.ActiveEndpoint, snapA.RouteDiagnostics.ActiveEndpoint)
	}

	// Switch client from VPN A -> VPN B while AppStore has NOT yet received OnRouteChanged!
	failVPNA.Store(true)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 300*time.Millisecond); err != nil {
		t.Fatalf("VPN B reprobe: %v", err)
	}
	if got := client.RouteStateSnapshot().Endpoint; got != vpnBSrv.URL {
		t.Fatalf("expected live client on VPN B (%q), got %q", vpnBSrv.URL, got)
	}

	// Snapshot() MUST project matching public ActiveEndpoint and RouteDiagnostics.ActiveEndpoint
	// together from the SAME snapshot (both B when unlocked/unsuspended, both A when suspended)!
	snapPending := store.Snapshot()
	if snapPending.ActiveEndpoint != snapPending.RouteDiagnostics.ActiveEndpoint {
		t.Fatalf("Snapshot mixed public and diag endpoints: public=%q diag=%q",
			snapPending.ActiveEndpoint, snapPending.RouteDiagnostics.ActiveEndpoint)
	}
	if snapPending.ActiveEndpoint != vpnBSrv.URL {
		t.Fatalf("expected coherent live overlay VPN B (%q), got %q", vpnBSrv.URL, snapPending.ActiveEndpoint)
	}

	// While suspended (overlay disabled), both MUST agree on committed VPN A!
	store.SetSuspended(true)
	snapSusp := store.Snapshot()
	if snapSusp.ActiveEndpoint != snapSusp.RouteDiagnostics.ActiveEndpoint || snapSusp.ActiveEndpoint != vpnASrv.URL {
		t.Fatalf("expected coherent committed VPN A (%q) while suspended, got public=%q diag=%q",
			vpnASrv.URL, snapSusp.ActiveEndpoint, snapSusp.RouteDiagnostics.ActiveEndpoint)
	}
}

func startTestNoiseRelayHTTPServer(t *testing.T, hostKey relaytransport.KeyPair, httpHandler http.Handler) *httptest.Server {
	srv, _ := startTestNoiseRelayHTTPServerWithControls(t, hostKey, httpHandler, nil)
	return srv
}

func startTestNoiseRelayHTTPServerWithControls(
	t *testing.T,
	hostKey relaytransport.KeyPair,
	httpHandler http.Handler,
	rejectNew *atomic.Bool,
) (*httptest.Server, func()) {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		connsMu sync.Mutex
		conns   = map[*websocket.Conn]struct{}{}
	)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/", func(w http.ResponseWriter, r *http.Request) {
		if rejectNew != nil && rejectNew.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		connsMu.Lock()
		if rejectNew != nil && rejectNew.Load() {
			connsMu.Unlock()
			_ = conn.Close()
			return
		}
		conns[conn] = struct{}{}
		connsMu.Unlock()
		defer func() {
			connsMu.Lock()
			delete(conns, conn)
			connsMu.Unlock()
		}()
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite: relaytransport.CipherSuite,
			Pattern:     noise.HandshakeXK,
			Initiator:   false,
			Prologue:    relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{
				Private: hostKey.Private,
				Public:  hostKey.Public,
			},
		})
		if err != nil {
			return
		}
		first, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), second); err != nil {
			return
		}
		third, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		_, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_mixed_update",
			Name:    "Companion Studio",
		})
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), welcomeCT); err != nil {
			return
		}
		var sendMu sync.Mutex
		sendFrame := func(kind relaytransport.FrameType, stream uint32, payload []byte) error {
			encoded, err := relaytransport.EncodeFrame(kind, stream, payload)
			if err != nil {
				return err
			}
			sendMu.Lock()
			defer sendMu.Unlock()
			ct, err := sendCipher.Encrypt(nil, nil, encoded)
			if err != nil {
				return err
			}
			return wire.Write(r.Context(), ct)
		}
		for {
			ct, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			pt, err := recvCipher.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			frame, err := relaytransport.DecodeFrame(pt)
			if err != nil {
				return
			}
			if frame.Stream == relaytransport.ControlStream {
				var cm relaytransport.ControlMessage
				_ = json.Unmarshal(frame.Payload, &cm)
				if cm.Type == "ping" {
					pong, _ := json.Marshal(relaytransport.ControlMessage{Type: "pong"})
					_ = sendFrame(relaytransport.FrameControl, relaytransport.ControlStream, pong)
				}
				continue
			}
			if frame.Kind == relaytransport.FrameRequest {
				var head relaytransport.RequestHead
				if err := json.Unmarshal(frame.Payload, &head); err != nil {
					return
				}
				streamID := frame.Stream
				go func() {
					rec := httptest.NewRecorder()
					req := httptest.NewRequest(head.Method, "http://mobile.invalid"+head.Path, nil).WithContext(r.Context())
					for k, vals := range head.Headers {
						for _, v := range vals {
							req.Header.Add(k, v)
						}
					}
					httpHandler.ServeHTTP(rec, req)
					res := rec.Result()
					body, _ := io.ReadAll(res.Body)
					_ = res.Body.Close()
					respHead, _ := json.Marshal(relaytransport.ResponseHead{
						Status:  res.StatusCode,
						Headers: res.Header,
					})
					_ = sendFrame(relaytransport.FrameResponse, streamID, respHead)
					if len(body) > 0 {
						_ = sendFrame(relaytransport.FrameData, streamID, body)
					}
					_ = sendFrame(relaytransport.FrameEnd, streamID, nil)
				}()
			}
		}
	})
	srv := httptest.NewServer(mux)
	dropAllSockets := func() {
		connsMu.Lock()
		active := make([]*websocket.Conn, 0, len(conns))
		for c := range conns {
			active = append(active, c)
		}
		connsMu.Unlock()
		for _, c := range active {
			_ = c.Close()
		}
		srv.CloseClientConnections()
	}
	t.Cleanup(func() {
		dropAllSockets()
		srv.Close()
	})
	return srv, dropAllSockets
}

func TestR8UpdateSavedHostRelayWhileOnLANPreservesDirectRouteAndMonotonicSeq(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	var failLAN atomic.Bool
	failLAN.Store(true)

	apiMux := http.NewServeMux()
	apiMux.HandleFunc("/companion/v1/info", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"host_lan_relay_upd","host_name":"Studio","protocol_version":1}`))
	})
	apiMux.HandleFunc("/v0/me", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"account":{"id":"acct_1","email":"a@example.com","display_name":"Alice"},"actors":[{"id":"actor_1","tenant_id":"ten_1","kind":"human","display_name":"Alice"}]}`))
	})
	apiMux.HandleFunc("/v0/tenants", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Studio"}]}`))
	})
	apiMux.HandleFunc("/v0/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		<-r.Context().Done()
	})
	apiMux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[]}`))
	})

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failLAN.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, hErr := hj.Hijack(); hErr == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		apiMux.ServeHTTP(w, r)
	}))
	defer lanSrv.Close()

	relaySrv := startTestNoiseRelayHTTPServer(t, hostKey, apiMux)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             "host_lan_relay_upd",
		Name:           "Studio",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     lanSrv.URL,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_mixed"); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	// 1. ConnectHost connects over Relay while LAN is down.
	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil || client.RelayTransport() == nil {
		t.Fatal("expected connected client with RelayTransport")
	}
	if got := client.RouteStateSnapshot().Tier; got != relaytransport.RouteRelay {
		t.Fatalf("expected initial ConnectHost route=relay, got %q", got)
	}

	// 2. Bring LAN online and upgrade to direct LAN via TryLANUpgrade.
	failLAN.Store(false)
	if upgraded := store.TryLANUpgrade(context.Background()); !upgraded {
		t.Fatal("expected TryLANUpgrade == true when LAN came online")
	}
	if got := client.RouteStateSnapshot().Tier; got != relaytransport.RouteLAN {
		t.Fatalf("expected post-upgrade tier=lan, got %q", got)
	}

	// 3. Withdraw the cached Relay URL while direct LAN is active via UpdateSavedHostRelay.
	newRelayURL := "wss://relay-replacement.example.invalid/ws"
	if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
		RelayURL: &newRelayURL,
	}); err != nil {
		t.Fatalf("UpdateSavedHostRelay: %v", err)
	}

	// Verify old Relay session was withdrawn while direct LAN route and monotonic seq stay intact!
	if sess := client.RelayTransport().Session(); sess != nil {
		t.Fatal("expected cached RelayTransport session to be withdrawn (nil)")
	}
	_, trSeq := client.RelayTransport().DiagnosticsWithSeq()
	x := client.RouteStateSnapshot()
	if x.Seq < trSeq {
		t.Fatalf("direct RouteStateSnapshot().Seq (%d) regressed below transport trSeq (%d)", x.Seq, trSeq)
	}
	if x.Tier != relaytransport.RouteLAN {
		t.Fatalf("expected live client tier=lan, got %q", x.Tier)
	}

	p := store.Snapshot()
	if p.ActiveRouteTier != relaytransport.RouteLAN {
		t.Fatalf("expected public ActiveRouteTier=lan after UpdateSavedHostRelay, got %q", p.ActiveRouteTier)
	}
	if p.ActiveEndpoint != x.Endpoint {
		t.Fatalf("expected public ActiveEndpoint=%q, got %q", x.Endpoint, p.ActiveEndpoint)
	}
	if p.ActiveRouteTier != p.RouteDiagnostics.ActiveTier {
		t.Fatalf("expected public tier (%q) == diag tier (%q)", p.ActiveRouteTier, p.RouteDiagnostics.ActiveTier)
	}
	if p.ActiveEndpoint != p.RouteDiagnostics.ActiveEndpoint {
		t.Fatalf("expected public endpoint (%q) == diag endpoint (%q)", p.ActiveEndpoint, p.RouteDiagnostics.ActiveEndpoint)
	}
	if p.RelayEncrypted != x.RelayEncrypted {
		t.Fatalf("expected public RelayEncrypted (%v) == live (%v)", p.RelayEncrypted, x.RelayEncrypted)
	}
	if p.ActiveVia != x.Via {
		t.Fatalf("expected public ActiveVia (%q) == live (%q)", p.ActiveVia, x.Via)
	}
}

func TestR8SnapshotEqualSeqNeverMixesLiveDiagOntoCommittedFields(t *testing.T) {
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	// Simulate cleared/stale committed route fields at seq=7 alongside a liveRoute
	// carrying equal seq=7 and non-empty Diag ("lan"). Equal seq MUST NOT overlay
	// RouteDiagnostics alone onto blank/stale committed public fields!
	store.mu.Lock()
	store.activeVia = ""
	store.activeRouteTier = ""
	store.activeEndpoint = ""
	store.relayEncrypted = false
	store.routeDiag = relaytransport.RouteDiagnostics{}
	store.lastCommittedRouteSeq = 7

	liveEqual := &api.ClientRouteSnapshot{
		Via:            "primary",
		Tier:           relaytransport.RouteLAN,
		Endpoint:       "http://192.168.1.50:8787",
		RelayEncrypted: false,
		Seq:            7,
		Diag: relaytransport.RouteDiagnostics{
			ActiveTier:     relaytransport.RouteLAN,
			ActiveEndpoint: "http://192.168.1.50:8787",
		},
	}
	rfEq, _, _ := store.snapshotRouteAndCompanionLocked(liveEqual)
	store.mu.Unlock()

	if rfEq.activeRouteTier != "" || rfEq.activeEndpoint != "" || rfEq.routeDiag.ActiveTier != "" || rfEq.routeDiag.ActiveEndpoint != "" {
		t.Fatalf("equal-seq snapshot mixed liveDiag onto cleared committed fields: rf=%+v", rfEq)
	}

	// Strictly newer liveRoute (seq=8 > 7) projects ALL FIVE fields together coherently!
	store.mu.Lock()
	liveNewer := *liveEqual
	liveNewer.Seq = 8
	rfNew, _, _ := store.snapshotRouteAndCompanionLocked(&liveNewer)
	store.mu.Unlock()

	if rfNew.activeVia != "primary" ||
		rfNew.activeRouteTier != relaytransport.RouteLAN ||
		rfNew.activeEndpoint != "http://192.168.1.50:8787" ||
		rfNew.relayEncrypted != false ||
		rfNew.routeDiag.ActiveTier != relaytransport.RouteLAN ||
		rfNew.routeDiag.ActiveEndpoint != "http://192.168.1.50:8787" {
		t.Fatalf("newer-seq snapshot must project all five fields together from liveRoute: rf=%+v", rfNew)
	}
}

func newTestRelayAPIMux(hostID string) *http.ServeMux {
	apiMux := http.NewServeMux()
	apiMux.HandleFunc("/companion/v1/info", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"host_id":"` + hostID + `","host_name":"Studio","protocol_version":1}`))
	})
	apiMux.HandleFunc("/v0/me", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"account":{"id":"acct_1","email":"a@example.com","display_name":"Alice"},"actors":[{"id":"actor_1","tenant_id":"ten_1","kind":"human","display_name":"Alice"}]}`))
	})
	apiMux.HandleFunc("/v0/tenants", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Studio"}]}`))
	})
	apiMux.HandleFunc("/v0/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		<-r.Context().Done()
	})
	apiMux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[]}`))
	})
	return apiMux
}

func TestR9PreferredRouteChangePropagatesToPublicDiagnostics(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostID = "host_r9_pref_route"
	relaySrv, _ := startTestNoiseRelayHTTPServerWithControls(t, hostKey, newTestRelayAPIMux(hostID), nil)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r9_pref"); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil || client.RelayTransport() == nil {
		t.Fatal("expected connected client with RelayTransport")
	}

	beforeLive := client.RouteStateSnapshot()
	if beforeLive.Diag.PreferredRoute != relaytransport.RouteAuto {
		t.Fatalf("expected initial live PreferredRoute=auto, got %q", beforeLive.Diag.PreferredRoute)
	}
	beforeSeq := beforeLive.Seq

	// (a) SetHostPreferredRoute("lan") on a Relay-only host has no LAN candidate,
	// so ProbeAndSelectEndpoint returns an error and SetHostPreferredRoute returns nil.
	// PreferredRoute MUST still advance routeSeq and propagate to public Snapshot().
	if err := store.SetHostPreferredRoute(context.Background(), host.ID, config.RoutePreferenceLAN); err != nil {
		t.Fatalf("SetHostPreferredRoute(lan): %v", err)
	}
	liveAfterLAN := client.RouteStateSnapshot()
	if liveAfterLAN.Seq <= beforeSeq {
		t.Fatalf("expected live.Seq (%d) > beforeSeq (%d) after SetHostPreferredRoute", liveAfterLAN.Seq, beforeSeq)
	}
	snapAfterLAN := store.Snapshot()
	if snapAfterLAN.RouteDiagnostics.PreferredRoute != relaytransport.RouteLAN {
		t.Fatalf("expected public RouteDiagnostics.PreferredRoute=lan, got %q", snapAfterLAN.RouteDiagnostics.PreferredRoute)
	}
	if snapAfterLAN.ActiveHost == nil || snapAfterLAN.ActiveHost.EffectivePreferredRoute() != config.RoutePreferenceLAN {
		t.Fatalf("expected ActiveHost.EffectivePreferredRoute()=lan, got %+v", snapAfterLAN.ActiveHost)
	}

	// (b) UpdateSavedHostRelay changing PreferredRoute to "relay" without withdrawing
	// the active session MUST also advance routeSeq and propagate to public Snapshot().
	beforeSeq2 := liveAfterLAN.Seq
	relayPref := config.RoutePreferenceRelay
	if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
		PreferredRoute: &relayPref,
	}); err != nil {
		t.Fatalf("UpdateSavedHostRelay(relay): %v", err)
	}
	if client.RelayTransport().Session() == nil {
		t.Fatal("expected active Relay session to remain open when only PreferredRoute changed")
	}
	liveAfterRelay := client.RouteStateSnapshot()
	if liveAfterRelay.Seq <= beforeSeq2 {
		t.Fatalf("expected live.Seq (%d) > beforeSeq2 (%d) after UpdateSavedHostRelay", liveAfterRelay.Seq, beforeSeq2)
	}
	snapAfterRelay := store.Snapshot()
	if snapAfterRelay.RouteDiagnostics.PreferredRoute != relaytransport.RouteRelay {
		t.Fatalf("expected public RouteDiagnostics.PreferredRoute=relay, got %q", snapAfterRelay.RouteDiagnostics.PreferredRoute)
	}
	if snapAfterRelay.ActiveHost == nil || snapAfterRelay.ActiveHost.EffectivePreferredRoute() != config.RoutePreferenceRelay {
		t.Fatalf("expected ActiveHost.EffectivePreferredRoute()=relay, got %+v", snapAfterRelay.ActiveHost)
	}
}

func TestR9RelayDropClearsPublicEndToEndEncryptedAndAdvancesSeq(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostID = "host_r9_relay_drop"
	rejectNew := &atomic.Bool{}
	relaySrv, dropAllSockets := startTestNoiseRelayHTTPServerWithControls(t, hostKey, newTestRelayAPIMux(hostID), rejectNew)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r9_drop"); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil || client.RelayTransport() == nil {
		t.Fatal("expected connected client with RelayTransport")
	}

	sess := client.RelayTransport().Session()
	if sess == nil {
		t.Fatal("expected live Noise_XK session after ConnectHost")
	}
	beforeLive := client.RouteStateSnapshot()
	if !beforeLive.Diag.EndToEndEncrypted {
		t.Fatalf("expected live EndToEndEncrypted=true before drop, got %+v", beforeLive.Diag)
	}
	if !store.Snapshot().RouteDiagnostics.EndToEndEncrypted {
		t.Fatal("expected public RouteDiagnostics.EndToEndEncrypted=true before drop")
	}
	beforeSeq := beforeLive.Seq

	// Reject reconnect dials before dropping sockets so background SSE retries
	// cannot establish a fresh session before relaySrv.Close() closes the listener.
	rejectNew.Store(true)
	dropAllSockets()
	relaySrv.Close()

	select {
	case <-sess.Closed():
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for dropped Relay session to close")
	}

	// Immediately upon <-sess.Closed() (with zero sleep), Session() must be nil,
	// routeSeq must have advanced, and both live & public EndToEndEncrypted must be false.
	if activeSess := client.RelayTransport().Session(); activeSess != nil {
		t.Fatalf("expected RelayTransport().Session() == nil after drop, got %p", activeSess)
	}
	afterLive := client.RouteStateSnapshot()
	if afterLive.Seq <= beforeSeq {
		t.Fatalf("expected live.Seq (%d) > beforeSeq (%d) after Relay session drop", afterLive.Seq, beforeSeq)
	}
	if afterLive.Diag.EndToEndEncrypted {
		t.Fatalf("expected live.Diag.EndToEndEncrypted=false after Relay session drop, got %+v", afterLive.Diag)
	}
	afterPub := store.Snapshot()
	if afterPub.RouteDiagnostics.EndToEndEncrypted {
		t.Fatalf("expected public Snapshot().RouteDiagnostics.EndToEndEncrypted=false after Relay session drop, got %+v", afterPub.RouteDiagnostics)
	}
}

func TestR9LateOldSessionCloseDoesNotClearNewSession(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostID = "host_r9_late_close"
	apiMux := newTestRelayAPIMux(hostID)
	var rejectNewA atomic.Bool
	relaySrvA, dropA := startTestNoiseRelayHTTPServerWithControls(t, hostKey, apiMux, &rejectNewA)
	relaySrvB, _ := startTestNoiseRelayHTTPServerWithControls(t, hostKey, apiMux, nil)
	relayWSA := "ws" + strings.TrimPrefix(relaySrvA.URL, "http") + "/v1/connect/test"
	relayWSB := "ws" + strings.TrimPrefix(relaySrvB.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWSA,
		ManualRelayURL: relayWSA,
		RelayURLs:      []string{relayWSA, relayWSB},
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r9_late"); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil || client.RelayTransport() == nil {
		t.Fatal("expected connected client with RelayTransport")
	}

	oldSess := client.RelayTransport().Session()
	if oldSess == nil {
		t.Fatal("expected initial live session on Relay A")
	}

	// Reject new dials to Relay A while keeping oldSess alive, then force a fresh
	// probe so Transport installs a replacement newSess on Relay B while oldSess
	// closes asynchronously afterward.
	rejectNewA.Store(true)
	tier, ep, err := client.RelayTransport().ProbeAndSelect(context.Background())
	if err != nil {
		t.Fatalf("ProbeAndSelect -> Relay B: %v", err)
	}
	if tier != relaytransport.RouteRelay || ep != relayWSB {
		t.Fatalf("expected failover to Relay B (%q), got tier=%q ep=%q", relayWSB, tier, ep)
	}

	newSess := client.RelayTransport().Session()
	if newSess == nil || newSess == oldSess {
		t.Fatalf("expected distinct newSess installed on Transport, got old=%p new=%p", oldSess, newSess)
	}

	// Force oldSess termination and wait until its shutdown/OnClosed hook finishes.
	dropA()
	_ = oldSess.Close()
	select {
	case <-oldSess.Closed():
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for superseded oldSess to close")
	}

	// Late close of oldSess MUST NOT nil Transport.Session() or clear EndToEndEncrypted.
	if cur := client.RelayTransport().Session(); cur != newSess {
		t.Fatalf("late close of oldSess cleared/changed active session: want %p, got %p", newSess, cur)
	}
	live := client.RouteStateSnapshot()
	if !live.Diag.EndToEndEncrypted || live.Endpoint != relayWSB {
		t.Fatalf("expected live EndToEndEncrypted=true on Relay B (%q), got %+v", relayWSB, live)
	}
	pub := store.Snapshot()
	if !pub.RouteDiagnostics.EndToEndEncrypted || pub.ActiveEndpoint != relayWSB {
		t.Fatalf("expected public EndToEndEncrypted=true on Relay B (%q), got ep=%q diag=%+v", relayWSB, pub.ActiveEndpoint, pub.RouteDiagnostics)
	}
}

func TestR10SuspendedRevocation4403ExpiresAndBlocksOfflineRestart(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			gw := &pendingTestGateway{
				key:        hostKey,
				approved:   true,
				apiHandler: testTeamHubMux(0),
			}
			srv := gw.start(t)
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

			prefs := config.NewMemoryPreferencesBackend()
			secrets := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(prefs, secrets)
			dataDir := t.TempDir()

			profile := config.HostProfile{
				ID:             "relay_r10_susp_revoked_" + strings.ToLower(code),
				Name:           "Studio Mac",
				Mode:           config.HostModeRelay,
				RelayURL:       wsURL,
				ManualRelayURL: wsURL,
				HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:    relaytransport.HostIDOf(hostKey.Public),
				AddedAt:        time.Now().UTC(),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}

			store := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     dataDir,
			})
			defer store.Close()

			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			snap := store.Snapshot()
			if snap.Phase != PhaseConnected || len(snap.Rooms) != 1 || snap.WorkspaceScope == "" {
				t.Fatalf("expected connected workspace with 1 room, got phase=%q rooms=%d scope=%q", snap.Phase, len(snap.Rooms), snap.WorkspaceScope)
			}
			binding := config.BindCredentials("", phoneKey.Private)
			savedProf, ok := cfgStore.Host(profile.ID)
			if !ok || !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof recorded after verified connect")
			}

			// Suspend the store so SSE pauses (no SSE redial loop can mask live-socket revocation).
			store.SetSuspended(true)
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				if store.Snapshot().SSEState == realtime.StatePaused {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if got := store.Snapshot().SSEState; got != realtime.StatePaused {
				t.Fatalf("expected SSE paused while suspended, got %q", got)
			}

			store.mu.RLock()
			client := store.client
			store.mu.RUnlock()
			if client == nil || client.RelayTransport() == nil {
				t.Fatal("expected active client with RelayTransport")
			}
			sess := client.RelayTransport().Session()
			if sess == nil {
				t.Fatal("expected live Noise_XK session while suspended")
			}

			// Host revokes phone over the live Noise_XK socket (4403 PHONE_REMOVED / PHONE_UNKNOWN).
			gw.rejectLive(code)
			select {
			case <-sess.Closed():
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for revoked session to close", code)
			}

			// Immediately upon session close, revocation MUST have reached AppStore -> PhaseExpired.
			cur := store.Snapshot()
			if cur.Phase != PhaseExpired {
				t.Fatalf("%s: expected PhaseExpired after suspended 4403 revocation, got phase=%q sse=%q err=%q", code, cur.Phase, cur.SSEState, cur.TransientError)
			}
			if cur.WorkspaceScope != "" || len(cur.Rooms) != 0 || store.Cache() != nil {
				t.Fatalf("%s: expected workspace and cache cleared after revocation, got scope=%q rooms=%d cache=%v", code, cur.WorkspaceScope, len(cur.Rooms), store.Cache() != nil)
			}
			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("%s: workspace proof survived suspended 4403 revocation", code)
			}

			// Offline restart with persisted prefs/secrets/dataDir MUST NOT reopen any room or cache.
			store.Close()
			srv.Close()

			offlineCfg := config.NewStore(prefs, secrets)
			offlineStore := NewAppStore(Options{
				ConfigStore: offlineCfg,
				DataDir:     dataDir,
			})
			defer offlineStore.Close()

			offlineCtx, offlineCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer offlineCancel()
			_ = offlineStore.ConnectHost(offlineCtx, profile.ID)

			offlineSnap := offlineStore.Snapshot()
			if offlineSnap.WorkspaceScope != "" || len(offlineSnap.Rooms) != 0 || offlineStore.Cache() != nil {
				t.Fatalf("%s: offline restart reopened revoked workspace: scope=%q rooms=%d cache=%v", code, offlineSnap.WorkspaceScope, len(offlineSnap.Rooms), offlineStore.Cache() != nil)
			}
		})
	}
}

func TestR10WithdrawDisconnectedRelayClearsRouteAndPublicSnapshot(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostID = "host_r10_withdraw_disconn"
	rejectNew := &atomic.Bool{}
	relaySrv, dropAllSockets := startTestNoiseRelayHTTPServerWithControls(t, hostKey, newTestRelayAPIMux(hostID), rejectNew)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r10_wd"); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil || client.RelayTransport() == nil {
		t.Fatal("expected connected client with RelayTransport")
	}

	// Disconnect active Relay session so t.session == nil while activeTier == "relay".
	sess := client.RelayTransport().Session()
	if sess == nil {
		t.Fatal("expected live Noise_XK session")
	}
	// Reject reconnect dials before dropping sockets so background SSE retries
	// cannot establish a fresh session before relaySrv.Close() closes the listener.
	rejectNew.Store(true)
	dropAllSockets()
	relaySrv.Close()
	select {
	case <-sess.Closed():
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for disconnected Relay session to close")
	}
	if client.RelayTransport().Session() != nil {
		t.Fatal("expected Transport.Session() == nil after disconnect")
	}

	// Replace the Relay URL after disconnect: withdrawal MUST still fire and clear all 5 route fields.
	replacement := "wss://relay-new.example.invalid/ws"
	if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
		RelayURL: &replacement,
	}); err != nil {
		t.Fatalf("UpdateSavedHostRelay: %v", err)
	}

	live := client.RouteStateSnapshot()
	if live.Via != "" || live.Tier != "" || live.Endpoint != "" || live.RelayEncrypted || live.Diag.ActiveTier != "" || live.Diag.ActiveEndpoint != "" {
		t.Fatalf("expected cleared live route after withdrawing disconnected Relay, got %+v", live)
	}
	pub := store.Snapshot()
	if pub.ActiveVia != "" || pub.ActiveRouteTier != "" || pub.ActiveEndpoint != "" || pub.RelayEncrypted {
		t.Fatalf("expected cleared public route fields after withdrawing disconnected Relay, got via=%q tier=%q ep=%q e2ee=%v",
			pub.ActiveVia, pub.ActiveRouteTier, pub.ActiveEndpoint, pub.RelayEncrypted)
	}
	if pub.RouteDiagnostics != (relaytransport.RouteDiagnostics{}) {
		t.Fatalf("expected zero public RouteDiagnostics after withdrawing disconnected Relay, got %+v", pub.RouteDiagnostics)
	}
}

func TestR10PreferredRouteSyncsOfflineAndAfterWithdraw(t *testing.T) {
	connectRelayHost := func(t *testing.T, hostID string) (*AppStore, *api.Client) {
		t.Helper()
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		relaySrv, _ := startTestNoiseRelayHTTPServerWithControls(t, hostKey, newTestRelayAPIMux(hostID), nil)
		relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		host := config.HostProfile{
			ID:             hostID,
			Name:           "Studio",
			Mode:           config.HostModeRelay,
			RelayURL:       relayWS,
			ManualRelayURL: relayWS,
			HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
			AllowPlainHTTP: true,
			PreferredRoute: config.RoutePreferenceAuto,
			AccountID:      "acct_1",
			TenantID:       "ten_1",
		}
		if err := cfgStore.UpsertHost(host); err != nil {
			t.Fatalf("UpsertHost: %v", err)
		}
		if err := cfgStore.SaveSecret(host.ID, "tok_"+hostID); err != nil {
			t.Fatalf("SaveSecret: %v", err)
		}
		if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
			t.Fatalf("SaveNoisePrivateKey: %v", err)
		}
		if err := cfgStore.SetActiveHost(host.ID); err != nil {
			t.Fatalf("SetActiveHost: %v", err)
		}

		store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(store.Disconnect)

		if err := store.ConnectHost(context.Background(), host.ID); err != nil {
			t.Fatalf("ConnectHost: %v", err)
		}
		store.mu.RLock()
		client := store.client
		store.mu.RUnlock()
		if client == nil || client.RelayTransport() == nil {
			t.Fatal("expected connected client with RelayTransport")
		}
		return store, client
	}

	t.Run("offline", func(t *testing.T) {
		const hostID = "host_r10_pref_offline"
		store, client := connectRelayHost(t, hostID)

		store.SetOnline(false)
		beforeSeq := client.RouteStateSnapshot().Seq
		if err := store.SetHostPreferredRoute(context.Background(), hostID, config.RoutePreferenceLAN); err != nil {
			t.Fatalf("SetHostPreferredRoute(lan) while offline: %v", err)
		}
		liveOffline := client.RouteStateSnapshot()
		if liveOffline.Seq <= beforeSeq || liveOffline.Diag.PreferredRoute != relaytransport.RouteLAN {
			t.Fatalf("expected live PreferredRoute=lan and Seq>%d while offline, got seq=%d diag=%+v",
				beforeSeq, liveOffline.Seq, liveOffline.Diag)
		}
		snapOffline := store.Snapshot()
		if snapOffline.RouteDiagnostics.PreferredRoute != relaytransport.RouteLAN {
			t.Fatalf("expected public RouteDiagnostics.PreferredRoute=lan while offline, got %+v", snapOffline.RouteDiagnostics)
		}
	})

	t.Run("after_withdraw_online", func(t *testing.T) {
		const hostID = "host_r10_pref_after_withdraw"
		store, _ := connectRelayHost(t, hostID)

		// Withdraw the last Relay address: withdrawal itself produces zero diagnostics.
		empty := ""
		if err := store.UpdateSavedHostRelay(hostID, config.HostRelayUpdate{
			RelayURL: &empty,
		}); err != nil {
			t.Fatalf("UpdateSavedHostRelay(clear): %v", err)
		}
		snapWithdrawn := store.Snapshot()
		if snapWithdrawn.ActiveRouteTier != "" || snapWithdrawn.ActiveEndpoint != "" || snapWithdrawn.RelayEncrypted || snapWithdrawn.RouteDiagnostics != (relaytransport.RouteDiagnostics{}) {
			t.Fatalf("expected cleared route and zero RouteDiagnostics on withdrawal, got tier=%q ep=%q e2ee=%v diag=%+v",
				snapWithdrawn.ActiveRouteTier, snapWithdrawn.ActiveEndpoint, snapWithdrawn.RelayEncrypted, snapWithdrawn.RouteDiagnostics)
		}

		// Editing PreferredRoute after withdrawal via SetHostPreferredRoute (online probe fails)
		// updates RouteDiagnostics.PreferredRoute while keeping active route fields empty.
		if err := store.SetHostPreferredRoute(context.Background(), hostID, config.RoutePreferenceTailscale); err != nil {
			t.Fatalf("SetHostPreferredRoute(tailscale) after withdrawal: %v", err)
		}
		snapAfterSet := store.Snapshot()
		if snapAfterSet.RouteDiagnostics.PreferredRoute != relaytransport.RouteTailscale {
			t.Fatalf("expected public PreferredRoute=tailscale after withdrawal, got %+v", snapAfterSet.RouteDiagnostics)
		}
		if snapAfterSet.ActiveRouteTier != "" || snapAfterSet.ActiveEndpoint != "" || snapAfterSet.RelayEncrypted || snapAfterSet.RouteDiagnostics.ActiveTier != "" {
			t.Fatalf("SetHostPreferredRoute after withdrawal resurrected route fields: tier=%q ep=%q e2ee=%v diag=%+v",
				snapAfterSet.ActiveRouteTier, snapAfterSet.ActiveEndpoint, snapAfterSet.RelayEncrypted, snapAfterSet.RouteDiagnostics)
		}

		// Editing PreferredRoute after withdrawal via UpdateSavedHostRelay also syncs PreferredRoute cleanly.
		relayPref := config.RoutePreferenceRelay
		if err := store.UpdateSavedHostRelay(hostID, config.HostRelayUpdate{
			PreferredRoute: &relayPref,
		}); err != nil {
			t.Fatalf("UpdateSavedHostRelay(relay) after withdrawal: %v", err)
		}
		snapAfterUpdate := store.Snapshot()
		if snapAfterUpdate.RouteDiagnostics.PreferredRoute != relaytransport.RouteRelay {
			t.Fatalf("expected public PreferredRoute=relay after UpdateSavedHostRelay, got %+v", snapAfterUpdate.RouteDiagnostics)
		}
		if snapAfterUpdate.ActiveRouteTier != "" || snapAfterUpdate.ActiveEndpoint != "" || snapAfterUpdate.RelayEncrypted || snapAfterUpdate.RouteDiagnostics.ActiveTier != "" {
			t.Fatalf("UpdateSavedHostRelay after withdrawal resurrected route fields: tier=%q ep=%q e2ee=%v diag=%+v",
				snapAfterUpdate.ActiveRouteTier, snapAfterUpdate.ActiveEndpoint, snapAfterUpdate.RelayEncrypted, snapAfterUpdate.RouteDiagnostics)
		}
	})
}

func TestR11SuspendedRevocation4403InterleavedWithSetRelayRoutes(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			gw := &pendingTestGateway{
				key:        hostKey,
				approved:   true,
				apiHandler: testTeamHubMux(0),
			}
			srv := gw.start(t)
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

			prefs := config.NewMemoryPreferencesBackend()
			secrets := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(prefs, secrets)
			dataDir := t.TempDir()

			profile := config.HostProfile{
				ID:             "relay_r11_rev_edit_" + strings.ToLower(code),
				Name:           "Studio Mac",
				Mode:           config.HostModeRelay,
				RelayURL:       wsURL,
				ManualRelayURL: wsURL,
				HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:    relaytransport.HostIDOf(hostKey.Public),
				AddedAt:        time.Now().UTC(),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}

			store := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     dataDir,
			})
			defer store.Close()

			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			binding := config.BindCredentials("", phoneKey.Private)
			savedProf, ok := cfgStore.Host(profile.ID)
			if !ok || !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof recorded after verified connect")
			}

			store.SetSuspended(true)
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				if store.Snapshot().SSEState == realtime.StatePaused {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if got := store.Snapshot().SSEState; got != realtime.StatePaused {
				t.Fatalf("expected SSE paused while suspended, got %q", got)
			}

			store.mu.RLock()
			client := store.client
			store.mu.RUnlock()
			sess := client.RelayTransport().Session()
			if sess == nil {
				t.Fatal("expected live Noise_XK session while suspended")
			}

			// Interleave UpdateSavedHostRelay (calling SetRelayRoutes) immediately with live 4403 revocation.
			replacement := "wss://relay-replacement.example.invalid/ws"
			var editWG sync.WaitGroup
			editWG.Add(1)
			go func() {
				defer editWG.Done()
				<-sess.Closed()
				_ = store.UpdateSavedHostRelay(profile.ID, config.HostRelayUpdate{
					RelayURL: &replacement,
				})
			}()

			gw.rejectLive(code)
			select {
			case <-sess.Closed():
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for revoked session to close", code)
			}
			editWG.Wait()

			cur := store.Snapshot()
			if cur.Phase != PhaseExpired {
				t.Fatalf("%s: expected PhaseExpired after 4403 interleaved with UpdateSavedHostRelay, got phase=%q err=%q", code, cur.Phase, cur.TransientError)
			}
			if cur.WorkspaceScope != "" || len(cur.Rooms) != 0 || store.Cache() != nil {
				t.Fatalf("%s: expected workspace and cache cleared, got scope=%q rooms=%d cache=%v", code, cur.WorkspaceScope, len(cur.Rooms), store.Cache() != nil)
			}
			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("%s: workspace proof survived interleaved revocation", code)
			}

			// Offline restart MUST NOT reopen rooms or cache.
			store.Close()
			srv.Close()
			offlineCfg := config.NewStore(prefs, secrets)
			offlineStore := NewAppStore(Options{
				ConfigStore: offlineCfg,
				DataDir:     dataDir,
			})
			defer offlineStore.Close()
			offlineCtx, offlineCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer offlineCancel()
			_ = offlineStore.ConnectHost(offlineCtx, profile.ID)
			offlineSnap := offlineStore.Snapshot()
			if offlineSnap.WorkspaceScope != "" || len(offlineSnap.Rooms) != 0 || offlineStore.Cache() != nil {
				t.Fatalf("%s: offline restart reopened revoked workspace: scope=%q rooms=%d cache=%v", code, offlineSnap.WorkspaceScope, len(offlineSnap.Rooms), offlineStore.Cache() != nil)
			}
		})
	}
}

func TestR11LateReprobeAfterSetRelayRoutesWithdrawalDoesNotResurrectRelay(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostID = "host_r11_late_reprobe"
	rejectNew := &atomic.Bool{}
	relaySrv, dropAllSockets := startTestNoiseRelayHTTPServerWithControls(t, hostKey, newTestRelayAPIMux(hostID), rejectNew)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r11_reprobe"); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil || client.RelayTransport() == nil {
		t.Fatal("expected connected client with RelayTransport")
	}
	initialSess := client.RelayTransport().Session()
	if initialSess == nil {
		t.Fatal("expected initial Relay session")
	}

	// Pause the reprobe goroutine synchronously inside OnRouteChanged -> store.notify()
	// as soon as ProbeAndSelect installs the new session, right before probeThreeTier
	// finishes writing c.activeEndpoint / c.routeSeq!
	var armPause atomic.Bool
	var pausedOnce sync.Once
	reprobePaused := make(chan struct{})
	releaseReprobe := make(chan struct{})
	store.mu.Lock()
	prevNotify := store.onNotify
	store.onNotify = func() {
		if prevNotify != nil {
			prevNotify()
		}
		if !armPause.Load() {
			return
		}
		if cur := client.RelayTransport().Session(); cur != nil && cur != initialSess {
			pausedOnce.Do(func() {
				close(reprobePaused)
				<-releaseReprobe
			})
		}
	}
	store.mu.Unlock()
	defer func() {
		store.mu.Lock()
		store.onNotify = prevNotify
		store.mu.Unlock()
	}()

	armPause.Store(true)
	probeDone := make(chan error, 1)
	go func() {
		probeDone <- store.SetHostPreferredRoute(context.Background(), host.ID, config.RoutePreferenceRelay)
	}()

	select {
	case <-reprobePaused:
	case <-time.After(5 * time.Second):
		close(releaseReprobe)
		t.Fatal("timed out waiting for reprobe to hit new-session route notification")
	}

	// While reprobe is paused right after new-session notification:
	// 1. Drop sockets and wait for the new session to close.
	reprobeSess := client.RelayTransport().Session()
	if reprobeSess == nil {
		close(releaseReprobe)
		t.Fatal("expected new reprobe session before socket drop")
	}
	// Reject reconnect dials before dropping sockets so background SSE retries
	// cannot establish a fresh session before relaySrv.Close() closes the listener.
	rejectNew.Store(true)
	dropAllSockets()
	relaySrv.Close()
	select {
	case <-reprobeSess.Closed():
	case <-time.After(5 * time.Second):
		close(releaseReprobe)
		t.Fatal("timed out waiting for reprobe session to close")
	}

	// 2. Withdraw the last Relay URL via UpdateSavedHostRelay -> SetRelayRoutes.
	empty := ""
	if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
		RelayURL: &empty,
	}); err != nil {
		close(releaseReprobe)
		t.Fatalf("UpdateSavedHostRelay(clear): %v", err)
	}

	// 3. Release the late probe and wait for SetHostPreferredRoute to finish.
	close(releaseReprobe)
	if err := <-probeDone; err != nil {
		t.Fatalf("SetHostPreferredRoute returned unexpected error: %v", err)
	}

	// Neither live ClientRouteSnapshot nor public Snapshot (foreground OR suspended)
	// may resurrect the withdrawn Relay endpoint or RelayEncrypted=true!
	live := client.RouteStateSnapshot()
	if live.Endpoint != "" || live.Tier != "" || live.RelayEncrypted || live.Diag.ActiveTier != "" || live.Diag.ActiveEndpoint != "" {
		t.Fatalf("late reprobe resurrected withdrawn Relay in live snapshot: %+v", live)
	}
	pubFG := store.Snapshot()
	if pubFG.ActiveEndpoint != "" || pubFG.ActiveRouteTier != "" || pubFG.RelayEncrypted || pubFG.RouteDiagnostics.ActiveTier != "" || pubFG.RouteDiagnostics.ActiveEndpoint != "" {
		t.Fatalf("late reprobe resurrected withdrawn Relay in foreground public snapshot: ep=%q tier=%q e2ee=%v diag=%+v",
			pubFG.ActiveEndpoint, pubFG.ActiveRouteTier, pubFG.RelayEncrypted, pubFG.RouteDiagnostics)
	}

	store.SetSuspended(true)
	pubSusp := store.Snapshot()
	if pubSusp.ActiveEndpoint != "" || pubSusp.ActiveRouteTier != "" || pubSusp.RelayEncrypted || pubSusp.RouteDiagnostics.ActiveTier != "" || pubSusp.RouteDiagnostics.ActiveEndpoint != "" {
		t.Fatalf("late reprobe resurrected withdrawn Relay in suspended public snapshot: ep=%q tier=%q e2ee=%v diag=%+v",
			pubSusp.ActiveEndpoint, pubSusp.ActiveRouteTier, pubSusp.RelayEncrypted, pubSusp.RouteDiagnostics)
	}
}

func TestR11FailedStaleProbeNeverOverwritesNewerPreferredRoute(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostID = "host_r11_stale_pref_503"
	apiMux := newTestRelayAPIMux(hostID)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		connCount    atomic.Int32
		probeEntered = make(chan struct{})
		release503   = make(chan struct{})
		enteredOnce  sync.Once
		connsMu      sync.Mutex
		conns        = map[*websocket.Conn]struct{}{}
	)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/", func(w http.ResponseWriter, r *http.Request) {
		n := connCount.Add(1)
		if n >= 2 {
			// Hold the second dial (from SetHostPreferredRoute("relay")) until
			// the test withdraws the address and saves "tailscale", then fail with 503.
			enteredOnce.Do(func() { close(probeEntered) })
			select {
			case <-release503:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		connsMu.Lock()
		conns[conn] = struct{}{}
		connsMu.Unlock()
		defer func() {
			connsMu.Lock()
			delete(conns, conn)
			connsMu.Unlock()
		}()
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite: relaytransport.CipherSuite,
			Pattern:     noise.HandshakeXK,
			Initiator:   false,
			Prologue:    relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{
				Private: hostKey.Private,
				Public:  hostKey.Public,
			},
		})
		if err != nil {
			return
		}
		first, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), second); err != nil {
			return
		}
		third, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		_, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_r11_stale_pref",
			Name:    "Studio",
		})
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), welcomeCT); err != nil {
			return
		}
		var sendMu sync.Mutex
		sendFrame := func(kind relaytransport.FrameType, stream uint32, payload []byte) error {
			encoded, err := relaytransport.EncodeFrame(kind, stream, payload)
			if err != nil {
				return err
			}
			sendMu.Lock()
			defer sendMu.Unlock()
			ct, err := sendCipher.Encrypt(nil, nil, encoded)
			if err != nil {
				return err
			}
			return wire.Write(r.Context(), ct)
		}
		for {
			ct, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			pt, err := recvCipher.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			frame, err := relaytransport.DecodeFrame(pt)
			if err != nil {
				return
			}
			if frame.Stream == relaytransport.ControlStream {
				continue
			}
			if frame.Kind == relaytransport.FrameRequest {
				var head relaytransport.RequestHead
				if err := json.Unmarshal(frame.Payload, &head); err != nil {
					return
				}
				streamID := frame.Stream
				go func() {
					rec := httptest.NewRecorder()
					req := httptest.NewRequest(head.Method, "http://mobile.invalid"+head.Path, nil).WithContext(r.Context())
					apiMux.ServeHTTP(rec, req)
					res := rec.Result()
					body, _ := io.ReadAll(res.Body)
					_ = res.Body.Close()
					respHead, _ := json.Marshal(relaytransport.ResponseHead{
						Status:  res.StatusCode,
						Headers: res.Header,
					})
					_ = sendFrame(relaytransport.FrameResponse, streamID, respHead)
					if len(body) > 0 {
						_ = sendFrame(relaytransport.FrameData, streamID, body)
					}
					_ = sendFrame(relaytransport.FrameEnd, streamID, nil)
				}()
			}
		}
	})
	relaySrv := httptest.NewServer(mux)
	defer func() {
		connsMu.Lock()
		for c := range conns {
			_ = c.Close()
		}
		connsMu.Unlock()
		relaySrv.Close()
	}()
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r11_stale_pref"); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()

	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil {
		t.Fatal("expected connected client")
	}

	// 1. Start SetHostPreferredRoute("relay") whose reprobe blocks at the gateway.
	staleProbeDone := make(chan error, 1)
	go func() {
		staleProbeDone <- store.SetHostPreferredRoute(context.Background(), host.ID, config.RoutePreferenceRelay)
	}()

	select {
	case <-probeEntered:
	case <-time.After(5 * time.Second):
		close(release503)
		t.Fatal("timed out waiting for SetHostPreferredRoute(relay) probe to reach gateway")
	}

	// 2. While the old "relay" probe is blocked: withdraw last address and save "tailscale".
	empty := ""
	if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
		RelayURL: &empty,
	}); err != nil {
		close(release503)
		t.Fatalf("UpdateSavedHostRelay(clear): %v", err)
	}
	tsPref := config.RoutePreferenceTailscale
	if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
		PreferredRoute: &tsPref,
	}); err != nil {
		close(release503)
		t.Fatalf("UpdateSavedHostRelay(tailscale): %v", err)
	}

	// 3. Release old probe -> gateway returns 503.
	close(release503)
	if err := <-staleProbeDone; err != nil {
		t.Fatalf("stale SetHostPreferredRoute returned error: %v", err)
	}

	// Stale "relay" probe failure MUST NOT overwrite newer "tailscale" preference
	// in foreground or suspended snapshots, and ActiveEndpoint must remain empty.
	live := client.RouteStateSnapshot()
	if live.Diag.PreferredRoute != relaytransport.RouteTailscale || live.Endpoint != "" {
		t.Fatalf("expected live PreferredRoute=tailscale and empty endpoint, got %+v", live)
	}
	pubFG := store.Snapshot()
	if pubFG.RouteDiagnostics.PreferredRoute != relaytransport.RouteTailscale ||
		pubFG.ActiveHost == nil || pubFG.ActiveHost.EffectivePreferredRoute() != config.RoutePreferenceTailscale ||
		pubFG.ActiveEndpoint != "" || pubFG.ActiveRouteTier != "" || pubFG.RelayEncrypted {
		t.Fatalf("stale 503 probe overwrote newer preference in foreground snapshot: ep=%q tier=%q e2ee=%v diag=%+v host=%+v",
			pubFG.ActiveEndpoint, pubFG.ActiveRouteTier, pubFG.RelayEncrypted, pubFG.RouteDiagnostics, pubFG.ActiveHost)
	}

	store.SetSuspended(true)
	pubSusp := store.Snapshot()
	if pubSusp.RouteDiagnostics.PreferredRoute != relaytransport.RouteTailscale || pubSusp.ActiveEndpoint != "" {
		t.Fatalf("stale 503 probe overwrote newer preference in suspended snapshot: ep=%q diag=%+v",
			pubSusp.ActiveEndpoint, pubSusp.RouteDiagnostics)
	}
}

func TestConfirmR12NoDeliveryDelay(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code+"_diagnostic_first_and_close", func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			gw := &pendingTestGateway{
				key:        hostKey,
				approved:   true,
				apiHandler: testTeamHubMux(0),
			}
			srv := gw.start(t)
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

			prefs := config.NewMemoryPreferencesBackend()
			secrets := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(prefs, secrets)
			dataDir := t.TempDir()

			profile := config.HostProfile{
				ID:             "relay_r12_diag_first_" + strings.ToLower(code),
				Name:           "Studio Mac",
				Mode:           config.HostModeRelay,
				RelayURL:       wsURL,
				ManualRelayURL: wsURL,
				HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:    relaytransport.HostIDOf(hostKey.Public),
				AddedAt:        time.Now().UTC(),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}

			store := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     dataDir,
			})
			defer store.Close()

			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			binding := config.BindCredentials("", phoneKey.Private)
			savedProf, ok := cfgStore.Host(profile.ID)
			if !ok || !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof recorded after verified connect")
			}

			store.SetSuspended(true)
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				if store.Snapshot().SSEState == realtime.StatePaused {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}

			store.mu.RLock()
			client := store.client
			store.mu.RUnlock()
			tr := client.RelayTransport()
			sess := tr.Session()
			if sess == nil {
				t.Fatal("expected live Noise_XK session")
			}

			// Hammer DiagnosticsWithSeq + RouteStateSnapshot + Snapshot continuously while
			// 4403 arrives, then immediately edit Relay URL and close store with zero delay.
			stopDiag := make(chan struct{})
			var diagWG sync.WaitGroup
			diagWG.Add(1)
			go func() {
				defer diagWG.Done()
				for {
					select {
					case <-stopDiag:
						return
					default:
						_, _ = tr.DiagnosticsWithSeq()
						_ = client.RouteStateSnapshot()
						_ = store.Snapshot()
					}
				}
			}()

			gw.rejectLive(code)
			select {
			case <-sess.Closed():
			case <-time.After(5 * time.Second):
				close(stopDiag)
				diagWG.Wait()
				t.Fatalf("%s: timed out waiting for revoked session close", code)
			}
			close(stopDiag)
			diagWG.Wait()

			replacement := "wss://relay-edited.example.invalid/ws"
			_ = store.UpdateSavedHostRelay(profile.ID, config.HostRelayUpdate{RelayURL: &replacement})
			store.Close()
			srv.Close()

			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("%s: persisted workspace proof survived diagnostic-first revocation + Close", code)
			}

			// Offline restart MUST open 0 rooms and nil cache.
			offlineCfg := config.NewStore(prefs, secrets)
			offlineStore := NewAppStore(Options{
				ConfigStore: offlineCfg,
				DataDir:     dataDir,
			})
			defer offlineStore.Close()
			offlineCtx, offlineCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer offlineCancel()
			_ = offlineStore.ConnectHost(offlineCtx, profile.ID)
			offlineSnap := offlineStore.Snapshot()
			if offlineSnap.WorkspaceScope != "" || len(offlineSnap.Rooms) != 0 || offlineStore.Cache() != nil {
				t.Fatalf("%s: offline restart reopened revoked workspace: scope=%q rooms=%d cache=%v",
					code, offlineSnap.WorkspaceScope, len(offlineSnap.Rooms), offlineStore.Cache() != nil)
			}
		})

		t.Run(code+"_late_revocation_after_Close_purges_matching_proof_only", func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			gw := &pendingTestGateway{
				key:        hostKey,
				approved:   true,
				apiHandler: testTeamHubMux(0),
			}
			srv := gw.start(t)
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

			prefs := config.NewMemoryPreferencesBackend()
			secrets := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(prefs, secrets)
			dataDir := t.TempDir()

			profile := config.HostProfile{
				ID:             "relay_r12_post_close_" + strings.ToLower(code),
				Name:           "Studio Mac",
				Mode:           config.HostModeRelay,
				RelayURL:       wsURL,
				ManualRelayURL: wsURL,
				HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:    relaytransport.HostIDOf(hostKey.Public),
				AddedAt:        time.Now().UTC(),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}

			store := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     dataDir,
			})
			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			store.mu.RLock()
			oldGen := store.connGen
			store.mu.RUnlock()

			binding := config.BindCredentials("", phoneKey.Private)
			savedProf, ok := cfgStore.Host(profile.ID)
			if !ok || !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof before Close")
			}

			// Close store FIRST (bumping connGen++), THEN deliver late revocation for oldGen.
			store.Close()
			srv.Close()
			store.handleRelayRevokedForPairing(
				profile.ID,
				oldGen,
				savedProf.HostPublicKey,
				savedProf.AddedAt,
				&relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: code},
			)
			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("%s: late revocation after Close did not purge matching persisted proof", code)
			}

			// Offline restart must reopen 0 rooms and nil cache.
			offlineCfg := config.NewStore(prefs, secrets)
			offlineStore := NewAppStore(Options{
				ConfigStore: offlineCfg,
				DataDir:     dataDir,
			})
			defer offlineStore.Close()
			offlineCtx, offlineCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer offlineCancel()
			_ = offlineStore.ConnectHost(offlineCtx, profile.ID)
			offlineSnap := offlineStore.Snapshot()
			if offlineSnap.WorkspaceScope != "" || len(offlineSnap.Rooms) != 0 || offlineStore.Cache() != nil {
				t.Fatalf("%s: offline restart reopened revoked workspace after late Close revocation: scope=%q rooms=%d cache=%v",
					code, offlineSnap.WorkspaceScope, len(offlineSnap.Rooms), offlineStore.Cache() != nil)
			}

			// Verify a brand-new re-pairing (newer AddedAt / new HostPublicKey) is NOT purged
			// by a stale revocation carrying the older pairing identity!
			newKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			repaired := savedProf
			repaired.HostPublicKey = relaytransport.EncodeKey(newKey.Public)
			repaired.AddedAt = savedProf.AddedAt.Add(time.Minute)
			if err := cfgStore.UpsertHost(repaired); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.RememberWorkspace(repaired, binding); err != nil {
				t.Fatal(err)
			}
			store.handleRelayRevokedForPairing(
				profile.ID,
				oldGen,
				savedProf.HostPublicKey,
				savedProf.AddedAt,
				&relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: code},
			)
			repairedSaved, _ := cfgStore.Host(repaired.ID)
			if !cfgStore.CanResumeWorkspace(repairedSaved, binding) {
				t.Fatalf("%s: stale revocation wrongly purged newer re-pairing proof", code)
			}
		})
	}
}

func TestR12ConcurrentOfflinePreferredRouteNeverInverts(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	const hostID = "host_r12_conc_pref"
	relaySrv, _ := startTestNoiseRelayHTTPServerWithControls(t, hostKey, newTestRelayAPIMux(hostID), nil)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r12_conc"); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()
	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()
	if client == nil || client.RelayTransport() == nil {
		t.Fatal("expected connected client with RelayTransport")
	}

	store.SetOnline(false)

	prefs := []string{
		config.RoutePreferenceLAN,
		config.RoutePreferenceTailscale,
		config.RoutePreferenceRelay,
		config.RoutePreferenceAuto,
	}
	const rounds = 250
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := range rounds {
			_ = store.SetHostPreferredRoute(context.Background(), host.ID, prefs[i%len(prefs)])
		}
	}()
	go func() {
		defer wg.Done()
		for i := range rounds {
			p := prefs[(i+1)%len(prefs)]
			_ = store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{PreferredRoute: &p})
		}
	}()
	wg.Wait()

	savedHost, ok := cfgStore.Host(host.ID)
	if !ok {
		t.Fatal("missing saved host")
	}
	savedPref := savedHost.EffectivePreferredRoute()
	livePref := client.RouteStateSnapshot().Diag.PreferredRoute
	trPref := client.RelayTransport().Diagnostics().PreferredRoute
	pubPref := store.Snapshot().RouteDiagnostics.PreferredRoute
	if savedPref != livePref || savedPref != trPref || savedPref != pubPref {
		t.Fatalf("concurrent offline preference saves inverted: saved=%q live=%q transport=%q public=%q",
			savedPref, livePref, trPref, pubPref)
	}
}

func TestR12Blocked503ProbeWithWithdrawalAndConcurrentSavesConverges(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostID = "host_r12_503_conc_saves"
	apiMux := newTestRelayAPIMux(hostID)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		connCount    atomic.Int32
		probeEntered = make(chan struct{})
		release503   = make(chan struct{})
		enteredOnce  sync.Once
		connsMu      sync.Mutex
		conns        = map[*websocket.Conn]struct{}{}
	)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/", func(w http.ResponseWriter, r *http.Request) {
		if connCount.Add(1) >= 2 {
			enteredOnce.Do(func() { close(probeEntered) })
			select {
			case <-release503:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		connsMu.Lock()
		conns[conn] = struct{}{}
		connsMu.Unlock()
		defer func() {
			connsMu.Lock()
			delete(conns, conn)
			connsMu.Unlock()
		}()
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite: relaytransport.CipherSuite,
			Pattern:     noise.HandshakeXK,
			Initiator:   false,
			Prologue:    relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{
				Private: hostKey.Private,
				Public:  hostKey.Public,
			},
		})
		if err != nil {
			return
		}
		first, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), second); err != nil {
			return
		}
		third, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		_, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_r12_503",
			Name:    "Studio",
		})
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil {
			return
		}
		if err := wire.Write(r.Context(), welcomeCT); err != nil {
			return
		}
		var sendMu sync.Mutex
		sendFrame := func(kind relaytransport.FrameType, stream uint32, payload []byte) error {
			encoded, err := relaytransport.EncodeFrame(kind, stream, payload)
			if err != nil {
				return err
			}
			sendMu.Lock()
			defer sendMu.Unlock()
			ct, err := sendCipher.Encrypt(nil, nil, encoded)
			if err != nil {
				return err
			}
			return wire.Write(r.Context(), ct)
		}
		for {
			ct, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			pt, err := recvCipher.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			frame, err := relaytransport.DecodeFrame(pt)
			if err != nil {
				return
			}
			if frame.Stream == relaytransport.ControlStream {
				continue
			}
			if frame.Kind == relaytransport.FrameRequest {
				var head relaytransport.RequestHead
				if err := json.Unmarshal(frame.Payload, &head); err != nil {
					return
				}
				streamID := frame.Stream
				go func() {
					rec := httptest.NewRecorder()
					req := httptest.NewRequest(head.Method, "http://mobile.invalid"+head.Path, nil).WithContext(r.Context())
					apiMux.ServeHTTP(rec, req)
					res := rec.Result()
					body, _ := io.ReadAll(res.Body)
					_ = res.Body.Close()
					respHead, _ := json.Marshal(relaytransport.ResponseHead{
						Status:  res.StatusCode,
						Headers: res.Header,
					})
					_ = sendFrame(relaytransport.FrameResponse, streamID, respHead)
					if len(body) > 0 {
						_ = sendFrame(relaytransport.FrameData, streamID, body)
					}
					_ = sendFrame(relaytransport.FrameEnd, streamID, nil)
				}()
			}
		}
	})
	relaySrv := httptest.NewServer(mux)
	defer func() {
		connsMu.Lock()
		for c := range conns {
			_ = c.Close()
		}
		connsMu.Unlock()
		relaySrv.Close()
	}()
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             hostID,
		Name:           "Studio",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWS,
		ManualRelayURL: relayWS,
		HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveSecret(host.ID, "tok_r12_503"); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()
	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	store.mu.RLock()
	client := store.client
	store.mu.RUnlock()

	staleDone := make(chan error, 1)
	go func() {
		staleDone <- store.SetHostPreferredRoute(context.Background(), host.ID, config.RoutePreferenceRelay)
	}()

	select {
	case <-probeEntered:
	case <-time.After(5 * time.Second):
		close(release503)
		t.Fatal("timed out waiting for probeEntered")
	}

	// Withdraw last address while old probe is blocked, then race overlapping "relay"/"tailscale" saves.
	empty := ""
	if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{RelayURL: &empty}); err != nil {
		close(release503)
		t.Fatal(err)
	}
	var saveWG sync.WaitGroup
	saveWG.Add(2)
	go func() {
		defer saveWG.Done()
		for range 50 {
			p := config.RoutePreferenceRelay
			_ = store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{PreferredRoute: &p})
		}
	}()
	go func() {
		defer saveWG.Done()
		for range 50 {
			_ = store.SetHostPreferredRoute(context.Background(), host.ID, config.RoutePreferenceTailscale)
		}
	}()
	saveWG.Wait()

	close(release503)
	if err := <-staleDone; err != nil {
		t.Fatalf("stale probe returned error: %v", err)
	}

	savedHost, _ := cfgStore.Host(host.ID)
	wantPref := savedHost.EffectivePreferredRoute()
	live := client.RouteStateSnapshot()
	pubFG := store.Snapshot()
	store.SetSuspended(true)
	pubSusp := store.Snapshot()

	if live.Diag.PreferredRoute != wantPref || pubFG.RouteDiagnostics.PreferredRoute != wantPref || pubSusp.RouteDiagnostics.PreferredRoute != wantPref {
		t.Fatalf("preference diverged after 503 probe + withdrawal + concurrent saves: saved=%q live=%q fg=%q susp=%q",
			wantPref, live.Diag.PreferredRoute, pubFG.RouteDiagnostics.PreferredRoute, pubSusp.RouteDiagnostics.PreferredRoute)
	}
	if live.Endpoint != "" || pubFG.ActiveEndpoint != "" || pubSusp.ActiveEndpoint != "" {
		t.Fatalf("withdrawn endpoint resurrected: live=%q fg=%q susp=%q", live.Endpoint, pubFG.ActiveEndpoint, pubSusp.ActiveEndpoint)
	}
}

func TestR13RevocationOfHostADoesNotExpireActiveHostBWithSameAddedAt(t *testing.T) {
	hostKeyA, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKeyA, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	hostKeyB, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKeyB, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	gwA := &pendingTestGateway{key: hostKeyA, approved: true, apiHandler: testTeamHubMux(0)}
	srvA := gwA.start(t)
	wsA := "ws" + strings.TrimPrefix(srvA.URL, "http")

	gwB := &pendingTestGateway{key: hostKeyB, approved: true, apiHandler: testTeamHubMux(0)}
	srvB := gwB.start(t)
	wsB := "ws" + strings.TrimPrefix(srvB.URL, "http")

	sharedAddedAt := time.Unix(1, 0).UTC()

	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	profA := config.HostProfile{
		ID:             "host_r13_a",
		Name:           "Host A",
		Mode:           config.HostModeRelay,
		RelayURL:       wsA,
		ManualRelayURL: wsA,
		HostPublicKey:  relaytransport.EncodeKey(hostKeyA.Public),
		RelayHostID:    relaytransport.HostIDOf(hostKeyA.Public),
		AddedAt:        sharedAddedAt,
	}
	profB := config.HostProfile{
		ID:             "host_r13_b",
		Name:           "Host B",
		Mode:           config.HostModeRelay,
		RelayURL:       wsB,
		ManualRelayURL: wsB,
		HostPublicKey:  relaytransport.EncodeKey(hostKeyB.Public),
		RelayHostID:    relaytransport.HostIDOf(hostKeyB.Public),
		AddedAt:        sharedAddedAt,
	}
	if err := cfgStore.SaveNoisePrivateKey(profA.ID, phoneKeyA.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveNoisePrivateKey(profB.ID, phoneKeyB.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.UpsertHost(profA); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.UpsertHost(profB); err != nil {
		t.Fatal(err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Close()

	// Connect Host A, record genA + proof, then switch to Host B with identical AddedAt.
	if err := store.ConnectHost(context.Background(), profA.ID); err != nil {
		t.Fatalf("ConnectHost(A): %v", err)
	}
	store.mu.RLock()
	genA := store.connGen
	store.mu.RUnlock()
	bindingA := config.BindCredentials("", phoneKeyA.Private)
	savedA, _ := cfgStore.Host(profA.ID)
	if !cfgStore.CanResumeWorkspace(savedA, bindingA) {
		t.Fatal("expected proof recorded for Host A")
	}

	if err := store.ConnectHost(context.Background(), profB.ID); err != nil {
		t.Fatalf("ConnectHost(B): %v", err)
	}
	bindingB := config.BindCredentials("", phoneKeyB.Private)
	savedB, _ := cfgStore.Host(profB.ID)
	if !cfgStore.CanResumeWorkspace(savedB, bindingB) {
		t.Fatal("expected proof recorded for Host B")
	}

	// Deliver delayed revocation for Host A while Host B (identical AddedAt) is active.
	store.handleRelayRevokedForPairing(
		profA.ID,
		genA,
		profA.HostPublicKey,
		sharedAddedAt,
		&relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: "PHONE_REMOVED"},
	)

	// Host A's proof MUST be purged, while active Host B MUST remain connected with its proof intact!
	if cfgStore.CanResumeWorkspace(savedA, bindingA) {
		t.Fatal("expected Host A proof to be purged")
	}
	snapB := store.Snapshot()
	if snapB.Phase != PhaseConnected || len(snapB.Rooms) != 1 || snapB.WorkspaceScope == "" || store.Cache() == nil {
		t.Fatalf("delayed revocation of Host A expired active Host B: phase=%q rooms=%d scope=%q cache=%v",
			snapB.Phase, len(snapB.Rooms), snapB.WorkspaceScope, store.Cache() != nil)
	}
	if !cfgStore.CanResumeWorkspace(savedB, bindingB) {
		t.Fatal("delayed revocation of Host A deleted active Host B's workspace proof")
	}
}

func TestR13OfflineWithdrawalDoesNotEraseConcurrentPreferredRouteSave(t *testing.T) {
	for _, saveVia := range []string{"SetHostPreferredRoute", "UpdateSavedHostRelay"} {
		t.Run(saveVia, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			const hostID = "host_r13_wd_conc_pref"
			relaySrv, _ := startTestNoiseRelayHTTPServerWithControls(t, hostKey, newTestRelayAPIMux(hostID), nil)
			relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http") + "/v1/connect/test"

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			host := config.HostProfile{
				ID:             hostID,
				Name:           "Studio",
				Mode:           config.HostModeRelay,
				RelayURL:       relayWS,
				ManualRelayURL: relayWS,
				HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
				AllowPlainHTTP: true,
				PreferredRoute: config.RoutePreferenceAuto,
				AccountID:      "acct_1",
				TenantID:       "ten_1",
			}
			if err := cfgStore.UpsertHost(host); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.SaveSecret(host.ID, "tok_r13_wd"); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.SaveNoisePrivateKey(host.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.SetActiveHost(host.ID); err != nil {
				t.Fatal(err)
			}

			store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
			defer store.Disconnect()
			if err := store.ConnectHost(context.Background(), host.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			store.mu.RLock()
			client := store.client
			store.mu.RUnlock()

			store.SetOnline(false)

			// Pause offline Relay withdrawal right after SetRelayRoutes withdraws the session
			// and right before UpdateSavedHostRelay re-acquires s.mu to reset s.routeDiag.
			withdrawPaused := make(chan struct{})
			releaseWithdraw := make(chan struct{})
			var pauseOnce sync.Once
			store.mu.Lock()
			store.testAfterRelayWithdraw = func() {
				pauseOnce.Do(func() {
					close(withdrawPaused)
					<-releaseWithdraw
				})
			}
			store.mu.Unlock()

			empty := ""
			withdrawDone := make(chan error, 1)
			go func() {
				withdrawDone <- store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
					RelayURL: &empty,
				})
			}()

			select {
			case <-withdrawPaused:
			case <-time.After(5 * time.Second):
				close(releaseWithdraw)
				t.Fatal("timed out waiting for offline Relay withdrawal to pause")
			}

			// Concurrently save PreferredRoute="tailscale" while withdrawal is paused!
			if saveVia == "SetHostPreferredRoute" {
				if err := store.SetHostPreferredRoute(context.Background(), host.ID, config.RoutePreferenceTailscale); err != nil {
					close(releaseWithdraw)
					t.Fatalf("SetHostPreferredRoute(tailscale): %v", err)
				}
			} else {
				tsPref := config.RoutePreferenceTailscale
				if err := store.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
					PreferredRoute: &tsPref,
				}); err != nil {
					close(releaseWithdraw)
					t.Fatalf("UpdateSavedHostRelay(tailscale): %v", err)
				}
			}

			// Release withdrawal cleanup and wait for completion.
			close(releaseWithdraw)
			if err := <-withdrawDone; err != nil {
				t.Fatalf("UpdateSavedHostRelay(withdraw): %v", err)
			}

			savedHost, _ := cfgStore.Host(host.ID)
			live := client.RouteStateSnapshot()
			trDiag := client.RelayTransport().Diagnostics()
			pubFG := store.Snapshot()
			store.SetSuspended(true)
			pubSusp := store.Snapshot()

			if savedHost.EffectivePreferredRoute() != config.RoutePreferenceTailscale ||
				live.Diag.PreferredRoute != relaytransport.RouteTailscale ||
				trDiag.PreferredRoute != relaytransport.RouteTailscale ||
				pubFG.RouteDiagnostics.PreferredRoute != relaytransport.RouteTailscale ||
				pubSusp.RouteDiagnostics.PreferredRoute != relaytransport.RouteTailscale {
				t.Fatalf("offline withdrawal erased concurrent tailscale preference: saved=%q live=%q transport=%q fg=%q susp=%q",
					savedHost.EffectivePreferredRoute(), live.Diag.PreferredRoute, trDiag.PreferredRoute,
					pubFG.RouteDiagnostics.PreferredRoute, pubSusp.RouteDiagnostics.PreferredRoute)
			}
			if live.Endpoint != "" || pubFG.ActiveEndpoint != "" || pubSusp.ActiveEndpoint != "" || pubFG.RelayEncrypted || pubSusp.RelayEncrypted {
				t.Fatalf("withdrawn endpoint/e2ee survived: live=%q fg=(%q,%v) susp=(%q,%v)",
					live.Endpoint, pubFG.ActiveEndpoint, pubFG.RelayEncrypted, pubSusp.ActiveEndpoint, pubSusp.RelayEncrypted)
			}
		})
	}
}

func TestR13StoreCloseClaimsPending4403AndBlocksOfflineRestart(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			gw := &pendingTestGateway{
				key:        hostKey,
				approved:   true,
				apiHandler: testTeamHubMux(0),
			}
			srv := gw.start(t)
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

			prefs := config.NewMemoryPreferencesBackend()
			secrets := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(prefs, secrets)
			dataDir := t.TempDir()

			profile := config.HostProfile{
				ID:             "relay_r13_close_claim_" + strings.ToLower(code),
				Name:           "Studio Mac",
				Mode:           config.HostModeRelay,
				RelayURL:       wsURL,
				ManualRelayURL: wsURL,
				HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:    relaytransport.HostIDOf(hostKey.Public),
				AddedAt:        time.Now().UTC(),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}

			store := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     dataDir,
			})
			defer store.Close()

			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			binding := config.BindCredentials("", phoneKey.Private)
			savedProf, ok := cfgStore.Host(profile.ID)
			if !ok || !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof recorded after verified connect")
			}

			// Suspend and wait for SSE pause.
			store.SetSuspended(true)
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				if store.Snapshot().SSEState == realtime.StatePaused {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if got := store.Snapshot().SSEState; got != realtime.StatePaused {
				t.Fatalf("expected SSEState=paused, got %q", got)
			}

			store.mu.RLock()
			client := store.client
			store.mu.RUnlock()
			tr := client.RelayTransport()
			sess := tr.Session()
			if sess == nil {
				t.Fatal("expected live Noise_XK session")
			}

			// Deliver 4403, wait only until Session records the 4403 cause (do NOT wait
			// for sess.Closed()), read DiagnosticsWithSeq, and immediately Close() store.
			gw.rejectLive(code)
			errDeadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(errDeadline) {
				if relaytransport.IsPhoneRevokedError(sess.Err()) {
					break
				}
				time.Sleep(time.Millisecond)
			}
			if !relaytransport.IsPhoneRevokedError(sess.Err()) {
				t.Fatalf("%s: session did not record 4403 revocation error, got %v", code, sess.Err())
			}
			_, _ = tr.DiagnosticsWithSeq()
			store.Close()
			srv.Close()

			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("%s: persisted workspace proof survived 4403 + DiagnosticsWithSeq + store.Close()", code)
			}

			// Offline restart MUST open 0 rooms, nil cache, empty workspace scope.
			offlineCfg := config.NewStore(prefs, secrets)
			offlineStore := NewAppStore(Options{
				ConfigStore: offlineCfg,
				DataDir:     dataDir,
			})
			defer offlineStore.Close()
			offlineCtx, offlineCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer offlineCancel()
			_ = offlineStore.ConnectHost(offlineCtx, profile.ID)
			offlineSnap := offlineStore.Snapshot()
			if offlineSnap.WorkspaceScope != "" || len(offlineSnap.Rooms) != 0 || offlineStore.Cache() != nil {
				t.Fatalf("%s: offline restart reopened revoked workspace: scope=%q rooms=%d cache=%v",
					code, offlineSnap.WorkspaceScope, len(offlineSnap.Rooms), offlineStore.Cache() != nil)
			}
		})
	}
}

func TestR14PublicLANInstallDuringPending4403ClaimsRevocationAndBlocksOfflineRestart(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			relayGW := &pendingTestGateway{
				key:        hostKey,
				approved:   true,
				apiHandler: testTeamHubMux(0),
			}
			relaySrv := relayGW.start(t)
			relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

			lanGW := &pendingTestGateway{
				key:        hostKey,
				approved:   true,
				apiHandler: testTeamHubMux(0),
			}
			lanSrv := lanGW.start(t)
			lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")

			prefs := config.NewMemoryPreferencesBackend()
			secrets := config.NewMemorySecretsBackend()
			cfgStore := config.NewStore(prefs, secrets)
			dataDir := t.TempDir()

			profile := config.HostProfile{
				ID:             "relay_r14_lan_4403_" + strings.ToLower(code),
				Name:           "Studio Mac",
				Mode:           config.HostModeRelay,
				RelayURL:       relayWS,
				ManualRelayURL: relayWS,
				HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:    relaytransport.HostIDOf(hostKey.Public),
				PreferredRoute: config.RoutePreferenceAuto,
				AddedAt:        time.Now().UTC(),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}

			store := NewAppStore(Options{
				ConfigStore: cfgStore,
				DataDir:     dataDir,
			})
			defer store.Close()

			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			binding := config.BindCredentials("", phoneKey.Private)
			savedProf, ok := cfgStore.Host(profile.ID)
			if !ok || !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof recorded after verified connect")
			}

			store.mu.RLock()
			client := store.client
			store.mu.RUnlock()
			tr := client.RelayTransport()
			relaySess := tr.Session()
			if relaySess == nil {
				t.Fatal("expected active Relay session")
			}

			// Advertise LAN endpoint so TryLANUpgradeIf dials lanWS and reaches
			// installSessionForCtx's canInstall predicate under t.mu.Lock().
			tr.UpdateEndpoints([]string{lanWS}, nil, nil)

			var predCalls atomic.Int32
			installPaused := make(chan struct{})
			resumeInstall := make(chan struct{})
			canInstall := func() bool {
				// Call 1: api.Client pre-check, Call 2: tr.tryLANUpgrade pre-loop,
				// Call 3: tr.tryLANUpgrade pre-dial, Call 4: installSessionForCtx under t.mu.Lock().
				if predCalls.Add(1) == 4 {
					close(installPaused)
					<-resumeInstall
				}
				return true
			}

			type upRes struct {
				upgraded bool
				err      error
			}
			upCh := make(chan upRes, 1)
			go func() {
				up, _, uErr := client.TryLANUpgradeIf(context.Background(), canInstall)
				upCh <- upRes{upgraded: up, err: uErr}
			}()

			select {
			case <-installPaused:
			case <-time.After(5 * time.Second):
				close(resumeInstall)
				t.Fatalf("%s: timed out waiting for LAN upgrade to pause at installSessionForCtx predicate", code)
			}

			// Deliver 4403 on the active Relay session while LAN install is paused
			// inside installSessionForCtx (t.mu is held so onSessionClosed cannot detach yet).
			relayGW.rejectLive(code)
			errDeadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(errDeadline) {
				if relaytransport.IsPhoneRevokedError(relaySess.Err()) {
					break
				}
				time.Sleep(time.Millisecond)
			}
			if !relaytransport.IsPhoneRevokedError(relaySess.Err()) {
				close(resumeInstall)
				t.Fatalf("%s: active Relay session did not record 4403 while LAN install paused, got %v", code, relaySess.Err())
			}

			// Resume installation: MUST reject LAN candidate, claim 4403, purge proof, and return revocation error.
			close(resumeInstall)
			res := <-upCh
			if res.upgraded {
				t.Fatalf("%s: LAN upgrade succeeded despite pending 4403 on active Relay session", code)
			}
			if !relaytransport.IsPhoneRevokedError(res.err) || relaytransport.PhoneRevokedCode(res.err) != code {
				t.Fatalf("%s: expected revocation error %q from TryLANUpgradeIf, got %v", code, code, res.err)
			}
			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("%s: workspace proof survived LAN install race with pending 4403", code)
			}
			if snap := store.Snapshot(); snap.Phase != PhaseExpired || len(snap.Rooms) != 0 || snap.WorkspaceScope != "" || store.Cache() != nil {
				t.Fatalf("%s: expected expired empty workspace, got phase=%q rooms=%d scope=%q cache=%v",
					code, snap.Phase, len(snap.Rooms), snap.WorkspaceScope, store.Cache() != nil)
			}

			// Offline restart MUST open 0 rooms, nil cache, empty workspace scope.
			store.Close()
			relaySrv.Close()
			lanSrv.Close()

			offlineCfg := config.NewStore(prefs, secrets)
			offlineStore := NewAppStore(Options{
				ConfigStore: offlineCfg,
				DataDir:     dataDir,
			})
			defer offlineStore.Close()
			offlineCtx, offlineCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer offlineCancel()
			_ = offlineStore.ConnectHost(offlineCtx, profile.ID)
			offlineSnap := offlineStore.Snapshot()
			if offlineSnap.WorkspaceScope != "" || len(offlineSnap.Rooms) != 0 || offlineStore.Cache() != nil {
				t.Fatalf("%s: offline restart reopened revoked workspace: scope=%q rooms=%d cache=%v",
					code, offlineSnap.WorkspaceScope, len(offlineSnap.Rooms), offlineStore.Cache() != nil)
			}
		})
	}
}

func TestR14OfflineWithdrawalOfHostAIgnoresConcurrentHostBPreferredRouteSave(t *testing.T) {
	hostKeyA, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKeyA, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	hostKeyB, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKeyB, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const hostAID = "host_r14_wd_a"
	const hostBID = "host_r14_wd_b"
	relaySrvA, _ := startTestNoiseRelayHTTPServerWithControls(t, hostKeyA, newTestRelayAPIMux(hostAID), nil)
	relayWSA := "ws" + strings.TrimPrefix(relaySrvA.URL, "http") + "/v1/connect/test"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	hostA := config.HostProfile{
		ID:             hostAID,
		Name:           "Studio A",
		Mode:           config.HostModeRelay,
		RelayURL:       relayWSA,
		ManualRelayURL: relayWSA,
		HostPublicKey:  relaytransport.EncodeKey(hostKeyA.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	hostB := config.HostProfile{
		ID:             hostBID,
		Name:           "Studio B",
		Mode:           config.HostModeRelay,
		RelayURL:       "wss://host-b.example.invalid/ws",
		ManualRelayURL: "wss://host-b.example.invalid/ws",
		HostPublicKey:  relaytransport.EncodeKey(hostKeyB.Public),
		AllowPlainHTTP: true,
		PreferredRoute: config.RoutePreferenceAuto,
		AccountID:      "acct_1",
		TenantID:       "ten_1",
	}
	if err := cfgStore.UpsertHost(hostA); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.UpsertHost(hostB); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveSecret(hostA.ID, "tok_r14_a"); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveNoisePrivateKey(hostA.ID, phoneKeyA.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveNoisePrivateKey(hostB.ID, phoneKeyB.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SetActiveHost(hostA.ID); err != nil {
		t.Fatal(err)
	}

	store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()
	if err := store.ConnectHost(context.Background(), hostA.ID); err != nil {
		t.Fatalf("ConnectHost(A): %v", err)
	}

	store.SetOnline(false)

	// Pause Host A's offline Relay withdrawal right after SetRelayRoutes withdraws the session.
	withdrawPaused := make(chan struct{})
	releaseWithdraw := make(chan struct{})
	var pauseOnce sync.Once
	store.mu.Lock()
	store.testAfterRelayWithdraw = func() {
		pauseOnce.Do(func() {
			close(withdrawPaused)
			<-releaseWithdraw
		})
	}
	store.mu.Unlock()

	empty := ""
	withdrawDone := make(chan error, 1)
	go func() {
		withdrawDone <- store.UpdateSavedHostRelay(hostA.ID, config.HostRelayUpdate{
			RelayURL: &empty,
		})
	}()

	select {
	case <-withdrawPaused:
	case <-time.After(5 * time.Second):
		close(releaseWithdraw)
		t.Fatal("timed out waiting for Host A offline Relay withdrawal to pause")
	}

	// Concurrently save UNRELATED Host B's PreferredRoute via both SetHostPreferredRoute
	// and UpdateSavedHostRelay while Host A's withdrawal is paused!
	if err := store.SetHostPreferredRoute(context.Background(), hostB.ID, config.RoutePreferenceTailscale); err != nil {
		close(releaseWithdraw)
		t.Fatalf("SetHostPreferredRoute(B, tailscale): %v", err)
	}
	lanPref := config.RoutePreferenceLAN
	if err := store.UpdateSavedHostRelay(hostB.ID, config.HostRelayUpdate{
		PreferredRoute: &lanPref,
	}); err != nil {
		close(releaseWithdraw)
		t.Fatalf("UpdateSavedHostRelay(B, lan): %v", err)
	}

	// Resume Host A's withdrawal cleanup.
	close(releaseWithdraw)
	if err := <-withdrawDone; err != nil {
		t.Fatalf("UpdateSavedHostRelay(A, withdraw): %v", err)
	}

	// Host A's RouteDiagnostics MUST stay strictly zero (PreferredRoute == "", ActiveEndpoint == "").
	pubFG := store.Snapshot()
	store.SetSuspended(true)
	pubSusp := store.Snapshot()
	if pubFG.RouteDiagnostics != (relaytransport.RouteDiagnostics{}) || pubFG.ActiveEndpoint != "" || pubFG.ActiveRouteTier != "" || pubFG.RelayEncrypted {
		t.Fatalf("unrelated Host B save polluted withdrawn Host A foreground diagnostics: diag=%+v ep=%q tier=%q e2ee=%v",
			pubFG.RouteDiagnostics, pubFG.ActiveEndpoint, pubFG.ActiveRouteTier, pubFG.RelayEncrypted)
	}
	if pubSusp.RouteDiagnostics != (relaytransport.RouteDiagnostics{}) || pubSusp.ActiveEndpoint != "" || pubSusp.ActiveRouteTier != "" || pubSusp.RelayEncrypted {
		t.Fatalf("unrelated Host B save polluted withdrawn Host A suspended diagnostics: diag=%+v ep=%q tier=%q e2ee=%v",
			pubSusp.RouteDiagnostics, pubSusp.ActiveEndpoint, pubSusp.ActiveRouteTier, pubSusp.RelayEncrypted)
	}
	savedB, _ := cfgStore.Host(hostB.ID)
	if savedB.EffectivePreferredRoute() != config.RoutePreferenceLAN {
		t.Fatalf("expected Host B saved preference=lan, got %q", savedB.EffectivePreferredRoute())
	}
}
