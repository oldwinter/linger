package state_test

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/companion"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/state"
)

func startFakeNoiseGatewayWithWelcomeRelays(t *testing.T, hostKey relaytransport.KeyPair, useTLS bool, httpHandler http.Handler, welcomeLAN []string, welcomeRelays []relaytransport.RelayEndpoint) *httptest.Server {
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
		_, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_companion_1",
			Name:    "Companion Studio",
			LAN:     welcomeLAN,
			Relays:  welcomeRelays,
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
			plain, err := recvCipher.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			frame, err := relaytransport.DecodeFrame(plain)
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
	var srv *httptest.Server
	if useTLS {
		srv = httptest.NewTLSServer(mux)
	} else {
		srv = httptest.NewServer(mux)
	}
	t.Cleanup(srv.Close)
	return srv
}

func TestPairWithCompanionRelayTryLANUpgradeAndCloudStatus(t *testing.T) {
	prevLocale := i18n.ActivePreference()
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() {
		i18n.SetPreference(prevLocale)
	})

	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayStaticPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	canonicalStatic := relaytransport.EncodeKey(relayStaticPub)
	syncedAt := time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC)

	apiMux := http.NewServeMux()
	apiMux.HandleFunc("/v0/me", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"account":{"id":"acc_1","email":"alex@example.com"},"actors":[{"id":"act_1","tenant_id":"ten_1","kind":"human","display_name":"Alex"}]}`))
	})
	apiMux.HandleFunc("/v0/tenants", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tenants":[{"id":"ten_1","name":"Personal"}]}`))
	})
	apiMux.HandleFunc("/v0/tenants/ten_1/companion/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(companion.StatusResponse{
			Mode:              "official",
			EndpointURL:       "https://companion.lingerx.cloud",
			Configured:        true,
			Authenticated:     true,
			VaultUnlocked:     true,
			SyncEnabled:       true,
			RelayEnabled:      true,
			LastServerSeq:     17,
			LastSyncedAt:      &syncedAt,
			OpenConflictCount: 0,
			Entitlement: companion.Entitlement{
				State:             "active",
				Plan:              "companion_pro",
				LocalFeaturesFree: true,
				Features:          []string{"sync", "relay", "snapshots"},
			},
			Relay: companion.RelayStatus{
				Enabled:         true,
				RelayURL:        "wss://relay.lingerx.cloud",
				StaticPublicKey: canonicalStatic,
				SPKIPins:        []string{"pin_primary"},
				Connected:       true,
			},
		})
	})
	apiMux.HandleFunc("/v0/tenants/ten_1/companion/snapshots", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(companion.SnapshotListResponse{
			Items: []companion.SnapshotSummary{
				{ID: "snap_1", Source: "cloud", Kind: "sync", CreatedAt: syncedAt},
				{ID: "snap_2", Source: "cloud", Kind: "manual", CreatedAt: syncedAt.Add(-time.Hour)},
			},
		})
	})
	apiMux.HandleFunc("/v0/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		<-r.Context().Done()
	})
	apiMux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	})

	// Start TLS Companion Relay and unreachable LAN initially.
	relaySrv := startFakeNoiseGateway(t, hostKey, true, apiMux, nil)
	relayWSS := "wss" + strings.TrimPrefix(relaySrv.URL, "https")
	relayPin := relaytransport.ComputeSPKIPin(relaySrv.Certificate().RawSubjectPublicKeyInfo)

	deadLANSrv := httptest.NewServer(http.NotFoundHandler())
	deadLANWS := "ws" + strings.TrimPrefix(deadLANSrv.URL, "http")
	deadLANSrv.Close()

	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1,
		Name:    "Companion Studio",
		HostKey: relaytransport.EncodeKey(hostKey.Public),
		Invite:  "inv_state_companion_01",
		Relays: []discovery.RelayEndpoint{{
			ID:              "relay_companion",
			URL:             relayWSS,
			Label:           "LingerX Companion Relay",
			SPKIPins:        []string{relayPin},
			StaticPublicKey: canonicalStatic,
		}},
		LAN: []string{deadLANWS},
	})
	if err != nil {
		t.Fatalf("FormatRelayPairingURI: %v", err)
	}

	var (
		eventsMu sync.Mutex
		events   []relaytransport.RouteEvent
	)
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			eventsMu.Lock()
			events = append(events, ev)
			eventsMu.Unlock()
		},
	})
	defer store.Disconnect()

	profile, err := store.PairWithRelayURI(context.Background(), pairURI)
	if err != nil {
		t.Fatalf("PairWithRelayURI: %v", err)
	}
	if got := profile.RelayStaticPublicKeys[relaytransport.NormalizeRelayEndpointKey(relayWSS)]; got != canonicalStatic {
		t.Fatalf("persisted RelayStaticPublicKeys = %v, want %q", profile.RelayStaticPublicKeys, canonicalStatic)
	}

	snap := store.Snapshot()
	if snap.RouteDiagnostics.ActiveTier != relaytransport.RouteRelay {
		t.Fatalf("RouteDiagnostics.ActiveTier = %q, want relay", snap.RouteDiagnostics.ActiveTier)
	}
	if !snap.RouteDiagnostics.StaticPublicKeyPinned || !snap.RouteDiagnostics.SPKIPinned || snap.RouteDiagnostics.RelayHost == "" {
		t.Fatalf("expected pinned relay diagnostics, got %+v", snap.RouteDiagnostics)
	}
	if !strings.Contains(store.DiagnosticsText(), "static_key_pinned=true") {
		t.Fatalf("DiagnosticsText missing route transparency info:\n%s", store.DiagnosticsText())
	}

	// Fetch read-only Companion sync/entitlement status summary over the active Noise_XK session.
	summary, err := store.FetchCompanionCloudStatus(context.Background())
	if err != nil {
		t.Fatalf("FetchCompanionCloudStatus: %v", err)
	}
	if !summary.Available || summary.Plan != "companion_pro" || summary.CloudSnapshotCount != 2 {
		t.Fatalf("unexpected companion cloud status summary: %+v", summary)
	}
	if store.Snapshot().CompanionCloudStatus == nil || store.Snapshot().CompanionCloudStatus.CloudSnapshotCount != 2 {
		t.Fatalf("snapshot did not retain CompanionCloudStatus")
	}

	// Bring a live LAN gateway online, update the relay transport's LAN candidate, and verify TryLANUpgrade upgrades seamlessly.
	liveLANSrv := startFakeNoiseGateway(t, hostKey, false, apiMux, nil)
	liveLANWS := "ws" + strings.TrimPrefix(liveLANSrv.URL, "http")
	store.Client().RelayTransport().UpdateEndpoints([]string{liveLANWS}, nil, nil)

	if upgraded := store.TryLANUpgrade(context.Background()); !upgraded {
		t.Fatal("expected TryLANUpgrade to upgrade from Relay to LAN")
	}
	afterSnap := store.Snapshot()
	if afterSnap.ActiveRouteTier != relaytransport.RouteLAN || afterSnap.RouteDiagnostics.ActiveTier != relaytransport.RouteLAN {
		t.Fatalf("expected ActiveRouteTier=lan after TryLANUpgrade, got tier=%q diag=%+v", afterSnap.ActiveRouteTier, afterSnap.RouteDiagnostics)
	}

	eventsMu.Lock()
	defer eventsMu.Unlock()
	if len(events) == 0 || events[len(events)-1].Kind != relaytransport.RouteTransitionUpgrade || events[len(events)-1].Reason != "try_lan_upgrade" {
		t.Fatalf("expected try_lan_upgrade RouteEvent, got %+v", events)
	}
}

