package state

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

type pendingTestGateway struct {
	key        relaytransport.KeyPair
	apiHandler http.Handler

	mu            sync.Mutex
	code          string
	approved      bool
	refusedCode   string
	welcomeRelays []relaytransport.RelayEndpoint
	welcomeVPN    []string
	sessions      []*pendingGatewayConn
	resumeCount   int
	pairCount     int
}

func TestRelayPhoneRevocationForgetsWorkspaceProof(t *testing.T) {
	t.Parallel()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	profile := config.HostProfile{
		ID:            "relay_host",
		Mode:          config.HostModeRelay,
		RelayURL:      "wss://relay.invalid",
		AccountID:     "account",
		TenantID:      "tenant",
		HostPublicKey: "host-key",
		AddedAt:       time.Unix(1, 0),
	}
	if err := cfg.UpsertHost(profile); err != nil {
		t.Fatal(err)
	}
	binding := config.BindCredentials("token", []byte("noise"))
	if err := cfg.RememberWorkspace(profile, binding); err != nil {
		t.Fatal(err)
	}
	store := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer store.Close()
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		if err := cfg.RememberWorkspace(profile, binding); err != nil {
			t.Fatal(err)
		}
		store.forgetWorkspaceProofForRelayError(profile.ID, &relaytransport.RefusedError{Code: code})
		if cfg.CanResumeWorkspace(profile, binding) {
			t.Fatalf("%s retained the workspace proof", code)
		}
	}
}

type pendingGatewayConn struct {
	wire       *relaytransport.WSWire
	sendCipher *noise.CipherState
	sendMu     sync.Mutex
}

func (c *pendingGatewayConn) sendFrame(kind relaytransport.FrameType, stream uint32, payload []byte) error {
	encoded, err := relaytransport.EncodeFrame(kind, stream, payload)
	if err != nil {
		return err
	}
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	ct, err := c.sendCipher.Encrypt(nil, nil, encoded)
	if err != nil {
		return err
	}
	return c.wire.Write(context.Background(), ct)
}

func (g *pendingTestGateway) approveLive() {
	g.mu.Lock()
	g.approved = true
	conns := append([]*pendingGatewayConn(nil), g.sessions...)
	g.mu.Unlock()
	msg, _ := json.Marshal(relaytransport.ControlMessage{Type: "approved"})
	for _, c := range conns {
		_ = c.sendFrame(relaytransport.FrameControl, relaytransport.ControlStream, msg)
	}
}

func (g *pendingTestGateway) dropAllSockets() int {
	g.mu.Lock()
	conns := append([]*pendingGatewayConn(nil), g.sessions...)
	g.mu.Unlock()
	for _, c := range conns {
		c.wire.Close(websocket.CloseGoingAway, "network blip")
	}
	return len(conns)
}

func (g *pendingTestGateway) approveOfflineAndDropSockets() {
	g.mu.Lock()
	g.approved = true
	conns := append([]*pendingGatewayConn(nil), g.sessions...)
	g.mu.Unlock()
	for _, c := range conns {
		c.wire.Close(websocket.CloseGoingAway, "network blip")
	}
}

func (g *pendingTestGateway) rejectLive(code string) {
	g.mu.Lock()
	g.refusedCode = code
	conns := append([]*pendingGatewayConn(nil), g.sessions...)
	g.mu.Unlock()
	for _, c := range conns {
		c.wire.Close(relaytransport.CloseRefused, code)
	}
}

func (g *pendingTestGateway) start(t *testing.T) *httptest.Server {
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
			Prologue:    relaytransport.Prologue(g.key.Public),
			StaticKeypair: noise.DHKey{
				Private: g.key.Private,
				Public:  g.key.Public,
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
		if err != nil || wire.Write(r.Context(), second) != nil {
			return
		}
		third, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		helloBytes, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		var hello relaytransport.HelloPayload
		_ = json.Unmarshal(helloBytes, &hello)

		gc := &pendingGatewayConn{wire: wire, sendCipher: sendCipher}
		gc.sendMu.Lock()
		g.mu.Lock()
		if hello.Type == "pair" {
			g.pairCount++
		} else {
			g.resumeCount++
		}
		refused := g.refusedCode
		approved := g.approved
		code := g.code
		welcomeRelays := append([]relaytransport.RelayEndpoint(nil), g.welcomeRelays...)
		welcomeVPN := append([]string(nil), g.welcomeVPN...)
		if refused == "" {
			g.sessions = append(g.sessions, gc)
		}
		g.mu.Unlock()
		if refused == "" {
			defer func() {
				g.mu.Lock()
				for i, s := range g.sessions {
					if s == gc {
						g.sessions = append(g.sessions[:i], g.sessions[i+1:]...)
						break
					}
				}
				g.mu.Unlock()
			}()
		}

		var welcome relaytransport.WelcomePayload
		switch {
		case refused != "":
			welcome = relaytransport.WelcomePayload{Type: "error", Code: refused}
		case approved:
			welcome = relaytransport.WelcomePayload{
				Type:    "welcome",
				PhoneID: "phone_pending_test",
				Name:    "Studio Mac",
				Relays:  welcomeRelays,
				VPN:     welcomeVPN,
			}
		default:
			welcome = relaytransport.WelcomePayload{
				Type:    "pending",
				PhoneID: "phone_pending_test",
				Name:    "Studio Mac",
				Code:    code,
				Relays:  welcomeRelays,
				VPN:     welcomeVPN,
			}
		}
		welcomeBytes, _ := json.Marshal(welcome)
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		var writeErr error
		if err == nil {
			writeErr = wire.Write(r.Context(), welcomeCT)
		}
		gc.sendMu.Unlock()
		if err != nil || writeErr != nil {
			return
		}
		if refused != "" {
			wire.Close(relaytransport.CloseRefused, refused)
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
			frame, err := relaytransport.DecodeFrame(plain)
			if err != nil {
				return
			}
			if frame.Stream == relaytransport.ControlStream {
				var cm relaytransport.ControlMessage
				_ = json.Unmarshal(frame.Payload, &cm)
				if cm.Type == "ping" {
					pong, _ := json.Marshal(relaytransport.ControlMessage{Type: "pong"})
					_ = gc.sendFrame(relaytransport.FrameControl, relaytransport.ControlStream, pong)
				}
				continue
			}
			if frame.Kind == relaytransport.FrameRequest {
				g.mu.Lock()
				isApproved := g.approved
				g.mu.Unlock()
				if !isApproved {
					resetBytes, _ := json.Marshal(relaytransport.ResetPayload{Code: "PAIRING_PENDING"})
					_ = gc.sendFrame(relaytransport.FrameReset, frame.Stream, resetBytes)
					continue
				}
				var head relaytransport.RequestHead
				if err := json.Unmarshal(frame.Payload, &head); err != nil {
					return
				}
				streamID := frame.Stream
				go func() {
					req, _ := http.NewRequestWithContext(r.Context(), head.Method, "http://mobile.invalid"+head.Path, nil)
					for k, vals := range head.Headers {
						for _, v := range vals {
							req.Header.Add(k, v)
						}
					}
					rec := httptest.NewRecorder()
					g.apiHandler.ServeHTTP(rec, req)
					res := rec.Result()
					defer res.Body.Close()
					body, _ := io.ReadAll(res.Body)
					respHead, _ := json.Marshal(relaytransport.ResponseHead{
						Status:  res.StatusCode,
						Headers: res.Header,
					})
					_ = gc.sendFrame(relaytransport.FrameResponse, streamID, respHead)
					if len(body) > 0 {
						_ = gc.sendFrame(relaytransport.FrameData, streamID, body)
					}
					_ = gc.sendFrame(relaytransport.FrameEnd, streamID, nil)
				}()
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func testTeamHubMux(slowRefreshDelay time.Duration) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v0/me", func(w http.ResponseWriter, _ *http.Request) {
		if slowRefreshDelay > 0 {
			time.Sleep(slowRefreshDelay)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"account":{"id":"acc_1","email":"owner@example.test","display_name":"Owner"},"actors":[{"id":"act_1","tenant_id":"ten_1","kind":"human","display_name":"Owner"}]}`))
	})
	mux.HandleFunc("/v0/tenants", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Studio"}]}`))
	})
	mux.HandleFunc("/v0/tenants/ten_1/rooms", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"id":"room_1","tenant_id":"ten_1","kind":"direct","name":"General","latest_room_seq":1}],"page":{"has_more":false}}`))
	})
	mux.HandleFunc("/v0/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		<-r.Context().Done()
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[]}`))
	})
	return mux
}

func TestRelayPendingApprovalTransitionsAtomicallyWithoutStuckConnectingGap(t *testing.T) {
	t.Parallel()
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	gw := &pendingTestGateway{
		key:        hostKey,
		code:       "482915",
		apiHandler: testTeamHubMux(15 * time.Millisecond),
	}
	srv := gw.start(t)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Name:    "Studio Mac",
		HostKey: relaytransport.EncodeKey(hostKey.Public),
		Invite:  "inv_pending_atomic",
		LAN:     []string{wsURL},
	})
	if err != nil {
		t.Fatal(err)
	}

	var (
		snapsMu sync.Mutex
		snaps   []Snapshot
		store   *AppStore
	)
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store = NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnNotify: func() {
			if store == nil {
				return
			}
			snapsMu.Lock()
			snaps = append(snaps, store.Snapshot())
			snapsMu.Unlock()
		},
	})
	defer store.Close()

	if _, err := store.PairWithRelayURI(context.Background(), pairURI); err != nil {
		t.Fatalf("PairWithRelayURI: %v", err)
	}
	snap := store.Snapshot()
	if snap.RelayPendingCode != "482915" || snap.Phase != PhaseConnecting {
		t.Fatalf("pending snapshot = (code=%q phase=%q), want (482915, connecting)", snap.RelayPendingCode, snap.Phase)
	}

	// Clear recorded pre-approval snapshots so we assert every post-approval snapshot.
	snapsMu.Lock()
	snaps = nil
	snapsMu.Unlock()

	gw.approveLive()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cur := store.Snapshot()
		if cur.Phase == PhaseConnected && cur.RelayPendingCode == "" && len(cur.Rooms) == 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	cur := store.Snapshot()
	if cur.Phase != PhaseConnected || cur.RelayPendingCode != "" {
		t.Fatalf("after approval snapshot = (phase=%q code=%q err=%q), want (connected, '')", cur.Phase, cur.RelayPendingCode, cur.TransientError)
	}
	if len(cur.Rooms) != 1 {
		t.Fatalf("expected background refresh to load 1 room, got %d", len(cur.Rooms))
	}

	// Regression invariant: never emit an intermediate snapshot with
	// RelayPendingCode == "" while Phase is still PhaseConnecting (which used to
	// defeat Android/iOS prev.relayPendingCode.isNotBlank() && phase == "connected").
	snapsMu.Lock()
	defer snapsMu.Unlock()
	for i, s := range snaps {
		if s.RelayPendingCode == "" && s.Phase == PhaseConnecting {
			t.Fatalf("snapshot[%d] cleared RelayPendingCode while Phase was still %q", i, s.Phase)
		}
	}
}

