package mobilegateway

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
	"golang.org/x/crypto/curve25519"
)

func TestDirectURLsFromAddrs(t *testing.T) {
	t.Parallel()

	toIPNet := func(cidr string) net.Addr {
		t.Helper()
		ip, network, err := net.ParseCIDR(cidr)
		if err != nil {
			t.Fatalf("parse cidr %q: %v", cidr, err)
		}
		return &net.IPNet{IP: ip, Mask: network.Mask}
	}

	addrs := []net.Addr{
		toIPNet("127.0.0.1/8"),
		toIPNet("169.254.10.2/16"),
		toIPNet("100.63.255.255/32"),
		toIPNet("100.128.0.0/32"),
		toIPNet("100.88.12.34/32"),
		toIPNet("100.64.0.1/10"),
		toIPNet("100.127.255.254/10"),
		toIPNet("192.168.1.20/24"),
		toIPNet("10.0.0.5/8"),
		toIPNet("192.168.1.20/24"),
		toIPNet("8.8.8.8/32"),
		toIPNet("fd7a:115c:a1e0::1/128"),
		&net.TCPAddr{IP: net.ParseIP("192.168.1.99"), Port: 80},
	}

	got := directURLsFromAddrs(addrs, 39081)
	want := []string{
		"ws://192.168.1.20:39081",
		"ws://10.0.0.5:39081",
		"ws://100.88.12.34:39081",
		"ws://100.64.0.1:39081",
		"ws://100.127.255.254:39081",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("directURLsFromAddrs() = %v, want %v", got, want)
	}

	if empty := directURLsFromAddrs(nil, 39081); empty == nil || len(empty) != 0 {
		t.Fatalf("directURLsFromAddrs(nil) = %#v, want non-nil empty slice", empty)
	}
}

func TestDirectURLsFromNamedAddrsFiltersVirtualInterfaces(t *testing.T) {
	t.Parallel()

	toIPNet := func(cidr string) net.Addr {
		t.Helper()
		ip, network, err := net.ParseCIDR(cidr)
		if err != nil {
			t.Fatalf("parse cidr %q: %v", cidr, err)
		}
		return &net.IPNet{IP: ip, Mask: network.Mask}
	}

	got := directURLsFromNamedAddrs([]namedInterfaceAddr{
		{ifaceName: "utun3", addr: toIPNet("198.18.0.1/16")},
		{ifaceName: "utun4", addr: toIPNet("100.88.12.34/32")},
		{ifaceName: "vmenet0", addr: toIPNet("192.168.64.1/24")},
		{ifaceName: "bridge100", addr: toIPNet("192.168.2.1/24")},
		{ifaceName: "docker0", addr: toIPNet("172.17.0.1/16")},
		{ifaceName: "br-9a1b2c", addr: toIPNet("172.18.0.1/16")},
		{ifaceName: "tun0", addr: toIPNet("10.0.8.1/24")},
		{ifaceName: "en0", addr: toIPNet("192.168.1.42/24")},
	}, 39081)

	want := []string{
		"ws://192.168.1.42:39081",
		"ws://100.88.12.34:39081",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("directURLsFromNamedAddrs() = %v, want %v", got, want)
	}
}

func TestClassifyDirectAddresses(t *testing.T) {
	t.Parallel()

	lan, tailscale := classifyDirectAddresses([]string{
		"ws://192.168.1.20:39081",
		"ws://10.0.0.5:39081",
		"ws://192.168.1.20:39082",
		"ws://100.88.12.34:39081",
		"ws://100.64.0.1:39081",
		"ws://100.127.255.254:39081",
		"ws://100.63.255.255:39081",
		"ws://100.128.0.0:39081",
		"ws://8.8.8.8:39081",
		"ws://[fd7a:115c:a1e0::1]:39081",
		"not a url",
	})

	wantLAN := []string{"192.168.1.20", "10.0.0.5"}
	wantTailscale := []string{"100.88.12.34", "100.64.0.1", "100.127.255.254"}
	if !slices.Equal(lan, wantLAN) {
		t.Fatalf("lan = %v, want %v", lan, wantLAN)
	}
	if !slices.Equal(tailscale, wantTailscale) {
		t.Fatalf("tailscale = %v, want %v", tailscale, wantTailscale)
	}

	emptyLAN, emptyTailscale := classifyDirectAddresses(nil)
	if emptyLAN == nil || len(emptyLAN) != 0 || emptyTailscale == nil || len(emptyTailscale) != 0 {
		t.Fatalf("classifyDirectAddresses(nil) = (%#v, %#v), want non-nil empty slices", emptyLAN, emptyTailscale)
	}
}

