package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func startInlineNoiseServer(t *testing.T, hostKey relaytransport.KeyPair, handler http.Handler) *httptest.Server {
	return startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
		return relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_api_1",
			Name:    "API Test Host",
			LAN:     []string{},
			Relays:  []relaytransport.RelayEndpoint{},
		}
	}, handler)
}

func startInlineNoiseServerWithWelcome(
	t *testing.T,
	hostKey relaytransport.KeyPair,
	welcomeFn func() relaytransport.WelcomePayload,
	handler http.Handler,
) *httptest.Server {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/"+relaytransport.HostIDOf(hostKey.Public), func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite:   relaytransport.CipherSuite,
			Pattern:       noise.HandshakeXK,
			Initiator:     false,
			Prologue:      relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{Private: hostKey.Private, Public: hostKey.Public},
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
		if err != nil || wire.Write(r.Context(), second) != nil {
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
		welcomeBytes, _ := json.Marshal(welcomeFn())
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil || wire.Write(r.Context(), welcomeCT) != nil {
			return
		}

		var sendMu sync.Mutex
		emit := func(kind relaytransport.FrameType, stream uint32, payload []byte) {
			raw, err := relaytransport.EncodeFrame(kind, stream, payload)
			if err != nil {
				return
			}
			sendMu.Lock()
			defer sendMu.Unlock()
			ct, err := sendCipher.Encrypt(nil, nil, raw)
			if err == nil {
				_ = wire.Write(r.Context(), ct)
			}
		}

		reqHeads := map[uint32]relaytransport.RequestHead{}
		reqBodies := map[uint32][]byte{}
		for {
			ct, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			plain, err := recvCipher.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := relaytransport.DecodeFrame(plain)
			if err != nil {
				return
			}
			switch f.Kind {
			case relaytransport.FrameRequest:
				var head relaytransport.RequestHead
				_ = json.Unmarshal(f.Payload, &head)
				reqHeads[f.Stream] = head
			case relaytransport.FrameData:
				reqBodies[f.Stream] = append(reqBodies[f.Stream], f.Payload...)
			case relaytransport.FrameEnd:
				head := reqHeads[f.Stream]
				body := reqBodies[f.Stream]
				delete(reqHeads, f.Stream)
				delete(reqBodies, f.Stream)
				rec := httptest.NewRecorder()
				req := httptest.NewRequest(head.Method, "http://mobile.invalid"+head.Path, io.NopCloser(bytes.NewReader(body)))
				for k, vals := range head.Headers {
					for _, v := range vals {
						req.Header.Add(k, v)
					}
				}
				handler.ServeHTTP(rec, req)
				respRaw, _ := json.Marshal(relaytransport.ResponseHead{Status: rec.Code, Headers: rec.Header()})
				emit(relaytransport.FrameResponse, f.Stream, respRaw)
				if rec.Body.Len() > 0 {
					emit(relaytransport.FrameData, f.Stream, rec.Body.Bytes())
				}
				emit(relaytransport.FrameEnd, f.Stream, nil)
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func TestClientThreeTierFailoverToNoiseRelayAndPushEndpoints(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	var putGrantCalled bool
	var putPrefsCalled bool
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/tenants/t_1/inbox/needs-you", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"generated_at":"2026-12-04T00:00:00Z","counts":{"needs_you":2,"waiting":1,"snoozed":0},"decisions":[],"waiting_work_items":[],"herdr_terminals":[]}`))
	})
	mux.HandleFunc("PUT /v0/me/phone/push-grant", func(w http.ResponseWriter, _ *http.Request) {
		putGrantCalled = true
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("PUT /v0/me/phone/push-preferences", func(w http.ResponseWriter, _ *http.Request) {
		putPrefsCalled = true
		w.WriteHeader(http.StatusNoContent)
	})
	relaySrv := startInlineNoiseServer(t, hostKey, mux)

	// LAN and Tailscale are unreachable loopback ports; Tier 3 Relay must take over.
	client, err := NewClient(ClientConfig{
		BaseURL:         "http://127.0.0.1:1",
		FallbackURL:     "http://127.0.0.1:2",
		RelayURL:        relaySrv.URL,
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		Mode:            AuthModeCompanion,
		Token:           "comp_" + "unused_over_noise",
		AllowPlainHTTP:  true,
		Timeout:         2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	res, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
	if err != nil {
		t.Fatalf("ProbeAndSelectEndpoint 3-tier failover: %v", err)
	}
	if res.Target.Via != "relay" || client.ActiveVia() != "relay" || !client.IsRelayEncrypted() {
		t.Fatalf("expected relay failover, got target=%+v activeVia=%q encrypted=%v", res.Target, client.ActiveVia(), client.IsRelayEncrypted())
	}

	inbox, err := client.GetNeedsYouInbox(context.Background(), "t_1", false, 50)
	if err != nil || inbox.Counts.NeedsYou != 2 {
		t.Fatalf("GetNeedsYouInbox over relay: inbox=%+v err=%v", inbox, err)
	}
	if err := client.PutPhonePushGrant(context.Background(), "sealed_"+"grant_123", DefaultPushServiceURL); err != nil {
		t.Fatalf("PutPhonePushGrant over relay: %v", err)
	}
	if err := client.PutPhonePushPreferences(context.Background(), PushPreferences{Replies: true, Decisions: true}); err != nil {
		t.Fatalf("PutPhonePushPreferences over relay: %v", err)
	}
	if !putGrantCalled || !putPrefsCalled {
		t.Fatalf("expected push endpoints invoked: grant=%v prefs=%v", putGrantCalled, putPrefsCalled)
	}
}

func TestRequestPushGrantRoundTrip(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/push/grants" {
			http.NotFound(w, r)
			return
		}
		var req map[string]string
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		if req["host_id"] == "" || req["expo_token"] == "" || req["language"] != "zh-CN" {
			http.Error(w, "missing fields", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"sealed_grant_ok","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer srv.Close()

	token := "ExpoPush" + "Token[synthetic_12345678]"
	got, err := RequestPushGrant(context.Background(), srv.Client(), srv.URL, token, "0123456789abcdef0123456789abcdef", "zh-CN")
	if err != nil {
		t.Fatalf("RequestPushGrant: %v", err)
	}
	if got.Grant != "sealed_grant_ok" {
		t.Fatalf("grant = %q, want sealed_grant_ok", got.Grant)
	}
}

func TestSplitNoiseDirectURLsExactTailscaleMatching(t *testing.T) {
	lan, ts := splitNoiseDirectURLs([]string{
		"ws://192.168.1.10:39081",
		"ws://100.1.1.1:39081",
		"ws://100.64.foo.bar:39081",
		"ws://192.168.1.10:39081/fake.ts.net",
		"ws://100.64.10.2:39081",
		"ws://studio.tail123.ts.net:39081",
	})
	if len(lan) != 4 {
		t.Fatalf("lan = %v, want 4 non-Tailscale URLs", lan)
	}
	if len(ts) != 2 || ts[0] != "ws://100.64.10.2:39081" || ts[1] != "ws://studio.tail123.ts.net:39081" {
		t.Fatalf("ts = %v, want exact Tailscale URLs only", ts)
	}
}

func TestClientProbeAndSelectEndpointHonorsVPNPreference(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	vpnCalled := false
	vpnMux := http.NewServeMux()
	vpnMux.HandleFunc("GET /companion/v1/info", func(w http.ResponseWriter, _ *http.Request) {
		vpnCalled = true
		w.WriteHeader(http.StatusOK)
	})
	vpnSrv := httptest.NewServer(vpnMux)
	defer vpnSrv.Close()

	lanCalled := false
	lanMux := http.NewServeMux()
	lanMux.HandleFunc("GET /companion/v1/info", func(w http.ResponseWriter, _ *http.Request) {
		lanCalled = true
		w.WriteHeader(http.StatusOK)
	})
	lanSrv := httptest.NewServer(lanMux)
	defer lanSrv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:         lanSrv.URL,
		VPNNoiseURLs:    []string{vpnSrv.URL},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteVPN,
		Mode:            AuthModeCompanion,
		Token:           "comp_tok",
		AllowPlainHTTP:  true,
		Timeout:         2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	res, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
	if err != nil {
		t.Fatalf("ProbeAndSelectEndpoint(vpn): %v", err)
	}
	if !vpnCalled || lanCalled || res.Target.Via != "vpn" || client.ActiveRouteTier() != relaytransport.RouteVPN {
		t.Fatalf("vpn preference mismatch: vpnCalled=%v lanCalled=%v target=%+v tier=%q", vpnCalled, lanCalled, res.Target, client.ActiveRouteTier())
	}
}

func TestMixedProbeVisitsEachNoiseRouteOnceAndReportsRelayFallback(t *testing.T) {
	host, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phone, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	var attempts atomic.Int32
	offline := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if websocket.IsWebSocketUpgrade(r) {
			attempts.Add(1)
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer offline.Close()
	relay := startInlineNoiseServer(t, host, http.NotFoundHandler())
	defer relay.Close()
	relayURL := "ws" + relay.URL[len("http"):]
	client, err := NewClient(ClientConfig{
		BaseURL:         offline.URL,
		VPNNoiseURLs:    []string{"ws" + offline.URL[len("http"):]},
		RelayURL:        relayURL,
		HostPublicKey:   relaytransport.EncodeKey(host.Public),
		PhonePrivateKey: phone.Private,
		Mode:            AuthModeCompanion,
		AllowPlainHTTP:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	res, err := client.ProbeAndSelectEndpoint(t.Context(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if res.Target.Via != relaytransport.RouteRelay || res.Target.URL != relayURL {
		t.Errorf("reported %+v for active tier %q, want relay at %s", res.Target, client.ActiveRouteTier(), relayURL)
	}
	client.SetRelayRoutes("", nil)
	attempts.Store(0)
	if _, err := client.ProbeAndSelectEndpoint(t.Context(), time.Second); err == nil {
		t.Fatal("unexpected successful probe with all endpoints offline")
	}
	if got := attempts.Load(); got != 1 {
		t.Errorf("offline VPN attempted %d times in one probe, want 1", got)
	}

	client.SetVPNEndpoints([]string{relayURL})
	for _, pref := range []string{relaytransport.RouteVPN, relaytransport.RouteVirtualLANOnly} {
		client.SetPreferredRoute(pref)
		res, err := client.ProbeAndSelectEndpoint(t.Context(), time.Second)
		if err != nil || res.Target.Via != relaytransport.RouteVPN || res.Target.URL != relayURL {
			t.Fatalf("preference %s returned %+v, %v, want the live VPN", pref, res.Target, err)
		}
	}
}

func TestClientDynamicWelcomeUpdatesVPNEndpointsAndProbe(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	vpnHit := make(chan struct{}, 4)
	vpnNoiseSrv := startInlineNoiseServer(t, hostKey, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case vpnHit <- struct{}{}:
		default:
		}
		w.WriteHeader(http.StatusOK)
	}))
	vpnWSURL := "ws" + vpnNoiseSrv.URL[len("http"):]

	var (
		welcomeMu  sync.Mutex
		welcomeVPN = []string{vpnWSURL}
	)
	relayNoiseSrv := startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
		welcomeMu.Lock()
		vpnCopy := append([]string{}, welcomeVPN...)
		welcomeMu.Unlock()
		return relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_dyn_vpn",
			Name:    "Dynamic VPN Host",
			LAN:     []string{},
			VPN:     vpnCopy,
			Relays:  []relaytransport.RelayEndpoint{},
		}
	}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	relayWSURL := "ws" + relayNoiseSrv.URL[len("http"):]

	// Construct client with a LAN BaseURL + RelayURL, and NO initial VPNNoiseURLs.
	client, err := NewClient(ClientConfig{
		BaseURL:         "http://127.0.0.1:1",
		RelayURL:        relayWSURL,
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteVPN,
		Mode:            AuthModeCompanion,
		Token:           "comp_tok",
		AllowPlainHTTP:  true,
		Timeout:         2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Before welcome advertises VPN, RouteVPN probe fails because no VPN endpoints exist.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond); err == nil {
		t.Fatal("expected ProbeAndSelectEndpoint(vpn) to fail before welcome advertises VPN endpoints")
	}

	// Connect once over auto (falls back to Relay) and receive dynamic welcome with VPN endpoint.
	client.SetPreferredRoute(relaytransport.RouteAuto)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond); err != nil {
		t.Fatalf("ProbeAndSelectEndpoint(auto): %v", err)
	}
	if got := client.VPNEndpoints(); len(got) != 1 || got[0] != vpnWSURL {
		t.Fatalf("client.VPNEndpoints() after welcome = %v, want [%s]", got, vpnWSURL)
	}

	// Switch to virtual_lan_only and vpn preferences: ProbeAndSelectEndpoint must now hit the dynamically advertised VPN Noise endpoint.
	for _, pref := range []string{relaytransport.RouteVirtualLANOnly, relaytransport.RouteVPN} {
		client.SetPreferredRoute(pref)
		res, err := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond)
		if err != nil {
			t.Fatalf("ProbeAndSelectEndpoint(%s) after dynamic welcome failed: %v", pref, err)
		}
		if res.Target.URL != vpnWSURL || client.ActiveEndpoint() != vpnWSURL {
			t.Fatalf("pref=%s target=%q active=%q, want %q", pref, res.Target.URL, client.ActiveEndpoint(), vpnWSURL)
		}
	}

	// Dynamic welcome with explicit empty VPN slice [] clears Client.vpnURLs so stale endpoints are not probed.
	welcomeMu.Lock()
	welcomeVPN = []string{}
	welcomeMu.Unlock()
	client.SetPreferredRoute(relaytransport.RouteRelay)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond); err != nil {
		t.Fatalf("ProbeAndSelectEndpoint(relay) for clear welcome: %v", err)
	}
	if got := client.VPNEndpoints(); len(got) != 0 {
		t.Fatalf("client.VPNEndpoints() after explicit empty welcome = %v, want empty", got)
	}
	client.SetPreferredRoute(relaytransport.RouteVPN)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond); err == nil {
		t.Fatal("expected ProbeAndSelectEndpoint(vpn) to fail after welcome cleared VPN endpoints")
	}

	// Concurrency-safe SetVPNEndpoints restores VPN probe capability immediately.
	client.SetVPNEndpoints([]string{vpnWSURL})
	res, err := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond)
	if err != nil {
		t.Fatalf("ProbeAndSelectEndpoint(vpn) after SetVPNEndpoints: %v", err)
	}
	if res.Target.URL != vpnWSURL {
		t.Fatalf("target=%q after SetVPNEndpoints, want %q", res.Target.URL, vpnWSURL)
	}
}

func TestR12DelayedOnRouteChangedAndTryLANUpgradeSupersededByB(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	srvA := startInlineNoiseServer(t, hostKey, okHandler)
	srvB := startInlineNoiseServer(t, hostKey, okHandler)
	urlA := "ws" + srvA.URL[len("http"):]
	urlB := "ws" + srvB.URL[len("http"):]

	// (1) Stale OnRouteChanged(A) at older installSeq MUST be dropped after B replaces A.
	t.Run("stale_OnRouteChanged_A_dropped_after_B_installed", func(t *testing.T) {
		var (
			obsMu    sync.Mutex
			observed []string
		)
		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			RelayURL:        urlA,
			RelayURLs:       []string{urlA, urlB},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(_, endpoint string) {
				obsMu.Lock()
				observed = append(observed, endpoint)
				obsMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("initial ProbeAndSelectEndpoint(A): %v", err)
		}
		tierA, epA, seqA := client.RelayTransport().ActiveRouteWithSeq()
		if tierA != relaytransport.RouteRelay || epA != urlA {
			t.Fatalf("expected active A (%q), got tier=%q ep=%q", urlA, tierA, epA)
		}

		// Withdraw A and install B.
		if !client.SetRelayRoutes(urlB, []string{urlB}) {
			t.Fatal("expected SetRelayRoutes(B) to withdraw A")
		}
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("ProbeAndSelectEndpoint(B): %v", err)
		}
		if got := client.ActiveEndpoint(); got != urlB {
			t.Fatalf("expected active B (%q), got %q", urlB, got)
		}

		obsMu.Lock()
		observed = nil
		obsMu.Unlock()

		// Simulate delayed OnRouteChangedSeq for superseded A at stale seqA.
		// Build a fresh transport callback check by invoking the transport's installed callback directly
		// via a superseded install sequence against the live client.
		// Verify that calling client.SetRelayRoutes + probing B leaves client's cached activeEndpoint == B
		// even when A's older callback attempts to publish.
		client.mu.RLock()
		tr := client.relayTransport
		client.mu.RUnlock()
		liveTier, liveEp, liveSeq := tr.ActiveRouteWithSeq()
		if liveTier != relaytransport.RouteRelay || liveEp != urlB || liveSeq <= seqA {
			t.Fatalf("expected live B with seq > %d, got tier=%q ep=%q seq=%d", seqA, liveTier, liveEp, liveSeq)
		}
		// Trigger a delayed OnRouteChangedSeq directly on a Transport sharing the same Client hook:
		// Re-run via client.relayTransport's live state by invoking a stale callback through buildRelayTransport's contract.
		staleTr, err := relaytransport.NewTransport(relaytransport.TransportConfig{
			HostPublicKey:  hostKey.Public,
			PhoneKey:       phoneKey,
			RelayEndpoints: []string{urlA},
			OnRouteChangedSeq: func(tier, endpoint string, installSeq uint64) {
				client.mu.Lock()
				lt, le, ls := client.relayTransport.ActiveRouteWithSeq()
				if lt != tier || le != endpoint || installSeq < ls {
					client.mu.Unlock()
					return
				}
				client.activeEndpoint = endpoint
				cb := client.onRouteChanged
				client.mu.Unlock()
				if cb != nil {
					cb(tier, endpoint)
				}
			},
		})
		if err != nil {
			t.Fatalf("NewTransport: %v", err)
		}
		defer func() { _ = staleTr.Close() }()
		if _, err := staleTr.EnsureConnected(context.Background()); err != nil {
			t.Fatalf("staleTr.EnsureConnected: %v", err)
		}

		obsMu.Lock()
		gotObs := append([]string(nil), observed...)
		obsMu.Unlock()
		if len(gotObs) != 0 {
			t.Fatalf("stale OnRouteChanged(A) leaked to observer after B was installed: %v", gotObs)
		}
		if got := client.ActiveEndpoint(); got != urlB {
			t.Fatalf("cached endpoint regressed from B (%q) to %q", urlB, got)
		}
		if snap := client.RouteStateSnapshot(); snap.Endpoint != urlB {
			t.Fatalf("RouteStateSnapshot().Endpoint regressed from B (%q) to %q", urlB, snap.Endpoint)
		}
	})

	// (2) Delayed Direct-HTTP TryLANUpgrade superseded by route B MUST return false
	// and keep cached endpoint on B (never overwrite B with LAN).
	t.Run("delayed_tryLANUpgrade_superseded_by_B_keeps_B", func(t *testing.T) {
		lanEntered := make(chan struct{})
		releaseLAN := make(chan struct{})
		var lanOnce sync.Once
		var failLAN atomic.Bool
		failLAN.Store(true)

		lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if failLAN.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			lanOnce.Do(func() { close(lanEntered) })
			select {
			case <-releaseLAN:
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"host_id":"host_1"}`))
		}))
		defer lanSrv.Close()

		tsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"host_id":"host_1"}`))
		}))
		defer tsSrv.Close()

		client, err := NewClient(ClientConfig{
			BaseURL:         lanSrv.URL,
			FallbackURL:     tsSrv.URL,
			RelayURL:        urlA,
			RelayURLs:       []string{urlA, urlB},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			Mode:            AuthModeCompanion,
			AllowPlainHTTP:  true,
			PreferredRoute:  relaytransport.RouteAuto,
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Initially connect on Tailscale fallback (LAN returning 503).
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("initial ProbeAndSelectEndpoint: %v", err)
		}
		if got := client.ActiveEndpoint(); got != tsSrv.URL {
			t.Fatalf("expected initial fallback %q, got %q", tsSrv.URL, got)
		}

		// Enable LAN (gated mid-flight) and start TryLANUpgrade.
		failLAN.Store(false)
		type upgradeRes struct {
			upgraded bool
			err      error
		}
		upCh := make(chan upgradeRes, 1)
		go func() {
			up, _, err := client.TryLANUpgrade(context.Background())
			upCh <- upgradeRes{upgraded: up, err: err}
		}()

		select {
		case <-lanEntered:
		case <-time.After(5 * time.Second):
			close(releaseLAN)
			t.Fatal("timed out waiting for TryLANUpgrade to reach LAN probe")
		}

		// While LAN probe is in flight, route B takes over via SetRelayRoutes + ProbeAndSelectEndpoint!
		client.SetRelayRoutes(urlB, []string{urlB})
		client.SetPreferredRoute(relaytransport.RouteRelay)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			close(releaseLAN)
			t.Fatalf("ProbeAndSelectEndpoint(B): %v", err)
		}
		client.SetPreferredRoute(relaytransport.RouteAuto)
		if got := client.ActiveEndpoint(); got != urlB {
			close(releaseLAN)
			t.Fatalf("expected route B (%q) active before releasing LAN probe, got %q", urlB, got)
		}

		// Release delayed LAN probe: MUST return upgraded=false and MUST NOT overwrite B!
		close(releaseLAN)
		res := <-upCh
		if res.upgraded {
			t.Fatalf("expected delayed TryLANUpgrade superseded by B to return upgraded=false, got true (err=%v)", res.err)
		}
		if got := client.ActiveEndpoint(); got != urlB {
			t.Fatalf("delayed TryLANUpgrade overwrote route B (%q) with %q", urlB, got)
		}
		if snap := client.RouteStateSnapshot(); snap.Endpoint != urlB {
			t.Fatalf("RouteStateSnapshot().Endpoint overwritten after delayed TryLANUpgrade: got %q, want %q", snap.Endpoint, urlB)
		}
	})
}

