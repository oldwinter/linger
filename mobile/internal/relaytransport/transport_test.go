package relaytransport

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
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
)

// mockGatewayServer implements the responder side of linger-mobile/1 over
// WebSockets for fast in-process unit testing of Session and Transport.
type mockGatewayServer struct {
	key             KeyPair
	pendingOnPair   bool
	refuseCode      string
	approveAfter    time.Duration
	welcomeLAN      []string
	welcomeRelays   []RelayEndpoint
	handler         http.Handler
	mu              sync.Mutex
	wireTraffic     [][]byte
	resetsReceived  []uint32
	pingsReceived   atomic.Int32
	activeHostCalls atomic.Int32
}

func (m *mockGatewayServer) recordWire(msg []byte) {
	m.mu.Lock()
	m.wireTraffic = append(m.wireTraffic, append([]byte(nil), msg...))
	m.mu.Unlock()
}

func (m *mockGatewayServer) recordReset(streamID uint32) {
	m.mu.Lock()
	m.resetsReceived = append(m.resetsReceived, streamID)
	m.mu.Unlock()
}

func (m *mockGatewayServer) resetCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.resetsReceived)
}

func (m *mockGatewayServer) startTLS(t *testing.T, tune func(*tls.Config)) *httptest.Server {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/", func(w http.ResponseWriter, r *http.Request) {
		m.activeHostCalls.Add(1)
		wantPath := "/v1/connect/" + HostIDOf(m.key.Public)
		if r.URL.Path != wantPath {
			http.NotFound(w, r)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		m.serveConn(r.Context(), conn)
	})
	srv := httptest.NewUnstartedServer(mux)
	if tune != nil {
		srv.TLS = &tls.Config{}
		tune(srv.TLS)
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func (m *mockGatewayServer) start(t *testing.T) *httptest.Server {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/", func(w http.ResponseWriter, r *http.Request) {
		m.activeHostCalls.Add(1)
		wantPath := "/v1/connect/" + HostIDOf(m.key.Public)
		if r.URL.Path != wantPath {
			http.NotFound(w, r)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		m.serveConn(r.Context(), conn)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func (m *mockGatewayServer) serveConn(ctx context.Context, conn *websocket.Conn) {
	w := NewWSWire(conn)
	defer w.Close(CloseNormal, "")

	hs, err := noise.NewHandshakeState(noise.Config{
		CipherSuite: CipherSuite,
		Pattern:     noise.HandshakeXK,
		Initiator:   false,
		Prologue:    Prologue(m.key.Public),
		StaticKeypair: noise.DHKey{
			Private: m.key.Private,
			Public:  m.key.Public,
		},
	})
	if err != nil {
		return
	}
	first, err := w.Read(ctx)
	if err != nil {
		return
	}
	m.recordWire(first)
	if payload, _, _, err := hs.ReadMessage(nil, first); err != nil || len(payload) != 0 {
		w.Close(CloseProtocol, "handshake")
		return
	}
	second, _, _, err := hs.WriteMessage(nil, nil)
	if err != nil {
		return
	}
	m.recordWire(second)
	if err := w.Write(ctx, second); err != nil {
		return
	}
	third, err := w.Read(ctx)
	if err != nil {
		return
	}
	m.recordWire(third)
	helloRaw, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
	if err != nil {
		w.Close(CloseProtocol, "handshake")
		return
	}
	var hello HelloPayload
	_ = json.Unmarshal(helloRaw, &hello)

	welcome := WelcomePayload{
		Type:    "welcome",
		PhoneID: "phone_unit_1",
		Name:    "Unit Host",
		LAN:     m.welcomeLAN,
		Relays:  m.welcomeRelays,
	}
	pending := false
	if m.refuseCode != "" {
		welcome = WelcomePayload{Type: "error", Code: m.refuseCode}
	} else if m.pendingOnPair && hello.Type == "pair" {
		pending = true
		welcome.Type = "pending"
		welcome.Code = "654321"
	}
	welcomeBytes, _ := json.Marshal(welcome)
	welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
	if err != nil {
		return
	}
	m.recordWire(welcomeCT)
	if err := w.Write(ctx, welcomeCT); err != nil {
		return
	}
	if m.refuseCode != "" {
		w.Close(CloseRefused, m.refuseCode)
		return
	}

	var sendMu sync.Mutex
	sendFrame := func(kind FrameType, stream uint32, payload []byte) error {
		encoded, err := EncodeFrame(kind, stream, payload)
		if err != nil {
			return err
		}
		sendMu.Lock()
		defer sendMu.Unlock()
		ct, err := sendCipher.Encrypt(nil, nil, encoded)
		if err != nil {
			return err
		}
		m.recordWire(ct)
		return w.Write(ctx, ct)
	}

	var pendingMu sync.Mutex
	isPending := func() bool {
		pendingMu.Lock()
		defer pendingMu.Unlock()
		return pending
	}
	if pending && m.approveAfter > 0 {
		go func() {
			time.Sleep(m.approveAfter)
			pendingMu.Lock()
			pending = false
			pendingMu.Unlock()
			raw, _ := json.Marshal(ControlMessage{Type: "approved"})
			_ = sendFrame(FrameControl, ControlStream, raw)
		}()
	}

	type streamPipe struct {
		pr     *io.PipeReader
		pw     *io.PipeWriter
		cancel context.CancelFunc
	}
	var streamsMu sync.Mutex
	streams := map[uint32]*streamPipe{}
	defer func() {
		streamsMu.Lock()
		for _, sp := range streams {
			sp.cancel()
			_ = sp.pw.CloseWithError(io.EOF)
		}
		streamsMu.Unlock()
	}()

	for {
		ct, err := w.Read(ctx)
		if err != nil {
			return
		}
		m.recordWire(ct)
		plain, err := recvCipher.Decrypt(nil, nil, ct)
		if err != nil {
			return
		}
		f, err := DecodeFrame(plain)
		if err != nil {
			return
		}
		if f.Stream == ControlStream {
			var cm ControlMessage
			_ = json.Unmarshal(f.Payload, &cm)
			if cm.Type == "ping" {
				m.pingsReceived.Add(1)
				pong, _ := json.Marshal(ControlMessage{Type: "pong"})
				_ = sendFrame(FrameControl, ControlStream, pong)
			}
			continue
		}
		if isPending() && f.Kind == FrameRequest {
			raw, _ := json.Marshal(ResetPayload{Code: "PAIRING_PENDING"})
			_ = sendFrame(FrameReset, f.Stream, raw)
			continue
		}
		switch f.Kind {
		case FrameRequest:
			var head RequestHead
			if err := json.Unmarshal(f.Payload, &head); err != nil {
				continue
			}
			pr, pw := io.Pipe()
			reqCtx, reqCancel := context.WithCancel(ctx)
			sp := &streamPipe{pr: pr, pw: pw, cancel: reqCancel}
			streamsMu.Lock()
			streams[f.Stream] = sp
			streamsMu.Unlock()

			go func(streamID uint32, h RequestHead, sp *streamPipe, rCtx context.Context) {
				defer func() {
					_ = sp.pr.Close()
					streamsMu.Lock()
					delete(streams, streamID)
					streamsMu.Unlock()
				}()
				req, err := http.NewRequestWithContext(rCtx, h.Method, "http://mobile.invalid"+h.Path, sp.pr)
				if err != nil {
					return
				}
				for name, vals := range h.Headers {
					for _, v := range vals {
						req.Header.Add(name, v)
					}
				}
				rw := &mockRespWriter{
					streamID:  streamID,
					header:    http.Header{},
					sendFrame: sendFrame,
				}
				if m.handler != nil {
					m.handler.ServeHTTP(rw, req)
				}
				rw.finish()
			}(f.Stream, head, sp, reqCtx)
		case FrameData:
			streamsMu.Lock()
			sp := streams[f.Stream]
			streamsMu.Unlock()
			if sp != nil {
				_, _ = sp.pw.Write(f.Payload)
				_ = sendFrame(FrameWindow, f.Stream, WindowPayload(uint32(len(f.Payload))))
			}
		case FrameEnd:
			streamsMu.Lock()
			sp := streams[f.Stream]
			streamsMu.Unlock()
			if sp != nil {
				_ = sp.pw.Close()
			}
		case FrameReset:
			m.recordReset(f.Stream)
			streamsMu.Lock()
			sp := streams[f.Stream]
			streamsMu.Unlock()
			if sp != nil {
				sp.cancel()
				_ = sp.pw.CloseWithError(errors.New("reset"))
			}
		}
	}
}

type mockRespWriter struct {
	streamID    uint32
	header      http.Header
	wroteHeader bool
	sendFrame   func(FrameType, uint32, []byte) error
}

func (w *mockRespWriter) Header() http.Header { return w.header }

func (w *mockRespWriter) WriteHeader(status int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	raw, _ := json.Marshal(ResponseHead{Status: status, Headers: w.header})
	_ = w.sendFrame(FrameResponse, w.streamID, raw)
}

func (w *mockRespWriter) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	written := 0
	for len(p) > 0 {
		chunk := p
		if len(chunk) > DataChunk {
			chunk = chunk[:DataChunk]
		}
		if err := w.sendFrame(FrameData, w.streamID, chunk); err != nil {
			return written, err
		}
		written += len(chunk)
		p = p[len(chunk):]
	}
	return written, nil
}

func (w *mockRespWriter) Flush() {}

func (w *mockRespWriter) finish() {
	w.WriteHeader(http.StatusOK)
	_ = w.sendFrame(FrameEnd, w.streamID, nil)
}

func TestSessionRoundTripWindowedUploadSSEAndOpacity(t *testing.T) {
	t.Parallel()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	const secretMarker = "TOP_SECRET_E2EE_PAYLOAD_MARKER_99123"
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/me", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"marker":%q}`, secretMarker)
	})
	mux.HandleFunc("POST /v0/rooms/room_1/message-attachment-uploads", func(w http.ResponseWriter, r *http.Request) {
		n, err := io.Copy(io.Discard, r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"bytes":%d}`, n)
	})
	mux.HandleFunc("GET /v0/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		for i := range 3 {
			_, _ = fmt.Fprintf(w, "event: tick\ndata: %d\n\n", i)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
		<-r.Context().Done()
	})

	gw := &mockGatewayServer{key: hostKey, handler: mux}
	srv := gw.start(t)

	sess, err := Dial(context.Background(), DialConfig{
		EndpointURL:       srv.URL,
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		KeepaliveInterval: 50 * time.Millisecond,
		RouteLabel:        RouteRelay,
	})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = sess.Close() }()

	client := &http.Client{Transport: sess}

	// 1. Basic JSON GET + opacity check.
	resp, err := client.Get("http://mobile.invalid/v0/me")
	if err != nil {
		t.Fatalf("GET /v0/me: %v", err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || resp.StatusCode != http.StatusOK || !strings.Contains(string(body), secretMarker) {
		t.Fatalf("unexpected /v0/me response: status=%d body=%q err=%v", resp.StatusCode, body, err)
	}

	// 2. Large upload exceeding 256 KiB StreamWindow (768 KiB) proves FrameWindow accounting.
	payload := bytes.Repeat([]byte("A"), 768*1024)
	upResp, err := client.Post("http://mobile.invalid/v0/rooms/room_1/message-attachment-uploads", "application/octet-stream", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("POST upload: %v", err)
	}
	upBody, _ := io.ReadAll(upResp.Body)
	_ = upResp.Body.Close()
	wantUpload := fmt.Sprintf(`{"bytes":%d}`, len(payload))
	if string(upBody) != wantUpload {
		t.Fatalf("upload body = %q, want %q", upBody, wantUpload)
	}

	// 3. SSE streaming + early body close triggers FrameReset to gateway.
	sseResp, err := client.Get("http://mobile.invalid/v0/events")
	if err != nil {
		t.Fatalf("GET /v0/events: %v", err)
	}
	buf := make([]byte, 64)
	n, err := sseResp.Body.Read(buf)
	if err != nil || !strings.Contains(string(buf[:n]), "event: tick") {
		t.Fatalf("read SSE chunk: n=%d data=%q err=%v", n, buf[:n], err)
	}
	_ = sseResp.Body.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && gw.resetCount() == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if gw.resetCount() == 0 {
		t.Fatalf("expected FrameReset on early SSE close")
	}

	// 4. Verify keepalive pings arrived.
	if gw.pingsReceived.Load() == 0 {
		time.Sleep(80 * time.Millisecond)
	}
	if gw.pingsReceived.Load() == 0 {
		t.Fatalf("expected at least one keepalive ping")
	}

	// 5. Verify zero plaintext ever appeared on the wire.
	gw.mu.Lock()
	for idx, raw := range gw.wireTraffic {
		if bytes.Contains(raw, []byte(secretMarker)) || bytes.Contains(raw, []byte("/v0/me")) {
			t.Fatalf("wire message %d leaked plaintext!", idx)
		}
	}
	gw.mu.Unlock()
}

func TestSessionWrongPinnedKeyRejected(t *testing.T) {
	t.Parallel()
	realHost, _ := GenerateKeyPair()
	wrongHost, _ := GenerateKeyPair()
	phoneKey, _ := GenerateKeyPair()

	// Serve realHost under wrongHost's HostID path to simulate MITM/relay misrouting.
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	gw := &mockGatewayServer{key: realHost}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		gw.serveConn(r.Context(), conn)
	}))
	defer srv.Close()

	_, err := Dial(context.Background(), DialConfig{
		EndpointURL:      srv.URL,
		HostPublicKey:    wrongHost.Public,
		PhoneKey:         phoneKey,
		HandshakeTimeout: 2 * time.Second,
	})
	if err == nil {
		t.Fatalf("expected handshake to fail against wrong pinned host key")
	}
}

func TestSessionPendingThenApproved(t *testing.T) {
	t.Parallel()
	hostKey, _ := GenerateKeyPair()
	phoneKey, _ := GenerateKeyPair()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/me", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	gw := &mockGatewayServer{
		key:           hostKey,
		pendingOnPair: true,
		approveAfter:  120 * time.Millisecond,
		handler:       mux,
	}
	srv := gw.start(t)

	approvedFired := make(chan struct{}, 1)
	sess, err := Dial(context.Background(), DialConfig{
		EndpointURL:       srv.URL,
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		Hello:             HelloPayload{Type: "pair", Invite: "inv_1", Name: "Test Phone", Platform: "ios"},
		KeepaliveInterval: -1,
		OnApproved:        func() { approvedFired <- struct{}{} },
	})
	if err != nil {
		t.Fatalf("Dial pair: %v", err)
	}
	defer func() { _ = sess.Close() }()

	if !sess.Pending() || sess.ConfirmationCode() != "654321" {
		t.Fatalf("expected pending with code 654321, got pending=%v code=%q", sess.Pending(), sess.ConfirmationCode())
	}

	// Requests while pending must receive PAIRING_PENDING reset.
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://mobile.invalid/v0/me", nil)
	if _, err := sess.RoundTrip(req); err == nil {
		t.Fatalf("expected PAIRING_PENDING error before approval")
	} else {
		var resetErr *StreamResetError
		if !errors.As(err, &resetErr) || resetErr.Code != "PAIRING_PENDING" {
			t.Fatalf("expected StreamResetError PAIRING_PENDING, got %v", err)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := sess.WaitApproved(ctx); err != nil {
		t.Fatalf("WaitApproved: %v", err)
	}
	if sess.Pending() {
		t.Fatalf("session should no longer be pending after approval")
	}
	select {
	case <-approvedFired:
	case <-time.After(time.Second):
		t.Fatalf("OnApproved callback did not fire")
	}

	resp, err := sess.RoundTrip(req)
	if err != nil {
		t.Fatalf("RoundTrip after approval: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
}

func TestTransportThreeTierFailoverAndRefusalFastFail(t *testing.T) {
	t.Parallel()
	hostKey, _ := GenerateKeyPair()
	phoneKey, _ := GenerateKeyPair()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/me", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"via":"relay"}`))
	})
	gw := &mockGatewayServer{key: hostKey, handler: mux}
	srv := gw.start(t)

	// Tier 1 (LAN) and Tier 2 (Tailscale) are closed loopback ports; Tier 3 (Relay) is live.
	tr, err := NewTransport(TransportConfig{
		HostPublicKey:      hostKey.Public,
		PhoneKey:           phoneKey,
		LANEndpoints:       []string{"ws://127.0.0.1:1"},
		TailscaleEndpoints: []string{"ws://127.0.0.1:2"},
		RelayEndpoints:     []string{srv.URL},
		DialTimeout:        500 * time.Millisecond,
		KeepaliveInterval:  -1,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	client := &http.Client{Transport: tr}
	resp, err := client.Get("http://mobile.invalid/v0/me")
	if err != nil {
		t.Fatalf("failover GET: %v", err)
	}
	_ = resp.Body.Close()
	if tier, ep := tr.ActiveRoute(); tier != RouteRelay || ep != srv.URL {
		t.Fatalf("ActiveRoute = (%q, %q), want (%q, %q)", tier, ep, RouteRelay, srv.URL)
	}

	// Refusal error must fail fast without trying remaining candidates.
	refuseGW := &mockGatewayServer{key: hostKey, refuseCode: "PHONE_REMOVED"}
	refuseSrv := refuseGW.start(t)
	tr2, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		LANEndpoints:      []string{refuseSrv.URL},
		RelayEndpoints:    []string{srv.URL},
		DialTimeout:       500 * time.Millisecond,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tr2.Close() }()

	_, err = tr2.EnsureConnected(context.Background())
	var refused *RefusedError
	if !errors.As(err, &refused) || refused.Code != "PHONE_REMOVED" {
		t.Fatalf("expected RefusedError(PHONE_REMOVED), got %v", err)
	}
}