func TestRelayPendingApprovalResumesAfterTransientDisconnect(t *testing.T) {
	origInit, origMax := relayPendingResumeInitialBackoff, relayPendingResumeMaxBackoff
	relayPendingResumeInitialBackoff = 20 * time.Millisecond
	relayPendingResumeMaxBackoff = 50 * time.Millisecond
	t.Cleanup(func() {
		relayPendingResumeInitialBackoff = origInit
		relayPendingResumeMaxBackoff = origMax
	})

	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	gw := &pendingTestGateway{
		key:        hostKey,
		code:       "901234",
		apiHandler: testTeamHubMux(0),
	}
	srv := gw.start(t)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Name:    "Studio Mac",
		HostKey: relaytransport.EncodeKey(hostKey.Public),
		Invite:  "inv_pending_resume",
		LAN:     []string{wsURL},
	})
	if err != nil {
		t.Fatal(err)
	}

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	if _, err := store.PairWithRelayURI(context.Background(), pairURI); err != nil {
		t.Fatalf("PairWithRelayURI: %v", err)
	}
	if got := store.Snapshot().RelayPendingCode; got != "901234" {
		t.Fatalf("RelayPendingCode = %q, want 901234", got)
	}

	// TryLANUpgrade while pending must be a no-op so it never kills the pending session.
	if store.TryLANUpgrade(context.Background()) {
		t.Fatal("TryLANUpgrade must not run while awaiting relay confirmation code")
	}

	// Simulate transient socket drop while desktop approves offline so the next
	// resume handshake observes the approved state without racing backoff.
	gw.approveOfflineAndDropSockets()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cur := store.Snapshot()
		if cur.Phase == PhaseConnected && cur.RelayPendingCode == "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	cur := store.Snapshot()
	if cur.Phase != PhaseConnected || cur.RelayPendingCode != "" {
		t.Fatalf("expected resume-after-drop to reach PhaseConnected, got phase=%q code=%q err=%q", cur.Phase, cur.RelayPendingCode, cur.TransientError)
	}
	gw.mu.Lock()
	resumes := gw.resumeCount
	gw.mu.Unlock()
	if resumes == 0 {
		t.Fatal("expected waitRelayApproval to reconnect via resume after transient drop")
	}
}

func TestRelayPendingSurfacesRejectionAndExpiryWithoutHanging(t *testing.T) {
	t.Parallel()
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	gw := &pendingTestGateway{
		key:        hostKey,
		code:       "778899",
		apiHandler: testTeamHubMux(0),
	}
	srv := gw.start(t)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Name:    "Studio Mac",
		HostKey: relaytransport.EncodeKey(hostKey.Public),
		Invite:  "inv_pending_expire",
		LAN:     []string{wsURL},
	})
	if err != nil {
		t.Fatal(err)
	}

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	if _, err := store.PairWithRelayURI(context.Background(), pairURI); err != nil {
		t.Fatalf("PairWithRelayURI: %v", err)
	}
	ctx := store.ConnectionContext()
	h, ok := cfgStore.ActiveHost()
	if !ok {
		t.Fatal("missing pending profile")
	}
	gw.rejectLive("PAIRING_EXPIRED")

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		cur := store.Snapshot()
		if cur.Phase == PhaseDisconnected && cur.RelayPendingCode == "" && cur.TransientError != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	cur := store.Snapshot()
	if cur.Phase != PhaseDisconnected || cur.RelayPendingCode != "" || cur.TransientError == "" {
		t.Fatalf("expected clean failure after expiry, got phase=%q code=%q err=%q", cur.Phase, cur.RelayPendingCode, cur.TransientError)
	}
	empty := ""
	if err := store.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{HostPublicKey: &empty}); err != nil {
		t.Fatal(err)
	}
	if snap := store.Snapshot(); ctx.Err() == nil || snap.ActiveEndpoint != "" || snap.RelayEncrypted || snap.RouteDiagnostics.ActiveTier != "" {
		t.Fatal("expired pairing retained the old connection after clearing its key")
	}
}

func TestConnectHostResumesPendingRelayPhoneIntoApprovalWait(t *testing.T) {
	t.Parallel()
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
		code:       "314159",
		apiHandler: testTeamHubMux(0),
	}
	srv := gw.start(t)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	profile := config.HostProfile{
		ID:            "relay_pending_saved",
		Name:          "Studio Mac",
		Mode:          config.HostModeRelay,
		LANNoiseURLs:  []string{wsURL},
		HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
		RelayHostID:   relaytransport.HostIDOf(hostKey.Public),
	}
	if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.UpsertHost(profile); err != nil {
		t.Fatal(err)
	}

	store := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
		t.Fatalf("ConnectHost on pending relay host: %v", err)
	}
	snap := store.Snapshot()
	if snap.RelayPendingCode != "314159" || snap.Phase != PhaseConnecting || snap.TransientError != "" {
		t.Fatalf("expected ConnectHost to enter pending wait, got code=%q phase=%q err=%q", snap.RelayPendingCode, snap.Phase, snap.TransientError)
	}

	gw.approveLive()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cur := store.Snapshot()
		if cur.Phase == PhaseConnected && cur.RelayPendingCode == "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	cur := store.Snapshot()
	if cur.Phase != PhaseConnected || cur.RelayPendingCode != "" {
		t.Fatalf("expected ConnectHost pending session to reach PhaseConnected after approval, got phase=%q code=%q err=%q", cur.Phase, cur.RelayPendingCode, cur.TransientError)
	}
}

func TestRelayPostConnectRevocationClearsProofAndBlocksOfflineReconnect(t *testing.T) {
	t.Parallel()
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			t.Parallel()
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
				ID:            "relay_revoked_" + strings.ToLower(code),
				Name:          "Studio Mac",
				Mode:          config.HostModeRelay,
				LANNoiseURLs:  []string{wsURL},
				HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:   relaytransport.HostIDOf(hostKey.Public),
				AddedAt:       time.Now().UTC(),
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
				t.Fatalf("expected workspace proof recorded after verified connect")
			}

			// Wait briefly for SSE to establish, then revoke phone live over the socket (4403 CloseRefused + refusedCode).
			deadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(deadline) {
				if store.Snapshot().SSEState == realtime.StateConnected {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			gw.rejectLive(code)

			deadline = time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				cur := store.Snapshot()
				if cur.Phase == PhaseExpired && !cfgStore.CanResumeWorkspace(savedProf, binding) {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			cur := store.Snapshot()
			if cur.Phase != PhaseExpired {
				t.Fatalf("%s: expected PhaseExpired after live revocation, got phase=%q sse=%q err=%q", code, cur.Phase, cur.SSEState, cur.TransientError)
			}
			if cur.WorkspaceScope != "" || len(cur.Rooms) != 0 || store.Cache() != nil {
				t.Fatalf("%s: expected workspace cleared after revocation, got scope=%q rooms=%d cache=%v", code, cur.WorkspaceScope, len(cur.Rooms), store.Cache() != nil)
			}
			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("%s: workspace proof survived live revocation", code)
			}

			// Now shut down the synthetic gateway completely (host offline) and start a fresh AppStore
			// pointing at the same persisted prefs/secrets/dataDir. Offline reconnect must NOT reopen the revoked workspace.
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
				t.Fatalf("%s: offline reconnect reopened revoked workspace: scope=%q rooms=%d cache=%v", code, offlineSnap.WorkspaceScope, len(offlineSnap.Rooms), offlineStore.Cache() != nil)
			}
		})
	}
}

func TestRelayRevocationDuringRefreshAndOutboxReplay(t *testing.T) {
	t.Parallel()
	for _, code := range []string{"PHONE_REMOVED", "PHONE_UNKNOWN"} {
		t.Run(code, func(t *testing.T) {
			t.Parallel()
			if !identityDenied(&relaytransport.RefusedError{Code: code}) {
				t.Fatalf("identityDenied(RefusedError{%s}) = false, want true", code)
			}
			if !identityDenied(&relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: code}) {
				t.Fatalf("identityDenied(CloseError{%s}) = false, want true", code)
			}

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
				ID:            "relay_replay_" + strings.ToLower(code),
				Name:          "Studio Mac",
				Mode:          config.HostModeRelay,
				LANNoiseURLs:  []string{wsURL},
				HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:   relaytransport.HostIDOf(hostKey.Public),
				AddedAt:       time.Now().UTC(),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}
			store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
			defer store.Close()

			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
			binding := config.BindCredentials("", phoneKey.Private)
			savedProf, _ := cfgStore.Host(profile.ID)
			if !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof after connect")
			}

			// Verify acceptReplayResult treats PHONE_REMOVED / PHONE_UNKNOWN identically to ErrUnauthorized:
			// expires workspace, clears proof immediately, and returns false (stopping replay without consuming item).
			session := store.OutboxSession()
			if accepted := store.acceptReplayResult(session, &relaytransport.RefusedError{Code: code}); accepted {
				t.Fatalf("acceptReplayResult(%s) = true, want false", code)
			}
			if store.Snapshot().Phase != PhaseExpired {
				t.Fatalf("expected PhaseExpired after acceptReplayResult(%s), got %q", code, store.Snapshot().Phase)
			}
			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("workspace proof survived acceptReplayResult(%s)", code)
			}

			// Re-verify RefreshActiveHost path when host refuses resume with RefusedError{code}:
			// pause background SSE before reconnecting so SSE cannot race and prematurely
			// expire the workspace before RefreshActiveHost dials.
			store.SetSuspended(true)
			gw.mu.Lock()
			gw.refusedCode = ""
			gw.mu.Unlock()
			if err := store.ConnectHost(context.Background(), profile.ID); err != nil {
				t.Fatalf("second ConnectHost: %v", err)
			}
			// Drain initial background sidebar-organization pull so no background RPC
			// can trigger a reconnect while we drop the socket for RefreshActiveHost.
			store.orgSyncWG.Wait()
			savedProf, _ = cfgStore.Host(profile.ID)
			if !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatal("expected workspace proof after second connect")
			}
			store.mu.RLock()
			liveClient := store.client
			store.mu.RUnlock()
			if liveClient == nil || liveClient.RelayTransport() == nil {
				t.Fatal("expected active relay client after second connect")
			}
			oldSess := liveClient.RelayTransport().Session()
			if oldSess == nil {
				t.Fatal("expected live relay session before dropping sockets")
			}

			gw.mu.Lock()
			gw.refusedCode = code
			gw.mu.Unlock()
			if dropped := gw.dropAllSockets(); dropped == 0 {
				t.Fatal("expected at least 1 active gateway socket to drop")
			}
			select {
			case <-oldSess.Closed():
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for relay session to close after drop (%s)", code)
			}
			if !cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("workspace proof cleared prematurely before RefreshActiveHost(%s)", code)
			}
			if gotPhase := store.Snapshot().Phase; gotPhase == PhaseExpired {
				t.Fatalf("workspace expired prematurely before RefreshActiveHost(%s): phase=%q", code, gotPhase)
			}

			err = store.RefreshActiveHost(context.Background())
			var refused *relaytransport.RefusedError
			if !errors.As(err, &refused) || refused.Code != code {
				t.Fatalf("RefreshActiveHost(%s) err = %v, want RefusedError{%s}", code, err, code)
			}
			if store.Snapshot().Phase != PhaseExpired {
				t.Fatalf("expected PhaseExpired after RefreshActiveHost(%s), got %q", code, store.Snapshot().Phase)
			}
			if cfgStore.CanResumeWorkspace(savedProf, binding) {
				t.Fatalf("workspace proof survived RefreshActiveHost(%s)", code)
			}

			// Also verify RefreshActiveHost's own revokeRefresh fallback (store_refresh.go)
			// directly when a Relay client does not pre-expire via OnRelayRevoked.
			gw.mu.Lock()
			gw.refusedCode = ""
			gw.mu.Unlock()
			fbCfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			if err := fbCfg.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := fbCfg.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}
			if err := fbCfg.SetActiveHost(profile.ID); err != nil {
				t.Fatal(err)
			}
			fbClient, err := api.NewClient(api.ClientConfig{
				Mode:            api.AuthModeRelay,
				HostPublicKey:   profile.HostPublicKey,
				PhonePrivateKey: phoneKey.Private,
				LANNoiseURLs:    []string{wsURL},
			})
			if err != nil {
				t.Fatal(err)
			}
			fbStore := NewAppStore(Options{ConfigStore: fbCfg, DataDir: t.TempDir()})
			fbStore.mu.Lock()
			fbStore.client = fbClient
			fbStore.identityHostID = profile.ID
			fbStore.profileAddedAt = profile.AddedAt
			fbStore.workspaceKey = binding
			fbStore.connGen = 1
			fbStore.phase = PhaseConnected
			fbStore.mu.Unlock()
			defer fbStore.Close()

			if err := fbStore.RefreshActiveHost(context.Background()); err != nil {
				t.Fatalf("initial fallback RefreshActiveHost(%s): %v", code, err)
			}
			fbStore.orgSyncWG.Wait()
			fbProf, _ := fbCfg.Host(profile.ID)
			if !fbCfg.CanResumeWorkspace(fbProf, binding) {
				t.Fatalf("expected workspace proof after fallback refresh (%s)", code)
			}
			fbSess := fbClient.RelayTransport().Session()
			if fbSess == nil {
				t.Fatalf("expected live relay session for fallback store (%s)", code)
			}

			gw.mu.Lock()
			gw.refusedCode = code
			gw.mu.Unlock()
			if dropped := gw.dropAllSockets(); dropped == 0 {
				t.Fatalf("expected at least 1 active gateway socket to drop for fallback store (%s)", code)
			}
			select {
			case <-fbSess.Closed():
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for fallback relay session to close (%s)", code)
			}
			if !fbCfg.CanResumeWorkspace(fbProf, binding) || fbStore.Snapshot().Phase == PhaseExpired {
				t.Fatalf("fallback workspace expired prematurely before RefreshActiveHost(%s)", code)
			}

			err = fbStore.RefreshActiveHost(context.Background())
			refused = nil
			if !errors.As(err, &refused) || refused.Code != code {
				t.Fatalf("fallback RefreshActiveHost(%s) err = %v, want RefusedError{%s}", code, err, code)
			}
			if fbStore.Snapshot().Phase != PhaseExpired {
				t.Fatalf("expected PhaseExpired after fallback RefreshActiveHost(%s), got %q", code, fbStore.Snapshot().Phase)
			}
			if fbCfg.CanResumeWorkspace(fbProf, binding) {
				t.Fatalf("fallback workspace proof survived RefreshActiveHost(%s)", code)
			}
		})
	}
}

