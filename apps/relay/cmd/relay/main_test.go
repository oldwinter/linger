package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/relay/internal/config"
	"github.com/simplexai-labs/linger/apps/relay/internal/connectoringress"
	"github.com/simplexai-labs/linger/apps/relay/internal/relay"
	"golang.org/x/crypto/curve25519"
)

func TestBuildHTTPServerNativeTLSMinVersionAndHealthz(t *testing.T) {
	t.Parallel()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certFile := filepath.Join(dir, "tls.crt")
	keyFile := filepath.Join(dir, "tls.key")
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.WriteFile(certFile, certPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}

	_, idPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		HTTPAddress:        "127.0.0.1:0",
		TLSCertFile:        certFile,
		TLSKeyFile:         keyFile,
		IdentityPrivateKey: idPriv,
	}
	relayServer := relay.New(relay.Options{
		Logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		IdentityKey: cfg.IdentityPrivateKey,
	})
	httpServer := buildHTTPServer(cfg, relayServer.Handler())
	if httpServer.TLSConfig == nil || httpServer.TLSConfig.MinVersion != tls.VersionTLS12 {
		t.Fatalf("expected TLSConfig.MinVersion == TLS 1.2, got %#v", httpServer.TLSConfig)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		_ = httpServer.ServeTLS(ln, certFile, keyFile)
	}()
	defer httpServer.Close()

	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(certPEM)

	// TLS 1.2+ /healthz succeeds.
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
		},
	}
	resp, err := client.Get("https://" + ln.Addr().String() + "/healthz")
	if err != nil {
		t.Fatalf("HTTPS /healthz failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("HTTPS /healthz status = %d, want 200", resp.StatusCode)
	}

	// TLS 1.1 client is rejected.
	downgradeClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS10, MaxVersion: tls.VersionTLS11},
		},
	}
	if _, err := downgradeClient.Get("https://" + ln.Addr().String() + "/healthz"); err == nil {
		t.Fatal("expected TLS 1.1 client to be rejected by Relay native TLS")
	}

	// WSS /v1/host returns a signed challenge.
	dialer := websocket.Dialer{
		TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
	conn, wsResp, err := dialer.Dial("wss://"+ln.Addr().String()+"/v1/host", nil)
	if wsResp != nil && wsResp.Body != nil {
		_ = wsResp.Body.Close()
	}
	if err != nil {
		t.Fatalf("WSS /v1/host dial failed: %v", err)
	}
	defer conn.Close()
	var challenge struct {
		Type             string `json:"type"`
		RelayIdentityKey string `json:"relay_identity_key"`
		ChallengeSig     string `json:"challenge_sig"`
	}
	if err := conn.ReadJSON(&challenge); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	if challenge.Type != "challenge" || challenge.RelayIdentityKey == "" || challenge.ChallengeSig == "" {
		t.Fatalf("expected signed challenge over WSS, got %+v", challenge)
	}
}

type listeningAddrHandler struct {
	once sync.Once
	addr chan string
}

func (h *listeningAddrHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *listeningAddrHandler) Handle(_ context.Context, r slog.Record) error {
	if r.Message != "relay.listening" {
		return nil
	}
	r.Attrs(func(a slog.Attr) bool {
		if a.Key == "address" {
			h.once.Do(func() {
				h.addr <- a.Value.String()
			})
			return false
		}
		return true
	})
	return nil
}

func (h *listeningAddrHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *listeningAddrHandler) WithGroup(string) slog.Handler      { return h }