func TestConfigureHostPushRejectsInvalidServiceURLWithoutSideEffects(t *testing.T) {
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	profile := config.HostProfile{
		ID:             "host_push_guard",
		Name:           "Studio Mac",
		Mode:           config.HostModeRelay,
		RelayURL:       "wss://custom.example",
		HostPublicKey:  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		RelayHostID:    "0123456789abcdef0123456789abcdef",
		PushServiceURL: "https://relay.heylinger.com",
	}
	if err := cfgStore.UpsertHost(profile); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	_, err := store.ConfigureHostPush(
		context.Background(),
		profile.ID,
		true, true, true, false,
		"http://push.example.invalid",
		"ExpoPushToken[must_not_be_saved_1234]",
	)
	if !errors.Is(err, api.ErrPlainHTTPDisallowed) {
		t.Fatalf("ConfigureHostPush(http://) err=%v, want api.ErrPlainHTTPDisallowed", err)
	}
	if tok, tokErr := cfgStore.LoadDevicePushToken(); tokErr == nil && tok != "" {
		t.Fatalf("rejected ConfigureHostPush unexpectedly saved manual token %q", tok)
	}
	saved, ok := cfgStore.Host(profile.ID)
	if !ok || saved.PushServiceURL != "https://relay.heylinger.com" || saved.PushEnabled {
		t.Fatalf("rejected ConfigureHostPush mutated host profile: %+v", saved)
	}
}

func startFakeNoiseGateway(t *testing.T, hostKey relaytransport.KeyPair, useTLS bool, httpHandler http.Handler, welcomeLAN []string) *httptest.Server {
	t.Helper()
	return startFakeNoiseGatewayWithWelcomeRelays(t, hostKey, useTLS, httpHandler, welcomeLAN, nil)
}

func TestPairWithRelayURIRejectsConflictingWelcomeBatchFailClosed(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pinA := relaytransport.ComputeSPKIPin([]byte("pair-welcome-conflict-A"))
	pinB := relaytransport.ComputeSPKIPin([]byte("pair-welcome-conflict-B"))

	apiMux := http.NewServeMux()
	apiMux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	})

	relaySrv := startFakeNoiseGatewayWithWelcomeRelays(t, hostKey, false, apiMux, nil, []relaytransport.RelayEndpoint{
		{ID: "r1", URL: "wss://backup.example.com", SPKIPins: []string{pinA}},
		{ID: "r2", URL: "wss://backup.example.com:443", SPKIPins: []string{pinB}},
	})
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1,
		Name:    "Conflict Pairing Mac",
		HostKey: relaytransport.EncodeKey(hostKey.Public),
		Invite:  "inv_conflict_welcome",
		LAN:     []string{relayWS},
	})
	if err != nil {
		t.Fatalf("FormatRelayPairingURI: %v", err)
	}

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	_, err = store.PairWithRelayURI(context.Background(), pairURI)
	if !errors.Is(err, relaytransport.ErrConflictingRelaySPKIPins) {
		t.Fatalf("PairWithRelayURI err = %v, want ErrConflictingRelaySPKIPins", err)
	}
	if _, active := cfgStore.ActiveHost(); active {
		t.Fatal("rejected conflicting Welcome unexpectedly saved and activated a host profile")
	}
	if len(cfgStore.Hosts()) != 0 {
		t.Fatalf("rejected conflicting Welcome persisted hosts: %+v", cfgStore.Hosts())
	}
	if snap := store.Snapshot(); snap.Phase != state.PhaseDisconnected {
		t.Fatalf("Phase = %q, want disconnected after conflicting Welcome", snap.Phase)
	}
}
