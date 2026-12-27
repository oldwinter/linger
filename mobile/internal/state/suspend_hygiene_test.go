package state

import (
	"context"
	"sync"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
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