func TestRelaySpareReadIdleTimeoutAndPingRefresh(t *testing.T) {
	t.Parallel()

	t.Run("pings refresh idle deadline until server stops pinging", func(t *testing.T) {
		serverReady := make(chan *websocket.Conn, 1)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			serverReady <- conn
		}))
		defer srv.Close()

		clientConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatal(err)
		}
		wire := newWSWire(clientConn)
		defer wire.Close(closeNormal, "")

		serverConn := <-serverReady
		defer serverConn.Close()

		pongs := make(chan string, 8)
		serverConn.SetPongHandler(func(data string) error {
			pongs <- data
			return nil
		})
		serverReadDone := make(chan struct{})
		go func() {
			defer close(serverReadDone)
			for {
				if _, _, err := serverConn.ReadMessage(); err != nil {
					return
				}
			}
		}()
		defer func() {
			_ = serverConn.Close()
			<-serverReadDone
		}()

		const idleTimeout = 350 * time.Millisecond
		readErr := make(chan error, 1)
		go func() {
			_, err := wire.ReadIdle(context.Background(), idleTimeout)
			readErr <- err
		}()

		// Send 3 pings spaced 150ms apart (total >= 450ms > 350ms idle timeout),
		// confirming each echoed Pong before advancing so deadline refreshes are
		// verified directly rather than assumed.
		for _, payload := range []string{"keep-1", "keep-2", "keep-3"} {
			// ratchet-ok: upstream keepalive test spaces real websocket pings across read deadline window
			time.Sleep(150 * time.Millisecond)
			if err := serverConn.WriteControl(websocket.PingMessage, []byte(payload), time.Now().Add(time.Second)); err != nil {
				t.Fatalf("write ping %q: %v", payload, err)
			}
			select {
			case got := <-pongs:
				if got != payload {
					t.Fatalf("pong payload = %q, want %q", got, payload)
				}
			case err := <-readErr:
				t.Fatalf("ReadIdle returned early despite ping %q: %v", payload, err)
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for pong %q", payload)
			}
		}
		select {
		case err := <-readErr:
			t.Fatalf("ReadIdle returned early despite pings: %v", err)
		default:
		}

		// Stop pinging: ReadIdle must time out instead of hanging forever.
		select {
		case err := <-readErr:
			if err == nil {
				t.Fatal("expected idle timeout error, got nil")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("ReadIdle hung after pings stopped")
		}
	})

	t.Run("returns first binary message cleanly", func(t *testing.T) {
		serverReady := make(chan *websocket.Conn, 1)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			serverReady <- conn
		}))
		defer srv.Close()

		clientConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			t.Fatal(err)
		}
		wire := newWSWire(clientConn)
		defer wire.Close(closeNormal, "")

		serverConn := <-serverReady
		defer serverConn.Close()

		pongs := make(chan string, 2)
		serverConn.SetPongHandler(func(data string) error {
			pongs <- data
			return nil
		})
		serverReadDone := make(chan struct{})
		go func() {
			defer close(serverReadDone)
			for {
				if _, _, err := serverConn.ReadMessage(); err != nil {
					return
				}
			}
		}()
		defer func() {
			_ = serverConn.Close()
			<-serverReadDone
		}()

		readResult := make(chan struct {
			msg []byte
			err error
		}, 1)
		go func() {
			got, err := wire.ReadIdle(context.Background(), 2*time.Second)
			readResult <- struct {
				msg []byte
				err error
			}{msg: got, err: err}
		}()

		if err := serverConn.WriteControl(websocket.PingMessage, []byte("p"), time.Now().Add(time.Second)); err != nil {
			t.Fatalf("write ping: %v", err)
		}
		select {
		case got := <-pongs:
			if got != "p" {
				t.Fatalf("pong payload = %q, want %q", got, "p")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for pong before binary message")
		}
		if err := serverConn.WriteMessage(websocket.BinaryMessage, []byte("noise-msg-1")); err != nil {
			t.Fatalf("write binary message: %v", err)
		}

		res := <-readResult
		if res.err != nil {
			t.Fatalf("ReadIdle: %v", res.err)
		}
		if string(res.msg) != "noise-msg-1" {
			t.Fatalf("got %q, want %q", string(res.msg), "noise-msg-1")
		}
	})
}