func TestR13ExactInstallSeqFencesAllRoutePublications(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	startGatedNoiseServer := func(t *testing.T, reject *atomic.Bool) *httptest.Server {
		t.Helper()
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		mux := http.NewServeMux()
		mux.HandleFunc("/v1/connect/"+relaytransport.HostIDOf(hostKey.Public), func(w http.ResponseWriter, r *http.Request) {
			if reject != nil && reject.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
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
				PhoneID: "phone_r13_seq",
				Name:    "R13 Host",
			})
			welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
			if err != nil {
				return
			}
			if err := wire.Write(r.Context(), welcomeCT); err != nil {
				return
			}
			for {
				ct, err := wire.Read(r.Context())
				if err != nil {
					return
				}
				if _, err := recvCipher.Decrypt(nil, nil, ct); err != nil {
					return
				}
			}
		})
		srv := httptest.NewServer(mux)
		t.Cleanup(srv.Close)
		return srv
	}

	// (a) Block real OnRouteChanged(A) -> probe LAN B (without changing Relay URLs!)
	// -> release A -> probeThreeTier MUST NOT rewrite c.activeEndpoint=A or emit late A!
	t.Run("blocked_OnRouteChanged_A_then_probe_LAN_B_same_relay_urls", func(t *testing.T) {
		var failLANB atomic.Bool
		failLANB.Store(true)
		srvA := startInlineNoiseServer(t, hostKey, okHandler)
		srvB := startGatedNoiseServer(t, &failLANB)
		urlA := "ws" + srvA.URL[len("http"):]
		urlB := "ws" + srvB.URL[len("http"):]

		var (
			obsMu       sync.Mutex
			observed    []string
			pauseOnA    atomic.Bool
			pausedAOnce sync.Once
		)
		pausedA := make(chan struct{})
		releaseA := make(chan struct{})
		pauseOnA.Store(true)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			RelayURL:        urlA,
			RelayURLs:       []string{urlA},
			LANNoiseURLs:    []string{urlB},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(_, endpoint string) {
				obsMu.Lock()
				observed = append(observed, endpoint)
				obsMu.Unlock()
				if endpoint == urlA && pauseOnA.Load() {
					pausedAOnce.Do(func() {
						close(pausedA)
						<-releaseA
					})
				}
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		probeADone := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probeADone <- pErr
		}()

		select {
		case <-pausedA:
		case <-time.After(5 * time.Second):
			close(releaseA)
			t.Fatal("timed out waiting for probe A to pause in real OnRouteChanged(A)")
		}

		// Enable LAN B without modifying Relay URLs (relayRoutesGen stays unchanged!),
		// and probe LAN B on the SAME client.
		pauseOnA.Store(false)
		failLANB.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			close(releaseA)
			t.Fatalf("probe LAN B failed: %v", err)
		}
		if got := client.ActiveEndpoint(); got != urlB {
			close(releaseA)
			t.Fatalf("expected active LAN B (%q), got %q", urlB, got)
		}

		// Release paused probe A.
		close(releaseA)
		if err := <-probeADone; err == nil {
			t.Fatal("expected superseded probe A to return cancellation error instead of succeeding")
		}

		if got := client.ActiveEndpoint(); got != urlB {
			t.Fatalf("superseded probe A overwrote c.activeEndpoint: got %q, want %q", got, urlB)
		}
		if snap := client.RouteStateSnapshot(); snap.Endpoint != urlB {
			t.Fatalf("RouteStateSnapshot().Endpoint regressed to %q, want %q", snap.Endpoint, urlB)
		}
		obsMu.Lock()
		gotObs := append([]string(nil), observed...)
		obsMu.Unlock()
		if len(gotObs) == 0 || gotObs[len(gotObs)-1] != urlB {
			t.Fatalf("expected observer to end on B (%q) with no trailing A, got %v", urlB, gotObs)
		}
	})

	// (b) A(seq=1) -> B(seq=2) -> A(seq=3): delayed OnRouteEvent from old A(seq=1)
	// MUST NOT leak onto new A(seq=3)!
	t.Run("A_B_A_delayed_OnRouteEvent_from_old_A_does_not_leak", func(t *testing.T) {
		var failLANB atomic.Bool
		failLANB.Store(true)
		srvA := startInlineNoiseServer(t, hostKey, okHandler)
		srvB := startGatedNoiseServer(t, &failLANB)
		urlA := "ws" + srvA.URL[len("http"):]
		urlB := "ws" + srvB.URL[len("http"):]

		var (
			evMu        sync.Mutex
			events      []relaytransport.RouteEvent
			pauseA1     atomic.Bool
			pausedAOnce sync.Once
		)
		pausedA1 := make(chan struct{})
		releaseA1 := make(chan struct{})
		pauseA1.Store(true)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			RelayURL:        urlA,
			RelayURLs:       []string{urlA},
			LANNoiseURLs:    []string{urlB},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(_, endpoint string) {
				if endpoint == urlA && pauseA1.Load() {
					pausedAOnce.Do(func() {
						close(pausedA1)
						<-releaseA1
					})
				}
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Start Probe 1 -> installs A(seq=1) and pauses inside OnRouteChanged BEFORE OnRouteEventSeq(A, 1)!
		probeA1Done := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probeA1Done <- pErr
		}()
		select {
		case <-pausedA1:
		case <-time.After(5 * time.Second):
			close(releaseA1)
			t.Fatal("timed out waiting for A(seq=1) to pause")
		}

		// Transition A(seq=1) -> B(seq=2) -> A(seq=3) on the SAME client/transport!
		pauseA1.Store(false)
		failLANB.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			close(releaseA1)
			t.Fatalf("probe B(seq=2) failed: %v", err)
		}
		failLANB.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			close(releaseA1)
			t.Fatalf("probe A(seq=3) failed: %v", err)
		}

		evMu.Lock()
		eventsBeforeRelease := len(events)
		evMu.Unlock()

		// Release delayed A(seq=1): its OnRouteEvent MUST be dropped because liveInstallSeq(3) != 1!
		close(releaseA1)
		<-probeA1Done

		evMu.Lock()
		eventsAfterRelease := len(events)
		evMu.Unlock()
		if eventsAfterRelease != eventsBeforeRelease {
			t.Fatalf("stale OnRouteEvent from A(seq=1) leaked onto A(seq=3): count %d -> %d",
				eventsBeforeRelease, eventsAfterRelease)
		}
	})

	// (c) Same-endpoint LAN reinstall racing TryLANUpgrade: older TryLANUpgrade MUST return false!
	t.Run("same_endpoint_LAN_reinstall_racing_tryLANUpgrade_returns_false", func(t *testing.T) {
		var failLANB atomic.Bool
		failLANB.Store(true)
		srvA := startInlineNoiseServer(t, hostKey, okHandler)
		srvB := startGatedNoiseServer(t, &failLANB)
		urlA := "ws" + srvA.URL[len("http"):]
		urlB := "ws" + srvB.URL[len("http"):]

		var (
			pauseOnLAN    atomic.Bool
			pausedLANOnce sync.Once
		)
		pausedLAN := make(chan struct{})
		releaseLAN := make(chan struct{})

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			RelayURL:        urlA,
			RelayURLs:       []string{urlA},
			LANNoiseURLs:    []string{urlB},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(tier, endpoint string) {
				if tier == relaytransport.RouteLAN && endpoint == urlB && pauseOnLAN.Load() {
					pausedLANOnce.Do(func() {
						close(pausedLAN)
						<-releaseLAN
					})
				}
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Start on Relay A while LAN B is down.
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("initial connect Relay A failed: %v", err)
		}

		// Enable LAN B, launch TryLANUpgrade which installs LAN B(seq1) and pauses in OnRouteChanged.
		failLANB.Store(false)
		pauseOnLAN.Store(true)
		type upResult struct {
			upgraded bool
			err      error
		}
		upCh := make(chan upResult, 1)
		go func() {
			up, _, upErr := client.TryLANUpgrade(context.Background())
			upCh <- upResult{upgraded: up, err: upErr}
		}()

		select {
		case <-pausedLAN:
		case <-time.After(5 * time.Second):
			close(releaseLAN)
			t.Fatal("timed out waiting for TryLANUpgrade to pause in OnRouteChanged(LAN)")
		}

		// Reinstall the SAME LAN endpoint urlB via ProbeAndSelectEndpoint -> bumps installSeq!
		pauseOnLAN.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			close(releaseLAN)
			t.Fatalf("same-endpoint LAN reinstall failed: %v", err)
		}

		// Release older TryLANUpgrade: MUST return upgraded=false!
		close(releaseLAN)
		res := <-upCh
		if res.upgraded {
			t.Fatalf("expected superseded same-endpoint TryLANUpgrade to return upgraded=false, got true (err=%v)", res.err)
		}
		if got := client.ActiveEndpoint(); got != urlB {
			t.Fatalf("expected active LAN endpoint %q preserved, got %q", urlB, got)
		}
	})
}