func TestMergeRelayWelcomeFencedAgainstStaleGenerationAndHostSwitch(t *testing.T) {
	t.Parallel()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	addedA := time.Unix(100, 0).UTC()
	addedB := time.Unix(200, 0).UTC()
	hostA := config.HostProfile{
		ID:            "host_a",
		Name:          "Host A",
		Mode:          config.HostModeRelay,
		RelayURL:      "wss://relay-a.example",
		LANNoiseURLs:  []string{"ws://192.168.1.10:7787"},
		HostPublicKey: "key-a",
		PhoneID:       "phone_a_orig",
		AddedAt:       addedA,
	}
	hostB := config.HostProfile{
		ID:            "host_b",
		Name:          "Host B",
		Mode:          config.HostModeRelay,
		RelayURL:      "wss://relay-b.example",
		LANNoiseURLs:  []string{"ws://192.168.1.20:7787"},
		HostPublicKey: "key-b",
		PhoneID:       "phone_b_orig",
		AddedAt:       addedB,
	}
	if err := cfg.UpsertHost(hostA); err != nil {
		t.Fatal(err)
	}
	if err := cfg.UpsertHost(hostB); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(hostB.ID); err != nil {
		t.Fatal(err)
	}

	store := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer store.Close()

	store.mu.Lock()
	store.connGen = 5
	store.identityHostID = hostB.ID
	store.profileAddedAt = addedB
	store.phase = PhaseConnected
	store.mu.Unlock()

	staleWelcome := relaytransport.WelcomePayload{
		Type:    "welcome",
		PhoneID: "phone_poisoned",
		LAN:     []string{"ws://10.0.0.99:7787"},
		Relay:   "wss://evil-relay.example",
	}

	// 1. Wrong connGen must be ignored.
	store.mergeRelayWelcome(hostB.ID, 4, addedB, staleWelcome)
	// 2. Inactive hostID must be ignored even with matching connGen.
	store.mergeRelayWelcome(hostA.ID, 5, addedA, staleWelcome)
	// 3. Mismatched AddedAt (re-paired profile incarnation) must be ignored.
	store.mergeRelayWelcome(hostB.ID, 5, addedB.Add(-time.Second), staleWelcome)

	gotA, _ := cfg.Host(hostA.ID)
	gotB, _ := cfg.Host(hostB.ID)
	if gotA.PhoneID != "phone_a_orig" || gotB.PhoneID != "phone_b_orig" {
		t.Fatalf("stale mergeRelayWelcome mutated host profiles: A=%+v B=%+v", gotA, gotB)
	}

	// 4. Expired phase must also reject welcome merges.
	store.mu.Lock()
	store.phase = PhaseExpired
	store.mu.Unlock()
	store.mergeRelayWelcome(hostB.ID, 5, addedB, staleWelcome)
	gotB, _ = cfg.Host(hostB.ID)
	if gotB.PhoneID != "phone_b_orig" {
		t.Fatalf("expired mergeRelayWelcome mutated host B: %+v", gotB)
	}

	// 5. Current connGen + active host + matching AddedAt + active phase succeeds.
	store.mu.Lock()
	store.phase = PhaseConnected
	store.mu.Unlock()
	goodWelcome := relaytransport.WelcomePayload{
		Type:    "welcome",
		PhoneID: "phone_b_updated",
		LAN:     []string{"ws://192.168.1.21:7787"},
	}
	store.mergeRelayWelcome(hostB.ID, 5, addedB, goodWelcome)
	gotB, _ = cfg.Host(hostB.ID)
	if gotB.PhoneID != "phone_b_updated" || len(gotB.LANNoiseURLs) == 0 || gotB.LANNoiseURLs[0] != "ws://192.168.1.21:7787" {
		t.Fatalf("valid mergeRelayWelcome did not update host B: %+v", gotB)
	}

	// Sanity check api import stays used for compile clarity.
	_ = api.ErrUnauthorized
}

// Use the loopback gateway without an SSE reader so the test controls
// identity verification independently of the live Noise connection.
func openEditableRelay(t *testing.T) (*AppStore, *api.Client, config.HostProfile) {
	t.Helper()
	return openEditableRelayWithHandler(t, testTeamHubMux(0))
}

func openEditableRelayWithHandler(t *testing.T, handler http.Handler) (*AppStore, *api.Client, config.HostProfile) {
	t.Helper()
	host, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phone, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	gw := &pendingTestGateway{key: host, approved: true, apiHandler: handler}
	url := "ws" + strings.TrimPrefix(gw.start(t).URL, "http")
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	h := config.HostProfile{
		ID: "edit", Mode: config.HostModeRelay, AddedAt: time.Unix(1, 0),
		HostPublicKey: relaytransport.EncodeKey(host.Public), RelayHostID: relaytransport.HostIDOf(host.Public),
		PhoneID: "original", AccountEmail: "original@example.invalid",
		ManualRelayURL: url, RelayURL: url, RelayListKnown: true,
	}
	if err := cfg.SavePairing(h, func() error { return cfg.SaveNoisePrivateKey(h.ID, phone.Private) }); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(h.ID); err != nil {
		t.Fatal(err)
	}
	client, err := api.NewClient(api.ClientConfig{
		Mode: api.AuthModeRelay, HostPublicKey: h.HostPublicKey, PhonePrivateKey: phone.Private, RelayURL: url,
	})
	if err != nil {
		t.Fatal(err)
	}
	s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	t.Cleanup(s.Close)
	s.client, s.phase, s.identityHostID, s.profileAddedAt = client, PhaseConnected, h.ID, h.AddedAt
	s.workspaceKey = config.BindCredentials("", phone.Private)
	s.connGen = 1
	if _, err := client.RelayTransport().EnsureConnected(t.Context()); err != nil {
		t.Fatal(err)
	}
	s.syncClientRouteLocked(client)
	if s.activeRouteTier != relaytransport.RouteRelay || client.RelayTransport().Session() == nil {
		t.Fatal("no active Relay route")
	}
	return s, client, h
}

func TestRelayLiveEditWhileIdentityUnavailable(t *testing.T) {
	t.Parallel()
	for _, step := range []string{"unverified", "paused", "verified"} {
		t.Run(step, func(t *testing.T) {
			t.Parallel()
			s, client, h := openEditableRelay(t)
			if step != "unverified" {
				me := &api.CurrentIdentity{Account: api.Account{ID: "original"}}
				if err := s.bindWorkspace(t.Context(), client, s.connGen, 1, me, "team"); err != nil {
					t.Fatal(err)
				}
			}
			if step == "paused" {
				s.mu.Lock()
				s.pauseWorkspaceLocked()
				s.mu.Unlock()
			}
			route := "wss://replacement.invalid"
			if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{RelayURL: &route, PreferredRoute: new(config.RoutePreferenceRelay)}); err != nil {
				t.Fatal(err)
			}
			tr := client.RelayTransport()
			if tr.Diagnostics().PreferredRoute != relaytransport.RouteRelay {
				t.Fatal("route preference did not reach the transport")
			}
			if got := tr.Candidates(); len(got) != 1 || got[0].URL != route || tr.Session() != nil {
				t.Fatal("withdrawn Relay connection or stale retry route retained")
			}
			snap := s.Snapshot()
			if snap.ActiveEndpoint != "" || snap.ActiveRouteTier != "" || snap.RelayEncrypted || snap.RouteDiagnostics.ActiveTier != "" {
				t.Fatal("withdrawn route still visible")
			}
			if step != "verified" && (snap.WorkspaceVerified || s.SessionFor(t.Context()).Client != nil) {
				t.Fatal("route edit authorized content")
			}
		})
	}
}