func TestCheckRelayDialAddressHardened(t *testing.T) {
	t.Parallel()

	for _, addr := range []string{
		"169.254.169.254:80",
		"100.100.100.200:80",
		"[fd00:ec2::254]:80",
		"[fd00:ec2::254%en0]:80",
		"[fe80::1%en0]:7787",
		"[::1%lo0]:7787",
		"2852039166:80",
		"0.0.0.0:7787",
		"0.1.2.3:7787",
		"[64:ff9b::7f00:1]:7787",
		"[64:ff9b:1::1]:7787",
		"[2002:7f00:1::]:7787",
		"[2001::1]:7787",
		"198.18.0.1:7787",
		"240.0.0.1:7787",
		"255.255.255.255:7787",
		"224.0.0.1:7787",
		"[100::1]:7787",
		"[fec0::1]:7787",
		"[::ffff:0.1.2.3]:7787",
	} {
		if err := checkRelayDialAddress(addr, false); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, false) = %v, want errRelayAddress", addr, err)
		}
	}
	for _, addr := range []string{"192.0.2.1:7787", "203.0.113.7:7787", "[2001:db8::1]:7787"} {
		if err := checkRelayDialAddress(addr, true); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, true) = %v, want errRelayAddress", addr, err)
		}
	}
	for _, addr := range []string{"120.26.232.218:7787", "[2606:4700:4700::1111]:443"} {
		if err := checkRelayDialAddress(addr, true); err != nil {
			t.Errorf("public address %q rejected: %v", addr, err)
		}
	}
	if dialer := relayDialer(true, nil); dialer.Proxy != nil {
		t.Error("relayDialer(true, nil).Proxy must be nil")
	}
}

func TestConfigureTCPSendBuffer(t *testing.T) {
	t.Parallel()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		c, err := ln.Accept()
		if err == nil {
			accepted <- c
		}
	}()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	peer := <-accepted
	defer peer.Close()

	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		t.Fatalf("expected *net.TCPConn, got %T", conn)
	}
	if err := configureTCPSendBuffer(tcp); err != nil {
		t.Fatalf("configureTCPSendBuffer: %v", err)
	}
}

type testRelayServer struct {
	identityPub  ed25519.PublicKey
	identityPriv ed25519.PrivateKey
	sign         bool
	forceBadSig  bool
	helloCount   atomic.Int32
	activeMu     sync.Mutex
	activeSlot   *websocket.Conn
	slotReplaced atomic.Int32
}

func (r *testRelayServer) handleHost(w http.ResponseWriter, req *http.Request) {
	u := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	conn, err := u.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	relayPriv := make([]byte, curve25519.ScalarSize)
	_, _ = rand.Read(relayPriv)
	relayPub, err := curve25519.X25519(relayPriv, curve25519.Basepoint)
	if err != nil {
		return
	}
	nonce := make([]byte, 24)
	_, _ = rand.Read(nonce)

	msg := relayMessage{
		Type:     "challenge",
		RelayKey: base64.RawURLEncoding.EncodeToString(relayPub),
		Nonce:    base64.RawURLEncoding.EncodeToString(nonce),
	}
	if r.sign && len(r.identityPriv) == ed25519.PrivateKeySize {
		hostEndpoint := strings.ToLower(req.Host) + req.URL.Path
		sig := ed25519.Sign(r.identityPriv, relayChallengeSignatureInput(relayPub, nonce, hostEndpoint))
		if r.forceBadSig {
			sig[0] ^= 0xff
		}
		msg.RelayIdentityKey = base64.RawURLEncoding.EncodeToString(r.identityPub)
		msg.ChallengeSig = base64.RawURLEncoding.EncodeToString(sig)
	}
	if err := conn.WriteJSON(msg); err != nil {
		return
	}
	var hello relayMessage
	if err := conn.ReadJSON(&hello); err != nil {
		return
	}
	r.helloCount.Add(1)
	if hello.Type != "hello" {
		return
	}
	hostKey, err1 := base64.RawURLEncoding.DecodeString(hello.HostKey)
	proof, err2 := base64.RawURLEncoding.DecodeString(hello.Proof)
	if err1 != nil || err2 != nil || len(hostKey) != 32 {
		_ = conn.WriteJSON(relayMessage{Type: "error", Code: "BAD_PROOF"})
		return
	}
	shared, err := curve25519.X25519(relayPriv, hostKey)
	if err != nil {
		_ = conn.WriteJSON(relayMessage{Type: "error", Code: "BAD_PROOF"})
		return
	}
	mac := hmac.New(sha256.New, shared)
	mac.Write([]byte(relayProofLabel))
	mac.Write(nonce)
	mac.Write(hostKey)
	if !hmac.Equal(mac.Sum(nil), proof) {
		_ = conn.WriteJSON(relayMessage{Type: "error", Code: "BAD_PROOF"})
		return
	}
	r.activeMu.Lock()
	if r.activeSlot != nil {
		r.slotReplaced.Add(1)
		_ = r.activeSlot.Close()
	}
	r.activeSlot = conn
	r.activeMu.Unlock()

	if err := conn.WriteJSON(relayMessage{Type: "ready"}); err != nil {
		return
	}
	for {
		if _, _, err := conn.ReadMessage(); err != nil {
			return
		}
	}
}