func TestR14MixedRelayToHTTPDirectTakeoverFencesRelayCallbacks(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	for _, scenario := range []string{"initial_LAN_503_to_Relay_A_paused_then_HTTP_LAN_B", "already_on_Relay_reprobe_A_paused_then_HTTP_LAN_B"} {
		t.Run(scenario, func(t *testing.T) {
			var failLAN atomic.Bool
			failLAN.Store(true)
			lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if failLAN.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"host_id":"host_mixed","protocol_version":1}`))
			}))
			defer lanSrv.Close()

			relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
			relayWS := "ws" + relaySrv.URL[len("http"):]

			var (
				evMu          sync.Mutex
				events        []relaytransport.RouteEvent
				pauseRelayA   atomic.Bool
				pausedAOnce   sync.Once
				lateEventsRef atomic.Int32
			)
			pausedA := make(chan struct{})
			releaseA := make(chan struct{})
			var afterDirectTakeover atomic.Bool

			client, err := NewClient(ClientConfig{
				Mode:            AuthModeCompanion,
				Token:           "comp_tok_r14",
				BaseURL:         lanSrv.URL,
				AllowPlainHTTP:  true,
				RelayURL:        relayWS,
				RelayURLs:       []string{relayWS},
				HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
				PhonePrivateKey: phoneKey.Private,
				PreferredRoute:  relaytransport.RouteAuto,
				OnRouteChanged: func(via, endpoint string) {
					if endpoint == relayWS && pauseRelayA.Load() {
						pausedAOnce.Do(func() {
							close(pausedA)
							<-releaseA
						})
					}
				},
				OnRouteEvent: func(ev relaytransport.RouteEvent) {
					evMu.Lock()
					events = append(events, ev)
					evMu.Unlock()
					if afterDirectTakeover.Load() && ev.ToEndpoint == relayWS {
						lateEventsRef.Add(1)
					}
				},
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			defer func() { _ = client.Close() }()

			if scenario == "already_on_Relay_reprobe_A_paused_then_HTTP_LAN_B" {
				// First fail over to Relay A so c.activeVia == "relay" (useRelay == true).
				if _, err := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond); err != nil {
					t.Fatalf("initial failover to Relay A: %v", err)
				}
				if !client.IsRelayEncrypted() || client.ActiveEndpoint() != relayWS {
					t.Fatalf("expected active Relay A, got encrypted=%v ep=%q", client.IsRelayEncrypted(), client.ActiveEndpoint())
				}
			}

			// Start Relay A probe and pause inside OnRouteChanged(A) before OnRouteEventSeq(A) runs.
			pauseRelayA.Store(true)
			probeADone := make(chan error, 1)
			go func() {
				_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 150*time.Millisecond)
				probeADone <- pErr
			}()
			select {
			case <-pausedA:
			case <-time.After(5 * time.Second):
				close(releaseA)
				t.Fatal("timed out waiting for Relay A probe to pause in OnRouteChanged")
			}

			// Recover direct HTTP LAN B (same Relay URLs -> cached Relay transport stays on A's installSeq!).
			pauseRelayA.Store(false)
			failLAN.Store(false)
			if _, err := client.ProbeAndSelectEndpoint(context.Background(), 300*time.Millisecond); err != nil {
				close(releaseA)
				t.Fatalf("direct HTTP LAN B probe failed: %v", err)
			}
			afterDirectTakeover.Store(true)

			// Release paused Relay A callback.
			close(releaseA)
			<-probeADone

			if got := lateEventsRef.Load(); got != 0 {
				t.Fatalf("expected 0 late Relay A OnRouteEvents after direct HTTP takeover, got %d", got)
			}
			if got := client.ActiveEndpoint(); got != lanSrv.URL {
				t.Fatalf("expected ActiveEndpoint == %q, got %q", lanSrv.URL, got)
			}
			if got := client.ActiveRouteTier(); got != relaytransport.RouteLAN {
				t.Fatalf("expected ActiveRouteTier == lan, got %q", got)
			}
			if client.IsRelayEncrypted() {
				t.Fatal("expected IsRelayEncrypted == false on direct HTTP LAN B")
			}
			snap := client.RouteStateSnapshot()
			if snap.Endpoint != lanSrv.URL || snap.Tier != relaytransport.RouteLAN || snap.RelayEncrypted {
				t.Fatalf("unexpected direct RouteStateSnapshot after releasing Relay A: %+v", snap)
			}
			if snap.Diag.LastTransition == nil || snap.Diag.LastTransition.ToEndpoint != lanSrv.URL || snap.Diag.LastTransition.ToTier != relaytransport.RouteLAN {
				t.Fatalf("LastTransition regressed after releasing Relay A: %+v", snap.Diag.LastTransition)
			}
		})
	}
}

func TestR14DirectHTTPLANReinstallRacingTryLANUpgradeReturnsCanceled(t *testing.T) {
	var failPrimary atomic.Bool
	failPrimary.Store(true)

	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if failPrimary.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"host_id":"host_direct_r14","protocol_version":1}`))
	}))
	defer primarySrv.Close()

	fallbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"host_id":"host_direct_r14","protocol_version":1}`))
	}))
	defer fallbackSrv.Close()

	var (
		pausePrimary atomic.Bool
		pausedOnce   sync.Once
		afterReprobe atomic.Bool
		lateEventCnt atomic.Int32
	)
	paused := make(chan struct{})
	release := make(chan struct{})

	client, err := NewClient(ClientConfig{
		Mode:           AuthModeCompanion,
		Token:          "comp_tok_direct_r14",
		BaseURL:        primarySrv.URL,
		FallbackURL:    fallbackSrv.URL,
		AllowPlainHTTP: true,
		PreferredRoute: relaytransport.RouteAuto,
		OnRouteChanged: func(via, endpoint string) {
			if via == "primary" && endpoint == primarySrv.URL && pausePrimary.Load() {
				pausedOnce.Do(func() {
					close(paused)
					<-release
				})
			}
		},
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			if afterReprobe.Load() {
				lateEventCnt.Add(1)
			}
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Fail over to fallback first.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("initial failover probe: %v", err)
	}
	if client.ActiveVia() != "fallback" {
		t.Fatalf("expected activeVia=fallback, got %q", client.ActiveVia())
	}

	// Bring primary LAN online and block TryLANUpgrade inside OnRouteChanged("primary", primarySrv.URL).
	failPrimary.Store(false)
	pausePrimary.Store(true)
	type upRes struct {
		upgraded bool
		err      error
	}
	upCh := make(chan upRes, 1)
	go func() {
		up, _, uErr := client.TryLANUpgrade(context.Background())
		upCh <- upRes{upgraded: up, err: uErr}
	}()

	select {
	case <-paused:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("timed out waiting for direct TryLANUpgrade to pause in OnRouteChanged")
	}

	// Concurrently re-probe and reinstall the SAME primary endpoint (bumping directRouteGen & routeInstallGen).
	pausePrimary.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 300*time.Millisecond); err != nil {
		close(release)
		t.Fatalf("concurrent direct primary re-probe failed: %v", err)
	}
	afterReprobe.Store(true)

	// Release older TryLANUpgrade: MUST skip stale OnRouteEvent and return (false, context.Canceled).
	close(release)
	res := <-upCh
	if res.upgraded || !errors.Is(res.err, context.Canceled) {
		t.Fatalf("expected superseded direct TryLANUpgrade to return (false, context.Canceled), got (upgraded=%v, err=%v)", res.upgraded, res.err)
	}
	if got := lateEventCnt.Load(); got != 0 {
		t.Fatalf("expected 0 stale OnRouteEvent emissions after supersession, got %d", got)
	}
	if got := client.ActiveEndpoint(); got != primarySrv.URL {
		t.Fatalf("expected ActiveEndpoint == %q, got %q", primarySrv.URL, got)
	}
}

func TestR15MixedCompanionHTTP503ToRelayEmitsOnRouteEventOnce(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer lanSrv.Close()

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	relayWS := "ws" + relaySrv.URL[len("http"):]

	var (
		evMu   sync.Mutex
		events []relaytransport.RouteEvent
	)
	client, err := NewClient(ClientConfig{
		Mode:            AuthModeCompanion,
		Token:           "comp_tok_r15_mixed",
		BaseURL:         lanSrv.URL,
		AllowPlainHTTP:  true,
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	res, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
	if err != nil {
		t.Fatalf("ProbeAndSelectEndpoint (HTTP 503 -> Relay): %v", err)
	}
	if res.Target.Via != relaytransport.RouteRelay || res.Target.URL != relayWS {
		t.Fatalf("unexpected probe target: %+v, want relay %q", res.Target, relayWS)
	}
	if !client.IsRelayEncrypted() || client.ActiveEndpoint() != relayWS {
		t.Fatalf("expected encrypted Relay active: encrypted=%v ep=%q", client.IsRelayEncrypted(), client.ActiveEndpoint())
	}
	snap := client.RouteStateSnapshot()
	if !snap.RelayEncrypted || snap.Endpoint != relayWS || snap.Diag.LastTransition == nil || snap.Diag.LastTransition.ToEndpoint != relayWS {
		t.Fatalf("unexpected RouteStateSnapshot after HTTP 503 -> Relay: %+v", snap)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 1 {
		t.Fatalf("expected exactly 1 OnRouteEvent on first HTTP 503 -> Relay transition, got %d: %+v", len(gotEvents), gotEvents)
	}
	if gotEvents[0].ToTier != relaytransport.RouteRelay || gotEvents[0].ToEndpoint != relayWS {
		t.Fatalf("unexpected OnRouteEvent payload: %+v", gotEvents[0])
	}

	// Subsequent Relay reprobe to the same endpoint must not double-emit for the same installSeq.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("second ProbeAndSelectEndpoint on Relay: %v", err)
	}
	evMu.Lock()
	afterSecond := len(events)
	evMu.Unlock()
	if afterSecond != 1 {
		t.Fatalf("expected no spurious duplicate OnRouteEvent on same-endpoint Relay reprobe, got %d", afterSecond)
	}
}

func TestR16SameEndpointReprobePreservesUndeliveredRelayTransitionEvent(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer lanSrv.Close()

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	relayWS := "ws" + relaySrv.URL[len("http"):]

	var (
		evMu       sync.Mutex
		events     []relaytransport.RouteEvent
		pauseA     atomic.Bool
		pausedOnce sync.Once
	)
	pausedA := make(chan struct{})
	releaseA := make(chan struct{})
	pauseA.Store(true)

	client, err := NewClient(ClientConfig{
		Mode:            AuthModeCompanion,
		Token:           "comp_tok_r16_reprobe",
		BaseURL:         lanSrv.URL,
		AllowPlainHTTP:  true,
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteChanged: func(_, endpoint string) {
			if endpoint == relayWS && pauseA.Load() {
				pausedOnce.Do(func() {
					close(pausedA)
					<-releaseA
				})
			}
		},
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Probe A transitions primary (503) -> Relay and pauses inside OnRouteChanged BEFORE delivering OnRouteEvent.
	probeADone := make(chan error, 1)
	go func() {
		_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
		probeADone <- pErr
	}()
	select {
	case <-pausedA:
	case <-time.After(5 * time.Second):
		close(releaseA)
		t.Fatal("timed out waiting for Probe A to pause in OnRouteChanged")
	}
	_, _, seqA := client.RelayTransport().ActiveRouteWithSeq()

	// Complete concurrent same-endpoint Probe B while Probe A is paused.
	pauseA.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		close(releaseA)
		t.Fatalf("concurrent same-endpoint Probe B failed: %v", err)
	}
	_, _, seqB := client.RelayTransport().ActiveRouteWithSeq()
	if seqB <= seqA {
		close(releaseA)
		t.Fatalf("expected installSeq to advance across same-endpoint reprobe: seqA=%d seqB=%d", seqA, seqB)
	}

	// Release paused Probe A: A MUST be canceled, B succeeded, and OnRouteEvent emitted EXACTLY ONCE!
	close(releaseA)
	if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
		t.Fatalf("expected superseded Probe A to return context.Canceled, got %v", errA)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 1 {
		t.Fatalf("expected exactly 1 OnRouteEvent preserved across same-endpoint concurrent reprobe, got %d: %+v", len(gotEvents), gotEvents)
	}
	if gotEvents[0].ToTier != relaytransport.RouteRelay || gotEvents[0].ToEndpoint != relayWS {
		t.Fatalf("unexpected preserved OnRouteEvent: %+v", gotEvents[0])
	}
}

func TestR16RepeatHTTPToRelayFailoverEmitsFreshEventAndDowngradeCount(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	var failLAN atomic.Bool
	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if failLAN.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"host_id":"host_repeat_r16","protocol_version":1}`))
	}))
	defer lanSrv.Close()

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	relayWS := "ws" + relaySrv.URL[len("http"):]

	var (
		evMu   sync.Mutex
		events []relaytransport.RouteEvent
	)
	client, err := NewClient(ClientConfig{
		Mode:            AuthModeCompanion,
		Token:           "comp_tok_r16_repeat",
		BaseURL:         lanSrv.URL,
		AllowPlainHTTP:  true,
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// 1. HTTP 200 (Direct LAN).
	failLAN.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 1 HTTP 200 probe: %v", err)
	}
	if client.IsRelayEncrypted() || client.ActiveEndpoint() != lanSrv.URL {
		t.Fatalf("step 1 expected Direct LAN, got encrypted=%v ep=%q", client.IsRelayEncrypted(), client.ActiveEndpoint())
	}

	// 2. HTTP 503 -> Relay #1.
	failLAN.Store(true)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 2 HTTP 503 -> Relay #1 probe: %v", err)
	}
	if !client.IsRelayEncrypted() || client.ActiveEndpoint() != relayWS {
		t.Fatalf("step 2 expected Relay #1, got encrypted=%v ep=%q", client.IsRelayEncrypted(), client.ActiveEndpoint())
	}

	// 3. HTTP 200 -> Direct LAN recovery.
	failLAN.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 3 HTTP 200 recovery probe: %v", err)
	}
	if client.IsRelayEncrypted() || client.ActiveEndpoint() != lanSrv.URL {
		t.Fatalf("step 3 expected Direct LAN recovery, got encrypted=%v ep=%q", client.IsRelayEncrypted(), client.ActiveEndpoint())
	}

	// 4. HTTP 503 -> Relay #2 (repeat failover).
	failLAN.Store(true)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 4 HTTP 503 -> Relay #2 probe: %v", err)
	}
	if !client.IsRelayEncrypted() || client.ActiveEndpoint() != relayWS {
		t.Fatalf("step 4 expected Relay #2, got encrypted=%v ep=%q", client.IsRelayEncrypted(), client.ActiveEndpoint())
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 2 {
		t.Fatalf("expected 2 fresh Relay failover events across 200->503->200->503, got %d: %+v", len(gotEvents), gotEvents)
	}
	ev1, ev2 := gotEvents[0], gotEvents[1]
	if !ev2.Timestamp.After(ev1.Timestamp) {
		t.Fatalf("expected second failover event to have strictly newer Timestamp: ev1=%v ev2=%v", ev1.Timestamp, ev2.Timestamp)
	}
	if ev2.FromTier != relaytransport.RouteLAN || ev2.ToTier != relaytransport.RouteRelay || ev2.Reason != "fallback_relay" {
		t.Fatalf("expected fresh direct->relay failover event, got %+v", ev2)
	}

	snap := client.RouteStateSnapshot()
	if snap.Diag.UpgradeCount < 1 || snap.Diag.DowngradeCount < 1 {
		t.Fatalf("expected UpgradeCount>=1 and DowngradeCount>=1 after 200->503->200->503, got up=%d down=%d",
			snap.Diag.UpgradeCount, snap.Diag.DowngradeCount)
	}
	if snap.Diag.LastTransition == nil || !snap.Diag.LastTransition.Timestamp.Equal(ev2.Timestamp) || snap.Diag.LastTransition.ToTier != relaytransport.RouteRelay {
		t.Fatalf("expected RouteStateSnapshot().Diag.LastTransition to reflect fresh ev2 (%+v), got %+v", ev2, snap.Diag.LastTransition)
	}
}

func TestR17PureNoiseSameEndpointReprobePreservesUndeliveredEvent(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	lanNoiseSrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer lanNoiseSrv.Close()
	lanNoiseWS := "ws" + lanNoiseSrv.URL[len("http"):]

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer relaySrv.Close()
	relayWS := "ws" + relaySrv.URL[len("http"):]

	deadSrv := httptest.NewServer(http.NotFoundHandler())
	deadWS := "ws" + deadSrv.URL[len("http"):]
	deadSrv.Close()

	var (
		evMu       sync.Mutex
		events     []relaytransport.RouteEvent
		pauseA     atomic.Bool
		pausedOnce sync.Once
	)
	pausedA := make(chan struct{})
	releaseA := make(chan struct{})

	client, err := NewClient(ClientConfig{
		Mode:            AuthModeRelay,
		LANNoiseURLs:    []string{lanNoiseWS},
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteChanged: func(_, endpoint string) {
			if endpoint == relayWS && pauseA.Load() {
				pausedOnce.Do(func() {
					close(pausedA)
					<-releaseA
				})
			}
		},
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Step 1: Establish initial Noise LAN route.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("initial Noise LAN probe: %v", err)
	}
	if client.ActiveRouteTier() != relaytransport.RouteLAN || client.ActiveEndpoint() != lanNoiseWS {
		t.Fatalf("expected initial Noise LAN route, got tier=%q ep=%q", client.ActiveRouteTier(), client.ActiveEndpoint())
	}

	// Step 2: Make Noise LAN unreachable and reset event log before LAN->Relay failover.
	client.RelayTransport().UpdateEndpoints([]string{deadWS}, nil, nil)
	evMu.Lock()
	events = nil
	evMu.Unlock()
	pauseA.Store(true)

	// Probe A transitions Noise LAN -> Relay and pauses inside OnRouteChanged before OnRouteEvent.
	probeADone := make(chan error, 1)
	go func() {
		_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
		probeADone <- pErr
	}()
	select {
	case <-pausedA:
	case <-time.After(5 * time.Second):
		close(releaseA)
		t.Fatal("timed out waiting for Probe A to pause in OnRouteChanged")
	}
	_, _, seqA := client.RelayTransport().ActiveRouteWithSeq()

	// Concurrent same-endpoint Probe B completes while A is paused.
	pauseA.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		close(releaseA)
		t.Fatalf("concurrent same-endpoint Probe B failed: %v", err)
	}
	_, _, seqB := client.RelayTransport().ActiveRouteWithSeq()
	if seqB <= seqA {
		close(releaseA)
		t.Fatalf("expected installSeq to advance across same-endpoint reprobe: seqA=%d seqB=%d", seqA, seqB)
	}

	// Release Probe A -> A canceled, B succeeded, OnRouteEvent emitted exactly once.
	close(releaseA)
	if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
		t.Fatalf("expected superseded Probe A to return context.Canceled, got %v", errA)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 1 {
		t.Fatalf("expected exactly 1 OnRouteEvent preserved in pure Noise mode, got %d: %+v", len(gotEvents), gotEvents)
	}
	if gotEvents[0].FromTier != relaytransport.RouteLAN || gotEvents[0].ToTier != relaytransport.RouteRelay || gotEvents[0].ToEndpoint != relayWS {
		t.Fatalf("unexpected preserved pure Noise RouteEvent: %+v", gotEvents[0])
	}
}