func TestRelayLiveKeyEditRetiresOldClient(t *testing.T) {
	t.Parallel()
	for _, edit := range []string{"replace", "clear"} {
		t.Run(edit, func(t *testing.T) {
			t.Parallel()
			s, client, h := openEditableRelay(t)
			gen, binding := s.connGen, s.workspaceKey
			me := &api.CurrentIdentity{Account: api.Account{ID: "original"}}
			if err := s.bindWorkspace(t.Context(), client, gen, 1, me, "team"); err != nil {
				t.Fatal(err)
			}
			original, _ := s.cfg.ActiveHost()
			if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{HostPublicKey: &h.HostPublicKey}); err != nil {
				t.Fatal(err)
			}
			if !s.cfg.CanResumeWorkspace(original, binding) || client.RelayTransport().Session() == nil {
				t.Fatal("unchanged form retired a valid pairing")
			}
			key, wantID := "", ""
			if edit == "replace" {
				next, err := relaytransport.GenerateKeyPair()
				if err != nil {
					t.Fatal(err)
				}
				key, wantID = relaytransport.EncodeKey(next.Public), relaytransport.HostIDOf(next.Public)
			}
			if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{HostPublicKey: &key}); err != nil {
				t.Fatal(err)
			}
			if err := s.bindWorkspace(t.Context(), client, gen, 2, me, "team"); err == nil {
				t.Fatal("old connection authenticated a different computer")
			}
			s.mergeRelayWelcome(h.ID, gen, h.AddedAt, relaytransport.WelcomePayload{PhoneID: "late"})
			after, _ := s.cfg.ActiveHost()
			if after.HostPublicKey != key || after.RelayHostID != wantID || after.AddedAt.Equal(h.AddedAt) ||
				after.PhoneID != "" || after.AccountID != "" || after.AccountEmail != "" || after.TenantID != "" ||
				s.cfg.CanResumeWorkspace(original, binding) {
				t.Fatal("old profile identity survived a computer key change")
			}
			if snap := s.Snapshot(); snap.WorkspaceVerified || snap.WorkspaceScope != "" || snap.RelayEncrypted || snap.ActiveEndpoint != "" || client.RelayTransport().Session() != nil || s.Client() != nil {
				t.Fatal("retired client still active")
			}
		})
	}
}

func TestRelayPendingPairingEdits(t *testing.T) {
	t.Parallel()
	for _, edit := range []string{"route", "replace", "clear", "revoked"} {
		t.Run(edit, func(t *testing.T) {
			t.Parallel()
			key, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			gw := &pendingTestGateway{key: key, code: "901234", apiHandler: testTeamHubMux(0)}
			uri, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
				Name: "Pending", Invite: "pending_edit", HostKey: relaytransport.EncodeKey(key.Public),
				Relay: "ws" + strings.TrimPrefix(gw.start(t).URL, "http"),
			})
			if err != nil {
				t.Fatal(err)
			}
			cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
			t.Cleanup(s.Close)
			h, err := s.PairWithRelayURI(t.Context(), uri)
			if err != nil {
				t.Fatal(err)
			}
			ctx := s.ConnectionContext()
			s.mu.RLock()
			client, gen := s.client, s.connGen
			s.mu.RUnlock()
			if client == nil || s.Snapshot().RelayPendingCode != gw.code || s.Client() != nil {
				t.Fatal("expected approval wait without workspace access")
			}
			tr := client.RelayTransport()
			pending := tr.Session()
			if pending == nil || !pending.Pending() {
				t.Fatal("missing pending Noise session")
			}
			if edit == "route" {
				// Explicit withdrawal removes the invite URL from the advertised
				// fallbacks. A manual preference alone should leave fallbacks intact.
				s.mergeRelayWelcome(h.ID, gen, h.AddedAt, relaytransport.WelcomePayload{Relays: []relaytransport.RelayEndpoint{}})
				replacement := &pendingTestGateway{key: key, code: "901235", apiHandler: testTeamHubMux(0)}
				route := "ws" + strings.TrimPrefix(replacement.start(t).URL, "http")
				if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{RelayURL: &route, PreferredRoute: new(config.RoutePreferenceRelay)}); err != nil {
					t.Fatal(err)
				}
				if tr.Session() == pending || tr.Diagnostics().PreferredRoute != relaytransport.RouteRelay {
					t.Fatal("pending client kept withdrawn route or old preference")
				}
				deadline := time.Now().Add(5 * time.Second)
				for s.Snapshot().RelayPendingCode != replacement.code && time.Now().Before(deadline) {
					time.Sleep(10 * time.Millisecond)
				}
				if snap := s.Snapshot(); snap.RelayPendingCode != replacement.code || snap.ActiveEndpoint != route || snap.WorkspaceVerified || s.Client() != nil {
					t.Fatal("approval wait did not move to the new relay in isolation")
				}
				return
			}
			if edit == "revoked" {
				s.handleRelayRevoked(h.ID, gen, &relaytransport.RefusedError{Code: "PHONE_REMOVED"})
				if s.Snapshot().Phase != PhaseExpired {
					t.Fatal("expected an expired pairing")
				}
			}
			publicKey := ""
			if edit == "replace" {
				next, err := relaytransport.GenerateKeyPair()
				if err != nil {
					t.Fatal(err)
				}
				publicKey = relaytransport.EncodeKey(next.Public)
			}
			if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{HostPublicKey: &publicKey}); err != nil {
				t.Fatal(err)
			}
			if ctx.Err() == nil || tr.Session() != nil {
				t.Fatal("retired computer still awaiting approval")
			}
			// Deliver an approval already read by the old waiter before cancellation.
			s.activateApprovedRelayHost(ctx, gen, h, client)
			if saved, ok := cfg.Host(h.ID); !ok || !saved.LastConnectedAt.Equal(h.LastConnectedAt) {
				t.Fatal("late approval recorded a connection on the replacement profile")
			}
			if snap := s.Snapshot(); snap.Phase != PhaseDisconnected || snap.RelayPendingCode != "" || snap.WorkspaceVerified || s.Client() != nil {
				t.Fatal("late approval activated the retired computer")
			}
		})
	}
}

func TestRelayEditWithdrawsLegacyProbe(t *testing.T) {
	t.Parallel()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	h := config.HostProfile{ID: "legacy", Mode: config.HostModeCompanion, PrimaryURL: "https://legacy.invalid", AddedAt: time.Unix(1, 0), RelayURL: "wss://legacy.invalid"}
	if err := cfg.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(h.ID); err != nil {
		t.Fatal(err)
	}
	s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	t.Cleanup(s.Close)
	probe, cancel := context.WithCancel(t.Context())
	defer cancel()
	s.phase, s.identityHostID, s.profileAddedAt, s.connectCancel = PhaseConnecting, h.ID, h.AddedAt, cancel
	s.connGen = 7
	if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{RelayURL: &h.RelayURL}); err != nil || probe.Err() != nil {
		t.Fatalf("unchanged legacy URL interrupted probe: %v", err)
	}
	empty := ""
	if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{RelayURL: &empty}); err != nil {
		t.Fatal(err)
	}
	if after, ok := cfg.ActiveHost(); !ok || len(after.EffectiveRelayURLs()) != 0 || probe.Err() == nil || s.connGen == 7 {
		t.Fatal("withdrawn legacy relay can still be installed by an in-flight probe")
	}
}

func TestRelayLateRefreshCannotRecordReplacement(t *testing.T) {
	t.Parallel()
	s, client, h := openEditableRelay(t)
	gen := s.connGen
	if !s.recordRefreshedConnection(t.Context(), gen, h, client) {
		t.Fatal("current connection rejected")
	}
	before, _ := s.cfg.Host(h.ID)
	if before.LastConnectedAt.IsZero() {
		t.Fatal("current connection was not recorded")
	}
	key, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	next := relaytransport.EncodeKey(key.Public)
	if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{HostPublicKey: &next}); err != nil {
		t.Fatal(err)
	}
	if s.recordRefreshedConnection(t.Context(), gen, h, client) {
		t.Fatal("late refresh accepted after key replacement")
	}
	after, _ := s.cfg.Host(h.ID)
	if after.HostPublicKey != next || !before.LastConnectedAt.Equal(after.LastConnectedAt) {
		t.Fatal("retired connection recorded on the replacement profile")
	}
}

func TestRelayRePairFencesActivationBeforeReconnect(t *testing.T) {
	t.Parallel()
	s, client, h := openEditableRelay(t)
	gen := s.connGen
	// Stop between saving a fresh pairing and starting connectHost. Both
	// references held by the old connection still agree with each other.
	replacement := h
	replacement.AddedAt = h.AddedAt.Add(time.Second)
	replacement.PhoneID = "replacement"
	if err := s.cfg.SavePairing(replacement, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if s.recordRefreshedConnection(t.Context(), gen, h, client) {
		t.Error("old refresh stamped a newly paired profile")
	}
	s.mu.Lock()
	s.phase = PhaseConnecting
	s.mu.Unlock()
	// A late approval may have re-read the new profile by host ID.
	s.activateApprovedRelayHost(t.Context(), gen, replacement, client)
	s.mu.RLock()
	phase, stream := s.phase, s.stream
	s.mu.RUnlock()
	active, ok := s.cfg.ActiveHost()
	if !ok || active.PhoneID != replacement.PhoneID || !active.LastConnectedAt.IsZero() ||
		phase != PhaseConnecting || stream != nil {
		t.Fatal("old approval activated a newly paired host")
	}
}

func TestRelayRevokedBeforeRealtimeInstall(t *testing.T) {
	t.Parallel()
	s, client, _ := openEditableRelay(t)
	gen := s.connGen
	s.mu.Lock()
	s.phase = PhaseExpired
	s.mu.Unlock()
	s.startRealtime(client, gen)
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.stream != nil || s.streamCancel != nil {
		t.Fatal("installed a stream after pairing revocation")
	}
}

func TestRelayRevokedDuringInitialRefresh(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"finishRelayActivation", "connectHost", "afterPair"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			// Revoke after the request is sent, before the initial identity response arrives.
			started := make(chan struct{}, 1)
			proceed := make(chan struct{})
			base := testTeamHubMux(0)
			var once sync.Once
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v0/me" {
					once.Do(func() {
						started <- struct{}{}
						select {
						case <-proceed:
						case <-ctx.Done():
						}
					})
				}
				base.ServeHTTP(w, r)
			})
			s, client, h := openEditableRelayWithHandler(t, handler)
			done := make(chan error, 1)
			go func() {
				switch mode {
				case "finishRelayActivation":
					done <- s.finishRelayActivation(ctx, ctx, s.connGen, h, client)
				case "connectHost":
					done <- s.ConnectHost(ctx, h.ID)
				default:
					done <- s.connectHost(s.beginSelection(ctx), h.ID, true)
				}
			}()
			select {
			case <-started:
			case err := <-done:
				t.Fatalf("ended before identity request: %v", err)
			case <-ctx.Done():
				t.Fatal("identity request timeout")
			}
			s.mu.RLock()
			gen := s.connGen
			s.mu.RUnlock()
			errRevoked := &relaytransport.RefusedError{Code: "PHONE_REMOVED"}
			s.handleRelayRevoked(h.ID, gen, errRevoked)
			close(proceed)
			select {
			case <-done:
			case <-ctx.Done():
				t.Fatal("activation timeout")
			}
			s.mu.RLock()
			defer s.mu.RUnlock()
			if s.phase != PhaseExpired || s.sseState != realtime.StateExpired {
				t.Errorf("lost expiry on refresh completion: phase=%s sse=%s", s.phase, s.sseState)
			}
			if s.stream != nil || s.streamCancel != nil {
				t.Error("installed a new stream after revocation")
			}
			if s.transientError != api.PresentError(errRevoked) {
				t.Error("late refresh replaced the revocation error")
			}
		})
	}
}