func spkiPinOfServer(srv *httptest.Server) string {
	sum := sha256.Sum256(srv.Certificate().RawSubjectPublicKeyInfo)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func TestRelayControlSPKIPinningRotationAndTLSDowngrade(t *testing.T) {
	t.Parallel()

	idPub, idPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	idPubB64 := base64.RawURLEncoding.EncodeToString(idPub)

	relayA := &testRelayServer{identityPub: idPub, identityPriv: idPriv, sign: true}
	muxA := http.NewServeMux()
	muxA.HandleFunc("/v1/host", relayA.handleHost)
	srvA := httptest.NewTLSServer(muxA)
	defer srvA.Close()

	relayB := &testRelayServer{identityPub: idPub, identityPriv: idPriv, sign: true}
	muxB := http.NewServeMux()
	muxB.HandleFunc("/v1/host", relayB.handleHost)
	srvB := httptest.NewTLSServer(muxB)
	defer srvB.Close()

	pinA := spkiPinOfServer(srvA)
	pinB := spkiPinOfServer(srvB)
	wrongPin := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	wssA := "wss" + strings.TrimPrefix(srvA.URL, "https")
	wssB := "wss" + strings.TrimPrefix(srvB.URL, "https")

	key, err := NewStaticKey(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{Key: key, ComputerName: "PinHost"}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))

	// 1. Primary + backup dual-pin rotation: pin list [pinA, pinB] works against BOTH cert A and cert B.
	for name, targetURL := range map[string]string{"primary_cert": wssA, "backup_cert": wssB} {
		t.Run("dual_pin_"+name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			link := &relayLink{
				url:             targetURL,
				spkiPins:        []string{pinA, pinB},
				staticPublicKey: idPubB64,
			}
			errCh := make(chan error, 1)
			go func() { errCh <- gw.relayControl(ctx, link) }()
			deadline := time.Now().Add(time.Second)
			for time.Now().Before(deadline) && !link.ready.Load() {
				time.Sleep(10 * time.Millisecond)
			}
			if !link.ready.Load() {
				cancel()
				t.Fatalf("expected relay link %s to become ready; err=%v", name, <-errCh)
			}
			cancel()
			<-errCh
		})
	}

	// 2. SPKI pin mismatch fails closed before WebSocket handshake finishes.
	t.Run("spki_mismatch_fails_closed", func(t *testing.T) {
		before := relayA.helloCount.Load()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		err := gw.relayControl(ctx, &relayLink{
			url:             wssA,
			spkiPins:        []string{wrongPin},
			staticPublicKey: idPubB64,
		})
		if !errors.Is(err, ErrRelaySPKIPinMismatch) {
			t.Fatalf("relayControl with mismatched SPKI pin = %v, want ErrRelaySPKIPinMismatch", err)
		}
		if relayA.helloCount.Load() != before {
			t.Fatal("host sent hello despite SPKI mismatch")
		}
	})

	// 3. Plaintext ws:// with SPKI pins fails closed immediately.
	t.Run("plaintext_ws_with_pins_fails_closed", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		err := gw.relayControl(ctx, &relayLink{
			url:      "ws://127.0.0.1:1",
			spkiPins: []string{pinA},
		})
		if !errors.Is(err, ErrRelayPlaintextPinned) {
			t.Fatalf("relayControl on ws:// with pins = %v, want ErrRelayPlaintextPinned", err)
		}
	})

	// 4. TLS downgrade below 1.2 fails closed.
	t.Run("tls_downgrade_fails_closed", func(t *testing.T) {
		downgradeSrv := httptest.NewUnstartedServer(muxA)
		downgradeSrv.TLS = &tls.Config{
			MinVersion: tls.VersionTLS10,
			MaxVersion: tls.VersionTLS11,
		}
		downgradeSrv.StartTLS()
		defer downgradeSrv.Close()

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		err := gw.relayControl(ctx, &relayLink{
			url:      "wss" + strings.TrimPrefix(downgradeSrv.URL, "https"),
			spkiPins: []string{spkiPinOfServer(downgradeSrv)},
		})
		if err == nil {
			t.Fatal("expected TLS 1.1 server to be rejected")
		}
	})
}