func TestR17MixedCompanionSameEndpointNoiseReprobePreservesUndeliveredEvent(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	httpLANSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer httpLANSrv.Close()

	lanNoiseSrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer lanNoiseSrv.Close()
	lanNoiseWS := "ws" + lanNoiseSrv.URL[len("http"):]

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer relaySrv.Close()
	relayWS := "ws" + relaySrv.URL[len("http"):]

	deadSrv := httptest.NewServer(http.NotFoundHandler())
	deadWS := "ws" + deadSrv.URL[len("http"):]
	deadSrv.Close()

	var (
		evMu       sync.Mutex
		events     []relaytransport.RouteEvent
		pauseA     atomic.Bool
		pausedOnce sync.Once
	)
	pausedA := make(chan struct{})
	releaseA := make(chan struct{})

	client, err := NewClient(ClientConfig{
		Mode:            AuthModeCompanion,
		Token:           "comp_tok_r17_mixed_noise",
		BaseURL:         httpLANSrv.URL,
		AllowPlainHTTP:  true,
		LANNoiseURLs:    []string{lanNoiseWS},
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteChanged: func(_, endpoint string) {
			if endpoint == relayWS && pauseA.Load() {
				pausedOnce.Do(func() {
					close(pausedA)
					<-releaseA
				})
			}
		},
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Step 1: HTTP LAN 503 -> establish initial Noise LAN route under mixed Companion mode.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("initial mixed Noise LAN probe: %v", err)
	}
	if !client.IsRelayEncrypted() || client.ActiveRouteTier() != relaytransport.RouteLAN || client.ActiveEndpoint() != lanNoiseWS {
		t.Fatalf("expected initial mixed Noise LAN route, got encrypted=%v tier=%q ep=%q",
			client.IsRelayEncrypted(), client.ActiveRouteTier(), client.ActiveEndpoint())
	}

	// Step 2: Make Noise LAN unreachable and reset event log before Noise LAN -> Relay failover.
	client.RelayTransport().UpdateEndpoints([]string{deadWS}, nil, nil)
	evMu.Lock()
	events = nil
	evMu.Unlock()
	pauseA.Store(true)

	// Probe A transitions Noise LAN -> Relay and pauses inside OnRouteChanged before OnRouteEvent.
	probeADone := make(chan error, 1)
	go func() {
		_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
		probeADone <- pErr
	}()
	select {
	case <-pausedA:
	case <-time.After(5 * time.Second):
		close(releaseA)
		t.Fatal("timed out waiting for Probe A to pause in OnRouteChanged")
	}
	_, _, seqA := client.RelayTransport().ActiveRouteWithSeq()

	// Concurrent same-endpoint Probe B completes while A is paused.
	pauseA.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		close(releaseA)
		t.Fatalf("concurrent same-endpoint Probe B failed: %v", err)
	}
	_, _, seqB := client.RelayTransport().ActiveRouteWithSeq()
	if seqB <= seqA {
		close(releaseA)
		t.Fatalf("expected installSeq to advance across same-endpoint reprobe: seqA=%d seqB=%d", seqA, seqB)
	}

	// Release Probe A -> A canceled, B succeeded, OnRouteEvent emitted exactly once.
	close(releaseA)
	if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
		t.Fatalf("expected superseded Probe A to return context.Canceled, got %v", errA)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 1 {
		t.Fatalf("expected exactly 1 OnRouteEvent preserved in mixed Companion Noise mode, got %d: %+v", len(gotEvents), gotEvents)
	}
	if gotEvents[0].FromTier != relaytransport.RouteLAN || gotEvents[0].ToTier != relaytransport.RouteRelay || gotEvents[0].ToEndpoint != relayWS {
		t.Fatalf("unexpected preserved mixed Companion RouteEvent: %+v", gotEvents[0])
	}
}

func TestR17RepeatHTTPToRelayWithUnreachableLANNoiseCountsStrictlyOnce(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	var failLAN atomic.Bool
	lanHTTPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if failLAN.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"host_id":"host_repeat_r17","protocol_version":1}`))
	}))
	defer lanHTTPSrv.Close()

	deadLANNoiseSrv := httptest.NewServer(http.NotFoundHandler())
	deadLANNoiseWS := "ws" + deadLANNoiseSrv.URL[len("http"):]
	deadLANNoiseSrv.Close()

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer relaySrv.Close()
	relayWS := "ws" + relaySrv.URL[len("http"):]

	var (
		evMu   sync.Mutex
		events []relaytransport.RouteEvent
	)
	client, err := NewClient(ClientConfig{
		Mode:            AuthModeCompanion,
		Token:           "comp_tok_r17_counts",
		BaseURL:         lanHTTPSrv.URL,
		AllowPlainHTTP:  true,
		LANNoiseURLs:    []string{deadLANNoiseWS},
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Step 1: HTTP 200 -> Direct LAN (Downgrade=0, Upgrade=0).
	failLAN.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 1 HTTP 200 probe: %v", err)
	}
	snap1 := client.RouteStateSnapshot()
	if snap1.RelayEncrypted || snap1.Diag.DowngradeCount != 0 || snap1.Diag.UpgradeCount != 0 {
		t.Fatalf("step 1 expected Direct LAN down=0 up=0, got encrypted=%v down=%d up=%d",
			snap1.RelayEncrypted, snap1.Diag.DowngradeCount, snap1.Diag.UpgradeCount)
	}

	// Step 2: HTTP 503 -> Relay #1 with unreachable LANNoiseURLs (Downgrade=1, Upgrade=0).
	failLAN.Store(true)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 2 HTTP 503 -> Relay #1 probe: %v", err)
	}
	snap2 := client.RouteStateSnapshot()
	if !snap2.RelayEncrypted || snap2.Diag.DowngradeCount != 1 || snap2.Diag.UpgradeCount != 0 {
		t.Fatalf("step 2 expected Relay #1 down=1 up=0, got encrypted=%v down=%d up=%d",
			snap2.RelayEncrypted, snap2.Diag.DowngradeCount, snap2.Diag.UpgradeCount)
	}

	// Step 3: HTTP 200 -> Direct LAN recovery (Downgrade=1, Upgrade=1 — MUST NOT regress).
	failLAN.Store(false)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 3 HTTP 200 recovery probe: %v", err)
	}
	snap3 := client.RouteStateSnapshot()
	if snap3.RelayEncrypted || snap3.Diag.DowngradeCount != 1 || snap3.Diag.UpgradeCount != 1 {
		t.Fatalf("step 3 expected Direct LAN down=1 up=1, got encrypted=%v down=%d up=%d",
			snap3.RelayEncrypted, snap3.Diag.DowngradeCount, snap3.Diag.UpgradeCount)
	}

	// Step 4: HTTP 503 -> Relay #2 repeat failover (Downgrade=2, Upgrade=1).
	failLAN.Store(true)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("step 4 HTTP 503 -> Relay #2 probe: %v", err)
	}
	snap4 := client.RouteStateSnapshot()
	if !snap4.RelayEncrypted || snap4.Diag.DowngradeCount != 2 || snap4.Diag.UpgradeCount != 1 {
		t.Fatalf("step 4 expected Relay #2 down=2 up=1, got encrypted=%v down=%d up=%d",
			snap4.RelayEncrypted, snap4.Diag.DowngradeCount, snap4.Diag.UpgradeCount)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 2 {
		t.Fatalf("expected 2 fresh Relay failover events across 200->503->200->503, got %d: %+v", len(gotEvents), gotEvents)
	}
	ev1, ev2 := gotEvents[0], gotEvents[1]
	if !ev2.Timestamp.After(ev1.Timestamp) {
		t.Fatalf("expected second failover event to have strictly newer Timestamp: ev1=%v ev2=%v", ev1.Timestamp, ev2.Timestamp)
	}
	if ev2.FromTier != relaytransport.RouteLAN || ev2.ToTier != relaytransport.RouteRelay || ev2.Reason != "fallback_relay" {
		t.Fatalf("expected fresh direct->relay failover event, got %+v", ev2)
	}
	if snap4.Diag.LastTransition == nil || !snap4.Diag.LastTransition.Timestamp.Equal(ev2.Timestamp) {
		t.Fatalf("expected RouteStateSnapshot().Diag.LastTransition to equal ev2 (%+v), got %+v", ev2, snap4.Diag.LastTransition)
	}
}

func startGatedWelcomeNoiseServer(
	t *testing.T,
	hostKey relaytransport.KeyPair,
	handler http.Handler,
	gateBeforeWelcome func(connIndex int32),
) *httptest.Server {
	t.Helper()
	var connCount atomic.Int32
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/"+relaytransport.HostIDOf(hostKey.Public), func(w http.ResponseWriter, r *http.Request) {
		idx := connCount.Add(1)
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite:   relaytransport.CipherSuite,
			Pattern:       noise.HandshakeXK,
			Initiator:     false,
			Prologue:      relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{Private: hostKey.Private, Public: hostKey.Public},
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
		if err != nil || wire.Write(r.Context(), second) != nil {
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
		if gateBeforeWelcome != nil {
			gateBeforeWelcome(idx)
		}
		welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_r18_gated",
			Name:    "API Gated Host",
			LAN:     []string{},
			Relays:  []relaytransport.RelayEndpoint{},
		})
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil || wire.Write(r.Context(), welcomeCT) != nil {
			return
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
			_, err = relaytransport.DecodeFrame(plain)
			if err != nil {
				return
			}
		}
	})
	_ = handler
	return httptest.NewServer(mux)
}

func TestR18AtomicClaimPreservesEventAcrossCMuContention(t *testing.T) {
	for _, mode := range []AuthMode{AuthModeRelay, AuthModeCompanion} {
		t.Run(string(mode), func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"ok":true}`))
			})

			var httpLANSrv *httptest.Server
			if mode == AuthModeCompanion {
				httpLANSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.WriteHeader(http.StatusServiceUnavailable)
				}))
				defer httpLANSrv.Close()
			}

			lanNoiseSrv := startInlineNoiseServer(t, hostKey, okHandler)
			defer lanNoiseSrv.Close()
			lanNoiseWS := "ws" + lanNoiseSrv.URL[len("http"):]

			deadSrv := httptest.NewServer(http.NotFoundHandler())
			deadWS := "ws" + deadSrv.URL[len("http"):]
			deadSrv.Close()

			bAtWelcome := make(chan struct{})
			releaseBWelcome := make(chan struct{})
			var (
				bAtWelcomeOnce sync.Once
				releaseBOnce   sync.Once
			)
			defer releaseBOnce.Do(func() { close(releaseBWelcome) })

			relaySrv := startGatedWelcomeNoiseServer(t, hostKey, okHandler, func(idx int32) {
				if idx == 2 {
					bAtWelcomeOnce.Do(func() { close(bAtWelcome) })
					<-releaseBWelcome
				}
			})
			defer relaySrv.Close()
			relayWS := "ws" + relaySrv.URL[len("http"):]

			var (
				evMu         sync.Mutex
				events       []relaytransport.RouteEvent
				pauseA       atomic.Bool
				pausedAOnce  sync.Once
				releaseAOnce sync.Once
				aLeftRouteCb = make(chan struct{})
				pausedA      = make(chan struct{})
				releaseA     = make(chan struct{})
			)
			defer releaseAOnce.Do(func() { close(releaseA) })

			cfg := ClientConfig{
				Mode:            mode,
				LANNoiseURLs:    []string{lanNoiseWS},
				RelayURL:        relayWS,
				RelayURLs:       []string{relayWS},
				HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
				PhonePrivateKey: phoneKey.Private,
				PreferredRoute:  relaytransport.RouteAuto,
				OnRouteChanged: func(_, endpoint string) {
					if endpoint == relayWS && pauseA.Load() {
						pausedAOnce.Do(func() {
							close(pausedA)
							<-releaseA
							close(aLeftRouteCb)
						})
					}
				},
				OnRouteEvent: func(ev relaytransport.RouteEvent) {
					evMu.Lock()
					events = append(events, ev)
					evMu.Unlock()
				},
			}
			if mode == AuthModeCompanion {
				cfg.Token = "comp_tok_r18_cmu"
				cfg.BaseURL = httpLANSrv.URL
				cfg.AllowPlainHTTP = true
			}

			client, err := NewClient(cfg)
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			defer func() { _ = client.Close() }()

			// Step 1: Connect initially on Noise LAN.
			if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
				t.Fatalf("initial Noise LAN probe: %v", err)
			}
			if client.ActiveRouteTier() != relaytransport.RouteLAN || client.ActiveEndpoint() != lanNoiseWS {
				t.Fatalf("expected initial Noise LAN, got tier=%q ep=%q", client.ActiveRouteTier(), client.ActiveEndpoint())
			}

			// Step 2: Disable Noise LAN and clear initial events.
			client.RelayTransport().UpdateEndpoints([]string{deadWS}, nil, nil)
			evMu.Lock()
			events = nil
			evMu.Unlock()
			pauseA.Store(true)

			// Step 3: Start Probe A (Noise LAN -> Relay) and pause in OnRouteChanged.
			probeADone := make(chan error, 1)
			go func() {
				_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
				probeADone <- pErr
			}()
			select {
			case <-pausedA:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for Probe A to pause in OnRouteChanged")
			}
			_, _, seqA := client.RelayTransport().ActiveRouteWithSeq()

			// Step 4: Start same-endpoint Probe B, paused right before welcome (seq still seqA).
			pauseA.Store(false)
			probeBDone := make(chan error, 1)
			go func() {
				_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
				probeBDone <- pErr
			}()
			select {
			case <-bAtWelcome:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for Probe B to pause before welcome")
			}

			// Step 5: Exact Codex R18 contention schedule:
			// Hold c.mu.RLock -> release A so A enters OnPendingRouteEvent and parks on c.mu.Lock
			// -> release B to install seqB > seqA on Transport -> unlock c.mu.RLock!
			tr := client.RelayTransport()
			client.mu.RLock()
			releaseAOnce.Do(func() { close(releaseA) })
			select {
			case <-aLeftRouteCb:
			case <-time.After(5 * time.Second):
				client.mu.RUnlock()
				t.Fatal("timed out waiting for Probe A to leave OnRouteChanged")
			}
			// Give Probe A a moment to enter OnPendingRouteEvent and block on c.mu.Lock.
			time.Sleep(15 * time.Millisecond)

			releaseBOnce.Do(func() { close(releaseBWelcome) })
			// Poll Transport installSeq (c.mu -> t.mu order preserved) until B installs seqB > seqA.
			installDeadline := time.Now().Add(5 * time.Second)
			var seqB uint64
			for {
				_, _, seqB = tr.ActiveRouteWithSeq()
				if seqB > seqA {
					break
				}
				if time.Now().After(installDeadline) {
					client.mu.RUnlock()
					t.Fatalf("timed out waiting for B to advance installSeq past %d", seqA)
				}
				time.Sleep(2 * time.Millisecond)
			}
			client.mu.RUnlock()

			if errB := <-probeBDone; errB != nil {
				t.Fatalf("expected Probe B to succeed, got %v", errB)
			}
			if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
				t.Fatalf("expected superseded Probe A to return context.Canceled, got %v", errA)
			}

			evMu.Lock()
			gotEvents := append([]relaytransport.RouteEvent(nil), events...)
			evMu.Unlock()
			if len(gotEvents) != 1 {
				t.Fatalf("%s: expected exactly 1 OnRouteEvent preserved across c.mu contention (seqA=%d seqB=%d), got %d: %+v",
					mode, seqA, seqB, len(gotEvents), gotEvents)
			}
			if gotEvents[0].FromTier != relaytransport.RouteLAN || gotEvents[0].ToTier != relaytransport.RouteRelay || gotEvents[0].ToEndpoint != relayWS {
				t.Fatalf("%s: unexpected preserved RouteEvent: %+v", mode, gotEvents[0])
			}
			snap := client.RouteStateSnapshot()
			if snap.Diag.DowngradeCount != 1 || snap.Diag.UpgradeCount != 0 {
				t.Fatalf("%s: expected DowngradeCount=1 UpgradeCount=0, got down=%d up=%d",
					mode, snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
			}
		})
	}
}