func dialAuthenticatedRelayHost(t *testing.T, wsBase string) *websocket.Conn {
	t.Helper()
	conn, resp, err := websocket.DefaultDialer.Dial(wsBase+"/v1/host", nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial /v1/host: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var challenge struct {
		Type     string `json:"type"`
		RelayKey string `json:"relay_key"`
		Nonce    string `json:"nonce"`
	}
	if err := conn.ReadJSON(&challenge); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	if challenge.Type != "challenge" {
		t.Fatalf("expected challenge, got %+v", challenge)
	}
	relayKey, err := base64.RawURLEncoding.DecodeString(challenge.RelayKey)
	if err != nil {
		t.Fatalf("decode relay_key: %v", err)
	}
	nonce, err := base64.RawURLEncoding.DecodeString(challenge.Nonce)
	if err != nil {
		t.Fatalf("decode nonce: %v", err)
	}

	hostPriv := make([]byte, curve25519.ScalarSize)
	if _, err := rand.Read(hostPriv); err != nil {
		t.Fatal(err)
	}
	hostPub, err := curve25519.X25519(hostPriv, curve25519.Basepoint)
	if err != nil {
		t.Fatal(err)
	}
	shared, err := curve25519.X25519(hostPriv, relayKey)
	if err != nil {
		t.Fatal(err)
	}
	mac := hmac.New(sha256.New, shared)
	mac.Write([]byte("linger-relay-host/1"))
	mac.Write(nonce)
	mac.Write(hostPub)

	_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if err := conn.WriteJSON(map[string]string{
		"type":     "hello",
		"host_key": base64.RawURLEncoding.EncodeToString(hostPub),
		"proof":    base64.RawURLEncoding.EncodeToString(mac.Sum(nil)),
	}); err != nil {
		t.Fatalf("write hello: %v", err)
	}
	var ready struct {
		Type string `json:"type"`
	}
	if err := conn.ReadJSON(&ready); err != nil {
		t.Fatalf("read ready: %v", err)
	}
	if ready.Type != "ready" {
		t.Fatalf("expected ready, got %+v", ready)
	}
	_ = conn.SetReadDeadline(time.Time{})
	_ = conn.SetWriteDeadline(time.Time{})
	return conn
}

func dialReadyConnectorWS(t *testing.T, wsBase, hostID, token string) *websocket.Conn {
	t.Helper()
	conn, resp, err := websocket.DefaultDialer.Dial(
		wsBase+"/v1/connectors/hosts/"+hostID+"/ws",
		http.Header{"Authorization": []string{"Bearer " + token}},
	)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial connector ws: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if err := conn.WriteJSON(map[string]string{"type": "ping"}); err != nil {
		t.Fatalf("write connector ping: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var pong struct {
		Type string `json:"type"`
	}
	if err := conn.ReadJSON(&pong); err != nil {
		t.Fatalf("read connector pong: %v", err)
	}
	if pong.Type != "pong" {
		t.Fatalf("expected pong, got %+v", pong)
	}
	_ = conn.SetReadDeadline(time.Time{})
	_ = conn.SetWriteDeadline(time.Time{})
	return conn
}

func readUntilClose(conn *websocket.Conn) <-chan error {
	ch := make(chan error, 1)
	go func() {
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				ch <- err
				return
			}
		}
	}()
	return ch
}

func assertCloseGoingAway(t *testing.T, label string, ch <-chan error, wait time.Duration) {
	t.Helper()
	select {
	case err := <-ch:
		var closeErr *websocket.CloseError
		if !errors.As(err, &closeErr) || closeErr.Code != websocket.CloseGoingAway {
			t.Fatalf("%s: expected websocket.CloseGoingAway (1001), got %v", label, err)
		}
	case <-time.After(wait):
		t.Fatalf("%s: timed out waiting for websocket.CloseGoingAway", label)
	}
}

type pollOutcome struct {
	status    int
	envelopes int
	err       error
}

