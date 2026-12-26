package relay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/entitlement"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

type fakeHostClient struct {
	t               *testing.T
	wsBase          string
	priv            []byte
	pub             []byte
	hostID          string
	pinnedRelayPub  ed25519.PublicKey
	entitlementTok  string
	spares          bool
	controlConn     *websocket.Conn
	onData          func(*websocket.Conn)
	spareConnsMu    sync.Mutex
	spareDialCount  int
	openDialCount   int
	revokedReceived chan struct{}
	done            chan struct{}
}

func startFakeHost(t *testing.T, wsBase string, pinnedPub ed25519.PublicKey, spares bool, entTok string, onData func(*websocket.Conn)) *fakeHostClient {
	t.Helper()
	priv, pub, err := GenerateEphemeralX25519()
	if err != nil {
		t.Fatalf("gen host key: %v", err)
	}
	h := &fakeHostClient{
		t:               t,
		wsBase:          wsBase,
		priv:            priv,
		pub:             pub,
		hostID:          HostIDFromPublicKey(pub),
		pinnedRelayPub:  pinnedPub,
		entitlementTok:  entTok,
		spares:          spares,
		onData:          onData,
		revokedReceived: make(chan struct{}),
		done:            make(chan struct{}),
	}

	headers := http.Header{}
	if entTok != "" {
		headers.Set(EntitlementHeader, entTok)
	}
	conn, resp, err := websocket.DefaultDialer.Dial(wsBase+"/v1/host", headers)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial /v1/host: %v", err)
	}
	h.controlConn = conn

	// Read challenge and verify Ed25519 signature exactly as mobilegateway does.
	var challenge controlMessage
	if err := conn.ReadJSON(&challenge); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	if challenge.Type != "challenge" {
		t.Fatalf("expected challenge, got %q", challenge.Type)
	}
	relayKey, err := base64.RawURLEncoding.DecodeString(challenge.RelayKey)
	if err != nil || len(relayKey) != 32 {
		t.Fatalf("bad relay_key: %v", err)
	}
	nonce, err := base64.RawURLEncoding.DecodeString(challenge.Nonce)
	if err != nil || len(nonce) < 16 {
		t.Fatalf("bad nonce: %v", err)
	}
	sig, err := base64.RawURLEncoding.DecodeString(challenge.ChallengeSig)
	if err != nil || len(sig) != ed25519.SignatureSize {
		t.Fatalf("bad challenge_sig: %v", err)
	}
	endpoint := strings.TrimPrefix(wsBase, "ws://") + "/v1/host"
	if !ed25519.Verify(pinnedPub, ChallengeSignatureInput(relayKey, nonce, endpoint), sig) {
		t.Fatalf("Ed25519 challenge signature verification failed for endpoint %q", endpoint)
	}

	proof, err := ComputeHostProof(priv, relayKey, nonce, pub)
	if err != nil {
		t.Fatalf("compute host proof: %v", err)
	}
	if err := conn.WriteJSON(controlMessage{
		Type:    "hello",
		HostKey: base64.RawURLEncoding.EncodeToString(pub),
		Proof:   base64.RawURLEncoding.EncodeToString(proof),
		Spares:  spares,
	}); err != nil {
		t.Fatalf("write hello: %v", err)
	}

	var ready controlMessage
	if err := conn.ReadJSON(&ready); err != nil || ready.Type != "ready" {
		t.Fatalf("expected ready, got %+v (%v)", ready, err)
	}

	go func() {
		defer close(h.done)
		for {
			var msg controlMessage
			if err := conn.ReadJSON(&msg); err != nil {
				return
			}
			switch msg.Type {
			case "spare":
				h.spareConnsMu.Lock()
				h.spareDialCount++
				h.spareConnsMu.Unlock()
				go h.dialData(msg.Conn, msg.Ticket)
			case "open":
				h.spareConnsMu.Lock()
				h.openDialCount++
				h.spareConnsMu.Unlock()
				go h.dialData(msg.Conn, msg.Ticket)
			case "revoke":
				select {
				case <-h.revokedReceived:
				default:
					close(h.revokedReceived)
				}
				return
			}
		}
	}()

	return h
}

func (h *fakeHostClient) dialData(connID, ticket string) {
	url := fmt.Sprintf("%s/v1/host/data/%s?ticket=%s", h.wsBase, connID, ticket)
	conn, resp, err := websocket.DefaultDialer.Dial(url, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return
	}
	conn.SetReadLimit(MaxFrameBytes)
	h.onData(conn)
}