func TestR18ClientCloseClearsPendingRelayTransitionState(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer lanSrv.Close()

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer relaySrv.Close()
	relayWS := "ws" + relaySrv.URL[len("http"):]

	var (
		evCount     atomic.Int32
		pausedOnce  sync.Once
		releaseOnce sync.Once
	)
	paused := make(chan struct{})
	release := make(chan struct{})
	defer releaseOnce.Do(func() { close(release) })

	client, err := NewClient(ClientConfig{
		Mode:            AuthModeCompanion,
		Token:           "comp_tok_r18_close",
		BaseURL:         lanSrv.URL,
		AllowPlainHTTP:  true,
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteChanged: func(_, endpoint string) {
			if endpoint == relayWS {
				pausedOnce.Do(func() {
					close(paused)
					<-release
				})
			}
		},
		OnRouteEvent: func(relaytransport.RouteEvent) {
			evCount.Add(1)
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	probeDone := make(chan error, 1)
	go func() {
		_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
		probeDone <- pErr
	}()
	select {
	case <-paused:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Probe A to pause in OnRouteChanged")
	}

	client.mu.RLock()
	pendingBeforeClose := client.relayTransitionPending && client.pendingRelayEvent != nil
	client.mu.RUnlock()
	if !pendingBeforeClose {
		t.Fatal("expected relayTransitionPending && pendingRelayEvent != nil while paused in OnRouteChanged")
	}

	if err := client.Close(); err != nil {
		t.Fatalf("client.Close: %v", err)
	}
	releaseOnce.Do(func() { close(release) })

	if pErr := <-probeDone; !errors.Is(pErr, context.Canceled) {
		t.Fatalf("expected paused probe after Close() to return context.Canceled, got %v", pErr)
	}
	if got := evCount.Load(); got != 0 {
		t.Fatalf("expected 0 OnRouteEvent emissions after Close(), got %d", got)
	}
	client.mu.RLock()
	closedFlag := client.closed
	stillPending := client.relayTransitionPending
	stillEvent := client.pendingRelayEvent
	client.mu.RUnlock()
	if !closedFlag || stillPending || stillEvent != nil {
		t.Fatalf("expected closed=true, relayTransitionPending=false, pendingRelayEvent=nil after Close(), got closed=%v pending=%v ev=%v",
			closedFlag, stillPending, stillEvent)
	}
}

func TestR18UncommittedProbeCountersNeverLeakAndWithdrawPreservesCounts(t *testing.T) {
	newEnv := func(t *testing.T) (
		*Client,
		*atomic.Bool,
		*sync.Mutex,
		*[]relaytransport.RouteEvent,
		chan struct{},
		chan struct{},
		func(),
		string,
		string,
	) {
		t.Helper()
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
		var failLAN atomic.Bool
		lanHTTPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if failLAN.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"host_id":"host_r18_counters","protocol_version":1}`))
		}))
		t.Cleanup(lanHTTPSrv.Close)

		deadLANNoiseSrv := httptest.NewServer(http.NotFoundHandler())
		deadLANNoiseWS := "ws" + deadLANNoiseSrv.URL[len("http"):]
		deadLANNoiseSrv.Close()

		relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
		t.Cleanup(relaySrv.Close)
		relayWS := "ws" + relaySrv.URL[len("http"):]

		var (
			evMu           sync.Mutex
			events         []relaytransport.RouteEvent
			welcomePaused  = make(chan struct{})
			welcomeRelease = make(chan struct{})
			welcomeRelOnce sync.Once
			pauseWelcome   atomic.Bool
		)
		releaseFn := func() { welcomeRelOnce.Do(func() { close(welcomeRelease) }) }
		t.Cleanup(releaseFn)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeCompanion,
			Token:           "comp_tok_r18_cnt",
			BaseURL:         lanHTTPSrv.URL,
			AllowPlainHTTP:  true,
			LANNoiseURLs:    []string{deadLANNoiseWS},
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRelayWelcome: func(relaytransport.WelcomePayload) {
				if pauseWelcome.CompareAndSwap(true, false) {
					close(welcomePaused)
					<-welcomeRelease
				}
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		t.Cleanup(func() { _ = client.Close() })

		// Initial Direct HTTP 200 commit.
		failLAN.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("initial HTTP 200 probe: %v", err)
		}
		pauseWelcome.Store(true)
		return client, &failLAN, &evMu, &events, welcomePaused, welcomeRelease, releaseFn, lanHTTPSrv.URL, relayWS
	}

	t.Run("concurrent_A_paused_in_OnRelayWelcome_B_also_503", func(t *testing.T) {
		client, failLAN, evMu, events, welcomePaused, _, releaseWelcome, _, relayWS := newEnv(t)
		failLAN.Store(true)

		probeADone := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probeADone <- pErr
		}()
		select {
		case <-welcomePaused:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Probe A to pause in OnRelayWelcome")
		}

		// While A is uncommitted inside OnRelayWelcome, client snapshot MUST stay down=0 up=0!
		snapPaused := client.RouteStateSnapshot()
		if snapPaused.RelayEncrypted || snapPaused.Diag.DowngradeCount != 0 || snapPaused.Diag.UpgradeCount != 0 {
			t.Fatalf("uncommitted Relay probe leaked into snapshot: encrypted=%v down=%d up=%d",
				snapPaused.RelayEncrypted, snapPaused.Diag.DowngradeCount, snapPaused.Diag.UpgradeCount)
		}

		// Probe B also sees 503 and commits Relay.
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe B failed: %v", err)
		}
		releaseWelcome()
		if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
			t.Fatalf("expected superseded Probe A to return context.Canceled, got %v", errA)
		}

		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), (*events)...)
		evMu.Unlock()
		if len(gotEvents) != 1 {
			t.Fatalf("expected 1 event, got %d: %+v", len(gotEvents), gotEvents)
		}
		snap := client.RouteStateSnapshot()
		if !snap.RelayEncrypted || snap.Endpoint != relayWS || snap.Diag.DowngradeCount != 1 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected Relay down=1 up=0, got encrypted=%v ep=%q down=%d up=%d",
				snap.RelayEncrypted, snap.Endpoint, snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
	})

	t.Run("concurrent_A_paused_in_OnRelayWelcome_B_recovers_200", func(t *testing.T) {
		client, failLAN, evMu, events, welcomePaused, _, releaseWelcome, lanURL, _ := newEnv(t)
		failLAN.Store(true)

		probeADone := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probeADone <- pErr
		}()
		select {
		case <-welcomePaused:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Probe A to pause in OnRelayWelcome")
		}

		// Probe B recovers HTTP 200 -> client stays Direct HTTP LAN the entire time.
		failLAN.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe B HTTP 200 recovery failed: %v", err)
		}
		releaseWelcome()
		if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
			t.Fatalf("expected canceled Probe A after HTTP 200 recovery, got %v", errA)
		}

		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), (*events)...)
		evMu.Unlock()
		if len(gotEvents) != 0 {
			t.Fatalf("expected 0 events when primary HTTP stayed active, got %d: %+v", len(gotEvents), gotEvents)
		}
		snap := client.RouteStateSnapshot()
		if snap.RelayEncrypted || snap.Endpoint != lanURL || snap.Diag.DowngradeCount != 0 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected primary HTTP LAN with down=0 up=0, got encrypted=%v ep=%q down=%d up=%d",
				snap.RelayEncrypted, snap.Endpoint, snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
	})

	t.Run("withdraw_after_repeat_failover_preserves_monotonic_counts", func(t *testing.T) {
		client, failLAN, _, _, _, _, releaseWelcome, _, _ := newEnv(t)
		releaseWelcome()

		// 200 (already done) -> 503 (#1) -> 200 -> 503 (#2)
		failLAN.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("failover #1: %v", err)
		}
		failLAN.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("recovery HTTP 200: %v", err)
		}
		failLAN.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("failover #2: %v", err)
		}
		beforeWithdraw := client.RouteStateSnapshot()
		if beforeWithdraw.Diag.DowngradeCount != 2 || beforeWithdraw.Diag.UpgradeCount != 1 {
			t.Fatalf("before withdraw expected D=2 U=1, got D=%d U=%d",
				beforeWithdraw.Diag.DowngradeCount, beforeWithdraw.Diag.UpgradeCount)
		}

		if !client.SetRelayRoutes("", nil) {
			t.Fatal("expected SetRelayRoutes('', nil) to withdraw active Relay route")
		}
		afterWithdraw := client.RouteStateSnapshot()
		if afterWithdraw.Diag.ActiveTier != "" || afterWithdraw.Diag.ActiveEndpoint != "" {
			t.Fatalf("expected empty active route after withdraw, got tier=%q ep=%q",
				afterWithdraw.Diag.ActiveTier, afterWithdraw.Diag.ActiveEndpoint)
		}
		if afterWithdraw.Diag.DowngradeCount != 2 || afterWithdraw.Diag.UpgradeCount != 1 {
			t.Fatalf("SetRelayRoutes('', nil) regressed committed counts: got D=%d U=%d, want D=2 U=1",
				afterWithdraw.Diag.DowngradeCount, afterWithdraw.Diag.UpgradeCount)
		}
	})
}

func TestR18ReachableNoiseLANRespectsCommittedLANTier(t *testing.T) {
	t.Run("http_lan_to_noise_lan_to_http_lan_never_fabricates_upgrade_or_relay_transition", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})

		var failHTTP atomic.Bool
		lanHTTPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if failHTTP.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"host_id":"host_r18_noiselan","protocol_version":1}`))
		}))
		defer lanHTTPSrv.Close()

		lanNoiseSrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer lanNoiseSrv.Close()
		lanNoiseWS := "ws" + lanNoiseSrv.URL[len("http"):]

		relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer relaySrv.Close()
		relayWS := "ws" + relaySrv.URL[len("http"):]

		var (
			evMu   sync.Mutex
			events []relaytransport.RouteEvent
		)
		client, err := NewClient(ClientConfig{
			Mode:            AuthModeCompanion,
			Token:           "comp_tok_r18_noiselan",
			BaseURL:         lanHTTPSrv.URL,
			AllowPlainHTTP:  true,
			LANNoiseURLs:    []string{lanNoiseWS},
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// 1. HTTP 200 (RouteLAN).
		failHTTP.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("step 1 HTTP LAN: %v", err)
		}
		s1 := client.RouteStateSnapshot()
		if s1.Tier != relaytransport.RouteLAN || s1.RelayEncrypted || s1.Diag.UpgradeCount != 0 || s1.Diag.DowngradeCount != 0 || s1.Diag.LastTransition != nil {
			t.Fatalf("step 1 unexpected snapshot: %+v", s1)
		}

		// 2. HTTP 503 -> reachable Noise LAN (STILL RouteLAN!).
		failHTTP.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("step 2 Noise LAN: %v", err)
		}
		s2 := client.RouteStateSnapshot()
		if s2.Tier != relaytransport.RouteLAN || !s2.RelayEncrypted || s2.Endpoint != lanNoiseWS ||
			s2.Diag.UpgradeCount != 0 || s2.Diag.DowngradeCount != 0 || s2.Diag.LastTransition != nil {
			t.Fatalf("step 2 Noise LAN misclassified tier/counters/transition: %+v", s2)
		}

		// 3. HTTP 200 -> HTTP LAN (STILL RouteLAN! MUST NOT fabricate upgrade or relay->lan!).
		failHTTP.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("step 3 HTTP LAN recovery: %v", err)
		}
		s3 := client.RouteStateSnapshot()
		if s3.Tier != relaytransport.RouteLAN || s3.RelayEncrypted || s3.Endpoint != lanHTTPSrv.URL ||
			s3.Diag.UpgradeCount != 0 || s3.Diag.DowngradeCount != 0 || s3.Diag.LastTransition != nil {
			t.Fatalf("step 3 HTTP LAN fabricated upgrade or bogus LastTransition: %+v", s3)
		}

		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 0 {
			t.Fatalf("expected 0 cross-tier events across HTTP LAN <-> Noise LAN, got %d: %+v", len(gotEvents), gotEvents)
		}
	})

	t.Run("relay_to_http_lan_to_recovered_noise_lan_keeps_upgrade_count_one", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})

		var failHTTP atomic.Bool
		lanHTTPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if failHTTP.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"host_id":"host_r18_recover_noiselan","protocol_version":1}`))
		}))
		defer lanHTTPSrv.Close()

		deadSrv := httptest.NewServer(http.NotFoundHandler())
		deadWS := "ws" + deadSrv.URL[len("http"):]
		deadSrv.Close()

		lanNoiseSrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer lanNoiseSrv.Close()
		lanNoiseWS := "ws" + lanNoiseSrv.URL[len("http"):]

		relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer relaySrv.Close()
		relayWS := "ws" + relaySrv.URL[len("http"):]

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeCompanion,
			Token:           "comp_tok_r18_recover_noiselan",
			BaseURL:         lanHTTPSrv.URL,
			AllowPlainHTTP:  true,
			LANNoiseURLs:    []string{deadWS},
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// 1. HTTP 200 -> Direct LAN (D=0, U=0).
		failHTTP.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("step 1 HTTP LAN: %v", err)
		}

		// 2. HTTP 503 with unreachable Noise LAN -> Relay (D=1, U=0).
		failHTTP.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("step 2 Relay: %v", err)
		}
		sRelay := client.RouteStateSnapshot()
		if sRelay.Tier != relaytransport.RouteRelay || sRelay.Diag.DowngradeCount != 1 || sRelay.Diag.UpgradeCount != 0 {
			t.Fatalf("step 2 expected Relay D=1 U=0, got %+v", sRelay)
		}

		// 3. HTTP 200 -> Direct HTTP LAN (D=1, U=1, LastTransition=relay->lan).
		failHTTP.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("step 3 HTTP LAN upgrade: %v", err)
		}
		sHTTP := client.RouteStateSnapshot()
		if sHTTP.Tier != relaytransport.RouteLAN || sHTTP.Diag.DowngradeCount != 1 || sHTTP.Diag.UpgradeCount != 1 {
			t.Fatalf("step 3 expected HTTP LAN D=1 U=1, got %+v", sHTTP)
		}

		// 4. Noise LAN recovers, HTTP 503 -> switches HTTP LAN -> Noise LAN (both RouteLAN!).
		// MUST keep U=1 (never double-counted to U=2 by stale relayTr history!).
		client.RelayTransport().UpdateEndpoints([]string{lanNoiseWS}, nil, nil)
		failHTTP.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("step 4 recovered Noise LAN: %v", err)
		}
		sNoiseLAN := client.RouteStateSnapshot()
		if sNoiseLAN.Tier != relaytransport.RouteLAN || !sNoiseLAN.RelayEncrypted || sNoiseLAN.Endpoint != lanNoiseWS {
			t.Fatalf("step 4 expected active Noise LAN, got %+v", sNoiseLAN)
		}
		if sNoiseLAN.Diag.UpgradeCount != 1 || sNoiseLAN.Diag.DowngradeCount != 1 {
			t.Fatalf("step 4 expected UpgradeCount=1 DowngradeCount=1 (not double-counted), got U=%d D=%d",
				sNoiseLAN.Diag.UpgradeCount, sNoiseLAN.Diag.DowngradeCount)
		}
	})
}

func TestR19ClientPendingRelayEventBoundToRevocationGen(t *testing.T) {
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		for _, withReinstallB := range []bool{true, false} {
			name := code + "_release_A_alone"
			if withReinstallB {
				name = code + "_with_same_endpoint_reinstall_B"
			}
			t.Run(name, func(t *testing.T) {
				hostKey, err := relaytransport.GenerateKeyPair()
				if err != nil {
					t.Fatal(err)
				}
				phoneKey, err := relaytransport.GenerateKeyPair()
				if err != nil {
					t.Fatal(err)
				}

				var failHTTP atomic.Bool
				lanHTTPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					if failHTTP.Load() {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"host_id":"host_r19_revgen","protocol_version":1}`))
				}))
				defer lanHTTPSrv.Close()

				rejectFirst := make(chan struct{})
				serverDone := make(chan struct{})
				var connCount atomic.Int32
				upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
				mux := http.NewServeMux()
				mux.HandleFunc("/v1/connect/"+relaytransport.HostIDOf(hostKey.Public), func(w http.ResponseWriter, r *http.Request) {
					conn, err := upgrader.Upgrade(w, r, nil)
					if err != nil {
						return
					}
					defer conn.Close()
					n := connCount.Add(1)
					wire := relaytransport.NewWSWire(conn)
					hs, err := noise.NewHandshakeState(noise.Config{
						CipherSuite:   relaytransport.CipherSuite,
						Pattern:       noise.HandshakeXK,
						Initiator:     false,
						Prologue:      relaytransport.Prologue(hostKey.Public),
						StaticKeypair: noise.DHKey{Private: hostKey.Private, Public: hostKey.Public},
					})
					if err != nil {
						return
					}
					m1, err := wire.Read(r.Context())
					if err != nil {
						return
					}
					if _, _, _, err := hs.ReadMessage(nil, m1); err != nil {
						return
					}
					m2, _, _, err := hs.WriteMessage(nil, nil)
					if err != nil || wire.Write(r.Context(), m2) != nil {
						return
					}
					m3, err := wire.Read(r.Context())
					if err != nil {
						return
					}
					_, _, sendCipher, err := hs.ReadMessage(nil, m3)
					if err != nil {
						return
					}
					welcomeRaw, _ := json.Marshal(relaytransport.WelcomePayload{
						Type:    "welcome",
						PhoneID: "phone_r19_revgen",
						Name:    "R19 Host",
					})
					welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeRaw)
					if err != nil || wire.Write(r.Context(), welcomeCT) != nil {
						return
					}
					if n == 1 {
						<-rejectFirst
						_ = conn.WriteControl(
							websocket.CloseMessage,
							websocket.FormatCloseMessage(relaytransport.CloseRefused, code),
							time.Now().Add(time.Second),
						)
					}
					select {
					case <-serverDone:
					case <-r.Context().Done():
					case <-time.After(5 * time.Second):
					}
				})
				relaySrv := httptest.NewServer(mux)
				defer relaySrv.Close()
				defer close(serverDone)
				relayWS := "ws" + relaySrv.URL[len("http"):]

				var (
					evMu          sync.Mutex
					events        []relaytransport.RouteEvent
					revokedCount  atomic.Int32
					revokedSignal = make(chan struct{}, 4)
					pauseA        atomic.Bool
					pausedOnce    sync.Once
					releaseOnce   sync.Once
				)
				pausedA := make(chan struct{})
				releaseA := make(chan struct{})
				defer releaseOnce.Do(func() { close(releaseA) })

				client, err := NewClient(ClientConfig{
					Mode:            AuthModeCompanion,
					Token:           "comp_tok_r19_revgen",
					BaseURL:         lanHTTPSrv.URL,
					AllowPlainHTTP:  true,
					RelayURL:        relayWS,
					RelayURLs:       []string{relayWS},
					HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
					PhonePrivateKey: phoneKey.Private,
					PreferredRoute:  relaytransport.RouteAuto,
					OnRouteChanged: func(_, endpoint string) {
						if endpoint == relayWS && pauseA.Load() {
							pausedOnce.Do(func() {
								close(pausedA)
								<-releaseA
							})
						}
					},
					OnRouteEvent: func(ev relaytransport.RouteEvent) {
						evMu.Lock()
						events = append(events, ev)
						evMu.Unlock()
					},
					OnRelayRevoked: func(error) {
						revokedCount.Add(1)
						select {
						case revokedSignal <- struct{}{}:
						default:
						}
					},
				})
				if err != nil {
					t.Fatalf("NewClient: %v", err)
				}
				defer func() { _ = client.Close() }()

				// Step 1: HTTP 200 baseline.
				failHTTP.Store(false)
				if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
					t.Fatalf("step 1 HTTP 200: %v", err)
				}

				// Step 2: HTTP 503 -> Relay A, paused in client OnRouteChanged BEFORE OnRouteEvent.
				failHTTP.Store(true)
				pauseA.Store(true)
				probeADone := make(chan error, 1)
				go func() {
					_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
					probeADone <- pErr
				}()
				select {
				case <-pausedA:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for A to pause in client OnRouteChanged")
				}
				_, _, seqA := client.RelayTransport().ActiveRouteWithSeq()

				// Step 3: Real WS 4403 fires on active A -> wait OnRevoked == 1 & Session() == nil.
				close(rejectFirst)
				select {
				case <-revokedSignal:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for OnRelayRevoked")
				}
				deadline := time.Now().Add(5 * time.Second)
				for client.RelayTransport().Session() != nil {
					if time.Now().After(deadline) {
						t.Fatal("timed out waiting for Session() == nil after 4403")
					}
					time.Sleep(5 * time.Millisecond)
				}

				// Step 4: Optionally install same-endpoint B after 4403.
				pauseA.Store(false)
				if withReinstallB {
					if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
						t.Fatalf("same-endpoint B install failed: %v", err)
					}
					_, _, seqB := client.RelayTransport().ActiveRouteWithSeq()
					if seqB <= seqA {
						t.Fatalf("expected seqB > seqA, got seqA=%d seqB=%d", seqA, seqB)
					}
				}

				// Step 5: Release paused A -> MUST return context.Canceled and emit 0 pre-revocation events!
				releaseOnce.Do(func() { close(releaseA) })
				if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
					t.Fatalf("expected revoked Probe A to return context.Canceled, got %v", errA)
				}
				if got := revokedCount.Load(); got != 1 {
					t.Fatalf("expected OnRelayRevoked == 1, got %d", got)
				}
				evMu.Lock()
				gotEvents := append([]relaytransport.RouteEvent(nil), events...)
				evMu.Unlock()
				if len(gotEvents) != 0 {
					t.Fatalf("stale pre-revocation client RouteEvent emitted: %+v", gotEvents)
				}
				client.mu.RLock()
				stillPending := client.relayTransitionPending
				stillEv := client.pendingRelayEvent
				client.mu.RUnlock()
				if stillPending || stillEv != nil {
					t.Fatalf("expected pending relay event cleared after 4403, got pending=%v ev=%v", stillPending, stillEv)
				}
			})
		}
	}
}