func startLongPoll(client *http.Client, baseURL, hostID, token string) (<-chan struct{}, <-chan pollOutcome) {
	sent := make(chan struct{})
	var sentOnce sync.Once
	done := make(chan pollOutcome, 1)
	go func() {
		trace := &httptrace.ClientTrace{
			WroteRequest: func(httptrace.WroteRequestInfo) {
				sentOnce.Do(func() { close(sent) })
			},
		}
		req, err := http.NewRequestWithContext(
			httptrace.WithClientTrace(context.Background(), trace),
			http.MethodGet,
			baseURL+"/v1/connectors/hosts/"+hostID+"/poll?wait_ms=25000&limit=10",
			nil,
		)
		if err != nil {
			done <- pollOutcome{err: err}
			return
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := client.Do(req)
		if err != nil {
			done <- pollOutcome{err: err}
			return
		}
		defer resp.Body.Close()
		var body struct {
			Envelopes []connectoringress.Envelope `json:"envelopes"`
		}
		decErr := json.NewDecoder(resp.Body).Decode(&body)
		done <- pollOutcome{
			status:    resp.StatusCode,
			envelopes: len(body.Envelopes),
			err:       decErr,
		}
	}()
	return sent, done
}

func TestRunGracefulShutdownUnblocksConnectorLongPollAndDrainsWebSockets(t *testing.T) {
	ingressKey := make([]byte, 32)
	if _, err := rand.Read(ingressKey); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RELAY_HTTP_ADDRESS", "127.0.0.1:0")
	t.Setenv("RELAY_CONNECTOR_INGRESS_SECRET", base64.StdEncoding.EncodeToString(ingressKey))
	t.Setenv("RELAY_TRUSTED_PROXIES", "")
	t.Setenv("RELAY_PUSH_SEAL_KEY", "")
	t.Setenv("RELAY_TLS_CERT_FILE", "")
	t.Setenv("RELAY_TLS_KEY_FILE", "")
	t.Setenv("RELAY_IDENTITY_KEY_FILE", "")

	addrHandler := &listeningAddrHandler{addr: make(chan string, 1)}
	logger := slog.New(addrHandler)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	runErrCh := make(chan error, 1)
	go func() {
		runErrCh <- run(ctx, logger)
	}()

	var addr string
	select {
	case addr = <-addrHandler.addr:
	case err := <-runErrCh:
		t.Fatalf("run exited early before listening: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for relay.listening")
	}

	httpBase := "http://" + addr
	wsBase := "ws://" + addr
	hostID := "host_shutdown_order_01"
	token := connectoringress.DeriveHostToken(ingressKey, hostID)

	transport := &http.Transport{}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport}

	// Open an active 25s connector long-poll, an active Relay WS, and an active Connector WS.
	pollSent, pollDone := startLongPoll(client, httpBase, hostID, token)
	select {
	case <-pollSent:
	case <-time.After(3 * time.Second):
		t.Fatal("long-poll request was not sent")
	}
	// Allow the server handler to enter its long-poll select loop before shutdown.
	time.Sleep(50 * time.Millisecond)

	relayWS := dialAuthenticatedRelayHost(t, wsBase)
	connectorWS := dialReadyConnectorWS(t, wsBase, hostID, token)

	relayClosed := readUntilClose(relayWS)
	connectorClosed := readUntilClose(connectorWS)

	start := time.Now()
	cancel()

	select {
	case err := <-runErrCh:
		if err != nil {
			t.Fatalf("run returned error on graceful shutdown: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("run() did not finish promptly; 25s connector long-poll likely blocked shutdown")
	}
	if elapsed := time.Since(start); elapsed >= time.Second {
		t.Fatalf("run() shutdown took %v, want < 1s", elapsed)
	}

	select {
	case res := <-pollDone:
		if res.err != nil {
			t.Fatalf("long-poll decode/request error: %v", res.err)
		}
		if res.status != http.StatusOK || res.envelopes != 0 {
			t.Fatalf("long-poll outcome = (status=%d, envelopes=%d), want (200, 0)", res.status, res.envelopes)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("long-poll did not complete on shutdown")
	}

	assertCloseGoingAway(t, "relay websocket", relayClosed, 2*time.Second)
	assertCloseGoingAway(t, "connector websocket", connectorClosed, 2*time.Second)
}

func TestShutdownRelayDrainsWebSocketsWhileSlowHTTPBlocks(t *testing.T) {
	t.Parallel()
	ingressKey := make([]byte, 32)
	if _, err := rand.Read(ingressKey); err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	relayServer := relay.New(relay.Options{Logger: logger})
	connectorSvc, err := connectoringress.New(connectoringress.Options{
		HostAuthKey:   ingressKey,
		Logger:        logger,
		ClientAddress: relayServer.ClientAddress,
	})
	if err != nil {
		t.Fatalf("connectoringress.New: %v", err)
	}

	slowEntered := make(chan struct{})
	releaseSlow := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseSlow) }) }
	t.Cleanup(release)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /slow", func(w http.ResponseWriter, r *http.Request) {
		close(slowEntered)
		select {
		case <-releaseSlow:
		case <-r.Context().Done():
		}
		w.WriteHeader(http.StatusOK)
	})
	connectorSvc.Register(mux)
	mux.Handle("/", relayServer.Handler())

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	httpServer := buildHTTPServer(config.Config{HTTPAddress: ln.Addr().String()}, mux)
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = httpServer.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = httpServer.Close()
		<-serveDone
	})

	httpBase := "http://" + ln.Addr().String()
	wsBase := "ws://" + ln.Addr().String()
	hostID := "host_slow_http_01"
	token := connectoringress.DeriveHostToken(ingressKey, hostID)

	transport := &http.Transport{}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport}

	// Start an unrelated slow HTTP request that keeps httpServer.Shutdown blocked.
	slowDone := make(chan error, 1)
	go func() {
		resp, reqErr := client.Get(httpBase + "/slow")
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		slowDone <- reqErr
	}()
	select {
	case <-slowEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("slow HTTP handler was not entered")
	}

	pollSent, pollDone := startLongPoll(client, httpBase, hostID, token)
	select {
	case <-pollSent:
	case <-time.After(3 * time.Second):
		t.Fatal("long-poll request was not sent")
	}
	time.Sleep(50 * time.Millisecond)

	relayWS := dialAuthenticatedRelayHost(t, wsBase)
	connectorWS := dialReadyConnectorWS(t, wsBase, hostID, token)
	relayClosed := readUntilClose(relayWS)
	connectorClosed := readUntilClose(connectorWS)

	// Start shutdownRelay with a generous timeout; /slow stays blocked until
	// after we prove long-poll and both WebSockets drained concurrently.
	shutdownDone := make(chan error, 1)
	go func() {
		shutdownDone <- shutdownRelay(httpServer, relayServer, connectorSvc, 5*time.Second)
	}()

	select {
	case res := <-pollDone:
		if res.err != nil || res.status != http.StatusOK || res.envelopes != 0 {
			t.Fatalf("unexpected long-poll result: %+v", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("long-poll did not unblock while slow HTTP request held httpServer.Shutdown")
	}

	assertCloseGoingAway(t, "relay websocket", relayClosed, 2*time.Second)
	assertCloseGoingAway(t, "connector websocket", connectorClosed, 2*time.Second)

	// httpServer.Shutdown must still be waiting on /slow, confirming WS drain ran in parallel.
	select {
	case err := <-shutdownDone:
		t.Fatalf("shutdownRelay finished before /slow was released (err=%v)", err)
	default:
	}

	release()
	select {
	case err := <-shutdownDone:
		if err != nil {
			t.Fatalf("shutdownRelay returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownRelay did not finish after /slow was released")
	}
	select {
	case err := <-slowDone:
		if err != nil {
			t.Fatalf("slow request failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("slow HTTP client did not finish")
	}
}

func TestShutdownRelayClosesStuckHTTPOnDeadlineExceeded(t *testing.T) {
	t.Parallel()
	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	relayServer := relay.New(relay.Options{Logger: logger})

	slowEntered := make(chan struct{})
	releaseSlow := make(chan struct{})
	t.Cleanup(func() { close(releaseSlow) })

	mux := http.NewServeMux()
	mux.HandleFunc("GET /stuck", func(w http.ResponseWriter, r *http.Request) {
		close(slowEntered)
		select {
		case <-releaseSlow:
		case <-r.Context().Done():
		}
	})
	mux.Handle("/", relayServer.Handler())

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	httpServer := buildHTTPServer(config.Config{HTTPAddress: ln.Addr().String()}, mux)
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = httpServer.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = httpServer.Close()
		<-serveDone
	})

	transport := &http.Transport{}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport}

	reqDone := make(chan struct{})
	go func() {
		defer close(reqDone)
		resp, _ := client.Get("http://" + ln.Addr().String() + "/stuck")
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
	}()
	select {
	case <-slowEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("stuck handler was not entered")
	}

	if err := shutdownRelay(httpServer, relayServer, nil, 150*time.Millisecond); err != nil {
		t.Fatalf("shutdownRelay returned %v on HTTP deadline exceeded, want nil", err)
	}
	select {
	case <-reqDone:
	case <-time.After(2 * time.Second):
		t.Fatal("stuck HTTP client connection was not closed after shutdown deadline")
	}
}