func TestRelayControlStaticKeyRejectsMITMChallengeForwardingAndSlotHijack(t *testing.T) {
	t.Parallel()

	realPub, realPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	realPubB64 := base64.RawURLEncoding.EncodeToString(realPub)

	// Start the honest Relay with its persistent static Ed25519 key.
	honestRelay := &testRelayServer{identityPub: realPub, identityPriv: realPriv, sign: true}
	honestMux := http.NewServeMux()
	honestMux.HandleFunc("/v1/host", honestRelay.handleHost)
	honestSrv := httptest.NewTLSServer(honestMux)
	defer honestSrv.Close()
	honestPin := spkiPinOfServer(honestSrv)
	honestWSS := "wss" + strings.TrimPrefix(honestSrv.URL, "https")

	key, err := NewStaticKey(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{Key: key, ComputerName: "VictimHost"}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))

	// Bring the legitimate host online on the honest Relay.
	honestCtx, honestCancel := context.WithCancel(context.Background())
	defer honestCancel()
	honestLink := &relayLink{
		url:             honestWSS,
		spkiPins:        []string{honestPin},
		staticPublicKey: realPubB64,
	}
	honestDone := make(chan error, 1)
	go func() { honestDone <- gw.relayControl(honestCtx, honestLink) }()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !honestLink.ready.Load() {
		time.Sleep(10 * time.Millisecond)
	}
	if !honestLink.ready.Load() {
		t.Fatal("honest host link did not become ready")
	}

	// Simulate an active challenge-forwarding MITM relay that connects to the
	// honest Relay, forwards the honest Relay's real signed challenge to the
	// victim host, and tries to forward the victim host's hello/proof back to
	// hijack the online slot.
	var mitmCapturedHello atomic.Int32
	mitmSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		u := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		victimConn, err := u.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		defer victimConn.Close()

		// Open upstream connection to honest Relay to obtain a live challenge.
		upDialer := websocket.Dialer{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		}
		upConn, resp, err := upDialer.Dial(honestWSS+"/v1/host", nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			return
		}
		defer upConn.Close()

		var realChallenge relayMessage
		if err := upConn.ReadJSON(&realChallenge); err != nil {
			return
		}
		if err := victimConn.WriteJSON(realChallenge); err != nil {
			return
		}
		var stolenHello relayMessage
		if err := victimConn.ReadJSON(&stolenHello); err != nil {
			return
		}
		mitmCapturedHello.Add(1)
		_ = upConn.WriteJSON(stolenHello)
	}))
	defer mitmSrv.Close()
	mitmPin := spkiPinOfServer(mitmSrv)
	mitmWSS := "wss" + strings.TrimPrefix(mitmSrv.URL, "https")

	// Even if TLS were terminated by the MITM (e.g. misconfigured proxy/pin),
	// verifying the Relay's static Ed25519 signature over (relay_key, nonce,
	// host_endpoint) rejects the forwarded challenge BEFORE computing proof.
	t.Run("forwarded_challenge_rejected_without_leaking_proof_or_hijacking_slot", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		err := gw.relayControl(ctx, &relayLink{
			url:             mitmWSS,
			spkiPins:        []string{mitmPin},
			staticPublicKey: realPubB64,
		})
		if !errors.Is(err, ErrRelayChallengeSignature) {
			t.Fatalf("MITM forwarded challenge err = %v, want ErrRelayChallengeSignature", err)
		}
		if mitmCapturedHello.Load() != 0 {
			t.Fatalf("MITM captured %d hello/proof frame(s); want 0", mitmCapturedHello.Load())
		}
		if honestRelay.slotReplaced.Load() != 0 {
			t.Fatalf("honest host slot was hijacked %d time(s); want 0", honestRelay.slotReplaced.Load())
		}
	})

	// Simulate an attacker Relay signing challenges with its own key or omitting
	// the signature entirely.
	t.Run("unsigned_and_wrong_key_challenges_rejected", func(t *testing.T) {
		attackerPub, attackerPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		for name, srvImpl := range map[string]*testRelayServer{
			"unsigned":     {sign: false},
			"wrong_key":    {identityPub: attackerPub, identityPriv: attackerPriv, sign: true},
			"tampered_sig": {identityPub: realPub, identityPriv: realPriv, sign: true, forceBadSig: true},
		} {
			t.Run(name, func(t *testing.T) {
				mux := http.NewServeMux()
				mux.HandleFunc("/v1/host", srvImpl.handleHost)
				ts := httptest.NewTLSServer(mux)
				defer ts.Close()
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				err := gw.relayControl(ctx, &relayLink{
					url:             "wss" + strings.TrimPrefix(ts.URL, "https"),
					spkiPins:        []string{spkiPinOfServer(ts)},
					staticPublicKey: realPubB64,
				})
				if !errors.Is(err, ErrRelayChallengeSignature) {
					t.Fatalf("%s: err = %v, want ErrRelayChallengeSignature", name, err)
				}
				if srvImpl.helloCount.Load() != 0 {
					t.Fatalf("%s: rogue relay received %d hello(s); want 0", name, srvImpl.helloCount.Load())
				}
			})
		}
	})

	honestCancel()
	<-honestDone
}