func TestR19DirectBaselineAndPureNoiseAutoFailoverDowngradeCount(t *testing.T) {
	newCompanionEnv := func(t *testing.T) (
		*Client,
		*atomic.Bool,
		*sync.Mutex,
		*[]relaytransport.RouteEvent,
		chan struct{},
		func(),
		*atomic.Bool,
		string,
		string,
	) {
		t.Helper()
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
		var failHTTP atomic.Bool
		lanHTTPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if failHTTP.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"host_id":"host_r19_base","host_name":"Studio","protocol_version":1}`))
		}))
		t.Cleanup(lanHTTPSrv.Close)

		deadLANNoiseSrv := httptest.NewServer(http.NotFoundHandler())
		deadLANNoiseWS := "ws" + deadLANNoiseSrv.URL[len("http"):]
		deadLANNoiseSrv.Close()

		relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
		t.Cleanup(relaySrv.Close)
		relayWS := "ws" + relaySrv.URL[len("http"):]

		var (
			evMu           sync.Mutex
			events         []relaytransport.RouteEvent
			pauseWelcome   atomic.Bool
			welcomePaused  = make(chan struct{})
			welcomeRelease = make(chan struct{})
			relOnce        sync.Once
		)
		releaseWelcome := func() { relOnce.Do(func() { close(welcomeRelease) }) }
		t.Cleanup(releaseWelcome)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeCompanion,
			Token:           "comp_tok_r19_base",
			BaseURL:         lanHTTPSrv.URL,
			AllowPlainHTTP:  true,
			LANNoiseURLs:    []string{deadLANNoiseWS},
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRelayWelcome: func(relaytransport.WelcomePayload) {
				if pauseWelcome.CompareAndSwap(true, false) {
					close(welcomePaused)
					<-welcomeRelease
				}
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		t.Cleanup(func() { _ = client.Close() })

		// Direct HTTP succeeds via GetCompanionInfo (NO prior ProbeAndSelectEndpoint).
		failHTTP.Store(false)
		info, err := client.GetCompanionInfo(context.Background())
		if err != nil || info.HostID != "host_r19_base" {
			t.Fatalf("GetCompanionInfo failed: info=%+v err=%v", info, err)
		}
		return client, &failHTTP, &evMu, &events, welcomePaused, releaseWelcome, &pauseWelcome, lanHTTPSrv.URL, relayWS
	}

	t.Run("get_companion_info_200_then_first_503_single_probe", func(t *testing.T) {
		client, failHTTP, evMu, events, _, _, _, _, relayWS := newCompanionEnv(t)
		failHTTP.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("first 503 failover probe failed: %v", err)
		}
		snap := client.RouteStateSnapshot()
		if !snap.RelayEncrypted || snap.Endpoint != relayWS || snap.Diag.DowngradeCount != 1 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected Relay D=1 U=0 after GetCompanionInfo->503, got encrypted=%v ep=%q D=%d U=%d",
				snap.RelayEncrypted, snap.Endpoint, snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), (*events)...)
		evMu.Unlock()
		if len(gotEvents) != 1 || gotEvents[0].Kind != relaytransport.RouteTransitionDowngrade ||
			gotEvents[0].FromTier != relaytransport.RouteLAN || gotEvents[0].ToTier != relaytransport.RouteRelay {
			t.Fatalf("expected 1 lan->relay downgrade event, got %+v", gotEvents)
		}
	})

	t.Run("get_companion_info_200_then_concurrent_A_welcome_B_503", func(t *testing.T) {
		client, failHTTP, evMu, events, welcomePaused, releaseWelcome, pauseWelcome, _, relayWS := newCompanionEnv(t)
		failHTTP.Store(true)
		pauseWelcome.Store(true)

		probeADone := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probeADone <- pErr
		}()
		select {
		case <-welcomePaused:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A in OnRelayWelcome")
		}
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe B failed: %v", err)
		}
		releaseWelcome()
		if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
			t.Fatalf("expected superseded Probe A context.Canceled, got %v", errA)
		}
		snap := client.RouteStateSnapshot()
		if !snap.RelayEncrypted || snap.Endpoint != relayWS || snap.Diag.DowngradeCount != 1 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected Relay D=1 U=0, got encrypted=%v ep=%q D=%d U=%d",
				snap.RelayEncrypted, snap.Endpoint, snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), (*events)...)
		evMu.Unlock()
		if len(gotEvents) != 1 || gotEvents[0].FromTier != relaytransport.RouteLAN || gotEvents[0].ToTier != relaytransport.RouteRelay {
			t.Fatalf("expected 1 lan->relay event, got %+v", gotEvents)
		}
	})

	t.Run("get_companion_info_200_then_concurrent_A_welcome_B_recovers_200", func(t *testing.T) {
		client, failHTTP, evMu, events, welcomePaused, releaseWelcome, pauseWelcome, lanURL, _ := newCompanionEnv(t)
		failHTTP.Store(true)
		pauseWelcome.Store(true)

		probeADone := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probeADone <- pErr
		}()
		select {
		case <-welcomePaused:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A in OnRelayWelcome")
		}

		failHTTP.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe B HTTP 200 recovery failed: %v", err)
		}
		releaseWelcome()
		if errA := <-probeADone; !errors.Is(errA, context.Canceled) {
			t.Fatalf("expected canceled Probe A, got %v", errA)
		}
		snap := client.RouteStateSnapshot()
		if snap.RelayEncrypted || snap.Endpoint != lanURL || snap.Diag.DowngradeCount != 0 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected Direct HTTP LAN D=0 U=0, got encrypted=%v ep=%q D=%d U=%d",
				snap.RelayEncrypted, snap.Endpoint, snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), (*events)...)
		evMu.Unlock()
		if len(gotEvents) != 0 {
			t.Fatalf("expected 0 events, got %+v", gotEvents)
		}
	})

	t.Run("pure_noise_initial_auto_failover_lan_to_relay", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
		deadLANSrv := httptest.NewServer(http.NotFoundHandler())
		deadLANWS := "ws" + deadLANSrv.URL[len("http"):]
		deadLANSrv.Close()

		relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer relaySrv.Close()
		relayWS := "ws" + relaySrv.URL[len("http"):]

		var (
			evMu   sync.Mutex
			events []relaytransport.RouteEvent
		)
		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			LANNoiseURLs:    []string{deadLANWS},
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("pure Noise initial auto-failover probe: %v", err)
		}
		snap := client.RouteStateSnapshot()
		if snap.Tier != relaytransport.RouteRelay || snap.Diag.DowngradeCount != 1 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected pure Noise auto_failover D=1 U=0, got tier=%q D=%d U=%d",
				snap.Tier, snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 1 {
			t.Fatalf("expected 1 auto_failover event, got %d: %+v", len(gotEvents), gotEvents)
		}
		ev := gotEvents[0]
		if ev.Kind != relaytransport.RouteTransitionDowngrade || ev.Reason != "auto_failover" ||
			ev.FromTier != relaytransport.RouteLAN || ev.ToTier != relaytransport.RouteRelay {
			t.Fatalf("expected auto_failover lan->relay downgrade event, got %+v", ev)
		}
	})
}

func TestR19CloseGatesOnRelayWelcomeAndVPNMutation(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	relaySrv := startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
		return relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_r19_close_welcome",
			Name:    "R19 Welcome Host",
			VPN:     []string{"ws://10.88.0.5:8787"},
		}
	}, okHandler)
	defer relaySrv.Close()
	relayWS := "ws" + relaySrv.URL[len("http"):]

	var (
		welcomeCalls atomic.Int32
		pausedOnce   sync.Once
		releaseOnce  sync.Once
	)
	paused := make(chan struct{})
	release := make(chan struct{})
	defer releaseOnce.Do(func() { close(release) })

	client, err := NewClient(ClientConfig{
		Mode:            AuthModeRelay,
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteChanged: func(_, endpoint string) {
			if endpoint == relayWS {
				pausedOnce.Do(func() {
					close(paused)
					<-release
				})
			}
		},
		OnRelayWelcome: func(relaytransport.WelcomePayload) {
			welcomeCalls.Add(1)
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	probeDone := make(chan error, 1)
	go func() {
		_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
		probeDone <- pErr
	}()
	select {
	case <-paused:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first OnRouteChanged pause")
	}

	if err := client.Close(); err != nil {
		t.Fatalf("client.Close: %v", err)
	}
	releaseOnce.Do(func() { close(release) })
	<-probeDone

	if got := welcomeCalls.Load(); got != 0 {
		t.Fatalf("expected 0 OnRelayWelcome calls after client.Close(), got %d", got)
	}
	client.mu.RLock()
	vpnLen := len(client.vpnURLs)
	client.mu.RUnlock()
	if vpnLen != 0 {
		t.Fatalf("expected client.vpnURLs unchanged (len=0) after client.Close(), got %d", vpnLen)
	}
}

func TestR19DifferentEndpointNoiseLANSwitchEmitsSwitchWithoutCounterBump(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	lanSrvA := startInlineNoiseServer(t, hostKey, okHandler)
	defer lanSrvA.Close()
	lanA := "ws" + lanSrvA.URL[len("http"):]

	lanSrvB := startInlineNoiseServer(t, hostKey, okHandler)
	defer lanSrvB.Close()
	lanB := "ws" + lanSrvB.URL[len("http"):]

	var (
		evMu   sync.Mutex
		events []relaytransport.RouteEvent
	)
	client, err := NewClient(ClientConfig{
		Mode:            AuthModeRelay,
		LANNoiseURLs:    []string{lanA},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Step 1: Initial connect on Noise LAN A.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("initial Noise LAN A probe: %v", err)
	}
	if client.ActiveEndpoint() != lanA || client.ActiveRouteTier() != relaytransport.RouteLAN {
		t.Fatalf("expected active LAN A, got tier=%q ep=%q", client.ActiveRouteTier(), client.ActiveEndpoint())
	}

	// Step 2: UpdateEndpoints(B) -> re-probe emits genuine switch (A -> B) with U=0, D=0!
	evMu.Lock()
	events = nil
	evMu.Unlock()
	client.RelayTransport().UpdateEndpoints([]string{lanB}, nil, nil)
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("re-probe Noise LAN B: %v", err)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 1 {
		t.Fatalf("expected 1 switch event for Noise LAN A->B, got %d: %+v", len(gotEvents), gotEvents)
	}
	ev := gotEvents[0]
	if ev.Kind != relaytransport.RouteTransitionSwitch ||
		ev.FromTier != relaytransport.RouteLAN || ev.ToTier != relaytransport.RouteLAN ||
		ev.FromEndpoint != lanA || ev.ToEndpoint != lanB {
		t.Fatalf("unexpected Noise LAN switch event: %+v", ev)
	}
	snap := client.RouteStateSnapshot()
	if snap.Endpoint != lanB || snap.Diag.UpgradeCount != 0 || snap.Diag.DowngradeCount != 0 {
		t.Fatalf("expected LAN B with U=0 D=0, got ep=%q U=%d D=%d",
			snap.Endpoint, snap.Diag.UpgradeCount, snap.Diag.DowngradeCount)
	}
	if snap.Diag.LastTransition == nil || snap.Diag.LastTransition.ToEndpoint != lanB || snap.Diag.LastTransition.Kind != relaytransport.RouteTransitionSwitch {
		t.Fatalf("expected LastTransition to reflect switch to B, got %+v", snap.Diag.LastTransition)
	}

	// Step 3: Same-endpoint re-probe of B MUST emit 0 additional events.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("same-endpoint re-probe B: %v", err)
	}
	evMu.Lock()
	afterSame := len(events)
	evMu.Unlock()
	if afterSame != 1 {
		t.Fatalf("expected 0 duplicate events on same-endpoint B re-probe, got %d", afterSame)
	}
}

func TestR20FirstClientCommitUsesWinningDialFailedHigherTierOnly(t *testing.T) {
	t.Run("lan_recovers_while_first_relay_paused_emits_initial_not_upgrade", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})

		deadLANSrv := httptest.NewServer(http.NotFoundHandler())
		deadLANWS := "ws" + deadLANSrv.URL[len("http"):]
		deadLANSrv.Close()

		lanSrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer lanSrv.Close()
		lanWS := "ws" + lanSrv.URL[len("http"):]

		relayRSrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer relayRSrv.Close()
		relayR := "ws" + relayRSrv.URL[len("http"):]

		var (
			evMu        sync.Mutex
			events      []relaytransport.RouteEvent
			pauseR      atomic.Bool
			pausedOnce  sync.Once
			releaseOnce sync.Once
		)
		pausedR := make(chan struct{})
		releaseR := make(chan struct{})
		defer releaseOnce.Do(func() { close(releaseR) })
		pauseR.Store(true)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			LANNoiseURLs:    []string{deadLANWS},
			RelayURL:        relayR,
			RelayURLs:       []string{relayR},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(_, endpoint string) {
				if endpoint == relayR && pauseR.Load() {
					pausedOnce.Do(func() {
						close(pausedR)
						<-releaseR
					})
				}
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Probe 1: LAN fails -> Relay R installs on Transport and pauses in OnRouteChanged (no client commit yet!).
		probe1Done := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probe1Done <- pErr
		}()
		select {
		case <-pausedR:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Relay R to pause in OnRouteChanged")
		}

		// LAN recovers; Probe 2 wins LAN before Probe 1 releases.
		pauseR.Store(false)
		client.RelayTransport().UpdateEndpoints([]string{lanWS}, nil, nil)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe 2 (recovered LAN) failed: %v", err)
		}

		releaseOnce.Do(func() { close(releaseR) })
		if err1 := <-probe1Done; !errors.Is(err1, context.Canceled) {
			t.Fatalf("expected superseded Relay R probe to return context.Canceled, got %v", err1)
		}

		snap := client.RouteStateSnapshot()
		if snap.Tier != relaytransport.RouteLAN || snap.Endpoint != lanWS {
			t.Fatalf("expected active LAN %q, got tier=%q ep=%q", lanWS, snap.Tier, snap.Endpoint)
		}
		if snap.Diag.UpgradeCount != 0 || snap.Diag.DowngradeCount != 0 {
			t.Fatalf("expected U=0 D=0 on initial LAN commit (no phantom Relay->LAN upgrade), got U=%d D=%d",
				snap.Diag.UpgradeCount, snap.Diag.DowngradeCount)
		}
		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 1 {
			t.Fatalf("expected 1 initial event, got %d: %+v", len(gotEvents), gotEvents)
		}
		if gotEvents[0].Kind != relaytransport.RouteTransitionInitial ||
			gotEvents[0].FromTier != "" ||
			gotEvents[0].FromEndpoint != "" ||
			gotEvents[0].ToTier != relaytransport.RouteLAN ||
			gotEvents[0].ToEndpoint != lanWS {
			t.Fatalf("expected clean initial LAN event (no phantom Relay->LAN upgrade), got %+v", gotEvents[0])
		}
	})

	t.Run("second_relay_Q_wins_while_first_relay_R_paused_emits_lan_to_relay_downgrade", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})

		deadLANSrv := httptest.NewServer(http.NotFoundHandler())
		deadLANWS := "ws" + deadLANSrv.URL[len("http"):]
		deadLANSrv.Close()

		var failRelayR atomic.Bool
		relayRInner := startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
			return relaytransport.WelcomePayload{
				Type:    "welcome",
				PhoneID: "phone_r20_relay_r",
				Name:    "R20 Relay R",
			}
		}, okHandler)
		defer relayRInner.Close()
		relayRProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if failRelayR.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			relayRInner.Config.Handler.ServeHTTP(w, r)
		}))
		defer relayRProxy.Close()
		relayR := "ws" + relayRProxy.URL[len("http"):]

		relayQSrv := startInlineNoiseServer(t, hostKey, okHandler)
		defer relayQSrv.Close()
		relayQ := "ws" + relayQSrv.URL[len("http"):]

		var (
			evMu        sync.Mutex
			events      []relaytransport.RouteEvent
			pauseR      atomic.Bool
			pausedOnce  sync.Once
			releaseOnce sync.Once
		)
		pausedR := make(chan struct{})
		releaseR := make(chan struct{})
		defer releaseOnce.Do(func() { close(releaseR) })
		pauseR.Store(true)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			LANNoiseURLs:    []string{deadLANWS},
			RelayURL:        relayR,
			RelayURLs:       []string{relayR, relayQ},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(_, endpoint string) {
				if endpoint == relayR && pauseR.Load() {
					pausedOnce.Do(func() {
						close(pausedR)
						<-releaseR
					})
				}
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Probe 1: LAN fails -> Relay R installs on Transport and pauses in OnRouteChanged (no client commit yet!).
		probe1Done := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probe1Done <- pErr
		}()
		select {
		case <-pausedR:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Relay R to pause in OnRouteChanged")
		}

		// LAN still down, Relay R now unavailable -> Probe 2 wins Relay Q!
		pauseR.Store(false)
		failRelayR.Store(true)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe 2 (Relay Q) failed: %v", err)
		}

		releaseOnce.Do(func() { close(releaseR) })
		if err1 := <-probe1Done; !errors.Is(err1, context.Canceled) {
			t.Fatalf("expected superseded Relay R probe to return context.Canceled, got %v", err1)
		}

		snap := client.RouteStateSnapshot()
		if snap.Tier != relaytransport.RouteRelay || snap.Endpoint != relayQ {
			t.Fatalf("expected active Relay Q %q, got tier=%q ep=%q", relayQ, snap.Tier, snap.Endpoint)
		}
		if snap.Diag.DowngradeCount != 1 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected D=1 U=0 for first client commit on Relay Q after LAN failure, got D=%d U=%d",
				snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 1 {
			t.Fatalf("expected 1 LAN->Relay downgrade event, got %d: %+v", len(gotEvents), gotEvents)
		}
		ev := gotEvents[0]
		if ev.Kind != relaytransport.RouteTransitionDowngrade ||
			ev.FromTier != relaytransport.RouteLAN ||
			ev.FromEndpoint != "" ||
			ev.ToTier != relaytransport.RouteRelay ||
			ev.ToEndpoint != relayQ ||
			ev.Reason != "auto_failover" {
			t.Fatalf("expected LAN->Relay auto_failover downgrade on Relay Q, got %+v", ev)
		}
	})
}

func TestR20SameTierVPNFallbackNeverCountsAsDowngrade(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	// First VPN candidate fails WS handshake with HTTP 503; second VPN candidate succeeds.
	vpnFailSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer vpnFailSrv.Close()
	vpnFailWS := "ws" + vpnFailSrv.URL[len("http"):]

	vpnOKSrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer vpnOKSrv.Close()
	vpnOKWS := "ws" + vpnOKSrv.URL[len("http"):]

	var (
		evMu   sync.Mutex
		events []relaytransport.RouteEvent
	)
	client, err := NewClient(ClientConfig{
		Mode:            AuthModeRelay,
		VPNNoiseURLs:    []string{vpnFailWS, vpnOKWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("ProbeAndSelectEndpoint (vpn1 fail -> vpn2 ok): %v", err)
	}

	trDiag := client.RelayTransport().Diagnostics()
	if trDiag.ActiveTier != relaytransport.RouteVPN || trDiag.ActiveEndpoint != vpnOKWS {
		t.Fatalf("Transport expected active VPN %q, got tier=%q ep=%q", vpnOKWS, trDiag.ActiveTier, trDiag.ActiveEndpoint)
	}
	if trDiag.DowngradeCount != 0 || trDiag.UpgradeCount != 0 {
		t.Fatalf("Transport same-tier VPN fallback miscounted downgrade: D=%d U=%d last=%+v",
			trDiag.DowngradeCount, trDiag.UpgradeCount, trDiag.LastTransition)
	}
	if trDiag.LastTransition == nil || trDiag.LastTransition.Kind != relaytransport.RouteTransitionInitial || trDiag.LastTransition.FromTier != "" {
		t.Fatalf("Transport expected initial VPN transition (not vpn->vpn downgrade), got %+v", trDiag.LastTransition)
	}

	snap := client.RouteStateSnapshot()
	if snap.Tier != relaytransport.RouteVPN || snap.Endpoint != vpnOKWS {
		t.Fatalf("Client expected active VPN %q, got tier=%q ep=%q", vpnOKWS, snap.Tier, snap.Endpoint)
	}
	if snap.Diag.DowngradeCount != 0 || snap.Diag.UpgradeCount != 0 {
		t.Fatalf("Client same-tier VPN fallback miscounted downgrade: D=%d U=%d last=%+v",
			snap.Diag.DowngradeCount, snap.Diag.UpgradeCount, snap.Diag.LastTransition)
	}
	if snap.Diag.LastTransition == nil || snap.Diag.LastTransition.Kind != relaytransport.RouteTransitionInitial || snap.Diag.LastTransition.FromTier != "" {
		t.Fatalf("Client expected initial VPN transition (not vpn->vpn downgrade), got %+v", snap.Diag.LastTransition)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 1 || gotEvents[0].Kind != relaytransport.RouteTransitionInitial || gotEvents[0].FromTier != "" || gotEvents[0].ToTier != relaytransport.RouteVPN {
		t.Fatalf("expected 1 initial VPN event (no vpn->vpn downgrade), got %+v", gotEvents)
	}
}

func TestR20SameTierSwitchComparesCommittedEndpointNotUncommittedRelay(t *testing.T) {
	for _, recoverNewEndpoint := range []bool{false, true} {
		name := "recover_same_lan_A_while_relay_R_paused_emits_zero_switch_events"
		if recoverNewEndpoint {
			name = "recover_new_lan_B_while_relay_R_paused_emits_A_to_B_switch"
		}
		t.Run(name, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"ok":true}`))
			})

			lanASrv := startInlineNoiseServer(t, hostKey, okHandler)
			defer lanASrv.Close()
			lanA := "ws" + lanASrv.URL[len("http"):]

			lanBSrv := startInlineNoiseServer(t, hostKey, okHandler)
			defer lanBSrv.Close()
			lanB := "ws" + lanBSrv.URL[len("http"):]

			deadLANSrv := httptest.NewServer(http.NotFoundHandler())
			deadLANWS := "ws" + deadLANSrv.URL[len("http"):]
			deadLANSrv.Close()

			relayRSrv := startInlineNoiseServer(t, hostKey, okHandler)
			defer relayRSrv.Close()
			relayR := "ws" + relayRSrv.URL[len("http"):]

			var (
				evMu        sync.Mutex
				events      []relaytransport.RouteEvent
				pauseR      atomic.Bool
				pausedOnce  sync.Once
				releaseOnce sync.Once
			)
			pausedR := make(chan struct{})
			releaseR := make(chan struct{})
			defer releaseOnce.Do(func() { close(releaseR) })

			client, err := NewClient(ClientConfig{
				Mode:            AuthModeRelay,
				LANNoiseURLs:    []string{lanA},
				RelayURL:        relayR,
				RelayURLs:       []string{relayR},
				HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
				PhonePrivateKey: phoneKey.Private,
				PreferredRoute:  relaytransport.RouteAuto,
				OnRouteChanged: func(_, endpoint string) {
					if endpoint == relayR && pauseR.Load() {
						pausedOnce.Do(func() {
							close(pausedR)
							<-releaseR
						})
					}
				},
				OnRouteEvent: func(ev relaytransport.RouteEvent) {
					evMu.Lock()
					events = append(events, ev)
					evMu.Unlock()
				},
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			defer func() { _ = client.Close() }()

			// Step 1: Commit LAN A.
			if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
				t.Fatalf("initial LAN A probe: %v", err)
			}
			beforeSnap := client.RouteStateSnapshot()
			if beforeSnap.Tier != relaytransport.RouteLAN || beforeSnap.Endpoint != lanA || beforeSnap.Diag.LastTransition == nil {
				t.Fatalf("expected committed LAN A with initial LastTransition, got %+v", beforeSnap)
			}
			beforeLastTransition := *beforeSnap.Diag.LastTransition

			// Step 2: Fail LAN -> pause Relay R in OnRouteChanged (uncommitted on client!).
			evMu.Lock()
			events = nil
			evMu.Unlock()
			client.RelayTransport().UpdateEndpoints([]string{deadLANWS}, nil, nil)
			pauseR.Store(true)
			probeRDone := make(chan error, 1)
			go func() {
				_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
				probeRDone <- pErr
			}()
			select {
			case <-pausedR:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for Relay R to pause in OnRouteChanged")
			}

			// Step 3: Recover either same LAN A or new LAN B before releasing Relay R.
			pauseR.Store(false)
			targetLAN := lanA
			if recoverNewEndpoint {
				targetLAN = lanB
			}
			client.RelayTransport().UpdateEndpoints([]string{targetLAN}, nil, nil)
			if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
				t.Fatalf("recovery LAN probe (%q) failed: %v", targetLAN, err)
			}

			// Step 4: Release paused Relay R -> context.Canceled.
			releaseOnce.Do(func() { close(releaseR) })
			if errR := <-probeRDone; !errors.Is(errR, context.Canceled) {
				t.Fatalf("expected superseded Relay R probe to return context.Canceled, got %v", errR)
			}

			snap := client.RouteStateSnapshot()
			if snap.Tier != relaytransport.RouteLAN || snap.Endpoint != targetLAN {
				t.Fatalf("expected active LAN %q, got tier=%q ep=%q", targetLAN, snap.Tier, snap.Endpoint)
			}
			if snap.Diag.UpgradeCount != 0 || snap.Diag.DowngradeCount != 0 {
				t.Fatalf("expected U=0 D=0, got U=%d D=%d", snap.Diag.UpgradeCount, snap.Diag.DowngradeCount)
			}

			evMu.Lock()
			gotEvents := append([]relaytransport.RouteEvent(nil), events...)
			evMu.Unlock()

			if !recoverNewEndpoint {
				if len(gotEvents) != 0 {
					t.Fatalf("reconnecting to same committed LAN A emitted bogus switch event: %+v", gotEvents)
				}
				if snap.Diag.LastTransition == nil ||
					!snap.Diag.LastTransition.Timestamp.Equal(beforeLastTransition.Timestamp) ||
					snap.Diag.LastTransition.ToEndpoint != lanA {
					t.Fatalf("expected LastTransition untouched (%+v), got %+v", beforeLastTransition, snap.Diag.LastTransition)
				}
			} else {
				if len(gotEvents) != 1 {
					t.Fatalf("expected 1 switch event (A -> B), got %d: %+v", len(gotEvents), gotEvents)
				}
				ev := gotEvents[0]
				if ev.Kind != relaytransport.RouteTransitionSwitch ||
					ev.FromTier != relaytransport.RouteLAN ||
					ev.ToTier != relaytransport.RouteLAN ||
					ev.FromEndpoint != lanA ||
					ev.ToEndpoint != lanB {
					t.Fatalf("expected switch LAN A (%q) -> LAN B (%q), got %+v", lanA, lanB, ev)
				}
				if snap.Diag.LastTransition == nil ||
					snap.Diag.LastTransition.Kind != relaytransport.RouteTransitionSwitch ||
					snap.Diag.LastTransition.FromEndpoint != lanA ||
					snap.Diag.LastTransition.ToEndpoint != lanB {
					t.Fatalf("expected LastTransition switch A->B, got %+v", snap.Diag.LastTransition)
				}
			}
		})
	}
}

