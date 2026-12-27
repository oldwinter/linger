package corebridge

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"github.com/oldwinter/linger/mobile/internal/companion"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func startCorebridgeFakeNoiseGateway(t *testing.T, hostKey relaytransport.KeyPair, useTLS bool, handler http.Handler) *httptest.Server {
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
			PhoneID: "phone_cb_1",
			Name:    "Bridge Studio",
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
					handler.ServeHTTP(rec, req)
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

func TestClassifyQRPayloadCompanionCloudRelayMetadata(t *testing.T) {
	t.Parallel()
	hostKP, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pin := discovery.ComputeSPKIFingerprint([]byte("qr-companion-pin"))
	uri, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1,
		Name:    "Companion Host",
		HostKey: relaytransport.EncodeKey(hostKP.Public),
		Invite:  "inv_qr_companion",
		Relays: []discovery.RelayEndpoint{{
			ID:              "relay_companion",
			URL:             "wss://relay.lingerx.cloud",
			Label:           "LingerX Companion Relay",
			SPKIPins:        []string{pin},
			StaticPublicKey: relaytransport.EncodeKey(relayPub),
		}},
	})
	if err != nil {
		t.Fatalf("FormatRelayPairingURI: %v", err)
	}
	for _, candidate := range []string{uri, strings.Replace(uri, "lingerx://", "linger://", 1)} {
		res := classifyQRPayload(candidate)
		if !res.Found || !res.IsPairingURI || res.Mode != "relay" {
			t.Fatalf("classifyQRPayload(%q) = %+v", candidate, res)
		}
		if res.RelayCount != 1 || !res.StaticPublicKeyPinned || !res.SPKIPinned {
			t.Fatalf("expected pinned companion relay metadata, got %+v", res)
		}
	}
}