func TestRelayAirGappedBlocksDialsAndRecordsNetworkActivity(t *testing.T) {
	var hits atomic.Int32
	relaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Error(w, "should not be reached", http.StatusTeapot)
	}))
	defer relaySrv.Close()
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

	ledger := &networkactivity.Ledger{}
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{
		Key:            key,
		ComputerName:   "airgap-host",
		ActivityLedger: ledger,
	}, http.NotFoundHandler(), nil, slog.Default())

	gw.SetAirGapped(true)
	gw.SetRelays([]Relay{{ID: "relay_companion", URL: relayWS, Label: "Companion"}})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err = gw.relayControl(ctx, &relayLink{url: relayWS})
	if !errors.Is(err, networkactivity.ErrBlocked) {
		t.Fatalf("relayControl under Air-Gapped err = %v, want ErrBlocked", err)
	}
	if w := gw.dialRelaySocket(ctx, &relayLink{url: relayWS}, "conn_1", "ticket_1"); w != nil {
		t.Fatal("dialRelaySocket under Air-Gapped returned non-nil wire")
	}
	if hits.Load() != 0 {
		t.Fatalf("relay server received %d dial(s) while Air-Gapped, want 0", hits.Load())
	}

	events := ledger.Snapshot("")
	if len(events) < 2 {
		t.Fatalf("expected >= 2 blocked relay events, got %+v", events)
	}
	for _, e := range events {
		if e.Source != networkactivity.SourceRelay || e.State != "blocked" || e.Boundary != "blocked" || e.Sent != 0 || e.Received != 0 {
			t.Fatalf("unexpected Air-Gapped relay event: %+v", e)
		}
	}
}

func TestGatewayRunDisconnectsActiveRelayOnAirgapEnable(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test", false) })

	connected := make(chan struct{}, 1)
	disconnected := make(chan struct{}, 1)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	relaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		select {
		case connected <- struct{}{}:
		default:
		}
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				select {
				case disconnected <- struct{}{}:
				default:
				}
				return
			}
		}
	}))
	defer relaySrv.Close()
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{
		Key:          key,
		ComputerName: "airgap-disconnect-host",
		Relays:       []Relay{{ID: "r1", URL: relayWS, Label: "Test"}},
	}, http.NotFoundHandler(), nil, slog.Default())

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		gw.Run(ctx)
	}()

	select {
	case <-connected:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not connect before airgap toggle")
	}

	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatal(err)
	}
	select {
	case <-disconnected:
	case <-time.After(3 * time.Second):
		t.Fatal("active mobilegateway relay WS did not close immediately when Air-Gapped Mode turned ON")
	}
	if len(gw.Relays()) != 1 {
		t.Fatalf("expected configured relays preserved across Air-Gap toggle, got %d", len(gw.Relays()))
	}

	cancel()
	<-done
}

func TestRelayAdvertisementContainsOnlyPublicTrustMaterial(t *testing.T) {
	r := Relay{ID: "relay_companion", URL: "wss://companion.example", StaticPublicKey: "public", SPKIPins: []string{"pin"}, AuthToken: "synthetic-session", PublicOnly: true}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"static_public_key":"public"`) || !strings.Contains(string(raw), `"spki_pins":["pin"]`) || strings.Contains(string(raw), "synthetic-session") || strings.Contains(string(raw), "PublicOnly") {
		t.Fatal("unexpected pairing trust material or credential exposure")
	}
}