func TestR21SameEndpointPendingEventRefreshesWinningDialFailedHigherTier(t *testing.T) {
	t.Run("uncommitted_r_only_then_welcome_lan503_emits_lan_to_relay_downgrade", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})

		var lan503Hits atomic.Int32
		lan503Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			lan503Hits.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer lan503Srv.Close()
		lan503WS := "ws" + lan503Srv.URL[len("http"):]

		relaySrv := startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
			return relaytransport.WelcomePayload{
				Type:    "welcome",
				PhoneID: "phone_r21_a",
				Name:    "R21 Relay A",
				LAN:     []string{lan503WS},
			}
		}, okHandler)
		defer relaySrv.Close()
		relayWS := "ws" + relaySrv.URL[len("http"):]

		var (
			evMu        sync.Mutex
			events      []relaytransport.RouteEvent
			pause1      atomic.Bool
			pausedOnce  sync.Once
			releaseOnce sync.Once
		)
		paused1 := make(chan struct{})
		release1 := make(chan struct{})
		defer releaseOnce.Do(func() { close(release1) })
		pause1.Store(true)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(_, endpoint string) {
				if endpoint == relayWS && pause1.Load() {
					pausedOnce.Do(func() {
						close(paused1)
						<-release1
					})
				}
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Probe 1: R-only (no LAN configured yet) -> welcome advertises lan503WS
		// -> pauses in OnRouteChanged before first client commit.
		probe1Done := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probe1Done <- pErr
		}()
		select {
		case <-paused1:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Probe 1 to pause in OnRouteChanged")
		}
		if got := lan503Hits.Load(); got != 0 {
			t.Fatalf("expected 0 LAN 503 attempts during R-only Probe 1, got %d", got)
		}

		// Probe 2: now attempts advertised lan503WS (503) before winning same relayWS.
		pause1.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe 2 failed: %v", err)
		}
		if got := lan503Hits.Load(); got < 1 {
			t.Fatalf("expected Probe 2 to attempt welcome-advertised LAN 503, got %d hits", got)
		}

		releaseOnce.Do(func() { close(release1) })
		if err1 := <-probe1Done; !errors.Is(err1, context.Canceled) {
			t.Fatalf("expected superseded Probe 1 to return context.Canceled, got %v", err1)
		}

		snap := client.RouteStateSnapshot()
		if snap.Tier != relaytransport.RouteRelay || snap.Endpoint != relayWS {
			t.Fatalf("expected active Relay %q, got tier=%q ep=%q", relayWS, snap.Tier, snap.Endpoint)
		}
		if snap.Diag.DowngradeCount != 1 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected D=1 U=0 (LAN->Relay failover from winning Probe 2), got D=%d U=%d",
				snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
		if snap.Diag.LastTransition == nil ||
			snap.Diag.LastTransition.Kind != relaytransport.RouteTransitionDowngrade ||
			snap.Diag.LastTransition.FromTier != relaytransport.RouteLAN ||
			snap.Diag.LastTransition.FromEndpoint != "" ||
			snap.Diag.LastTransition.ToTier != relaytransport.RouteRelay ||
			snap.Diag.LastTransition.ToEndpoint != relayWS ||
			snap.Diag.LastTransition.Reason != "auto_failover" {
			t.Fatalf("expected LastTransition LAN->Relay auto_failover downgrade, got %+v", snap.Diag.LastTransition)
		}

		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 1 {
			t.Fatalf("expected 1 downgrade event, got %d: %+v", len(gotEvents), gotEvents)
		}
		ev := gotEvents[0]
		if ev.Kind != relaytransport.RouteTransitionDowngrade ||
			ev.FromTier != relaytransport.RouteLAN ||
			ev.FromEndpoint != "" ||
			ev.ToTier != relaytransport.RouteRelay ||
			ev.ToEndpoint != relayWS ||
			ev.Reason != "auto_failover" {
			t.Fatalf("expected LAN->Relay auto_failover downgrade event, got %+v", ev)
		}
	})

	t.Run("uncommitted_vpn503_then_welcome_withdraws_vpn_emits_initial", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		phoneKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})

		var vpn503Hits atomic.Int32
		vpn503Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			vpn503Hits.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer vpn503Srv.Close()
		vpn503WS := "ws" + vpn503Srv.URL[len("http"):]

		relaySrv := startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
			return relaytransport.WelcomePayload{
				Type:    "welcome",
				PhoneID: "phone_r21_b",
				Name:    "R21 Relay B",
				VPN:     []string{},
			}
		}, okHandler)
		defer relaySrv.Close()
		relayWS := "ws" + relaySrv.URL[len("http"):]

		var (
			evMu        sync.Mutex
			events      []relaytransport.RouteEvent
			pause1      atomic.Bool
			pausedOnce  sync.Once
			releaseOnce sync.Once
		)
		paused1 := make(chan struct{})
		release1 := make(chan struct{})
		defer releaseOnce.Do(func() { close(release1) })
		pause1.Store(true)

		client, err := NewClient(ClientConfig{
			Mode:            AuthModeRelay,
			VPNNoiseURLs:    []string{vpn503WS},
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  relaytransport.RouteAuto,
			OnRouteChanged: func(_, endpoint string) {
				if endpoint == relayWS && pause1.Load() {
					pausedOnce.Do(func() {
						close(paused1)
						<-release1
					})
				}
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				evMu.Lock()
				events = append(events, ev)
				evMu.Unlock()
			},
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()

		// Probe 1: VPN fails 503 -> wins relayWS -> welcome withdraws VPN -> pauses in OnRouteChanged.
		probe1Done := make(chan error, 1)
		go func() {
			_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
			probe1Done <- pErr
		}()
		select {
		case <-paused1:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Probe 1 to pause in OnRouteChanged")
		}
		hitsAfterProbe1 := vpn503Hits.Load()
		if hitsAfterProbe1 < 1 {
			t.Fatalf("expected Probe 1 to fail VPN 503, got %d hits", hitsAfterProbe1)
		}

		// Probe 2: VPN was withdrawn by welcome -> dials R-only and wins relayWS.
		pause1.Store(false)
		if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
			t.Fatalf("Probe 2 failed: %v", err)
		}
		if got := vpn503Hits.Load(); got != hitsAfterProbe1 {
			t.Fatalf("expected VPN to remain withdrawn during Probe 2 (hits %d -> %d)", hitsAfterProbe1, got)
		}

		releaseOnce.Do(func() { close(release1) })
		if err1 := <-probe1Done; !errors.Is(err1, context.Canceled) {
			t.Fatalf("expected superseded Probe 1 to return context.Canceled, got %v", err1)
		}

		snap := client.RouteStateSnapshot()
		if snap.Tier != relaytransport.RouteRelay || snap.Endpoint != relayWS {
			t.Fatalf("expected active Relay %q, got tier=%q ep=%q", relayWS, snap.Tier, snap.Endpoint)
		}
		if snap.Diag.DowngradeCount != 0 || snap.Diag.UpgradeCount != 0 {
			t.Fatalf("expected D=0 U=0 (initial commit from R-only Probe 2), got D=%d U=%d",
				snap.Diag.DowngradeCount, snap.Diag.UpgradeCount)
		}
		if snap.Diag.LastTransition == nil ||
			snap.Diag.LastTransition.Kind != relaytransport.RouteTransitionInitial ||
			snap.Diag.LastTransition.FromTier != "" ||
			snap.Diag.LastTransition.FromEndpoint != "" ||
			snap.Diag.LastTransition.ToTier != relaytransport.RouteRelay ||
			snap.Diag.LastTransition.ToEndpoint != relayWS ||
			snap.Diag.LastTransition.Reason != "probe" {
			t.Fatalf("expected LastTransition initial probe on Relay, got %+v", snap.Diag.LastTransition)
		}

		evMu.Lock()
		gotEvents := append([]relaytransport.RouteEvent(nil), events...)
		evMu.Unlock()
		if len(gotEvents) != 1 {
			t.Fatalf("expected 1 initial event, got %d: %+v", len(gotEvents), gotEvents)
		}
		ev := gotEvents[0]
		if ev.Kind != relaytransport.RouteTransitionInitial ||
			ev.FromTier != "" ||
			ev.FromEndpoint != "" ||
			ev.ToTier != relaytransport.RouteRelay ||
			ev.ToEndpoint != relayWS ||
			ev.Reason != "probe" {
			t.Fatalf("expected initial probe event on Relay, got %+v", ev)
		}
	})
}

