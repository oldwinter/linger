package state

import (
	"context"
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
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

type pendingTestGateway struct {
	key        relaytransport.KeyPair
	apiHandler http.Handler

	mu          sync.Mutex
	code        string
	approved    bool
	refusedCode string
	sessions    []*pendingGatewayConn
	resumeCount int
	pairCount   int
}

func TestRelayPhoneRevocationForgetsWorkspaceProof(t *testing.T) {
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

func (g *pendingTestGateway) dropAllSockets() {
	g.mu.Lock()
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

		g.mu.Lock()
		if hello.Type == "pair" {
			g.pairCount++
		} else {
			g.resumeCount++
		}
		refused := g.refusedCode
		approved := g.approved
		code := g.code
		g.mu.Unlock()

		var welcome relaytransport.WelcomePayload
		switch {
		case refused != "":
			welcome = relaytransport.WelcomePayload{Type: "error", Code: refused}
		case approved:
			welcome = relaytransport.WelcomePayload{Type: "welcome", PhoneID: "phone_pending_test", Name: "Studio Mac"}
		default:
			welcome = relaytransport.WelcomePayload{Type: "pending", PhoneID: "phone_pending_test", Name: "Studio Mac", Code: code}
		}
		welcomeBytes, _ := json.Marshal(welcome)
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil || wire.Write(r.Context(), welcomeCT) != nil {
			return
		}
		if refused != "" {
			wire.Close(relaytransport.CloseRefused, refused)
			return
		}

		gc := &pendingGatewayConn{wire: wire, sendCipher: sendCipher}
		g.mu.Lock()
		g.sessions = append(g.sessions, gc)
		g.mu.Unlock()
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
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	gw := &pendingTestGateway{
		key:        hostKey,
		code:       "482915",
		apiHandler: testTeamHubMux(40 * time.Millisecond),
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
	defer store.Disconnect()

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
		time.Sleep(15 * time.Millisecond)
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
	defer store.Disconnect()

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

	// Simulate transient socket drop, then desktop approves while phone is offline.
	gw.dropAllSockets()
	time.Sleep(10 * time.Millisecond)
	gw.mu.Lock()
	gw.approved = true
	gw.mu.Unlock()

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
	defer store.Disconnect()

	if _, err := store.PairWithRelayURI(context.Background(), pairURI); err != nil {
		t.Fatalf("PairWithRelayURI: %v", err)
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
}

func TestConnectHostResumesPendingRelayPhoneIntoApprovalWait(t *testing.T) {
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
	defer store.Disconnect()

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