func TestParseAndEncodeKey(t *testing.T) {
	t.Parallel()
	kp, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	b64 := EncodeKey(kp.Public)
	got, err := ParseKey(b64)
	if err != nil || !bytes.Equal(got, kp.Public) {
		t.Fatalf("ParseKey(base64url) failed: err=%v", err)
	}
	hexStr := fmt.Sprintf("%x", kp.Public)
	gotHex, err := ParseKey(hexStr)
	if err != nil || !bytes.Equal(gotHex, kp.Public) {
		t.Fatalf("ParseKey(hex) failed: err=%v", err)
	}
}

func TestRelaySPKIPinningDualRotationAndTLSDowngrade(t *testing.T) {
	t.Parallel()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/me", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	gwA := &mockGatewayServer{key: hostKey, handler: mux}
	srvA := gwA.startTLS(t, nil)
	gwB := &mockGatewayServer{key: hostKey, handler: mux}
	srvB := gwB.startTLS(t, nil)

	pinA := ComputeSPKIPin(srvA.Certificate().RawSubjectPublicKeyInfo)
	pinB := ComputeSPKIPin(srvB.Certificate().RawSubjectPublicKeyInfo)
	wrongPin := ComputeSPKIPin([]byte("wrong-spki-material"))
	wssA := "wss" + strings.TrimPrefix(srvA.URL, "https")
	wssB := "wss" + strings.TrimPrefix(srvB.URL, "https")

	// 1. Primary + backup dual-pin rotation succeeds against both cert A and cert B.
	for name, targetURL := range map[string]string{"primary": wssA, "backup": wssB} {
		t.Run("dual_pin_"+name, func(t *testing.T) {
			sess, err := Dial(context.Background(), DialConfig{
				EndpointURL:       targetURL,
				HostPublicKey:     hostKey.Public,
				PhoneKey:          phoneKey,
				SPKIPins:          []string{pinA, pinB},
				KeepaliveInterval: -1,
				RouteLabel:        RouteRelay,
			})
			if err != nil {
				t.Fatalf("Dial(%s) with dual SPKI pins failed: %v", name, err)
			}
			_ = sess.Close()
		})
	}

	// 2. SPKI pin mismatch fails closed with ErrSPKIPinMismatch.
	t.Run("spki_mismatch_fails_closed", func(t *testing.T) {
		_, err := Dial(context.Background(), DialConfig{
			EndpointURL:       wssA,
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			SPKIPins:          []string{wrongPin},
			HandshakeTimeout:  2 * time.Second,
			KeepaliveInterval: -1,
			RouteLabel:        RouteRelay,
		})
		if !errors.Is(err, ErrSPKIPinMismatch) {
			t.Fatalf("Dial with wrong SPKI pin = %v, want ErrSPKIPinMismatch", err)
		}
	})

	// 3. Plaintext ws:// endpoint with SPKI pins configured fails closed immediately.
	t.Run("plaintext_pinned_relay_fails_closed", func(t *testing.T) {
		plainSrv := gwA.start(t)
		_, err := Dial(context.Background(), DialConfig{
			EndpointURL:       "ws" + strings.TrimPrefix(plainSrv.URL, "http"),
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			SPKIPins:          []string{pinA},
			HandshakeTimeout:  2 * time.Second,
			KeepaliveInterval: -1,
			RouteLabel:        RouteRelay,
		})
		if !errors.Is(err, ErrPlaintextPinnedRelay) {
			t.Fatalf("Dial plaintext with SPKI pin = %v, want ErrPlaintextPinnedRelay", err)
		}
	})

	// 4. TLS downgrade below TLS 1.2 fails closed.
	t.Run("tls_downgrade_fails_closed", func(t *testing.T) {
		downgradeSrv := gwA.startTLS(t, func(cfg *tls.Config) {
			cfg.MinVersion = tls.VersionTLS10
			cfg.MaxVersion = tls.VersionTLS11
		})
		downgradePin := ComputeSPKIPin(downgradeSrv.Certificate().RawSubjectPublicKeyInfo)
		_, err := Dial(context.Background(), DialConfig{
			EndpointURL:       "wss" + strings.TrimPrefix(downgradeSrv.URL, "https"),
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			SPKIPins:          []string{downgradePin},
			HandshakeTimeout:  2 * time.Second,
			KeepaliveInterval: -1,
			RouteLabel:        RouteRelay,
		})
		if err == nil {
			t.Fatal("expected TLS 1.1 server to be rejected")
		}
	})

	// 5. Transport enforces per-relay RelaySPKIPins and rotates pins cleanly via SetRelaySPKIPins and Welcome.
	t.Run("transport_enforces_and_rotates_per_relay_pins", func(t *testing.T) {
		tr, err := NewTransport(TransportConfig{
			HostPublicKey:  hostKey.Public,
			PhoneKey:       phoneKey,
			RelayEndpoints: []string{wssA},
			RelaySPKIPins: map[string][]string{
				wssA: {wrongPin},
			},
			PreferredRoute:    RouteRelay,
			DialTimeout:       2 * time.Second,
			KeepaliveInterval: -1,
		})
		if err != nil {
			t.Fatalf("NewTransport: %v", err)
		}
		defer func() { _ = tr.Close() }()

		if _, err := tr.EnsureConnected(context.Background()); !errors.Is(err, ErrSPKIPinMismatch) {
			t.Fatalf("EnsureConnected with mismatched pin = %v, want ErrSPKIPinMismatch", err)
		}

		// Dual-pin rotation: add matching pin alongside old pin, then verify connection succeeds.
		if err := tr.SetRelaySPKIPins(wssA, []string{wrongPin, pinA}); err != nil {
			t.Fatalf("SetRelaySPKIPins: %v", err)
		}
		client := &http.Client{Transport: tr}
		resp, err := client.Get("http://mobile.invalid/v0/me")
		if err != nil {
			t.Fatalf("GET after adding backup pin: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
	})
}

func TestTransportThreeTierDowngradePinningTryLANUpgradeAndDiagnostics(t *testing.T) {
	t.Parallel()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayStaticPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	canonicalRelayStatic := EncodeKey(relayStaticPub)
	welcomeRelayPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	canonicalWelcomeStatic := EncodeKey(welcomeRelayPub)

	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	// 1. Companion Relay TLS server (pinned with SPKIPins + StaticPublicKey).
	relayGW := &mockGatewayServer{
		key:     hostKey,
		handler: okHandler,
		welcomeRelays: []RelayEndpoint{{
			ID:              "relay_backup",
			URL:             "wss://backup.lingerx.cloud",
			Label:           "Backup Relay",
			StaticPublicKey: canonicalWelcomeStatic,
		}},
	}
	relaySrv := relayGW.startTLS(t, nil)
	relayWSS := "wss" + strings.TrimPrefix(relaySrv.URL, "https")
	relayPin := ComputeSPKIPin(relaySrv.Certificate().RawSubjectPublicKeyInfo)

	// 2. Tailscale mock server that will later go offline to force Relay downgrade.
	tsGW := &mockGatewayServer{key: hostKey, handler: okHandler}
	tsSrv := tsGW.start(t)
	tsWS := "ws" + strings.TrimPrefix(tsSrv.URL, "http")

	// 3. Closed LAN endpoint initially unreachable, then a live LAN server later.
	deadLANSrv := httptest.NewServer(http.NotFoundHandler())
	deadLANWS := "ws" + strings.TrimPrefix(deadLANSrv.URL, "http")
	deadLANSrv.Close()

	var (
		eventsMu sync.Mutex
		events   []RouteEvent
		rttCount atomic.Int32
	)

	// Reject malformed static public key in config.
	if _, err := NewTransport(TransportConfig{
		HostPublicKey:         hostKey.Public,
		PhoneKey:              phoneKey,
		RelayEndpoints:        []string{relayWSS},
		RelayStaticPublicKeys: map[string]string{relayWSS: "bad-key"},
	}); err == nil {
		t.Fatal("expected NewTransport to reject malformed RelayStaticPublicKeys")
	}

	tr, err := NewTransport(TransportConfig{
		HostPublicKey:         hostKey.Public,
		PhoneKey:              phoneKey,
		LANEndpoints:          []string{deadLANWS},
		TailscaleEndpoints:    []string{tsWS},
		RelayEndpoints:        []string{relayWSS},
		RelaySPKIPins:         map[string][]string{relayWSS: {relayPin}},
		RelayStaticPublicKeys: map[string]string{relayWSS: canonicalRelayStatic},
		PreferredRoute:        RouteAuto,
		DialTimeout:           800 * time.Millisecond,
		KeepaliveInterval:     -1,
		OnRouteEvent: func(ev RouteEvent) {
			eventsMu.Lock()
			events = append(events, ev)
			eventsMu.Unlock()
		},
		OnRTTUpdated: func(rtt time.Duration) {
			if rtt >= 0 {
				rttCount.Add(1)
			}
		},
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	if got := tr.StaticPublicKeyFor(relayWSS); got != canonicalRelayStatic {
		t.Fatalf("StaticPublicKeyFor = %q, want %q", got, canonicalRelayStatic)
	}
	if pins := tr.SPKIPinsFor(relayWSS); len(pins) != 1 || pins[0] != relayPin {
		t.Fatalf("SPKIPinsFor = %v, want [%s]", pins, relayPin)
	}

	// Step A: LAN unreachable -> auto-failover to Tailscale.
	sess, err := tr.EnsureConnected(context.Background())
	if err != nil {
		t.Fatalf("EnsureConnected (LAN->Tailscale): %v", err)
	}
	diag := tr.Diagnostics()
	if diag.ActiveTier != RouteTailscale || diag.RelayHost != "" || !diag.EndToEndEncrypted {
		t.Fatalf("expected Tailscale active diagnostics, got %+v", diag)
	}
	if diag.DowngradeCount != 1 || diag.LastTransition == nil || diag.LastTransition.Reason != "auto_failover" {
		t.Fatalf("expected initial LAN->Tailscale auto_failover downgrade, got %+v", diag)
	}

	// Measure live RTT via control ping/pong.
	if _, err := sess.MeasureRTT(context.Background()); err != nil {
		t.Fatalf("MeasureRTT: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for rttCount.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if rttCount.Load() == 0 {
		t.Fatal("expected OnRTTUpdated to fire on control pong")
	}

	// Step B: Tailscale drops -> automatic downgrade to pinned Companion Relay.
	tsSrv.Close()
	_ = sess.Close()
	client := &http.Client{Transport: tr}
	resp, err := client.Get("http://mobile.invalid/v0/me")
	if err != nil {
		t.Fatalf("GET after Tailscale drop (failover to Companion Relay): %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	diag = tr.Diagnostics()
	if diag.ActiveTier != RouteRelay {
		t.Fatalf("ActiveTier = %q, want relay", diag.ActiveTier)
	}
	if diag.RelayHost == "" || !diag.StaticPublicKeyPinned || !diag.SPKIPinned || diag.SPKIPinCount != 1 {
		t.Fatalf("expected pinned Companion Relay diagnostics, got %+v", diag)
	}
	if diag.RelayStaticPublicKey != canonicalRelayStatic {
		t.Fatalf("RelayStaticPublicKey = %q, want %q", diag.RelayStaticPublicKey, canonicalRelayStatic)
	}
	if diag.DowngradeCount != 2 || diag.LastTransition == nil || diag.LastTransition.Kind != RouteTransitionDowngrade {
		t.Fatalf("expected downgrade event to relay, got %+v", diag)
	}
	// Verify welcome-advertised backup relay static key merged cleanly.
	if got := tr.StaticPublicKeyFor("wss://backup.lingerx.cloud"); got != canonicalWelcomeStatic {
		t.Fatalf("welcome StaticPublicKey = %q, want %q", got, canonicalWelcomeStatic)
	}

	// Step C: TryLANUpgrade while LAN is still unreachable must keep the Relay session untouched.
	relaySessBefore := tr.Session()
	upgraded, stillRelayDiag, err := tr.TryLANUpgrade(context.Background())
	if err == nil || upgraded {
		t.Fatalf("expected TryLANUpgrade to report unreachable LAN, got upgraded=%v err=%v", upgraded, err)
	}
	if stillRelayDiag.ActiveTier != RouteRelay || tr.Session() != relaySessBefore {
		t.Fatalf("TryLANUpgrade disrupted live relay session: diag=%+v", stillRelayDiag)
	}

	// Step D: LAN returns -> TryLANUpgrade upgrades seamlessly from Relay -> LAN.
	liveLANGW := &mockGatewayServer{key: hostKey, handler: okHandler}
	liveLANSrv := liveLANGW.start(t)
	liveLANWS := "ws" + strings.TrimPrefix(liveLANSrv.URL, "http")
	tr.UpdateEndpoints([]string{liveLANWS}, nil, nil)

	upgraded, lanDiag, err := tr.TryLANUpgrade(context.Background())
	if err != nil || !upgraded {
		t.Fatalf("TryLANUpgrade on live LAN: upgraded=%v err=%v", upgraded, err)
	}
	if lanDiag.ActiveTier != RouteLAN || lanDiag.ActiveEndpoint != liveLANWS {
		t.Fatalf("expected LAN active after upgrade, got %+v", lanDiag)
	}
	if lanDiag.RelayHost != "" || lanDiag.StaticPublicKeyPinned || lanDiag.SPKIPinned {
		t.Fatalf("LAN diagnostics should not report relay host/pins: %+v", lanDiag)
	}
	if lanDiag.UpgradeCount != 1 || lanDiag.LastTransition == nil ||
		lanDiag.LastTransition.Kind != RouteTransitionUpgrade ||
		lanDiag.LastTransition.FromTier != RouteRelay ||
		lanDiag.LastTransition.ToTier != RouteLAN ||
		lanDiag.LastTransition.Reason != "try_lan_upgrade" {
		t.Fatalf("unexpected upgrade transition: %+v", lanDiag)
	}

	// Confirm subsequent HTTP calls succeed over upgraded LAN session.
	resp2, err := client.Get("http://mobile.invalid/v0/me")
	if err != nil {
		t.Fatalf("GET after TryLANUpgrade: %v", err)
	}
	_ = resp2.Body.Close()

	eventsMu.Lock()
	defer eventsMu.Unlock()
	if len(events) < 3 {
		t.Fatalf("expected >= 3 route events (ts failover, relay downgrade, lan upgrade), got %+v", events)
	}
	lastEv := events[len(events)-1]
	if lastEv.Kind != RouteTransitionUpgrade || lastEv.Reason != "try_lan_upgrade" {
		t.Fatalf("last route event = %+v, want upgrade/try_lan_upgrade", lastEv)
	}
}

func TestSessionKeepaliveTimeoutClosesHalfOpenPendingSocket(t *testing.T) {
	t.Parallel()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	// Custom server that completes Noise_XK pending handshake, then goes silent
	// (never replies pong and never closes TCP) to simulate a half-open socket.
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	releaseServer := make(chan struct{})
	defer close(releaseServer)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		wire := NewWSWire(conn)
		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite: CipherSuite,
			Pattern:     noise.HandshakeXK,
			Initiator:   false,
			Prologue:    Prologue(hostKey.Public),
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
		if err != nil || wire.Write(r.Context(), second) != nil {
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
		welcome, _ := json.Marshal(WelcomePayload{
			Type:    "pending",
			PhoneID: "phone_silent",
			Name:    "Silent Mac",
			Code:    "112233",
		})
		ct, err := sendCipher.Encrypt(nil, nil, welcome)
		if err != nil || wire.Write(r.Context(), ct) != nil {
			return
		}
		// Stay open and ignore all incoming pings (half-open peer).
		<-releaseServer
	}))
	defer srv.Close()

	sess, err := Dial(context.Background(), DialConfig{
		EndpointURL:       "ws" + strings.TrimPrefix(srv.URL, "http"),
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		Hello:             HelloPayload{Type: "pair", Invite: "inv_silent", Name: "Phone", Platform: "android"},
		KeepaliveInterval: 20 * time.Millisecond,
		KeepaliveTimeout:  60 * time.Millisecond,
		RouteLabel:        RouteLAN,
	})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = sess.Close() }()
	if !sess.Pending() || sess.ConfirmationCode() != "112233" {
		t.Fatalf("expected pending 112233, got pending=%v code=%q", sess.Pending(), sess.ConfirmationCode())
	}

	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err = sess.WaitApproved(waitCtx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("WaitApproved err = %v, want context.DeadlineExceeded", err)
	}
}

func TestRelayRouteEditClosesRemovedSession(t *testing.T) {
	t.Parallel()
	host, _ := GenerateKeyPair()
	phone, _ := GenerateKeyPair()
	first := (&mockGatewayServer{key: host, handler: http.NotFoundHandler()}).start(t)
	second := (&mockGatewayServer{key: host, handler: http.NotFoundHandler()}).start(t)
	tr, err := NewTransport(TransportConfig{HostPublicKey: host.Public, PhoneKey: phone, RelayEndpoints: []string{first.URL}, KeepaliveInterval: -1})
	if err != nil {
		t.Fatal(err)
	}
	defer tr.Close()
	one, err := tr.EnsureConnected(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	tr.SetRelayRoutes(first.URL, []string{first.URL, second.URL})
	if tr.Session() != one {
		t.Fatal("unchanged route was disconnected")
	}
	tr.SetRelayRoutes("", []string{second.URL})
	if one.Err() == nil || tr.Session() != nil {
		t.Fatal("removed relay still connected")
	}
	two, err := tr.EnsureConnected(t.Context())
	if err != nil || two.Endpoint() != second.URL {
		t.Fatalf("replacement route: %v", err)
	}
	tr.SetRelayRoutes("", nil)
	if two.Err() == nil || len(tr.Candidates()) != 0 {
		t.Fatal("last removed route stayed connected")
	}
}

func TestTransportWelcomeBatchConflictFailClosedAndConsistentRotation(t *testing.T) {
	t.Parallel()

	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pubOrig, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubA, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubRotated, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	origKey := EncodeKey(pubOrig)
	keyA := EncodeKey(pubA)
	keyB := EncodeKey(pubB)
	rotatedKey := EncodeKey(pubRotated)
	origPin := ComputeSPKIPin([]byte("transport-welcome-orig-pin"))
	pinA := ComputeSPKIPin([]byte("transport-welcome-pin-A"))
	pinB := ComputeSPKIPin([]byte("transport-welcome-pin-B"))
	rotatedPin := ComputeSPKIPin([]byte("transport-welcome-rotated-pin"))
	targetRelay := "wss://backup.example.com"

	t.Run("conflicting_welcome_pins_fail_closed_in_both_orders_leaving_state_untouched", func(t *testing.T) {
		orders := [][]RelayEndpoint{
			{
				{ID: "r1", URL: targetRelay, SPKIPins: []string{pinA}},
				{ID: "r2", URL: targetRelay + ":443", SPKIPins: []string{pinB}},
			},
			{
				{ID: "r2", URL: targetRelay + ":443", SPKIPins: []string{pinB}},
				{ID: "r1", URL: targetRelay, SPKIPins: []string{pinA}},
			},
		}
		for i, relays := range orders {
			gw := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler(), welcomeRelays: relays}
			srv := gw.start(t)
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

			var welcomeCalls atomic.Int32
			tr, err := NewTransport(TransportConfig{
				HostPublicKey:         hostKey.Public,
				PhoneKey:              phoneKey,
				RelayEndpoints:        []string{wsURL},
				RelaySPKIPins:         map[string][]string{targetRelay: {origPin}},
				RelayStaticPublicKeys: map[string]string{targetRelay: origKey},
				PreferredRoute:        RouteRelay,
				KeepaliveInterval:     -1,
				OnWelcome:             func(WelcomePayload) { welcomeCalls.Add(1) },
			})
			if err != nil {
				t.Fatalf("order %d NewTransport: %v", i, err)
			}
			_, err = tr.EnsureConnected(context.Background())
			if !errors.Is(err, ErrConflictingRelaySPKIPins) {
				_ = tr.Close()
				t.Fatalf("order %d EnsureConnected err = %v, want ErrConflictingRelaySPKIPins", i, err)
			}
			if welcomeCalls.Load() != 0 {
				_ = tr.Close()
				t.Fatalf("order %d OnWelcome called %d times on conflicting batch, want 0", i, welcomeCalls.Load())
			}
			if tr.Session() != nil {
				_ = tr.Close()
				t.Fatalf("order %d conflicting Welcome installed active session", i)
			}
			if got := tr.SPKIPinsFor(targetRelay); len(got) != 1 || got[0] != origPin {
				_ = tr.Close()
				t.Fatalf("order %d SPKIPinsFor mutated to %v, want [%s]", i, got, origPin)
			}
			if got := tr.StaticPublicKeyFor(targetRelay); got != origKey {
				_ = tr.Close()
				t.Fatalf("order %d StaticPublicKeyFor mutated to %q, want %q", i, got, origKey)
			}
			_ = tr.Close()
		}
	})

	t.Run("conflicting_welcome_static_keys_fail_closed_and_try_lan_upgrade_preserves_active_session", func(t *testing.T) {
		okRelayGW := &mockGatewayServer{key: hostKey, handler: http.NotFoundHandler()}
		okRelaySrv := okRelayGW.start(t)
		okRelayWS := "ws" + strings.TrimPrefix(okRelaySrv.URL, "http")

		badLanGW := &mockGatewayServer{
			key:     hostKey,
			handler: http.NotFoundHandler(),
			welcomeRelays: []RelayEndpoint{
				{ID: "r1", URL: targetRelay, StaticPublicKey: keyA},
				{ID: "r2", URL: targetRelay + ".", StaticPublicKey: keyB},
			},
		}
		badLanSrv := badLanGW.start(t)
		badLanWS := "ws" + strings.TrimPrefix(badLanSrv.URL, "http")

		var welcomeCalls atomic.Int32
		tr, err := NewTransport(TransportConfig{
			HostPublicKey:         hostKey.Public,
			PhoneKey:              phoneKey,
			RelayEndpoints:        []string{okRelayWS},
			RelaySPKIPins:         map[string][]string{targetRelay: {origPin}},
			RelayStaticPublicKeys: map[string]string{targetRelay: origKey},
			PreferredRoute:        RouteAuto,
			KeepaliveInterval:     -1,
			OnWelcome:             func(WelcomePayload) { welcomeCalls.Add(1) },
		})
		if err != nil {
			t.Fatalf("NewTransport: %v", err)
		}
		defer func() { _ = tr.Close() }()

		initialSess, err := tr.EnsureConnected(context.Background())
		if err != nil {
			t.Fatalf("EnsureConnected initial: %v", err)
		}
		if welcomeCalls.Load() != 1 {
			t.Fatalf("initial OnWelcome calls = %d, want 1", welcomeCalls.Load())
		}

		// Introduce LAN candidate that advertises conflicting static key aliases.
		tr.UpdateEndpoints([]string{badLanWS}, nil, nil)
		upgraded, _, err := tr.TryLANUpgrade(context.Background())
		if upgraded || !errors.Is(err, ErrConflictingRelayStaticKey) {
			t.Fatalf("TryLANUpgrade = (upgraded=%v, err=%v), want (false, ErrConflictingRelayStaticKey)", upgraded, err)
		}
		if welcomeCalls.Load() != 1 {
			t.Fatalf("OnWelcome calls changed to %d after rejected upgrade, want 1", welcomeCalls.Load())
		}
		if tr.Session() != initialSess {
			t.Fatal("rejected conflicting LAN upgrade replaced or closed active Relay session")
		}
		if got := tr.SPKIPinsFor(targetRelay); len(got) != 1 || got[0] != origPin {
			t.Fatalf("SPKIPinsFor mutated to %v, want [%s]", got, origPin)
		}
		if got := tr.StaticPublicKeyFor(targetRelay); got != origKey {
			t.Fatalf("StaticPublicKeyFor mutated to %q, want %q", got, origKey)
		}

		// Subsequent consistent rotation batch via alias cleanly upgrades and rotates pins + static key.
		goodLanGW := &mockGatewayServer{
			key:     hostKey,
			handler: http.NotFoundHandler(),
			welcomeRelays: []RelayEndpoint{
				{ID: "r1", URL: targetRelay + ":443", SPKIPins: []string{rotatedPin}, StaticPublicKey: rotatedKey},
				{ID: "r2", URL: "https://BACKUP.EXAMPLE.COM./", SPKIPins: []string{"sha256//" + rotatedPin}, StaticPublicKey: rotatedKey},
			},
		}
		goodLanSrv := goodLanGW.start(t)
		goodLanWS := "ws" + strings.TrimPrefix(goodLanSrv.URL, "http")
		tr.UpdateEndpoints([]string{goodLanWS}, nil, nil)

		upgraded, _, err = tr.TryLANUpgrade(context.Background())
		if !upgraded || err != nil {
			t.Fatalf("consistent rotation TryLANUpgrade = (upgraded=%v, err=%v), want (true, nil)", upgraded, err)
		}
		if welcomeCalls.Load() != 2 {
			t.Fatalf("OnWelcome calls = %d after rotation, want 2", welcomeCalls.Load())
		}
		if got := tr.SPKIPinsFor(targetRelay); len(got) != 1 || got[0] != rotatedPin {
			t.Fatalf("rotated SPKIPinsFor = %v, want [%s]", got, rotatedPin)
		}
		if got := tr.StaticPublicKeyFor(targetRelay); got != rotatedKey {
			t.Fatalf("rotated StaticPublicKeyFor = %q, want %q", got, rotatedKey)
		}
	})
}

func TestTransportOnWelcomeSeqSuppressesSupersededWelcomeFromNestedTryLANUpgrade(t *testing.T) {
	t.Parallel()

	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pubOld, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubNew, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	oldKey := EncodeKey(pubOld)
	newKey := EncodeKey(pubNew)
	oldPin := ComputeSPKIPin([]byte("nested-upgrade-old-pin"))
	newPin := ComputeSPKIPin([]byte("nested-upgrade-new-pin"))
	targetRelay := "wss://pinned.example.com"

	relayGW := &mockGatewayServer{
		key:     hostKey,
		handler: http.NotFoundHandler(),
		welcomeRelays: []RelayEndpoint{
			{ID: "r_old", URL: targetRelay, SPKIPins: []string{oldPin}, StaticPublicKey: oldKey},
		},
	}
	relaySrv := relayGW.start(t)
	relayWS := "ws" + strings.TrimPrefix(relaySrv.URL, "http")

	lanGW := &mockGatewayServer{
		key:     hostKey,
		handler: http.NotFoundHandler(),
		welcomeRelays: []RelayEndpoint{
			{ID: "r_new", URL: targetRelay + ":443", SPKIPins: []string{newPin}, StaticPublicKey: newKey},
		},
	}
	lanSrv := lanGW.start(t)
	lanWS := "ws" + strings.TrimPrefix(lanSrv.URL, "http")

	type seenWelcome struct {
		seq uint64
		key string
	}
	var (
		mu       sync.Mutex
		seen     []seenWelcome
		upgraded atomic.Bool
		tr       *Transport
	)

	tr, err = NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{relayWS},
		PreferredRoute:    RouteAuto,
		KeepaliveInterval: -1,
		OnRouteChanged: func(tier, _ string) {
			if tier == RouteRelay && upgraded.CompareAndSwap(false, true) {
				tr.UpdateEndpoints([]string{lanWS}, nil, nil)
				ok, _, upErr := tr.TryLANUpgrade(context.Background())
				if upErr != nil || !ok {
					t.Errorf("nested TryLANUpgrade failed: ok=%v err=%v", ok, upErr)
				}
			}
		},
		OnWelcomeSeq: func(w WelcomePayload, seq uint64) {
			_, keys, _ := ExtractRelaySecurityBatch(AdvertisedRelays(w.Relays, w.Relay))
			mu.Lock()
			seen = append(seen, seenWelcome{seq: seq, key: keys[targetRelay]})
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	if _, err := tr.EnsureConnected(context.Background()); err != nil {
		t.Fatalf("EnsureConnected: %v", err)
	}

	mu.Lock()
	gotSeen := append([]seenWelcome(nil), seen...)
	mu.Unlock()
	if len(gotSeen) != 1 || gotSeen[0].key != newKey || gotSeen[0].seq == 0 {
		t.Fatalf("OnWelcomeSeq deliveries = %+v, want single delivery with new key %q", gotSeen, newKey)
	}
	if got := tr.StaticPublicKeyFor(targetRelay); got != newKey {
		t.Fatalf("live StaticPublicKeyFor = %q, want %q", got, newKey)
	}
	if got := tr.SPKIPinsFor(targetRelay); len(got) != 1 || got[0] != newPin {
		t.Fatalf("live SPKIPinsFor = %v, want [%s]", got, newPin)
	}
}