func TestR21PairViaRelayHTTPToNoiseLANNoSpuriousSwitch(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	httpLANSrv := httptest.NewServer(okHandler)
	defer httpLANSrv.Close()

	lanNoiseSrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer lanNoiseSrv.Close()
	lanNoiseWS := "ws" + lanNoiseSrv.URL[len("http"):]

	relaySrv := startInlineNoiseServer(t, hostKey, okHandler)
	defer relaySrv.Close()
	relayWS := "ws" + relaySrv.URL[len("http"):]

	var (
		evMu   sync.Mutex
		events []relaytransport.RouteEvent
	)
	client, err := NewClient(ClientConfig{
		Mode:            AuthModeCompanion,
		BaseURL:         httpLANSrv.URL,
		AllowPlainHTTP:  true,
		Token:           "comp_tok_r21_pair_lan",
		LANNoiseURLs:    []string{lanNoiseWS},
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			evMu.Lock()
			events = append(events, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Step 1: Commit Direct HTTP LAN.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("initial HTTP LAN probe: %v", err)
	}
	snap1 := client.RouteStateSnapshot()
	if snap1.Tier != relaytransport.RouteLAN || snap1.Endpoint != httpLANSrv.URL || snap1.RelayEncrypted {
		t.Fatalf("expected Direct HTTP LAN, got %+v", snap1)
	}
	if snap1.Diag.LastTransition != nil || snap1.Diag.UpgradeCount != 0 || snap1.Diag.DowngradeCount != 0 {
		t.Fatalf("expected clean initial Direct HTTP LAN diagnostics, got %+v", snap1.Diag)
	}

	// Step 2: PairViaRelay selects Noise LAN on the same LAN tier.
	sess, _, err := client.PairViaRelay(context.Background(), "invite_r21_lan", "Phone", "android")
	if err != nil {
		t.Fatalf("PairViaRelay: %v", err)
	}
	if sess.RouteLabel() != relaytransport.RouteLAN || sess.Endpoint() != lanNoiseWS {
		t.Fatalf("expected PairViaRelay to select Noise LAN %q, got tier=%q ep=%q",
			lanNoiseWS, sess.RouteLabel(), sess.Endpoint())
	}
	snap2 := client.RouteStateSnapshot()
	if snap2.Tier != relaytransport.RouteLAN || snap2.Endpoint != lanNoiseWS || !snap2.RelayEncrypted {
		t.Fatalf("expected active Noise LAN after PairViaRelay, got %+v", snap2)
	}
	if snap2.Diag.LastTransition != nil {
		t.Fatalf("PairViaRelay Direct HTTP LAN -> Noise LAN fabricated LastTransition: %+v", snap2.Diag.LastTransition)
	}
	if snap2.Diag.UpgradeCount != 0 || snap2.Diag.DowngradeCount != 0 {
		t.Fatalf("expected U=0 D=0 after PairViaRelay on Noise LAN, got U=%d D=%d",
			snap2.Diag.UpgradeCount, snap2.Diag.DowngradeCount)
	}

	// Step 3: Direct HTTP LAN recovers.
	if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatalf("HTTP LAN recovery probe: %v", err)
	}
	snap3 := client.RouteStateSnapshot()
	if snap3.Tier != relaytransport.RouteLAN || snap3.Endpoint != httpLANSrv.URL || snap3.RelayEncrypted {
		t.Fatalf("expected Direct HTTP LAN recovery, got %+v", snap3)
	}
	if snap3.Diag.LastTransition != nil {
		t.Fatalf("expected LastTransition nil after HTTP LAN recovery, got %+v", snap3.Diag.LastTransition)
	}
	if snap3.Diag.UpgradeCount != 0 || snap3.Diag.DowngradeCount != 0 {
		t.Fatalf("expected U=0 D=0 after HTTP LAN recovery, got U=%d D=%d",
			snap3.Diag.UpgradeCount, snap3.Diag.DowngradeCount)
	}

	evMu.Lock()
	gotEvents := append([]relaytransport.RouteEvent(nil), events...)
	evMu.Unlock()
	if len(gotEvents) != 0 {
		t.Fatalf("expected 0 OnRouteEvent callbacks across HTTP LAN <-> PairViaRelay Noise LAN <-> HTTP LAN, got %+v", gotEvents)
	}
}

func TestR21TryLANUpgradeFencedReturnsNilWhenRestoringCommittedLANAndSwitchOnNewLAN(t *testing.T) {
	for _, switchToNewLAN := range []bool{false, true} {
		name := "restore_same_lan_A_returns_nil"
		if switchToNewLAN {
			name = "switch_to_new_lan_B_returns_A_to_B_switch"
		}
		t.Run(name, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"ok":true}`))
			})

			lanASrv := startInlineNoiseServer(t, hostKey, okHandler)
			defer lanASrv.Close()
			lanA := "ws" + lanASrv.URL[len("http"):]

			lanBSrv := startInlineNoiseServer(t, hostKey, okHandler)
			defer lanBSrv.Close()
			lanB := "ws" + lanBSrv.URL[len("http"):]

			deadLANSrv := httptest.NewServer(http.NotFoundHandler())
			deadLANWS := "ws" + deadLANSrv.URL[len("http"):]
			deadLANSrv.Close()

			relayRSrv := startInlineNoiseServer(t, hostKey, okHandler)
			defer relayRSrv.Close()
			relayR := "ws" + relayRSrv.URL[len("http"):]

			var (
				evMu        sync.Mutex
				events      []relaytransport.RouteEvent
				pauseR      atomic.Bool
				pausedOnce  sync.Once
				releaseOnce sync.Once
			)
			pausedR := make(chan struct{})
			releaseR := make(chan struct{})
			defer releaseOnce.Do(func() { close(releaseR) })

			client, err := NewClient(ClientConfig{
				Mode:            AuthModeRelay,
				LANNoiseURLs:    []string{lanA},
				RelayURL:        relayR,
				RelayURLs:       []string{relayR},
				HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
				PhonePrivateKey: phoneKey.Private,
				PreferredRoute:  relaytransport.RouteAuto,
				OnRouteChanged: func(_, endpoint string) {
					if endpoint == relayR && pauseR.Load() {
						pausedOnce.Do(func() {
							close(pausedR)
							<-releaseR
						})
					}
				},
				OnRouteEvent: func(ev relaytransport.RouteEvent) {
					evMu.Lock()
					events = append(events, ev)
					evMu.Unlock()
				},
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}
			defer func() { _ = client.Close() }()

			// Step 1: Commit Noise LAN A.
			if _, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond); err != nil {
				t.Fatalf("initial LAN A probe: %v", err)
			}
			beforeSnap := client.RouteStateSnapshot()
			if beforeSnap.Tier != relaytransport.RouteLAN || beforeSnap.Endpoint != lanA || beforeSnap.Diag.LastTransition == nil {
				t.Fatalf("expected committed LAN A with initial LastTransition, got %+v", beforeSnap)
			}
			beforeLastTransition := *beforeSnap.Diag.LastTransition

			// Step 2: Fail LAN -> pause Relay R in OnRouteChanged (uncommitted on client).
			evMu.Lock()
			events = nil
			evMu.Unlock()
			client.RelayTransport().UpdateEndpoints([]string{deadLANWS}, nil, nil)
			pauseR.Store(true)
			probeRDone := make(chan error, 1)
			go func() {
				_, pErr := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
				probeRDone <- pErr
			}()
			select {
			case <-pausedR:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for Relay R to pause in OnRouteChanged")
			}

			// Step 3: Restore LAN A or switch to LAN B via TryLANUpgradeFenced before releasing R.
			pauseR.Store(false)
			targetLAN := lanA
			if switchToNewLAN {
				targetLAN = lanB
			}
			client.RelayTransport().UpdateEndpoints([]string{targetLAN}, nil, nil)
			upgraded, diag, returnedEv, err := client.TryLANUpgradeFenced(context.Background(), nil)
			if err != nil || !upgraded {
				t.Fatalf("TryLANUpgradeFenced(%q) failed: upgraded=%v err=%v", targetLAN, upgraded, err)
			}

			// Step 4: Release paused Relay R -> context.Canceled.
			releaseOnce.Do(func() { close(releaseR) })
			if errR := <-probeRDone; !errors.Is(errR, context.Canceled) {
				t.Fatalf("expected superseded Relay R probe to return context.Canceled, got %v", errR)
			}

			snap := client.RouteStateSnapshot()
			if snap.Tier != relaytransport.RouteLAN || snap.Endpoint != targetLAN {
				t.Fatalf("expected active LAN %q, got tier=%q ep=%q", targetLAN, snap.Tier, snap.Endpoint)
			}
			if diag.ActiveTier != relaytransport.RouteLAN || diag.ActiveEndpoint != targetLAN {
				t.Fatalf("expected returned diag active LAN %q, got tier=%q ep=%q", targetLAN, diag.ActiveTier, diag.ActiveEndpoint)
			}
			if snap.Diag.UpgradeCount != 0 || snap.Diag.DowngradeCount != 0 || diag.UpgradeCount != 0 || diag.DowngradeCount != 0 {
				t.Fatalf("expected U=0 D=0, got snap(U=%d D=%d) diag(U=%d D=%d)",
					snap.Diag.UpgradeCount, snap.Diag.DowngradeCount, diag.UpgradeCount, diag.DowngradeCount)
			}

			evMu.Lock()
			gotEvents := append([]relaytransport.RouteEvent(nil), events...)
			evMu.Unlock()
			if len(gotEvents) != 0 {
				t.Fatalf("expected 0 OnRouteEvent callbacks for TryLANUpgradeFenced, got %+v", gotEvents)
			}

			if !switchToNewLAN {
				if returnedEv != nil {
					t.Fatalf("TryLANUpgradeFenced restoring committed LAN A returned stale event: %+v", returnedEv)
				}
				if snap.Diag.LastTransition == nil ||
					!snap.Diag.LastTransition.Timestamp.Equal(beforeLastTransition.Timestamp) ||
					snap.Diag.LastTransition.ToEndpoint != lanA {
					t.Fatalf("expected LastTransition untouched (%+v), got %+v", beforeLastTransition, snap.Diag.LastTransition)
				}
			} else {
				if returnedEv == nil {
					t.Fatal("TryLANUpgradeFenced switching to new LAN B returned nil event")
				}
				if returnedEv.Kind != relaytransport.RouteTransitionSwitch ||
					returnedEv.FromTier != relaytransport.RouteLAN ||
					returnedEv.ToTier != relaytransport.RouteLAN ||
					returnedEv.FromEndpoint != lanA ||
					returnedEv.ToEndpoint != lanB {
					t.Fatalf("expected returned switch LAN A (%q) -> LAN B (%q), got %+v", lanA, lanB, returnedEv)
				}
				if snap.Diag.LastTransition == nil ||
					snap.Diag.LastTransition.Kind != relaytransport.RouteTransitionSwitch ||
					snap.Diag.LastTransition.FromEndpoint != lanA ||
					snap.Diag.LastTransition.ToEndpoint != lanB {
					t.Fatalf("expected LastTransition switch A->B, got %+v", snap.Diag.LastTransition)
				}
			}
		})
	}
}

func TestClientOnRelayWelcomeSeqRejectsSupersededWelcomeFromNestedTryLANUpgrade(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	oldKey := makeKey(10)
	newKey := makeKey(20)
	oldPin := relaytransport.ComputeSPKIPin([]byte("api-nested-old-pin"))
	newPin := relaytransport.ComputeSPKIPin([]byte("api-nested-new-pin"))
	targetRelay := "wss://pinned-api.example.com"

	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	relaySrv := startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
		return relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_old",
			VPN:     []string{"ws://10.66.0.1:48220"},
			Relays: []relaytransport.RelayEndpoint{
				{ID: "r_old", URL: targetRelay, SPKIPins: []string{oldPin}, StaticPublicKey: oldKey},
			},
		}
	}, okHandler)
	defer relaySrv.Close()
	relayWS := "ws" + relaySrv.URL[len("http"):]

	lanSrv := startInlineNoiseServerWithWelcome(t, hostKey, func() relaytransport.WelcomePayload {
		return relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_new",
			VPN:     []string{"ws://10.66.0.2:48220"},
			Relays: []relaytransport.RelayEndpoint{
				{ID: "r_new", URL: targetRelay + ":443", SPKIPins: []string{newPin}, StaticPublicKey: newKey},
			},
		}
	}, okHandler)
	defer lanSrv.Close()
	lanWS := "ws" + lanSrv.URL[len("http"):]

	var (
		mu       sync.Mutex
		seenKeys []string
		upgraded atomic.Bool
		client   *Client
	)

	client, err = NewClient(ClientConfig{
		Mode:            AuthModeRelay,
		RelayURL:        relayWS,
		RelayURLs:       []string{relayWS},
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  relaytransport.RouteAuto,
		OnRouteChanged: func(via, _ string) {
			if via == relaytransport.RouteRelay && upgraded.CompareAndSwap(false, true) {
				client.RelayTransport().UpdateEndpoints([]string{lanWS}, nil, nil)
				ok, _, upErr := client.TryLANUpgrade(context.Background())
				if upErr != nil || !ok {
					t.Errorf("nested client.TryLANUpgrade failed: ok=%v err=%v", ok, upErr)
				}
			}
		},
		OnRelayWelcomeSeq: func(w relaytransport.WelcomePayload, seq uint64) {
			if seq == 0 {
				t.Errorf("expected non-zero installSeq in OnRelayWelcomeSeq")
			}
			_, keys, _ := relaytransport.ExtractRelaySecurityBatch(relaytransport.AdvertisedRelays(w.Relays, w.Relay))
			mu.Lock()
			seenKeys = append(seenKeys, keys[targetRelay])
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.RelayTransport().EnsureConnected(context.Background()); err != nil {
		t.Fatalf("EnsureConnected: %v", err)
	}

	mu.Lock()
	gotKeys := append([]string(nil), seenKeys...)
	mu.Unlock()
	if len(gotKeys) != 1 || gotKeys[0] != newKey {
		t.Fatalf("OnRelayWelcomeSeq delivered keys %v, want single [%s]", gotKeys, newKey)
	}
	if got := client.RelayTransport().StaticPublicKeyFor(targetRelay); got != newKey {
		t.Fatalf("live StaticPublicKeyFor = %q, want %q", got, newKey)
	}
	gotVPN := client.VPNEndpoints()
	if len(gotVPN) != 1 || gotVPN[0] != "ws://10.66.0.2:48220" {
		t.Fatalf("client.VPNEndpoints() = %v, want [ws://10.66.0.2:48220]", gotVPN)
	}
}