func (h *fakeHostClient) close() {
	_ = h.controlConn.Close()
	<-h.done
}

func TestRelayHandshakeSpareConcurrentSpliceAndInstantRevoke(t *testing.T) {
	t.Parallel()
	id, err := GenerateIdentity()
	if err != nil {
		t.Fatalf("generate identity: %v", err)
	}
	r, err := New(Options{
		Identity:         id,
		PingInterval:     100 * time.Millisecond,
		SilenceTimeout:   5 * time.Second,
		DataDialTimeout:  3 * time.Second,
		HandshakeTimeout: 3 * time.Second,
	})
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}
	defer r.Close()

	mux := http.NewServeMux()
	r.RegisterRoutes(mux, nil)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")

	// Verify /v1/relay/info advertises static_public_key.
	resp, err := http.Get(srv.URL + "/v1/relay/info")
	if err != nil {
		t.Fatalf("GET /v1/relay/info: %v", err)
	}
	var info struct {
		RelayURL        string   `json:"relay_url"`
		StaticPublicKey string   `json:"static_public_key"`
		SPKIPins        []string `json:"spki_pins"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		t.Fatalf("decode relay info: %v", err)
	}
	_ = resp.Body.Close()
	if info.StaticPublicKey != id.PublicKeyBase64() {
		t.Fatalf("static_public_key = %q, want %q", info.StaticPublicKey, id.PublicKeyBase64())
	}

	// Host echoes binary frames back with a prefix.
	echoHandler := func(c *websocket.Conn) {
		defer c.Close()
		for {
			mt, payload, err := c.ReadMessage()
			if err != nil {
				return
			}
			if mt != websocket.BinaryMessage {
				return
			}
			if err := c.WriteMessage(websocket.BinaryMessage, append([]byte("ECHO:"), payload...)); err != nil {
				return
			}
		}
	}

	host := startFakeHost(t, wsBase, id.PublicKey, true, "", echoHandler)
	defer host.close()

	// Wait briefly for spare socket to park.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		host.spareConnsMu.Lock()
		n := host.spareDialCount
		host.spareConnsMu.Unlock()
		if n >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	host.spareConnsMu.Lock()
	if host.spareDialCount < 1 {
		host.spareConnsMu.Unlock()
		t.Fatal("expected relay to pre-warm at least one spare socket")
	}
	host.spareConnsMu.Unlock()

	// Connect 5 concurrent phones, exchange large binary frames (up to 65KB <= 70000B),
	// keep connections open, and verify instant disconnect on RevokeHost.
	const phones = 5
	conns := make([]*websocket.Conn, phones)
	var wg sync.WaitGroup
	for i := 0; i < phones; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			c, resp, err := websocket.DefaultDialer.Dial(wsBase+"/v1/connect/"+host.hostID, nil)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if err != nil {
				t.Errorf("phone %d dial failed: %v", idx, err)
				return
			}
			c.SetReadLimit(MaxFrameBytes)
			conns[idx] = c

			payload := bytes.Repeat([]byte{byte('a' + idx)}, 4096*(idx+1))
			if err := c.WriteMessage(websocket.BinaryMessage, payload); err != nil {
				t.Errorf("phone %d write failed: %v", idx, err)
				return
			}
			mt, got, err := c.ReadMessage()
			if err != nil || mt != websocket.BinaryMessage {
				t.Errorf("phone %d read failed: mt=%d err=%v", idx, mt, err)
				return
			}
			want := append([]byte("ECHO:"), payload...)
			if !bytes.Equal(got, want) {
				t.Errorf("phone %d echo mismatch: got %d bytes, want %d", idx, len(got), len(want))
			}
		}(i)
	}
	wg.Wait()

	// Revoke the host: every active spliced phone must disconnect immediately with 4403.
	disconnected := r.RevokeHost(host.hostID)
	if disconnected != phones {
		t.Fatalf("RevokeHost disconnected %d splices, want %d", disconnected, phones)
	}
	select {
	case <-host.revokedReceived:
	case <-time.After(2 * time.Second):
		t.Fatal("host did not receive {\"type\":\"revoke\"}")
	}

	for i, c := range conns {
		if c == nil {
			continue
		}
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, err := c.ReadMessage()
		if err == nil {
			t.Fatalf("phone %d still open after host revocation", i)
		}
		var ce *websocket.CloseError
		if errors.As(err, &ce) && ce.Code != CloseRefused {
			t.Fatalf("phone %d close code = %d, want %d", i, ce.Code, CloseRefused)
		}
		_ = c.Close()
	}

	// Connecting after revocation must immediately report host offline (4404).
	offlineConn, _, err := websocket.DefaultDialer.Dial(wsBase+"/v1/connect/"+host.hostID, nil)
	if err != nil {
		t.Fatalf("dial offline host: %v", err)
	}
	defer offlineConn.Close()
	_ = offlineConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, err = offlineConn.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != CloseHostOffline {
		t.Fatalf("offline host expected close code 4404, got %v", err)
	}

	// Revoked host attempting to re-register on /v1/host must be rejected with host_revoked.
	reconn, _, err := websocket.DefaultDialer.Dial(wsBase+"/v1/host", nil)
	if err != nil {
		t.Fatalf("dial /v1/host for revoked host: %v", err)
	}
	defer reconn.Close()
	var chal controlMessage
	if err := reconn.ReadJSON(&chal); err != nil {
		t.Fatalf("read challenge on reconnect: %v", err)
	}
	rKey, _ := base64.RawURLEncoding.DecodeString(chal.RelayKey)
	rNonce, _ := base64.RawURLEncoding.DecodeString(chal.Nonce)
	reProof, err := ComputeHostProof(host.priv, rKey, rNonce, host.pub)
	if err != nil {
		t.Fatalf("compute host proof on reconnect: %v", err)
	}
	if err := reconn.WriteJSON(controlMessage{
		Type:    "hello",
		HostKey: base64.RawURLEncoding.EncodeToString(host.pub),
		Proof:   base64.RawURLEncoding.EncodeToString(reProof),
		Spares:  true,
	}); err != nil {
		t.Fatalf("write hello on reconnect: %v", err)
	}
	var errMsg controlMessage
	if err := reconn.ReadJSON(&errMsg); err != nil || errMsg.Type != "error" || errMsg.Code != "host_revoked" {
		t.Fatalf("revoked host reconnect expected error host_revoked, got %+v (%v)", errMsg, err)
	}
	if !r.IsHostRevoked(host.hostID) || r.IsHostOnline(host.hostID) {
		t.Fatalf("revoked host state invalid: revoked=%v online=%v", r.IsHostRevoked(host.hostID), r.IsHostOnline(host.hostID))
	}
}

func TestRelayOptionalEntitlementGateAndHostSelfRevoke(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	ring := entitlement.NewKeyRing()
	if _, err := ring.Rotate("k1-relay"); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	entSvc := entitlement.NewService(db, cfg, ring)

	id, err := GenerateIdentity()
	if err != nil {
		t.Fatalf("gen identity: %v", err)
	}
	r, err := New(Options{
		Identity:           id,
		RequireEntitlement: true,
		Entitlements:       entSvc,
		PingInterval:       100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}
	defer r.Close()

	mux := http.NewServeMux()
	r.RegisterRoutes(mux, nil)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")

	// Missing X-Companion-Entitlement must be rejected with 401 before upgrade.
	_, resp, err := websocket.DefaultDialer.Dial(wsBase+"/v1/host", nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without entitlement, got err=%v resp=%v", err, resp)
	}
	_ = resp.Body.Close()

	// Signed valid entitlement token grants access.
	now := time.Now().UTC()
	validTok, _, err := ring.Sign(entitlement.Claims{
		V:          1,
		Iss:        "companion-cloud",
		Sub:        "usr_relay",
		Plan:       config.PlanCompanionPro,
		Features:   []string{entitlement.FeatureZeroConfigRelay},
		Iat:        now.Unix(),
		Exp:        now.Add(time.Hour).Unix(),
		GraceUntil: now.Add(15 * 24 * time.Hour).Unix(),
	})
	if err != nil {
		t.Fatalf("sign entitlement: %v", err)
	}

	host := startFakeHost(t, wsBase, id.PublicKey, false, validTok, func(c *websocket.Conn) {
		defer c.Close()
		for {
			mt, p, err := c.ReadMessage()
			if err != nil {
				return
			}
			_ = c.WriteMessage(mt, p)
		}
	})
	defer host.close()

	phoneHeaders := http.Header{EntitlementHeader: []string{validTok}}
	phoneConn, resp2, err := websocket.DefaultDialer.Dial(wsBase+"/v1/connect/"+host.hostID, phoneHeaders)
	if resp2 != nil && resp2.Body != nil {
		_ = resp2.Body.Close()
	}
	if err != nil {
		t.Fatalf("authorized phone dial failed: %v", err)
	}
	defer phoneConn.Close()

	if err := phoneConn.WriteMessage(websocket.BinaryMessage, []byte("ping-bin")); err != nil {
		t.Fatalf("phone write: %v", err)
	}
	if _, got, err := phoneConn.ReadMessage(); err != nil || string(got) != "ping-bin" {
		t.Fatalf("phone echo: %q, %v", got, err)
	}

	// Host sends {"type":"revoke"} over control link -> active splice drops immediately.
	if err := host.controlConn.WriteJSON(controlMessage{Type: "revoke"}); err != nil {
		t.Fatalf("host write revoke: %v", err)
	}
	_ = phoneConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := phoneConn.ReadMessage(); err == nil {
		t.Fatal("expected phone splice to close immediately after host sent revoke")
	}
}

func TestRelayRejectsBadHostProofAndOversizedFrame(t *testing.T) {
	t.Parallel()
	id, err := GenerateIdentity()
	if err != nil {
		t.Fatalf("gen identity: %v", err)
	}
	r, err := New(Options{
		Identity:         id,
		PingInterval:     100 * time.Millisecond,
		DataDialTimeout:  2 * time.Second,
		HandshakeTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}
	defer r.Close()

	mux := http.NewServeMux()
	r.RegisterRoutes(mux, nil)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")

	// 1. Invalid X25519 proof must be rejected with error code invalid_proof.
	badConn, _, err := websocket.DefaultDialer.Dial(wsBase+"/v1/host", nil)
	if err != nil {
		t.Fatalf("dial /v1/host: %v", err)
	}
	defer badConn.Close()
	var challenge controlMessage
	if err := badConn.ReadJSON(&challenge); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	_, fakePub, _ := GenerateEphemeralX25519()
	if err := badConn.WriteJSON(controlMessage{
		Type:    "hello",
		HostKey: base64.RawURLEncoding.EncodeToString(fakePub),
		Proof:   base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x01}, 32)),
	}); err != nil {
		t.Fatalf("write bad hello: %v", err)
	}
	var errMsg controlMessage
	if err := badConn.ReadJSON(&errMsg); err != nil || errMsg.Type != "error" || errMsg.Code != "invalid_proof" {
		t.Fatalf("expected invalid_proof error, got %+v (%v)", errMsg, err)
	}

	// 2. Binary frame > 70000 bytes must terminate splice with CloseTooLarge (4413).
	host := startFakeHost(t, wsBase, id.PublicKey, false, "", func(c *websocket.Conn) {
		defer c.Close()
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	})
	defer host.close()

	phoneConn, _, err := websocket.DefaultDialer.Dial(wsBase+"/v1/connect/"+host.hostID, nil)
	if err != nil {
		t.Fatalf("phone dial: %v", err)
	}
	defer phoneConn.Close()

	oversized := bytes.Repeat([]byte("X"), MaxFrameBytes+100)
	_ = phoneConn.WriteMessage(websocket.BinaryMessage, oversized)
	_ = phoneConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, readErr := phoneConn.ReadMessage()
	if readErr == nil {
		t.Fatal("expected oversized frame to close splice")
	}
}

func TestRelayCrossTenantRevokeIDORBlockedAndOwnershipPersisted(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "relay-ownership.db")
	db, err := storage.Open(ctx, "sqlite://"+dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	authSvc := auth.NewService(db, cfg)
	authSvc.SetScryptCostForTest(128)
	ring := entitlement.NewKeyRing()
	if _, err := ring.Rotate("k1-idor"); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	entSvc := entitlement.NewService(db, cfg, ring)

	var (
		victim, attacker *auth.AuthResponse
		errV, errA       error
		regWG            sync.WaitGroup
	)
	regWG.Add(2)
	go func() {
		defer regWG.Done()
		victim, errV = authSvc.Register(ctx, auth.RegisterRequest{
			Email:    "victim@example.com",
			Password: "victim-password-123",
		})
	}()
	go func() {
		defer regWG.Done()
		attacker, errA = authSvc.Register(ctx, auth.RegisterRequest{
			Email:    "attacker@example.com",
			Password: "attacker-password-123",
		})
	}()
	regWG.Wait()
	if errV != nil {
		t.Fatalf("register victim: %v", errV)
	}
	if errA != nil {
		t.Fatalf("register attacker: %v", errA)
	}
	victimEnt, err := entSvc.IssueForUser(ctx, victim.User.ID)
	if err != nil {
		t.Fatalf("issue victim entitlement: %v", err)
	}

	id, err := GenerateIdentity()
	if err != nil {
		t.Fatalf("gen identity: %v", err)
	}
	r, err := New(Options{
		Identity:           id,
		DB:                 db,
		Auth:               authSvc,
		RequireEntitlement: false,
		Entitlements:       entSvc,
		PingInterval:       100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}
	defer r.Close()

	mux := http.NewServeMux()
	r.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")

	postRevoke := func(bearer, hostID string) int {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/relay/hosts/"+hostID+"/revoke", nil)
		if err != nil {
			t.Fatalf("new revoke request: %v", err)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST revoke: %v", err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	// 1. Unknown/offline victim host_id must return 404 and MUST NOT be revoked.
	const unknownHostID = "0123456789abcdef0123456789abcdef"
	if status := postRevoke(attacker.AccessToken, unknownHostID); status != http.StatusNotFound {
		t.Fatalf("revoke unknown host status = %d, want 404", status)
	}
	if r.IsHostRevoked(unknownHostID) {
		t.Fatal("attacker permanently revoked an unknown/offline host_id")
	}

	// 2. Online anonymous host (RequireEntitlement=false, no auth header) has no verified owner -> 403.
	anonHost := startFakeHost(t, wsBase, id.PublicKey, false, "", func(c *websocket.Conn) {
		_ = c.Close()
	})
	defer anonHost.close()
	if status := postRevoke(attacker.AccessToken, anonHost.hostID); status != http.StatusForbidden {
		t.Fatalf("revoke anonymous host status = %d, want 403", status)
	}
	if r.IsHostRevoked(anonHost.hostID) || !r.IsHostOnline(anonHost.hostID) {
		t.Fatalf("anonymous host should remain online and unrevoked")
	}

	// 3. Victim's authenticated host (via X-Companion-Entitlement): attacker gets 403 both online and offline.
	victimHost := startFakeHost(t, wsBase, id.PublicKey, false, victimEnt.Token, func(c *websocket.Conn) {
		_ = c.Close()
	})
	if status := postRevoke(attacker.AccessToken, victimHost.hostID); status != http.StatusForbidden {
		t.Fatalf("cross-tenant revoke online victim host status = %d, want 403", status)
	}
	if r.IsHostRevoked(victimHost.hostID) || !r.IsHostOnline(victimHost.hostID) {
		t.Fatalf("victim host must remain online after cross-tenant revoke attempt")
	}

	// Disconnect victim host so it is offline; ownership persisted in DB still blocks attacker.
	victimHost.close()
	deadline := time.Now().Add(2 * time.Second)
	for r.IsHostOnline(victimHost.hostID) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if status := postRevoke(attacker.AccessToken, victimHost.hostID); status != http.StatusForbidden {
		t.Fatalf("cross-tenant revoke offline victim host status = %d, want 403", status)
	}
	if r.IsHostRevoked(victimHost.hostID) {
		t.Fatalf("attacker revoked offline victim host")
	}

	// 4. Legitimate owner can revoke their own host (even while offline) and revocation persists across Relay restarts.
	if status := postRevoke(victim.AccessToken, victimHost.hostID); status != http.StatusOK {
		t.Fatalf("owner revoke status = %d, want 200", status)
	}
	if !r.IsHostRevoked(victimHost.hostID) {
		t.Fatal("expected victim host to be marked revoked after owner revoke")
	}

	rRestarted, err := New(Options{
		Identity:     id,
		DB:           db,
		Auth:         authSvc,
		Entitlements: entSvc,
	})
	if err != nil {
		t.Fatalf("restarted relay: %v", err)
	}
	defer rRestarted.Close()
	if !rRestarted.IsHostRevoked(victimHost.hostID) {
		t.Fatal("expected host revocation to persist across Relay restart")
	}
}