func startCompanionTestRuntime(t *testing.T, cfg StartConfig, host HostBridge) *Runtime {
	t.Helper()
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	rt, err := StartWithOptions(raw, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	return rt
}

func TestCorebridgeCompanionStatusAndRouteDiagnosticsDemoAndLive(t *testing.T) {
	t.Parallel()
	// 1. Demo mode check.
	demoHost := newFakeHostBridge()
	demoRT := startCompanionTestRuntime(t, StartConfig{DemoMode: true, DataDir: t.TempDir()}, demoHost)
	defer func() { _ = demoRT.Stop() }()

	demoRaw, err := demoRT.Dispatch([]byte(`{"type":"settings.companion.status"}`))
	if err != nil {
		t.Fatalf("demo settings.companion.status: %v", err)
	}
	var demoResp struct {
		OK   bool                       `json:"ok"`
		Data SettingsCompanionStatusDTO `json:"data"`
	}
	if err := json.Unmarshal(demoRaw, &demoResp); err != nil || !demoResp.OK || !demoResp.Data.Demo {
		t.Fatalf("unexpected demo response: %s", string(demoRaw))
	}
	if demoResp.Data.Companion == nil || demoResp.Data.Companion.Plan != "companion_pro" || demoResp.Data.Companion.CloudSnapshotCount != 14 {
		t.Fatalf("unexpected demo companion summary: %+v", demoResp.Data.Companion)
	}

	// 2. Live Companion Cloud Relay pairing + status + TryLANUpgrade + route.changed event.
	hostKP, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	canonicalStatic := relaytransport.EncodeKey(relayPub)
	syncedAt := time.Date(2026, 12, 13, 19, 45, 0, 0, time.UTC)

	var unavailableMode bool
	var mu sync.Mutex
	apiMux := http.NewServeMux()
	apiMux.HandleFunc("/v0/me", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"account":{"id":"acc_1","email":"dev@example.com"},"actors":[{"id":"act_1","tenant_id":"ten_cb","kind":"human","display_name":"Dev"}]}`))
	})
	apiMux.HandleFunc("/v0/tenants", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tenants":[{"id":"ten_cb","name":"Studio"}]}`))
	})
	apiMux.HandleFunc("/v0/tenants/ten_cb/companion/status", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		unavail := unavailableMode
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if unavail {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"code":"COMPANION_UNAVAILABLE","message":"disabled"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(companion.StatusResponse{
			Mode:          "official",
			EndpointURL:   "https://companion.lingerx.cloud",
			Configured:    true,
			Authenticated: true,
			VaultUnlocked: true,
			SyncEnabled:   true,
			RelayEnabled:  true,
			LastServerSeq: 9,
			LastSyncedAt:  &syncedAt,
			Entitlement: companion.Entitlement{
				State:             "active",
				Plan:              "companion_sync",
				LocalFeaturesFree: true,
				Features:          []string{"sync", "relay"},
			},
			Relay: companion.RelayStatus{
				Enabled:         true,
				RelayURL:        "wss://relay.lingerx.cloud",
				StaticPublicKey: canonicalStatic,
				SPKIPins:        []string{"pin1"},
				Connected:       true,
			},
		})
	})
	apiMux.HandleFunc("/v0/tenants/ten_cb/companion/snapshots", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(companion.SnapshotListResponse{
			Items: []companion.SnapshotSummary{
				{ID: "snap_a", Source: "cloud", Kind: "sync", CreatedAt: syncedAt},
				{ID: "snap_b", Source: "cloud", Kind: "sync", CreatedAt: syncedAt.Add(-time.Hour)},
				{ID: "snap_c", Source: "local", Kind: "manual", CreatedAt: syncedAt.Add(-2 * time.Hour)},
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

	relaySrv := startCorebridgeFakeNoiseGateway(t, hostKP, true, apiMux)
	relayWSS := "wss" + strings.TrimPrefix(relaySrv.URL, "https")
	relayPin := relaytransport.ComputeSPKIPin(relaySrv.Certificate().RawSubjectPublicKeyInfo)

	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1,
		Name:    "Bridge Studio",
		HostKey: relaytransport.EncodeKey(hostKP.Public),
		Invite:  "inv_cb_001",
		Relays: []discovery.RelayEndpoint{{
			ID:              "relay_companion",
			URL:             relayWSS,
			Label:           "LingerX Companion Relay",
			SPKIPins:        []string{relayPin},
			StaticPublicKey: canonicalStatic,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	hostBridge := newFakeHostBridge()
	rt := startCompanionTestRuntime(t, StartConfig{DataDir: t.TempDir()}, hostBridge)
	defer func() { _ = rt.Stop() }()

	pairPayload, _ := json.Marshal(map[string]any{"type": "pair.withRelayUri", "payload": map[string]any{"uri": pairURI}})
	if _, err := rt.Dispatch(pairPayload); err != nil {
		t.Fatalf("pair.withRelayUri: %v", err)
	}

	// Verify core & diagnostics snapshots expose transparent relay route metadata.
	snapRaw, err := rt.Snapshot([]byte(`{"scopes":["core","settings","diagnostics"]}`))
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var snapResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Core        CoreScopeDTO        `json:"core"`
			Settings    SettingsScopeDTO    `json:"settings"`
			Diagnostics DiagnosticsScopeDTO `json:"diagnostics"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snapRaw, &snapResp); err != nil || !snapResp.OK {
		t.Fatalf("unmarshal snapshot: %v (%s)", err, string(snapRaw))
	}
	core := snapResp.Data.Core
	if core.ActiveRouteTier != relaytransport.RouteRelay || core.RelayHost == "" || !core.StaticPublicKeyPinned || !core.SPKIPinned || !core.RelayEncrypted {
		t.Fatalf("core scope missing transparent relay fields: %+v", core)
	}
	if core.RouteDiagnostics == nil || !core.RouteDiagnostics.StaticPublicKeyPinned || !core.RouteDiagnostics.SPKIPinned {
		t.Fatalf("core.RouteDiagnostics mismatch: %+v", core.RouteDiagnostics)
	}
	if snapResp.Data.Diagnostics.RouteDiagnostics == nil || snapResp.Data.Diagnostics.RouteDiagnostics.ActiveTier != relaytransport.RouteRelay {
		t.Fatalf("diagnostics.RouteDiagnostics mismatch: %+v", snapResp.Data.Diagnostics.RouteDiagnostics)
	}

	// Fetch read-only Companion status via settings.companion.status.
	statusRaw, err := rt.Dispatch([]byte(`{"type":"settings.companion.status"}`))
	if err != nil {
		t.Fatalf("settings.companion.status: %v", err)
	}
	var statusResp struct {
		OK   bool                       `json:"ok"`
		Data SettingsCompanionStatusDTO `json:"data"`
	}
	if err := json.Unmarshal(statusRaw, &statusResp); err != nil || !statusResp.OK {
		t.Fatalf("unmarshal companion status: %v (%s)", err, string(statusRaw))
	}
	if statusResp.Data.Companion == nil || statusResp.Data.Companion.Plan != "companion_sync" || statusResp.Data.Companion.CloudSnapshotCount != 2 {
		t.Fatalf("unexpected live companion summary: %+v", statusResp.Data.Companion)
	}
	if !statusResp.Data.RouteDiagnostics.StaticPublicKeyPinned || statusResp.Data.RouteDiagnostics.ActiveTier != relaytransport.RouteRelay {
		t.Fatalf("unexpected companion route diagnostics: %+v", statusResp.Data.RouteDiagnostics)
	}

	// Simulate Companion service disabled (503) -> still returns route diagnostics + UnavailableReason.
	mu.Lock()
	unavailableMode = true
	mu.Unlock()
	unavailRaw, err := rt.Dispatch([]byte(`{"type":"settings.companion.status"}`))
	if err != nil {
		t.Fatalf("settings.companion.status (503): %v", err)
	}
	var unavailResp struct {
		OK   bool                       `json:"ok"`
		Data SettingsCompanionStatusDTO `json:"data"`
	}
	if err := json.Unmarshal(unavailRaw, &unavailResp); err != nil || !unavailResp.OK {
		t.Fatalf("expected graceful OK on 503: %s", string(unavailRaw))
	}
	if unavailResp.Data.UnavailableReason != "COMPANION_UNAVAILABLE" {
		t.Fatalf("UnavailableReason = %q, want COMPANION_UNAVAILABLE", unavailResp.Data.UnavailableReason)
	}

	// Bring a live LAN gateway online and dispatch host.tryLanUpgrade.
	lanSrv := startCorebridgeFakeNoiseGateway(t, hostKP, false, apiMux)
	lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")
	rt.Store().Client().RelayTransport().UpdateEndpoints([]string{lanWS}, nil, nil)

	upgradeRaw, err := rt.Dispatch([]byte(`{"type":"host.tryLanUpgrade"}`))
	if err != nil {
		t.Fatalf("host.tryLanUpgrade: %v", err)
	}
	var upgradeResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Upgraded         bool                            `json:"upgraded"`
			RouteDiagnostics relaytransport.RouteDiagnostics `json:"route_diagnostics"`
		} `json:"data"`
	}
	if err := json.Unmarshal(upgradeRaw, &upgradeResp); err != nil || !upgradeResp.OK || !upgradeResp.Data.Upgraded {
		t.Fatalf("expected host.tryLanUpgrade to succeed: %s", string(upgradeRaw))
	}
	if upgradeResp.Data.RouteDiagnostics.ActiveTier != relaytransport.RouteLAN {
		t.Fatalf("RouteDiagnostics.ActiveTier = %q, want lan", upgradeResp.Data.RouteDiagnostics.ActiveTier)
	}

	// Verify HostBridge received a route.changed event for the LAN upgrade.
	deadline := time.Now().Add(2 * time.Second)
	foundUpgradeEvent := false
	for !foundUpgradeEvent && time.Now().Before(deadline) {
		hostBridge.mu.Lock()
		evs := append([]EventEnvelope(nil), hostBridge.events...)
		hostBridge.mu.Unlock()
		for _, env := range evs {
			if env.Type != "route.changed" {
				continue
			}
			rawData, err := json.Marshal(env.Data)
			if err != nil {
				continue
			}
			var ev relaytransport.RouteEvent
			if json.Unmarshal(rawData, &ev) == nil &&
				ev.Kind == relaytransport.RouteTransitionUpgrade &&
				ev.Reason == "try_lan_upgrade" {
				foundUpgradeEvent = true
				break
			}
		}
		if !foundUpgradeEvent {
			time.Sleep(15 * time.Millisecond)
		}
	}
	if !foundUpgradeEvent {
		t.Fatal("expected HostBridge to receive route.changed try_lan_upgrade event")
	}
}