func TestSavedHostAccountSwitchRecoversAfterTenantOutage(t *testing.T) {
	t.Parallel()
	// B has no actor to fall back to. Keep the stream handshake pending until
	// we have checked that A cannot resume and B has no workspace yet.
	recoverTenants := make(chan struct{})
	base := testTeamHubMux(0)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"account":{"id":"account_b"},"actors":[]}`))
			return
		case "/v0/tenants":
			select {
			case <-recoverTenants:
			default:
				http.Error(w, "temporarily unavailable", http.StatusServiceUnavailable)
				return
			}
		case "/v0/events":
			select {
			case <-recoverTenants:
			case <-r.Context().Done():
				return
			}
		}
		base.ServeHTTP(w, r)
	}))
	defer srv.Close()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	h := config.HostProfile{
		ID: "saved", Mode: config.HostModeCompanion, AddedAt: time.Unix(1, 0),
		PrimaryURL: srv.URL, AllowPlainHTTP: true, AccountID: "account_a", TenantID: "ten_1",
	}
	const token = "test-credential"
	if err := cfg.SavePairing(h, func() error { return cfg.SaveSecret(h.ID, token) }); err != nil {
		t.Fatal(err)
	}
	key := config.BindCredentials(token, nil)
	if err := cfg.RememberWorkspace(h, key); err != nil || !cfg.CanResumeWorkspace(h, key) {
		t.Fatalf("could not seed original owner: %v", err)
	}
	changed := make(chan struct{}, 1)
	s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir(), OnNotify: func() {
		select {
		case changed <- struct{}{}:
		default:
		}
	}})
	defer s.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	if err := s.ConnectHost(ctx, h.ID); err == nil || identityDenied(err) {
		t.Fatalf("want transient tenant error, got %v", err)
	}
	snap := s.Snapshot()
	if snap.Phase != PhaseReconnecting || snap.TransientError == "" {
		t.Fatalf("expected a retryable tenant failure, got phase %v", snap.Phase)
	}
	if cfg.CanResumeWorkspace(h, key) || snap.WorkspaceVerified || snap.WorkspaceScope != "" || s.OutboxSession().Client != nil {
		t.Fatal("workspace or replay authority survived an unconfirmed account switch")
	}
	close(recoverTenants)
	for {
		select {
		case <-changed:
			snap = s.Snapshot()
			if snap.Phase == PhaseConnected && snap.WorkspaceVerified && snap.WorkspaceScope == config.WorkspaceScope(h, "account_b", h.TenantID) {
				return
			}
		case <-ctx.Done():
			t.Fatal("stream did not recover the new account")
		}
	}
}

func TestMergeRelayWelcomeClearsStaleVPNEndpointsOnlyWhenExplicitlyEmpty(t *testing.T) {
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	addedAt := time.Now().UTC().Truncate(time.Second)
	host := config.HostProfile{
		ID:            "relay_vpn_clear",
		Name:          "VPN Mac",
		Mode:          config.HostModeRelay,
		HostPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		RelayURL:      "wss://relay.example.test",
		VPNNoiseURLs:  []string{"ws://10.126.126.2:39081"},
		AddedAt:       addedAt,
	}
	if err := cfg.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}

	s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer s.Close()
	s.mu.Lock()
	s.connGen = 1
	s.phase = PhaseConnected
	s.identityHostID = host.ID
	s.profileAddedAt = addedAt
	s.mu.Unlock()

	// Legacy welcome omitting VPN (nil) preserves existing VPNNoiseURLs.
	s.mergeRelayWelcome(host.ID, 1, addedAt, relaytransport.WelcomePayload{
		Type: "welcome",
		LAN:  []string{"ws://192.168.1.42:39081"},
		VPN:  nil,
	})
	got, _ := cfg.Host(host.ID)
	if len(got.VPNNoiseURLs) != 1 || got.VPNNoiseURLs[0] != "ws://10.126.126.2:39081" {
		t.Fatalf("legacy welcome clobbered VPNNoiseURLs: %v", got.VPNNoiseURLs)
	}

	// Explicit empty VPN slice clears stale VPNNoiseURLs.
	s.mergeRelayWelcome(host.ID, 1, addedAt, relaytransport.WelcomePayload{
		Type: "welcome",
		LAN:  []string{"ws://192.168.1.42:39081"},
		VPN:  []string{},
	})
	got, _ = cfg.Host(host.ID)
	if len(got.VPNNoiseURLs) != 0 {
		t.Fatalf("explicit empty welcome.VPN did not clear VPNNoiseURLs: %v", got.VPNNoiseURLs)
	}
}

func TestMergeRelayWelcomeBatchConflictFailClosedAndConsistentRotation(t *testing.T) {
	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	origKey := makeKey(11)
	keyA := makeKey(21)
	keyB := makeKey(31)
	rotatedKey := makeKey(41)
	origPin := relaytransport.ComputeSPKIPin([]byte("state-welcome-orig-pin"))
	pinA := relaytransport.ComputeSPKIPin([]byte("state-welcome-pin-A"))
	pinB := relaytransport.ComputeSPKIPin([]byte("state-welcome-pin-B"))
	rotatedPin := relaytransport.ComputeSPKIPin([]byte("state-welcome-rotated-pin"))
	canonRelay := "wss://relay.example.com"

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	addedAt := time.Now().UTC().Truncate(time.Second)
	host := config.HostProfile{
		ID:                    "relay_conflict_guard",
		Name:                  "Studio Mac",
		Mode:                  config.HostModeRelay,
		HostPublicKey:         makeKey(1),
		RelayURL:              canonRelay,
		RelayURLs:             []string{canonRelay},
		RelayListKnown:        true,
		RelaySPKIPins:         map[string][]string{canonRelay: {origPin}},
		RelayStaticPublicKeys: map[string]string{canonRelay: origKey},
		LANNoiseURLs:          []string{"ws://192.168.1.10:39081"},
		VPNNoiseURLs:          []string{"ws://10.66.0.5:39081"},
		PhoneID:               "phone_orig",
		AddedAt:               addedAt,
	}
	if err := cfg.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}

	s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer s.Close()
	s.mu.Lock()
	s.connGen = 7
	s.phase = PhaseConnected
	s.identityHostID = host.ID
	s.profileAddedAt = addedAt
	s.mu.Unlock()

	assertUntouched := func(label string) {
		t.Helper()
		got, ok := cfg.Host(host.ID)
		if !ok {
			t.Fatalf("%s: host missing", label)
		}
		if len(got.RelaySPKIPins) != 1 || len(got.RelaySPKIPins[canonRelay]) != 1 || got.RelaySPKIPins[canonRelay][0] != origPin {
			t.Fatalf("%s: RelaySPKIPins mutated = %v", label, got.RelaySPKIPins)
		}
		if len(got.RelayStaticPublicKeys) != 1 || got.RelayStaticPublicKeys[canonRelay] != origKey {
			t.Fatalf("%s: RelayStaticPublicKeys mutated = %v", label, got.RelayStaticPublicKeys)
		}
		if len(got.LANNoiseURLs) != 1 || got.LANNoiseURLs[0] != "ws://192.168.1.10:39081" {
			t.Fatalf("%s: LANNoiseURLs mutated = %v", label, got.LANNoiseURLs)
		}
		if len(got.VPNNoiseURLs) != 1 || got.VPNNoiseURLs[0] != "ws://10.66.0.5:39081" {
			t.Fatalf("%s: VPNNoiseURLs mutated = %v", label, got.VPNNoiseURLs)
		}
		if got.PhoneID != "phone_orig" {
			t.Fatalf("%s: PhoneID mutated = %q", label, got.PhoneID)
		}
	}

	// Conflicting SPKI pin aliases in both orders must fail closed with zero partial mutation.
	pinBatches := [][]relaytransport.RelayEndpoint{
		{
			{URL: canonRelay, SPKIPins: []string{pinA}, StaticPublicKey: keyA},
			{URL: canonRelay + ":443", SPKIPins: []string{pinB}, StaticPublicKey: keyA},
		},
		{
			{URL: canonRelay + ":443", SPKIPins: []string{pinB}, StaticPublicKey: keyA},
			{URL: canonRelay, SPKIPins: []string{pinA}, StaticPublicKey: keyA},
		},
	}
	for i, relays := range pinBatches {
		err := s.mergeRelayWelcome(host.ID, 7, addedAt, relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_should_not_apply",
			LAN:     []string{"ws://192.168.1.99:39081"},
			VPN:     []string{"ws://10.66.0.99:39081"},
			Relays:  relays,
		})
		if !errors.Is(err, relaytransport.ErrConflictingRelaySPKIPins) {
			t.Fatalf("pin batch %d: err = %v, want ErrConflictingRelaySPKIPins", i, err)
		}
		if s.Snapshot().TransientError == "" {
			t.Fatalf("pin batch %d: expected TransientError to be surfaced", i)
		}
		assertUntouched("pin conflict")
	}

	// Conflicting static key aliases in both orders must fail closed with zero partial mutation.
	keyBatches := [][]relaytransport.RelayEndpoint{
		{
			{URL: canonRelay, SPKIPins: []string{pinA}, StaticPublicKey: keyA},
			{URL: canonRelay + ".", SPKIPins: []string{pinA}, StaticPublicKey: keyB},
		},
		{
			{URL: canonRelay + ".", SPKIPins: []string{pinA}, StaticPublicKey: keyB},
			{URL: canonRelay, SPKIPins: []string{pinA}, StaticPublicKey: keyA},
		},
	}
	for i, relays := range keyBatches {
		err := s.mergeRelayWelcome(host.ID, 7, addedAt, relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_should_not_apply",
			LAN:     []string{"ws://192.168.1.99:39081"},
			VPN:     []string{"ws://10.66.0.99:39081"},
			Relays:  relays,
		})
		if !errors.Is(err, relaytransport.ErrConflictingRelayStaticKey) {
			t.Fatalf("key batch %d: err = %v, want ErrConflictingRelayStaticKey", i, err)
		}
		assertUntouched("static key conflict")
	}

	// Stale connGen with conflicting welcome must be ignored without setting TransientError.
	s.SetTransientError("")
	if err := s.mergeRelayWelcome(host.ID, 6, addedAt, relaytransport.WelcomePayload{
		Type:   "welcome",
		Relays: pinBatches[0],
	}); err != nil {
		t.Fatalf("stale connGen mergeRelayWelcome err = %v, want nil", err)
	}
	if got := s.Snapshot().TransientError; got != "" {
		t.Fatalf("stale connGen polluted TransientError = %q", got)
	}
	assertUntouched("stale conflict")

	// Consistent rotation batch cleanly rotates pins, static key, LAN, and VPN.
	err := s.mergeRelayWelcome(host.ID, 7, addedAt, relaytransport.WelcomePayload{
		Type:    "welcome",
		PhoneID: "phone_rotated",
		LAN:     []string{"ws://192.168.1.25:39081"},
		VPN:     []string{"ws://10.66.0.25:39081"},
		Relays: []relaytransport.RelayEndpoint{
			{URL: canonRelay + ":443", SPKIPins: []string{rotatedPin}, StaticPublicKey: rotatedKey},
			{URL: "https://RELAY.EXAMPLE.COM./", SPKIPins: []string{"sha256//" + rotatedPin}, StaticPublicKey: rotatedKey},
		},
	})
	if err != nil {
		t.Fatalf("consistent rotation mergeRelayWelcome err = %v", err)
	}
	got, _ := cfg.Host(host.ID)
	if len(got.RelaySPKIPins) != 1 || len(got.RelaySPKIPins[canonRelay]) != 1 || got.RelaySPKIPins[canonRelay][0] != rotatedPin {
		t.Fatalf("rotated RelaySPKIPins = %v, want [%s]", got.RelaySPKIPins, rotatedPin)
	}
	if len(got.RelayStaticPublicKeys) != 1 || got.RelayStaticPublicKeys[canonRelay] != rotatedKey {
		t.Fatalf("rotated RelayStaticPublicKeys = %v, want %s", got.RelayStaticPublicKeys, rotatedKey)
	}
	if got.PhoneID != "phone_rotated" || len(got.LANNoiseURLs) != 1 || got.LANNoiseURLs[0] != "ws://192.168.1.25:39081" {
		t.Fatalf("rotated discovery fields unexpected: %+v", got)
	}
	if len(got.VPNNoiseURLs) != 1 || got.VPNNoiseURLs[0] != "ws://10.66.0.25:39081" {
		t.Fatalf("rotated VPNNoiseURLs = %v", got.VPNNoiseURLs)
	}
}

type faultInjectingPrefsBackend struct {
	inner    *config.MemoryPreferencesBackend
	mu       sync.Mutex
	hostSets int
	setKeys  []string
	failNext bool
	failAt   int
	failErr  error
}

func (f *faultInjectingPrefsBackend) Get(key string, v any) bool {
	return f.inner.Get(key, v)
}

func (f *faultInjectingPrefsBackend) Set(key string, v any) error {
	f.mu.Lock()
	f.setKeys = append(f.setKeys, key)
	callNum := len(f.setKeys)
	if key == "linger.hosts.v1" {
		f.hostSets++
		if f.failNext {
			err := f.failErr
			f.mu.Unlock()
			return err
		}
	}
	if f.failAt > 0 && callNum == f.failAt {
		err := f.failErr
		f.mu.Unlock()
		return err
	}
	f.mu.Unlock()
	return f.inner.Set(key, v)
}

func (f *faultInjectingPrefsBackend) Delete(key string) error {
	return f.inner.Delete(key)
}

func (f *faultInjectingPrefsBackend) hostSetCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hostSets
}

func (f *faultInjectingPrefsBackend) setFail(fail bool) {
	f.mu.Lock()
	f.failNext = fail
	f.mu.Unlock()
}

func (f *faultInjectingPrefsBackend) resetTrackedSets(failAt int) {
	f.mu.Lock()
	f.setKeys = nil
	f.failAt = failAt
	f.failNext = false
	f.mu.Unlock()
}

func (f *faultInjectingPrefsBackend) trackedSetKeys() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.setKeys...)
}

func TestMergeRelayWelcomeInstallSeqPreventsOutOfOrderOverwriteAndStaleError(t *testing.T) {
	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	oldKey := makeKey(11)
	newKey := makeKey(22)
	oldPin := relaytransport.ComputeSPKIPin([]byte("state-seq-old-pin"))
	newPin := relaytransport.ComputeSPKIPin([]byte("state-seq-new-pin"))
	targetRelay := "wss://pinned-state.example.com"

	t.Run("nested_try_lan_upgrade_in_route_callback_preserves_new_key_and_pins", func(t *testing.T) {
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
			welcomeRelays: []relaytransport.RelayEndpoint{
				{ID: "r_old", URL: targetRelay, SPKIPins: []string{oldPin}, StaticPublicKey: oldKey},
			},
			welcomeVPN: []string{"ws://10.66.0.1:39081"},
		}
		relayWS := "ws" + strings.TrimPrefix(relayGW.start(t).URL, "http")

		lanGW := &pendingTestGateway{
			key:        hostKey,
			approved:   true,
			apiHandler: testTeamHubMux(0),
			welcomeRelays: []relaytransport.RelayEndpoint{
				{ID: "r_new", URL: targetRelay + ":443", SPKIPins: []string{newPin}, StaticPublicKey: newKey},
			},
			welcomeVPN: []string{"ws://10.66.0.2:39081"},
		}
		lanWS := "ws" + strings.TrimPrefix(lanGW.start(t).URL, "http")

		prefs := &faultInjectingPrefsBackend{
			inner:   config.NewMemoryPreferencesBackend(),
			failErr: errors.New("write failed"),
		}
		secrets := config.NewMemorySecretsBackend()
		cfg := config.NewStore(prefs, secrets)
		addedAt := time.Now().UTC().Truncate(time.Second)
		host := config.HostProfile{
			ID:             "relay_seq_nested",
			Name:           "Studio Mac",
			Mode:           config.HostModeRelay,
			HostPublicKey:  relaytransport.EncodeKey(hostKey.Public),
			RelayHostID:    relaytransport.HostIDOf(hostKey.Public),
			ManualRelayURL: relayWS,
			RelayURL:       relayWS,
			RelayURLs:      []string{relayWS},
			RelayListKnown: true,
			PreferredRoute: config.RoutePreferenceAuto,
			AddedAt:        addedAt,
		}
		if err := cfg.SavePairing(host, func() error { return cfg.SaveNoisePrivateKey(host.ID, phoneKey.Private) }); err != nil {
			t.Fatal(err)
		}
		if err := cfg.SetActiveHost(host.ID); err != nil {
			t.Fatal(err)
		}

		var (
			upgraded  atomic.Bool
			clientPtr atomic.Pointer[api.Client]
		)
		s := NewAppStore(Options{
			ConfigStore: cfg,
			DataDir:     t.TempDir(),
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				if ev.ToTier == relaytransport.RouteRelay && upgraded.CompareAndSwap(false, true) {
					c := clientPtr.Load()
					if c != nil {
						c.RelayTransport().UpdateEndpoints([]string{lanWS}, nil, nil)
						ok, _, upErr := c.TryLANUpgrade(context.Background())
						if upErr != nil || !ok {
							t.Errorf("nested TryLANUpgrade failed: ok=%v err=%v", ok, upErr)
						}
					}
				}
			},
		})
		defer s.Close()

		const gen uint64 = 11
		s.mu.Lock()
		s.connGen = gen
		s.phase = PhaseConnected
		s.identityHostID = host.ID
		s.profileAddedAt = addedAt
		s.mu.Unlock()

		client, err := api.NewClient(api.ClientConfig{
			Mode:            api.AuthModeRelay,
			RelayURL:        relayWS,
			RelayURLs:       []string{relayWS},
			HostPublicKey:   host.HostPublicKey,
			PhonePrivateKey: phoneKey.Private,
			PreferredRoute:  config.RoutePreferenceAuto,
			OnRouteChanged: func(via, ep string) {
				s.handleRouteChanged(gen, via, ep)
			},
			OnRouteEvent: func(ev relaytransport.RouteEvent) {
				s.handleRouteEvent(gen, ev)
			},
			OnRelayWelcomeSeq: func(w relaytransport.WelcomePayload, installSeq uint64, sec relaytransport.WelcomeSecuritySnapshot) {
				_ = s.mergeRelayWelcomeWithSecurity(host.ID, gen, addedAt, installSeq, clientPtr.Load(), w, sec)
			},
		})
		if err != nil {
			t.Fatalf("api.NewClient: %v", err)
		}
		defer func() { _ = client.Close() }()
		clientPtr.Store(client)
		s.mu.Lock()
		s.client = client
		s.mu.Unlock()

		if _, err := client.RelayTransport().EnsureConnected(context.Background()); err != nil {
			t.Fatalf("EnsureConnected: %v", err)
		}
		if !upgraded.Load() {
			t.Fatal("expected nested TryLANUpgrade to run from route event callback")
		}

		// Both live transport and persisted host profile must hold the newer LAN welcome.
		if got := client.RelayTransport().StaticPublicKeyFor(targetRelay); got != newKey {
			t.Fatalf("live StaticPublicKeyFor = %q, want %q", got, newKey)
		}
		if got := client.RelayTransport().SPKIPinsFor(targetRelay); len(got) != 1 || got[0] != newPin {
			t.Fatalf("live SPKIPinsFor = %v, want [%s]", got, newPin)
		}
		saved, _ := cfg.Host(host.ID)
		if saved.RelayStaticPublicKeys[targetRelay] != newKey {
			t.Fatalf("saved RelayStaticPublicKeys = %v, want %q", saved.RelayStaticPublicKeys, newKey)
		}
		if len(saved.RelaySPKIPins[targetRelay]) != 1 || saved.RelaySPKIPins[targetRelay][0] != newPin {
			t.Fatalf("saved RelaySPKIPins = %v, want [%s]", saved.RelaySPKIPins, newPin)
		}
		reloaded, _ := config.NewStore(prefs, secrets).Host(host.ID)
		if reloaded.RelayStaticPublicKeys[targetRelay] != newKey {
			t.Fatalf("reloaded RelayStaticPublicKeys = %v, want %q", reloaded.RelayStaticPublicKeys, newKey)
		}
		if s.Snapshot().TransientError != "" {
			t.Fatalf("unexpected TransientError = %q", s.Snapshot().TransientError)
		}
	})

	t.Run("superseded_install_seq_is_dropped_before_write_and_never_emits_stale_error", func(t *testing.T) {
		prefs := &faultInjectingPrefsBackend{
			inner:   config.NewMemoryPreferencesBackend(),
			failErr: errors.New("disk write failed"),
		}
		secrets := config.NewMemorySecretsBackend()
		cfg := config.NewStore(prefs, secrets)
		addedAt := time.Now().UTC().Truncate(time.Second)
		host := config.HostProfile{
			ID:            "relay_seq_drop",
			Name:          "Studio Mac",
			Mode:          config.HostModeRelay,
			HostPublicKey: makeKey(1),
			RelayURL:      targetRelay,
			AddedAt:       addedAt,
		}
		if err := cfg.UpsertHost(host); err != nil {
			t.Fatal(err)
		}
		if err := cfg.SetActiveHost(host.ID); err != nil {
			t.Fatal(err)
		}

		s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
		defer s.Close()
		s.mu.Lock()
		s.connGen = 3
		s.phase = PhaseConnected
		s.identityHostID = host.ID
		s.profileAddedAt = addedAt
		s.mu.Unlock()

		beforeSets := prefs.hostSetCount()
		// Apply newer seq=2 first.
		if err := s.mergeRelayWelcomeWithSeq(host.ID, 3, addedAt, 2, nil, relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_new",
			Relays: []relaytransport.RelayEndpoint{
				{URL: targetRelay, SPKIPins: []string{newPin}, StaticPublicKey: newKey},
			},
		}); err != nil {
			t.Fatalf("seq=2 mergeRelayWelcomeWithSeq: %v", err)
		}
		if got := prefs.hostSetCount() - beforeSets; got != 1 {
			t.Fatalf("seq=2 performed %d host Set calls, want 1", got)
		}

		// Arm storage writes to fail, then deliver superseded seq=1.
		prefs.setFail(true)
		if err := s.mergeRelayWelcomeWithSeq(host.ID, 3, addedAt, 1, nil, relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_old",
			Relays: []relaytransport.RelayEndpoint{
				{URL: targetRelay, SPKIPins: []string{oldPin}, StaticPublicKey: oldKey},
			},
		}); err != nil {
			t.Fatalf("superseded seq=1 returned error %v, want nil", err)
		}
		if got := prefs.hostSetCount() - beforeSets; got != 1 {
			t.Fatalf("superseded seq=1 attempted a backend write (total calls=%d, want 1)", got)
		}
		if errText := s.Snapshot().TransientError; errText != "" {
			t.Fatalf("superseded seq=1 emitted stale TransientError = %q", errText)
		}
		saved, _ := cfg.Host(host.ID)
		if saved.RelayStaticPublicKeys[targetRelay] != newKey || saved.PhoneID != "phone_new" {
			t.Fatalf("superseded seq=1 mutated saved host: %+v", saved)
		}
	})
}

func TestMergeRelayWelcomeAtomicPersistenceOnBackendWriteFailure(t *testing.T) {
	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	oldKey := makeKey(31)
	newKey := makeKey(41)
	oldPin := relaytransport.ComputeSPKIPin([]byte("state-atomic-old-pin"))
	newPin := relaytransport.ComputeSPKIPin([]byte("state-atomic-new-pin"))
	targetRelay := "wss://atomic-state.example.com"
	writeErr := errors.New("simulated backend failure")

	prefs := &faultInjectingPrefsBackend{
		inner:   config.NewMemoryPreferencesBackend(),
		failErr: writeErr,
	}
	secrets := config.NewMemorySecretsBackend()
	cfg := config.NewStore(prefs, secrets)
	addedAt := time.Now().UTC().Truncate(time.Second)
	host := config.HostProfile{
		ID:                    "relay_atomic_fail",
		Name:                  "Studio Mac",
		Mode:                  config.HostModeRelay,
		HostPublicKey:         makeKey(5),
		RelayURL:              targetRelay,
		RelayURLs:             []string{targetRelay},
		RelayListKnown:        true,
		RelaySPKIPins:         map[string][]string{targetRelay: {oldPin}},
		RelayStaticPublicKeys: map[string]string{targetRelay: oldKey},
		LANNoiseURLs:          []string{"ws://192.168.1.10:39081"},
		VPNNoiseURLs:          []string{"ws://10.66.0.10:39081"},
		PhoneID:               "phone_orig",
		AddedAt:               addedAt,
	}
	if err := cfg.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}

	s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer s.Close()
	s.mu.Lock()
	s.connGen = 9
	s.phase = PhaseConnected
	s.identityHostID = host.ID
	s.profileAddedAt = addedAt
	s.mu.Unlock()

	rotationWelcome := relaytransport.WelcomePayload{
		Type:    "welcome",
		PhoneID: "phone_rotated",
		LAN:     []string{"ws://192.168.1.25:39081"},
		VPN:     []string{"ws://10.66.0.25:39081"},
		Relays: []relaytransport.RelayEndpoint{
			{URL: targetRelay + ":443", SPKIPins: []string{newPin}, StaticPublicKey: newKey},
		},
	}

	beforeSets := prefs.hostSetCount()
	prefs.setFail(true)
	err := s.mergeRelayWelcomeWithSeq(host.ID, 9, addedAt, 1, nil, rotationWelcome)
	if !errors.Is(err, writeErr) {
		t.Fatalf("mergeRelayWelcomeWithSeq err = %v, want %v", err, writeErr)
	}
	if got := prefs.hostSetCount() - beforeSets; got != 1 {
		t.Fatalf("expected single atomic Set attempt, got %d", got)
	}
	if s.Snapshot().TransientError == "" {
		t.Fatal("expected TransientError on active host persistence failure")
	}

	// Both in-memory and freshly reloaded store must preserve oldPin + oldKey atomically.
	for _, check := range []struct {
		label string
		h     config.HostProfile
	}{
		{"in-memory", func() config.HostProfile { h, _ := cfg.Host(host.ID); return h }()},
		{"reloaded", func() config.HostProfile { h, _ := config.NewStore(prefs, secrets).Host(host.ID); return h }()},
	} {
		if len(check.h.RelaySPKIPins[targetRelay]) != 1 || check.h.RelaySPKIPins[targetRelay][0] != oldPin {
			t.Fatalf("%s RelaySPKIPins split-brain = %v, want [%s]", check.label, check.h.RelaySPKIPins, oldPin)
		}
		if check.h.RelayStaticPublicKeys[targetRelay] != oldKey {
			t.Fatalf("%s RelayStaticPublicKeys split-brain = %v, want %s", check.label, check.h.RelayStaticPublicKeys, oldKey)
		}
		if check.h.PhoneID != "phone_orig" {
			t.Fatalf("%s PhoneID mutated = %q, want phone_orig", check.label, check.h.PhoneID)
		}
	}

	// Disarm fault and retry with the same seq=1 (failed attempt must not advance lastWelcomeInstallSeq).
	prefs.setFail(false)
	if err := s.mergeRelayWelcomeWithSeq(host.ID, 9, addedAt, 1, nil, rotationWelcome); err != nil {
		t.Fatalf("retry mergeRelayWelcomeWithSeq err = %v", err)
	}
	if got := prefs.hostSetCount() - beforeSets; got != 2 {
		t.Fatalf("expected 1 Set on retry (total 2), got %d", got)
	}
	reloaded, _ := config.NewStore(prefs, secrets).Host(host.ID)
	if len(reloaded.RelaySPKIPins[targetRelay]) != 1 || reloaded.RelaySPKIPins[targetRelay][0] != newPin || reloaded.RelayStaticPublicKeys[targetRelay] != newKey {
		t.Fatalf("reloaded host after retry unexpected: pins=%v keys=%v", reloaded.RelaySPKIPins, reloaded.RelayStaticPublicKeys)
	}
}

func TestMergeRelayWelcomeNestedPartialUpdatesPreserveCumulativeSecurity(t *testing.T) {
	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	k0 := makeKey(10)
	k1 := makeKey(20)
	k2 := makeKey(30)
	p0 := relaytransport.ComputeSPKIPin([]byte("nested-cum-p0"))
	p1 := relaytransport.ComputeSPKIPin([]byte("nested-cum-p1"))
	p2 := relaytransport.ComputeSPKIPin([]byte("nested-cum-p2"))
	targetA := "wss://cum-relay-a.example.com"
	targetB := "wss://cum-relay-b.example.com"

	cases := []struct {
		name       string
		initPins   map[string][]string
		initKeys   map[string]string
		relayNodes []relaytransport.RelayEndpoint
		lanNodes   []relaytransport.RelayEndpoint
		wantPins   map[string]string
		wantKeys   map[string]string
	}{
		{
			name:     "pinOnly_after_staticKey_update",
			initPins: map[string][]string{targetA: {p0}},
			initKeys: map[string]string{targetA: k0},
			relayNodes: []relaytransport.RelayEndpoint{
				{ID: "r1", URL: targetA, StaticPublicKey: k1},
			},
			lanNodes: []relaytransport.RelayEndpoint{
				{ID: "r2", URL: targetA + ":443", SPKIPins: []string{p2}},
			},
			wantPins: map[string]string{targetA: p2},
			wantKeys: map[string]string{targetA: k1},
		},
		{
			name:     "keyOnly_after_spkiPin_update",
			initPins: map[string][]string{targetA: {p0}},
			initKeys: map[string]string{targetA: k0},
			relayNodes: []relaytransport.RelayEndpoint{
				{ID: "r1", URL: targetA, SPKIPins: []string{p1}},
			},
			lanNodes: []relaytransport.RelayEndpoint{
				{ID: "r2", URL: targetA + ".", StaticPublicKey: k2},
			},
			wantPins: map[string]string{targetA: p1},
			wantKeys: map[string]string{targetA: k2},
		},
		{
			name:     "disjoint_canonical_endpoints",
			initPins: map[string][]string{targetA: {p0}},
			initKeys: map[string]string{targetA: k0},
			relayNodes: []relaytransport.RelayEndpoint{
				{ID: "r1", URL: targetA, SPKIPins: []string{p1}, StaticPublicKey: k1},
			},
			lanNodes: []relaytransport.RelayEndpoint{
				{ID: "r2", URL: targetB + ":443", SPKIPins: []string{p2}, StaticPublicKey: k2},
			},
			wantPins: map[string]string{targetA: p1, targetB: p2},
			wantKeys: map[string]string{targetA: k1, targetB: k2},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			hostKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}

			relayGW := &pendingTestGateway{
				key:           hostKey,
				approved:      true,
				apiHandler:    testTeamHubMux(0),
				welcomeRelays: tc.relayNodes,
			}
			relayWS := "ws" + strings.TrimPrefix(relayGW.start(t).URL, "http")

			lanGW := &pendingTestGateway{
				key:           hostKey,
				approved:      true,
				apiHandler:    testTeamHubMux(0),
				welcomeRelays: tc.lanNodes,
			}
			lanWS := "ws" + strings.TrimPrefix(lanGW.start(t).URL, "http")

			prefs := &faultInjectingPrefsBackend{
				inner:   config.NewMemoryPreferencesBackend(),
				failErr: errors.New("write failed"),
			}
			secrets := config.NewMemorySecretsBackend()
			cfg := config.NewStore(prefs, secrets)
			addedAt := time.Now().UTC().Truncate(time.Second)
			host := config.HostProfile{
				ID:                    "relay_nested_" + tc.name,
				Name:                  "Studio Mac",
				Mode:                  config.HostModeRelay,
				HostPublicKey:         relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:           relaytransport.HostIDOf(hostKey.Public),
				ManualRelayURL:        relayWS,
				RelayURL:              relayWS,
				RelayURLs:             []string{relayWS},
				RelayListKnown:        true,
				RelaySPKIPins:         tc.initPins,
				RelayStaticPublicKeys: tc.initKeys,
				PreferredRoute:        config.RoutePreferenceAuto,
				AddedAt:               addedAt,
			}
			if err := cfg.SavePairing(host, func() error { return cfg.SaveNoisePrivateKey(host.ID, phoneKey.Private) }); err != nil {
				t.Fatal(err)
			}
			if err := cfg.SetActiveHost(host.ID); err != nil {
				t.Fatal(err)
			}

			var (
				upgraded  atomic.Bool
				clientPtr atomic.Pointer[api.Client]
			)
			s := NewAppStore(Options{
				ConfigStore: cfg,
				DataDir:     t.TempDir(),
				OnRouteEvent: func(ev relaytransport.RouteEvent) {
					if ev.ToTier == relaytransport.RouteRelay && upgraded.CompareAndSwap(false, true) {
						if c := clientPtr.Load(); c != nil {
							c.RelayTransport().UpdateEndpoints([]string{lanWS}, nil, nil)
							ok, _, upErr := c.TryLANUpgrade(context.Background())
							if upErr != nil || !ok {
								t.Errorf("nested TryLANUpgrade failed: ok=%v err=%v", ok, upErr)
							}
						}
					}
				},
			})
			defer s.Close()

			const gen uint64 = 15
			s.mu.Lock()
			s.connGen = gen
			s.phase = PhaseConnected
			s.identityHostID = host.ID
			s.profileAddedAt = addedAt
			s.mu.Unlock()

			client, err := api.NewClient(api.ClientConfig{
				Mode:                  api.AuthModeRelay,
				RelayURL:              relayWS,
				RelayURLs:             []string{relayWS},
				RelaySPKIPins:         tc.initPins,
				RelayStaticPublicKeys: tc.initKeys,
				HostPublicKey:         host.HostPublicKey,
				PhonePrivateKey:       phoneKey.Private,
				PreferredRoute:        config.RoutePreferenceAuto,
				OnRouteChanged: func(via, ep string) {
					s.handleRouteChanged(gen, via, ep)
				},
				OnRouteEvent: func(ev relaytransport.RouteEvent) {
					s.handleRouteEvent(gen, ev)
				},
				OnRelayWelcomeSeq: func(w relaytransport.WelcomePayload, installSeq uint64, sec relaytransport.WelcomeSecuritySnapshot) {
					_ = s.mergeRelayWelcomeWithSecurity(host.ID, gen, addedAt, installSeq, clientPtr.Load(), w, sec)
				},
			})
			if err != nil {
				t.Fatalf("api.NewClient: %v", err)
			}
			defer func() { _ = client.Close() }()
			clientPtr.Store(client)
			s.mu.Lock()
			s.client = client
			s.mu.Unlock()

			beforeSets := prefs.hostSetCount()
			if _, err := client.RelayTransport().EnsureConnected(context.Background()); err != nil {
				t.Fatalf("EnsureConnected: %v", err)
			}
			if !upgraded.Load() {
				t.Fatal("expected nested TryLANUpgrade to run from route event callback")
			}
			if gotSets := prefs.hostSetCount() - beforeSets; gotSets != 1 {
				t.Fatalf("expected 1 host Set call for winning cumulative welcome, got %d", gotSets)
			}

			saved, _ := cfg.Host(host.ID)
			reloaded, _ := config.NewStore(prefs, secrets).Host(host.ID)
			for ep, wantPin := range tc.wantPins {
				if live := client.RelayTransport().SPKIPinsFor(ep); len(live) != 1 || live[0] != wantPin {
					t.Fatalf("%s live SPKIPinsFor(%s) = %v, want [%s]", tc.name, ep, live, wantPin)
				}
				if got := saved.RelaySPKIPins[ep]; len(got) != 1 || got[0] != wantPin {
					t.Fatalf("%s saved RelaySPKIPins[%s] = %v, want [%s]", tc.name, ep, got, wantPin)
				}
				if got := reloaded.RelaySPKIPins[ep]; len(got) != 1 || got[0] != wantPin {
					t.Fatalf("%s reloaded RelaySPKIPins[%s] = %v, want [%s]", tc.name, ep, got, wantPin)
				}
			}
			for ep, wantKey := range tc.wantKeys {
				if live := client.RelayTransport().StaticPublicKeyFor(ep); live != wantKey {
					t.Fatalf("%s live StaticPublicKeyFor(%s) = %q, want %q", tc.name, ep, live, wantKey)
				}
				if got := saved.RelayStaticPublicKeys[ep]; got != wantKey {
					t.Fatalf("%s saved RelayStaticPublicKeys[%s] = %q, want %q", tc.name, ep, got, wantKey)
				}
				if got := reloaded.RelayStaticPublicKeys[ep]; got != wantKey {
					t.Fatalf("%s reloaded RelayStaticPublicKeys[%s] = %q, want %q", tc.name, ep, got, wantKey)
				}
			}
			if s.Snapshot().TransientError != "" {
				t.Fatalf("%s unexpected TransientError = %q", tc.name, s.Snapshot().TransientError)
			}
		})
	}
}

func TestMergeRelayWelcomeVerifiedPhoneIDRotationSingleAtomicWrite(t *testing.T) {
	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	oldKey := makeKey(51)
	newKey := makeKey(61)
	oldPin := relaytransport.ComputeSPKIPin([]byte("verified-rot-old-pin"))
	newPin := relaytransport.ComputeSPKIPin([]byte("verified-rot-new-pin"))
	targetRelay := "wss://verified-rot.example.com"
	writeErr := errors.New("simulated storage write failure")

	prefs := &faultInjectingPrefsBackend{
		inner:   config.NewMemoryPreferencesBackend(),
		failErr: writeErr,
	}
	secrets := config.NewMemorySecretsBackend()
	cfg := config.NewStore(prefs, secrets)
	addedAt := time.Now().UTC().Truncate(time.Second)
	origHost := config.HostProfile{
		ID:                    "r5_verified_host",
		Name:                  "Studio Mac",
		Mode:                  config.HostModeRelay,
		HostPublicKey:         makeKey(7),
		RelayURL:              targetRelay,
		RelayURLs:             []string{targetRelay},
		RelayListKnown:        true,
		RelaySPKIPins:         map[string][]string{targetRelay: {oldPin}},
		RelayStaticPublicKeys: map[string]string{targetRelay: oldKey},
		PhoneID:               "old",
		AccountID:             "acct_r5",
		TenantID:              "ten_r5",
		AddedAt:               addedAt,
	}
	if err := cfg.UpsertHost(origHost); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(origHost.ID); err != nil {
		t.Fatal(err)
	}
	binding := config.BindCredentials("", []byte("noise-private-key-r5"))
	if err := cfg.RememberWorkspace(origHost, binding); err != nil {
		t.Fatal(err)
	}
	if !cfg.CanResumeWorkspace(origHost, binding) {
		t.Fatal("precondition: expected RememberWorkspace proof to validate")
	}

	s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer s.Close()
	s.mu.Lock()
	s.connGen = 7
	s.phase = PhaseConnected
	s.identityHostID = origHost.ID
	s.profileAddedAt = addedAt
	s.workspaceKey = binding
	s.workspaceScope = config.WorkspaceScope(origHost, origHost.AccountID, origHost.TenantID)
	s.identity = &api.CurrentIdentity{Account: api.Account{ID: origHost.AccountID}}
	s.tenantID = origHost.TenantID
	verified := s.outboxSessionLocked().Verified
	s.mu.Unlock()
	if !verified {
		t.Fatal("precondition: expected outboxSessionLocked().Verified == true")
	}

	rotationWelcome := relaytransport.WelcomePayload{
		Type:    "welcome",
		PhoneID: "new",
		Relays: []relaytransport.RelayEndpoint{
			{URL: targetRelay + ":443", SPKIPins: []string{newPin}, StaticPublicKey: newKey},
		},
	}

	// 1. Failing write #1 rolls back PhoneID, pins, static key, and workspace proof together.
	prefs.resetTrackedSets(1)
	if err := s.mergeRelayWelcomeWithSeq(origHost.ID, 7, addedAt, 2, nil, rotationWelcome); !errors.Is(err, writeErr) {
		t.Fatalf("failAt=1 err = %v, want %v", err, writeErr)
	}
	if keys := prefs.trackedSetKeys(); len(keys) != 1 || keys[0] != "linger.hosts.v1" {
		t.Fatalf("failAt=1 tracked Set keys = %v, want [linger.hosts.v1]", keys)
	}
	reloadedAfterFail := config.NewStore(prefs, secrets)
	afterFailHost, _ := reloadedAfterFail.Host(origHost.ID)
	if afterFailHost.PhoneID != "old" || afterFailHost.RelayStaticPublicKeys[targetRelay] != oldKey {
		t.Fatalf("failAt=1 mutated host on disk: %+v", afterFailHost)
	}
	if !cfg.CanResumeWorkspace(afterFailHost, binding) || !reloadedAfterFail.CanResumeWorkspace(afterFailHost, binding) {
		t.Fatal("failAt=1 broke existing workspace proof for old PhoneID")
	}

	// 2. Arm failAt=2: rotation MUST succeed in ONE linger.hosts.v1 write with rebound proof.
	prefs.resetTrackedSets(2)
	if err := s.mergeRelayWelcomeWithSeq(origHost.ID, 7, addedAt, 2, nil, rotationWelcome); err != nil {
		t.Fatalf("failAt=2 mergeRelayWelcomeWithSeq err = %v, want nil", err)
	}
	if keys := prefs.trackedSetKeys(); len(keys) != 1 || keys[0] != "linger.hosts.v1" {
		t.Fatalf("failAt=2 tracked Set keys = %v, want single [linger.hosts.v1]", keys)
	}
	reloadedAfterSuccess := config.NewStore(prefs, secrets)
	saved, ok := reloadedAfterSuccess.Host(origHost.ID)
	if !ok || saved.PhoneID != "new" {
		t.Fatalf("reloaded host after rotation = %+v (ok=%v), want PhoneID=new", saved, ok)
	}
	if len(saved.RelaySPKIPins[targetRelay]) != 1 || saved.RelaySPKIPins[targetRelay][0] != newPin || saved.RelayStaticPublicKeys[targetRelay] != newKey {
		t.Fatalf("reloaded host pins/keys mismatch: pins=%v keys=%v", saved.RelaySPKIPins, saved.RelayStaticPublicKeys)
	}
	if !cfg.CanResumeWorkspace(saved, binding) {
		t.Fatal("live cfg.CanResumeWorkspace(saved, binding) = false after atomic PhoneID rotation")
	}
	if !reloadedAfterSuccess.CanResumeWorkspace(saved, binding) {
		t.Fatal("reloaded CanResumeWorkspace(saved, binding) = false after atomic PhoneID rotation")
	}
	if cfg.CanResumeWorkspace(origHost, binding) || reloadedAfterSuccess.CanResumeWorkspace(origHost, binding) {
		t.Fatal("old PhoneID unexpectedly remained resumable after rotation")
	}

	// 3. ForgetWorkspaceProof revokes BOTH embedded and legacy proofs across reload.
	prefs.resetTrackedSets(0)
	if err := cfg.ForgetWorkspaceProof(origHost.ID); err != nil {
		t.Fatalf("ForgetWorkspaceProof: %v", err)
	}
	if cfg.CanResumeWorkspace(saved, binding) {
		t.Fatal("live cfg.CanResumeWorkspace remained true after ForgetWorkspaceProof")
	}
	if config.NewStore(prefs, secrets).CanResumeWorkspace(saved, binding) {
		t.Fatal("reloaded CanResumeWorkspace remained true after ForgetWorkspaceProof")
	}
}

func TestWaitRelayApprovalTrackedByCloseWG(t *testing.T) {
	t.Parallel()
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	for i := range 3 {
		gw := &pendingTestGateway{
			key:        hostKey,
			code:       "777111",
			apiHandler: testTeamHubMux(0),
		}
		srv := gw.start(t)
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		store := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		if i%2 == 0 {
			pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
				Version: 1,
				Name:    "Close Race Host",
				HostKey: relaytransport.EncodeKey(hostKey.Public),
				Invite:  "inv_close_wg",
				LAN:     []string{wsURL},
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := store.PairWithRelayURI(t.Context(), pairURI); err != nil {
				t.Fatalf("PairWithRelayURI: %v", err)
			}
		} else {
			phoneKey, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			profile := config.HostProfile{
				ID:            "relay_close_wg",
				Name:          "Close Race Host",
				Mode:          config.HostModeRelay,
				LANNoiseURLs:  []string{wsURL},
				HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
				RelayHostID:   relaytransport.HostIDOf(hostKey.Public),
			}
			if err := cfgStore.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
				t.Fatal(err)
			}
			if err := cfgStore.UpsertHost(profile); err != nil {
				t.Fatal(err)
			}
			if err := store.ConnectHost(t.Context(), profile.ID); err != nil {
				t.Fatalf("ConnectHost: %v", err)
			}
		}
		// Immediately approve and close concurrently to catch any untracked waitRelayApproval goroutine.
		gw.approveLive()
		store.Close()
	}
}
