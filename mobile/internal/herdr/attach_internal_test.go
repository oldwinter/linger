package herdr

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6455 test server handshake
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestDialWebSocketSkipsRelayMobileInvalid(t *testing.T) {
	t.Parallel()
	ws, err := dialWebSocket(context.Background(), "wss://mobile.invalid/companion/v1/herdr-core/attach?address=a", nil)
	if ws != nil {
		_ = ws.Close()
		t.Fatal("expected nil wsConn for mobile.invalid")
	}
	var upErr *wsUpgradeError
	if !errors.As(err, &upErr) || upErr.StatusCode != http.StatusNotImplemented {
		t.Fatalf("expected HTTP 501 wsUpgradeError for mobile.invalid, got %v", err)
	}
}

func TestAttachClientSetModeDoesNotMutateObserveOnWriteError(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	_ = c1.Close()
	_ = c2.Close()

	att := &AttachClient{
		opts: AttachOptions{Cols: 80, Rows: 24, Observe: true},
		mode: AttachModeWebSocket,
		ws:   &wsConn{raw: c1, br: bufio.NewReader(c1)},
	}

	err := att.SetMode(context.Background(), false)
	if err == nil {
		t.Fatal("expected SetMode to fail on closed WebSocket connection")
	}
	if !att.Observe() {
		t.Fatal("SetMode mutated Observe() to false despite writeControl failure")
	}
	if att.pendingObserve != nil {
		t.Fatal("expected pendingObserve to be cleared after writeControl failure")
	}
}

func TestNegotiatedPaintPreservesPhonePreference(t *testing.T) {
	t.Parallel()
	a := &AttachClient{opts: AttachOptions{Cols: 52, Rows: 20}}
	a.handleTextFrame([]byte(`{"type":"attached","size_control":true,"cols":130,"rows":48}`))
	a.handleTextFrame([]byte(`{"type":"size_control","leads":false,"cols":120,"rows":32}`))
	if !a.sizeControl || a.opts.Cols != 52 || a.opts.Rows != 20 || a.paintRows != 32 {
		t.Fatal("remote grid replaced the phone preference")
	}
	a.handleTextFrame([]byte(`{"type":"attached","cols":80,"rows":24}`))
	if a.sizeControl || a.opts.Cols != 80 || a.opts.Rows != 24 {
		t.Fatal("legacy grid not restored")
	}
}

type writeHookConn struct {
	net.Conn
	writes  atomic.Int32
	onWrite func()
}

func (c *writeHookConn) Write(p []byte) (int, error) {
	c.writes.Add(1)
	if c.onWrite != nil {
		c.onWrite()
	}
	return c.Conn.Write(p)
}

func TestWSConnWriteFrameSingleWriteFramingAndTimeout(t *testing.T) {
	t.Parallel()

	// Verify single-write framing across small (<126), medium (126..65535), and large (>65535) payloads.
	t.Run("single_write_framing_sizes", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()

		hook := &writeHookConn{Conn: c1}
		writer := &wsConn{raw: hook, br: bufio.NewReader(hook), writeTimeout: 2 * time.Second}
		reader := &wsConn{raw: c2, br: bufio.NewReader(c2)}

		sizes := []int{0, 5, 300, 70000}
		for _, sz := range sizes {
			want := bytes.Repeat([]byte("A"), sz)
			hook.writes.Store(0)
			errCh := make(chan error, 1)
			go func() {
				errCh <- writer.WriteBinary(want)
			}()
			op, got, err := reader.ReadMessage()
			if err != nil {
				t.Fatalf("size=%d ReadMessage: %v", sz, err)
			}
			if writeErr := <-errCh; writeErr != nil {
				t.Fatalf("size=%d WriteBinary: %v", sz, writeErr)
			}
			if op != wsOpBinary || !bytes.Equal(got, want) {
				t.Fatalf("size=%d frame mismatch: op=%d len=%d", sz, op, len(got))
			}
			if writes := hook.writes.Load(); writes != 1 {
				t.Fatalf("size=%d expected single combined raw.Write call, got %d", sz, writes)
			}
		}
	})

	// Verify WriteFrame fails with timeout on a blackholed socket instead of hanging forever.
	t.Run("write_timeout_on_stalled_peer", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()

		writer := &wsConn{raw: c1, br: bufio.NewReader(c1), writeTimeout: 40 * time.Millisecond}
		start := time.Now()
		err := writer.WriteText([]byte("stalled-payload"))
		var netErr net.Error
		if !errors.As(err, &netErr) || !netErr.Timeout() {
			t.Fatalf("expected timeout net.Error on stalled peer, got %v", err)
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("WriteText took too long to time out: %v", elapsed)
		}
	})
}

func TestWSConnCloseUnblocksStalledWriteFrameWithoutDeadlock(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c2.Close()

	entered := make(chan struct{}, 1)
	hook := &writeHookConn{
		Conn: c1,
		onWrite: func() {
			select {
			case entered <- struct{}{}:
			default:
			}
		},
	}
	ws := &wsConn{raw: hook, br: bufio.NewReader(hook), writeTimeout: 10 * time.Second}

	writeDone := make(chan error, 1)
	go func() {
		writeDone <- ws.WriteText([]byte("blocked-on-blackholed-peer"))
	}()

	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for WriteFrame to enter raw.Write")
	}

	closeStart := time.Now()
	if err := ws.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatalf("Close returned unexpected error: %v", err)
	}
	if elapsed := time.Since(closeStart); elapsed > 2*time.Second {
		t.Fatalf("Close blocked too long while WriteFrame held writeMu: %v", elapsed)
	}

	select {
	case err := <-writeDone:
		if err == nil {
			t.Fatal("expected stalled WriteFrame to fail after Close")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("stalled WriteFrame did not unblock promptly after Close")
	}

	if err := ws.WriteText([]byte("after-close")); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("WriteText after Close err=%v, want net.ErrClosed", err)
	}
	if err := ws.Close(); err != nil {
		t.Fatalf("second Close err=%v, want nil", err)
	}
}

func TestWSConnConcurrentWriteAndCloseRace(t *testing.T) {
	t.Parallel()
	for range 30 {
		c1, c2 := net.Pipe()
		ws := &wsConn{raw: c1, br: bufio.NewReader(c1), writeTimeout: 200 * time.Millisecond}

		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			buf := make([]byte, 256)
			for {
				if _, err := c2.Read(buf); err != nil {
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			for range 16 {
				if err := ws.WriteText([]byte("concurrent-frame")); err != nil {
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			_ = ws.Close()
		}()
		wg.Wait()
		_ = c2.Close()
	}
}

func TestWSConnPartialWriteTimeoutPoisonsConnAgainstCorruptNextFrame(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	ws := &wsConn{raw: c1, br: bufio.NewReader(c1), writeTimeout: 40 * time.Millisecond}

	hdrRead := make(chan struct{})
	drainNow := make(chan struct{})
	extraCh := make(chan []byte, 1)
	go func() {
		// Read ONLY the 6-byte header of the 10-byte payload frame so the first
		// WriteFrame partially writes onto the pipe and then times out mid-frame.
		var hdr [6]byte
		_, _ = io.ReadFull(c2, hdr[:])
		close(hdrRead)
		<-drainNow
		_ = c2.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		rest, _ := io.ReadAll(c2)
		extraCh <- rest
	}()

	err := ws.WriteText([]byte("0123456789"))
	<-hdrRead
	var netErr net.Error
	if !errors.As(err, &netErr) || !netErr.Timeout() {
		t.Fatalf("expected timeout net.Error on partial write, got %v", err)
	}

	// Unblock peer drain and attempt a second WriteFrame: connection MUST be
	// poisoned/closed so "NEXT" is rejected and never corrupts frame 1 payload.
	close(drainNow)
	if err2 := ws.WriteText([]byte("NEXT")); !errors.Is(err2, net.ErrClosed) {
		t.Fatalf("expected second WriteText after partial write timeout to fail with net.ErrClosed, got %v", err2)
	}
	extra := <-extraCh
	if len(extra) != 0 {
		t.Fatalf("partial-write poisoned wsConn leaked %d corrupt wire bytes: %x", len(extra), extra)
	}
}

type shortWriteConn struct {
	net.Conn
	writes atomic.Int32
	closed atomic.Bool
}

func (c *shortWriteConn) Write(p []byte) (int, error) {
	c.writes.Add(1)
	if len(p) > 1 {
		return len(p) / 2, nil
	}
	return 0, nil
}

func (c *shortWriteConn) Close() error {
	c.closed.Store(true)
	return c.Conn.Close()
}

func TestWSConnShortWritePoisonsConn(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	sc := &shortWriteConn{Conn: c1}
	ws := &wsConn{raw: sc, br: bufio.NewReader(sc), writeTimeout: time.Second}

	if err := ws.WriteText([]byte("0123456789")); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("expected io.ErrShortWrite on short write, got %v", err)
	}
	if !sc.closed.Load() {
		t.Fatal("expected underlying conn to be closed after short write")
	}
	if err2 := ws.WriteText([]byte("NEXT")); !errors.Is(err2, net.ErrClosed) {
		t.Fatalf("expected net.ErrClosed on subsequent WriteText after short write, got %v", err2)
	}
	if writes := sc.writes.Load(); writes != 1 {
		t.Fatalf("expected exactly 1 raw.Write call before poison, got %d", writes)
	}
}

type deadlineTrackingConn struct {
	net.Conn
	mu             sync.Mutex
	writeDeadlines []time.Time
}

func (c *deadlineTrackingConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.writeDeadlines = append(c.writeDeadlines, t)
	c.mu.Unlock()
	return c.Conn.SetWriteDeadline(t)
}

func (c *deadlineTrackingConn) lastWriteDeadline() (time.Time, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.writeDeadlines) == 0 {
		return time.Time{}, 0
	}
	return c.writeDeadlines[len(c.writeDeadlines)-1], len(c.writeDeadlines)
}

func TestWSConnWriteFrameClearsWriteDeadlineAfterSuccess(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	tracked := &deadlineTrackingConn{Conn: c1}
	ws := &wsConn{raw: tracked, br: bufio.NewReader(tracked), writeTimeout: 30 * time.Millisecond}
	reader := &wsConn{raw: c2, br: bufio.NewReader(c2)}

	keyUpdateRead := make(chan error, 1)
	go func() {
		op, got, err := reader.ReadMessage()
		if err != nil {
			keyUpdateRead <- err
			return
		}
		if op != wsOpText || string(got) != "hello" {
			keyUpdateRead <- errors.New("unexpected first frame")
			return
		}
		buf := make([]byte, len("keyupdate"))
		_, err = io.ReadFull(c2, buf)
		keyUpdateRead <- err
	}()

	if err := ws.WriteText([]byte("hello")); err != nil {
		t.Fatalf("WriteText: %v", err)
	}

	last, count := tracked.lastWriteDeadline()
	if count < 2 || !last.IsZero() {
		t.Fatalf("expected WriteFrame to clear write deadline to zero time on success, got count=%d last=%v", count, last)
	}

	// Idle well past the 30ms writeTimeout, then issue a raw write on the conn
	// (modeling a TLS 1.3 KeyUpdate control write during an idle read).
	time.Sleep(80 * time.Millisecond)
	if _, err := tracked.Write([]byte("keyupdate")); err != nil {
		t.Fatalf("raw write after idle past writeTimeout failed (stale deadline armed): %v", err)
	}
	if err := <-keyUpdateRead; err != nil {
		t.Fatalf("peer read failed: %v", err)
	}
}

func newSelfSignedTestCert(t *testing.T) tls.Certificate {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}
}

func newTestTLSPipePair(t *testing.T) (clientTLS *tls.Conn, serverTLS *tls.Conn, clientPipe net.Conn, serverPipe net.Conn) {
	t.Helper()
	cert := newSelfSignedTestCert(t)
	p1, p2 := net.Pipe()
	srvTLS := tls.Server(p2, &tls.Config{
		Certificates:           []tls.Certificate{cert},
		MinVersion:             tls.VersionTLS13,
		SessionTicketsDisabled: true,
	})
	cliTLS := tls.Client(p1, &tls.Config{
		ServerName:         "localhost",
		InsecureSkipVerify: true, //nolint:gosec // self-signed test certificate over in-memory net.Pipe
		MinVersion:         tls.VersionTLS13,
	})

	hsErr := make(chan error, 1)
	go func() {
		hsErr <- srvTLS.Handshake()
	}()
	if err := cliTLS.Handshake(); err != nil {
		_ = p1.Close()
		_ = p2.Close()
		t.Fatalf("client TLS Handshake: %v", err)
	}
	if err := <-hsErr; err != nil {
		_ = p1.Close()
		_ = p2.Close()
		t.Fatalf("server TLS Handshake: %v", err)
	}
	return cliTLS, srvTLS, p1, p2
}

func TestWSConnCloseStalledTLSPeer(t *testing.T) {
	t.Parallel()

	t.Run("idle_stalled_tls_peer", func(t *testing.T) {
		t.Parallel()
		cliTLS, _, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		ws := &wsConn{raw: cliTLS, br: bufio.NewReader(cliTLS), writeTimeout: 2 * time.Second}

		start := time.Now()
		_ = ws.Close()
		elapsed := time.Since(start)
		if elapsed > 250*time.Millisecond {
			t.Fatalf("wsConn.Close() blocked for %v on stalled TLS peer (want <250ms)", elapsed)
		}
	})

	t.Run("stalled_after_ws_close_frame_before_tls_close_notify", func(t *testing.T) {
		t.Parallel()
		cliTLS, srvTLS, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		ws := &wsConn{raw: cliTLS, br: bufio.NewReader(cliTLS), writeTimeout: 2 * time.Second}

		// Peer reads ONLY the 6-byte WS Close frame and then stalls before reading TLS closeNotify.
		wsCloseRead := make(chan struct{})
		go func() {
			var closeFrame [6]byte
			_, _ = io.ReadFull(srvTLS, closeFrame[:])
			close(wsCloseRead)
		}()

		start := time.Now()
		_ = ws.Close()
		elapsed := time.Since(start)
		<-wsCloseRead
		if elapsed > 250*time.Millisecond {
			t.Fatalf("wsConn.Close() blocked for %v when TLS peer stalled after WS Close frame (want <250ms)", elapsed)
		}
	})

	t.Run("concurrent_blocked_write_and_read_on_stalled_tls_peer", func(t *testing.T) {
		t.Parallel()
		cliTLS, _, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		ws := &wsConn{raw: cliTLS, br: bufio.NewReader(cliTLS), writeTimeout: 10 * time.Second}

		writeDone := make(chan error, 1)
		readDone := make(chan error, 1)
		go func() {
			writeDone <- ws.WriteText([]byte("blocked-tls-write"))
		}()
		go func() {
			_, _, err := ws.ReadMessage()
			readDone <- err
		}()
		time.Sleep(25 * time.Millisecond)

		start := time.Now()
		_ = ws.Close()
		elapsed := time.Since(start)
		if elapsed > 250*time.Millisecond {
			t.Fatalf("wsConn.Close() with concurrent blocked Write/Read took %v (want <250ms)", elapsed)
		}
		select {
		case err := <-writeDone:
			if err == nil {
				t.Fatal("expected blocked WriteText to fail after Close")
			}
		case <-time.After(1 * time.Second):
			t.Fatal("blocked WriteText did not unblock promptly after Close")
		}
		select {
		case err := <-readDone:
			if err == nil {
				t.Fatal("expected blocked ReadMessage to fail after Close")
			}
		case <-time.After(1 * time.Second):
			t.Fatal("blocked ReadMessage did not unblock promptly after Close")
		}
	})

	t.Run("write_frame_timeout_on_stalled_tls_peer", func(t *testing.T) {
		t.Parallel()
		cliTLS, _, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		ws := &wsConn{raw: cliTLS, br: bufio.NewReader(cliTLS), writeTimeout: 40 * time.Millisecond}

		start := time.Now()
		err := ws.WriteText([]byte("stalled-tls-frame"))
		elapsed := time.Since(start)
		var netErr net.Error
		if !errors.As(err, &netErr) || !netErr.Timeout() {
			t.Fatalf("expected timeout net.Error on stalled TLS write, got %v", err)
		}
		if elapsed > 300*time.Millisecond {
			t.Fatalf("WriteFrame timeout teardown blocked for %v on stalled TLS peer (want <300ms)", elapsed)
		}
	})

	t.Run("clean_tls_close_delivers_ws_close_and_tls_close_notify", func(t *testing.T) {
		t.Parallel()
		cliTLS, srvTLS, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		ws := &wsConn{raw: cliTLS, br: bufio.NewReader(cliTLS), writeTimeout: 2 * time.Second}
		peerReader := &wsConn{raw: srvTLS, br: bufio.NewReader(srvTLS)}

		peerErr := make(chan error, 1)
		go func() {
			op, _, err := peerReader.ReadMessage()
			if op != wsOpClose || !errors.Is(err, io.EOF) {
				peerErr <- fmt.Errorf("expected wsOpClose + io.EOF, got op=0x%x err=%v", op, err)
				return
			}
			// Subsequent TLS read must observe clean TLS closeNotify (io.EOF), not unexpected EOF.
			var buf [1]byte
			_, err = srvTLS.Read(buf[:])
			if !errors.Is(err, io.EOF) {
				peerErr <- fmt.Errorf("expected clean TLS closeNotify io.EOF, got %v", err)
				return
			}
			peerErr <- nil
		}()

		if err := ws.Close(); err != nil {
			t.Fatalf("clean wsConn.Close() err = %v, want nil", err)
		}
		select {
		case err := <-peerErr:
			if err != nil {
				t.Fatalf("peer clean close check failed: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for peer clean WS+TLS close")
		}
	})

	t.Run("dial_websocket_cancel_on_stalled_tls_upgrade", func(t *testing.T) {
		t.Parallel()
		cert := newSelfSignedTestCert(t)
		leaf, err := x509.ParseCertificate(cert.Certificate[0])
		if err != nil {
			t.Fatalf("ParseCertificate: %v", err)
		}
		fp := computeTestSPKIFingerprint(leaf.RawSubjectPublicKeyInfo)

		ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
			Certificates:           []tls.Certificate{cert},
			MinVersion:             tls.VersionTLS13,
			SessionTicketsDisabled: true,
		})
		if err != nil {
			t.Fatalf("tls.Listen: %v", err)
		}
		defer ln.Close()

		reqRead := make(chan struct{}, 1)
		stopSrv := make(chan struct{})
		defer close(stopSrv)
		go func() {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
			buf := make([]byte, 4096)
			_, _ = c.Read(buf)
			select {
			case reqRead <- struct{}{}:
			default:
			}
			// Stop reading completely so any client TLS closeNotify alert stalls.
			<-stopSrv
		}()

		ac, err := api.NewClient(api.ClientConfig{
			BaseURL:        "https://" + ln.Addr().String(),
			Mode:           api.AuthModeCompanion,
			Token:          "tok",
			TLSFingerprint: fp,
		})
		if err != nil {
			t.Fatalf("api.NewClient: %v", err)
		}

		ctx, cancel := context.WithCancel(context.Background())
		dialDone := make(chan error, 1)
		go func() {
			ws, err := dialWebSocket(ctx, "wss://"+ln.Addr().String()+"/companion/v1/herdr-core/attach?address=t1", ac)
			if ws != nil {
				_ = ws.Close()
			}
			dialDone <- err
		}()

		select {
		case <-reqRead:
		case <-time.After(2 * time.Second):
			cancel()
			t.Fatal("timed out waiting for TLS upgrade request")
		}

		start := time.Now()
		cancel()
		select {
		case err := <-dialDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("dialWebSocket err = %v, want context.Canceled", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("dialWebSocket did not unblock after ctx cancel on stalled TLS server")
		}
		if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
			t.Fatalf("dialWebSocket cancel took %v on stalled TLS peer (want <300ms)", elapsed)
		}
	})

	t.Run("concurrent_tls_write_read_and_close_race", func(t *testing.T) {
		t.Parallel()
		for range 10 {
			cliTLS, _, p1, p2 := newTestTLSPipePair(t)
			ws := &wsConn{raw: cliTLS, br: bufio.NewReader(cliTLS), writeTimeout: 200 * time.Millisecond}

			var wg sync.WaitGroup
			wg.Add(3)
			go func() {
				defer wg.Done()
				_ = ws.WriteText([]byte("concurrent-tls-write"))
			}()
			go func() {
				defer wg.Done()
				_, _, _ = ws.ReadMessage()
			}()
			go func() {
				defer wg.Done()
				_ = ws.Close()
			}()
			wg.Wait()
			_ = p1.Close()
			_ = p2.Close()
		}
	})
}

func computeTestSPKIFingerprint(spki []byte) string {
	// Match api.VerifySPKIPin / discovery.ComputeSPKIFingerprint.
	h := sha256.Sum256(spki)
	return base64.RawURLEncoding.EncodeToString(h[:])
}

func upgradeInternalTestWS(w http.ResponseWriter, r *http.Request) (net.Conn, *bufio.ReadWriter, bool) {
	key := r.Header.Get("Sec-WebSocket-Key")
	h := sha1.New() //nolint:gosec // RFC 6455 test server handshake
	_, _ = io.WriteString(h, key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
	accept := base64.StdEncoding.EncodeToString(h.Sum(nil))

	hj, ok := w.(http.Hijacker)
	if !ok {
		return nil, nil, false
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, nil, false
	}
	_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n")
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, nil, false
	}
	return conn, rw, true
}

func writeInternalTestWSFrame(w io.Writer, opcode byte, payload []byte) {
	hdr := [2]byte{0x80 | opcode, byte(len(payload))}
	_, _ = w.Write(hdr[:])
	_, _ = w.Write(payload)
}

func TestAttachClientConnectCancelBeforeCommit(t *testing.T) {
	t.Parallel()

	t.Run("cancel_before_polling_commit_aborts_cleanly", func(t *testing.T) {
		t.Parallel()
		var pollHits atomic.Int32
		pollHitCh := make(chan struct{}, 1)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/terminal/read") {
				pollHits.Add(1)
				select {
				case pollHitCh <- struct{}{}:
				default:
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"text":"polled-output","complete":true}`))
				return
			}
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer srv.Close()

		cl, err := NewClient(ClientConfig{
			BaseURL:        srv.URL,
			Mode:           api.AuthModeCompanion,
			Token:          "tok",
			AllowPlainHTTP: true,
			ComputerID:     "comp_1",
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}

		var modeMu sync.Mutex
		var modes []AttachMode
		outputCh := make(chan string, 2)
		att := cl.NewAttachClient("t1", AttachOptions{
			Cols:         80,
			Rows:         24,
			PollInterval: 10 * time.Millisecond,
		}, AttachCallbacks{
			OnModeChanged: func(mode AttachMode) {
				modeMu.Lock()
				modes = append(modes, mode)
				modeMu.Unlock()
			},
			OnOutput: func(out AttachOutput) {
				select {
				case outputCh <- out.Text:
				default:
				}
			},
		})

		ctx, cancel := context.WithCancel(context.Background())
		var hookCalls atomic.Int32
		var hookMode atomic.Value
		att.beforeCommitHook = func(mode AttachMode) {
			hookCalls.Add(1)
			hookMode.Store(mode)
			cancel()
		}

		err = att.Connect(ctx)
		if !errors.Is(err, context.Canceled) {
			// Observe leaked poll hit if Connect erroneously committed polling, then clean up.
			select {
			case <-pollHitCh:
			case <-time.After(150 * time.Millisecond):
			}
			leakedMode := att.Mode()
			leakedHits := pollHits.Load()
			_ = att.Close()
			t.Fatalf("Connect err = %v, want context.Canceled (mode=%s, pollHits=%d)", err, leakedMode, leakedHits)
		}
		if calls := hookCalls.Load(); calls != 1 {
			t.Fatalf("beforeCommitHook calls = %d, want 1", calls)
		}
		if got, _ := hookMode.Load().(AttachMode); got != AttachModePolling {
			t.Fatalf("beforeCommitHook mode = %q, want %q", got, AttachModePolling)
		}
		if mode := att.Mode(); mode != AttachModeDisconnected {
			_ = att.Close()
			t.Fatalf("Mode() = %q, want %q", mode, AttachModeDisconnected)
		}
		modeMu.Lock()
		gotModes := append([]AttachMode(nil), modes...)
		modeMu.Unlock()
		if len(gotModes) != 0 {
			_ = att.Close()
			t.Fatalf("OnModeChanged emitted %v on canceled Connect, want none", gotModes)
		}

		// Verify no session loop or handle was leaked without needing Close().
		att.mu.Lock()
		leakedDone := att.done != nil
		leakedCancel := att.cancel != nil
		leakedWS := att.ws != nil
		wasClosed := att.closed
		att.mu.Unlock()
		if leakedDone || leakedCancel || leakedWS || wasClosed {
			_ = att.Close()
			t.Fatalf("dirty state after canceled Connect: done!=nil:%v cancel!=nil:%v ws!=nil:%v closed:%v",
				leakedDone, leakedCancel, leakedWS, wasClosed)
		}
		if hits := pollHits.Load(); hits != 0 {
			_ = att.Close()
			t.Fatalf("canceled Connect leaked %d /terminal/read request(s)", hits)
		}

		// A fresh Connect on the same AttachClient must work cleanly without a prior Close().
		att.beforeCommitHook = nil
		if err := att.Connect(context.Background()); err != nil {
			t.Fatalf("retry Connect after canceled Connect: %v", err)
		}
		defer func() { _ = att.Close() }()
		if mode := att.Mode(); mode != AttachModePolling {
			t.Fatalf("retry Mode() = %q, want %q", mode, AttachModePolling)
		}
		select {
		case got := <-outputCh:
			if got != "polled-output" {
				t.Fatalf("retry OnOutput = %q, want polled-output", got)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for polled output after retry Connect")
		}
		if err := att.Close(); err != nil {
			t.Fatalf("Close after retry Connect: %v", err)
		}
		if mode := att.Mode(); mode != AttachModeDisconnected {
			t.Fatalf("Mode() after Close = %q, want %q", mode, AttachModeDisconnected)
		}

		// Close directly after a canceled Connect (without retry) must also return cleanly.
		var directModes []AttachMode
		att2 := cl.NewAttachClient("t1", AttachOptions{
			Cols:         80,
			Rows:         24,
			PollInterval: 10 * time.Millisecond,
		}, AttachCallbacks{
			OnModeChanged: func(mode AttachMode) {
				directModes = append(directModes, mode)
			},
		})
		ctx2, cancel2 := context.WithCancel(context.Background())
		att2.beforeCommitHook = func(AttachMode) { cancel2() }
		if err := att2.Connect(ctx2); !errors.Is(err, context.Canceled) {
			_ = att2.Close()
			t.Fatalf("att2.Connect err = %v, want context.Canceled", err)
		}
		if err := att2.Close(); err != nil {
			t.Fatalf("att2.Close after canceled Connect: %v", err)
		}
		if len(directModes) != 0 {
			t.Fatalf("att2 OnModeChanged emitted %v, want none", directModes)
		}
	})

	t.Run("cancel_before_websocket_commit_closes_ws_and_aborts_cleanly", func(t *testing.T) {
		t.Parallel()
		serverConnClosed := make(chan struct{}, 4)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, rw, ok := upgradeInternalTestWS(w, r)
			if !ok {
				return
			}
			defer func() {
				_ = conn.Close()
				select {
				case serverConnClosed <- struct{}{}:
				default:
				}
			}()
			writeInternalTestWSFrame(rw, wsOpText, []byte(`{"type":"attached","cols":80,"rows":24,"observe":false}`))
			_ = rw.Flush()
			_, _ = io.Copy(io.Discard, rw)
		}))
		defer srv.Close()

		cl, err := NewClient(ClientConfig{
			BaseURL:        srv.URL,
			Mode:           api.AuthModeCompanion,
			Token:          "tok",
			AllowPlainHTTP: true,
			ComputerID:     "comp_1",
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}

		var modeMu sync.Mutex
		var modes []AttachMode
		att := cl.NewAttachClient("t1", AttachOptions{Cols: 80, Rows: 24}, AttachCallbacks{
			OnModeChanged: func(mode AttachMode) {
				modeMu.Lock()
				modes = append(modes, mode)
				modeMu.Unlock()
			},
		})

		ctx, cancel := context.WithCancel(context.Background())
		var hookCalls atomic.Int32
		var hookMode atomic.Value
		att.beforeCommitHook = func(mode AttachMode) {
			hookCalls.Add(1)
			hookMode.Store(mode)
			cancel()
		}

		err = att.Connect(ctx)
		if !errors.Is(err, context.Canceled) {
			_ = att.Close()
			t.Fatalf("Connect err = %v, want context.Canceled (mode=%s)", err, att.Mode())
		}
		if calls := hookCalls.Load(); calls != 1 {
			t.Fatalf("beforeCommitHook calls = %d, want 1", calls)
		}
		if got, _ := hookMode.Load().(AttachMode); got != AttachModeWebSocket {
			t.Fatalf("beforeCommitHook mode = %q, want %q", got, AttachModeWebSocket)
		}
		if mode := att.Mode(); mode != AttachModeDisconnected {
			_ = att.Close()
			t.Fatalf("Mode() = %q, want %q", mode, AttachModeDisconnected)
		}
		modeMu.Lock()
		gotModes := append([]AttachMode(nil), modes...)
		modeMu.Unlock()
		if len(gotModes) != 0 {
			_ = att.Close()
			t.Fatalf("OnModeChanged emitted %v on canceled WS Connect, want none", gotModes)
		}

		att.mu.Lock()
		leakedDone := att.done != nil
		leakedCancel := att.cancel != nil
		leakedWS := att.ws != nil
		wasClosed := att.closed
		att.mu.Unlock()
		if leakedDone || leakedCancel || leakedWS || wasClosed {
			_ = att.Close()
			t.Fatalf("dirty state after canceled WS Connect: done!=nil:%v cancel!=nil:%v ws!=nil:%v closed:%v",
				leakedDone, leakedCancel, leakedWS, wasClosed)
		}

		select {
		case <-serverConnClosed:
		case <-time.After(2 * time.Second):
			t.Fatal("dialed WebSocket connection was not closed after canceled Connect")
		}

		// Subsequent Connect and Close must succeed cleanly.
		att.beforeCommitHook = nil
		if err := att.Connect(context.Background()); err != nil {
			t.Fatalf("retry Connect after canceled WS Connect: %v", err)
		}
		if mode := att.Mode(); mode != AttachModeWebSocket {
			_ = att.Close()
			t.Fatalf("retry Mode() = %q, want %q", mode, AttachModeWebSocket)
		}
		if err := att.Close(); err != nil {
			t.Fatalf("Close after retry WS Connect: %v", err)
		}
	})

	t.Run("cancel_after_commit_preserves_established_session", func(t *testing.T) {
		t.Parallel()

		t.Run("polling", func(t *testing.T) {
			t.Parallel()
			allowRead := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/terminal/read") {
					select {
					case <-allowRead:
					case <-r.Context().Done():
						return
					}
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"text":"poll-still-alive","complete":true}`))
					return
				}
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			defer srv.Close()

			cl, err := NewClient(ClientConfig{
				BaseURL:        srv.URL,
				Mode:           api.AuthModeCompanion,
				Token:          "tok",
				AllowPlainHTTP: true,
				ComputerID:     "comp_1",
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}

			outputCh := make(chan string, 1)
			att := cl.NewAttachClient("t1", AttachOptions{
				Cols:         80,
				Rows:         24,
				PollInterval: 15 * time.Millisecond,
			}, AttachCallbacks{
				OnOutput: func(out AttachOutput) {
					select {
					case outputCh <- out.Text:
					default:
					}
				},
			})

			ctx, cancel := context.WithCancel(context.Background())
			if err := att.Connect(ctx); err != nil {
				cancel()
				t.Fatalf("Connect: %v", err)
			}
			defer func() { _ = att.Close() }()

			// Canceling Connect's ctx after Connect returns must not tear down the polling session.
			cancel()
			close(allowRead)

			select {
			case got := <-outputCh:
				if got != "poll-still-alive" {
					t.Fatalf("OnOutput = %q, want poll-still-alive", got)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("polling session stopped after Connect ctx was canceled post-commit")
			}
			if mode := att.Mode(); mode != AttachModePolling {
				t.Fatalf("Mode() = %q, want %q", mode, AttachModePolling)
			}
		})

		t.Run("websocket", func(t *testing.T) {
			t.Parallel()
			allowFrame := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, rw, ok := upgradeInternalTestWS(w, r)
				if !ok {
					return
				}
				defer conn.Close()
				writeInternalTestWSFrame(rw, wsOpText, []byte(`{"type":"attached","cols":80,"rows":24,"observe":false}`))
				_ = rw.Flush()
				<-allowFrame
				writeInternalTestWSFrame(rw, wsOpText, []byte(`{"type":"output","text":"ws-still-alive"}`))
				_ = rw.Flush()
				_, _ = io.Copy(io.Discard, rw)
			}))
			defer srv.Close()

			cl, err := NewClient(ClientConfig{
				BaseURL:        srv.URL,
				Mode:           api.AuthModeCompanion,
				Token:          "tok",
				AllowPlainHTTP: true,
				ComputerID:     "comp_1",
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}

			outputCh := make(chan string, 1)
			att := cl.NewAttachClient("t1", AttachOptions{Cols: 80, Rows: 24}, AttachCallbacks{
				OnOutput: func(out AttachOutput) {
					select {
					case outputCh <- out.Text:
					default:
					}
				},
			})

			ctx, cancel := context.WithCancel(context.Background())
			if err := att.Connect(ctx); err != nil {
				cancel()
				t.Fatalf("Connect: %v", err)
			}
			defer func() { _ = att.Close() }()

			// Canceling Connect's ctx after Connect returns must not tear down the WS session.
			cancel()
			close(allowFrame)

			select {
			case got := <-outputCh:
				if got != "ws-still-alive" {
					t.Fatalf("OnOutput = %q, want ws-still-alive", got)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("WebSocket session stopped after Connect ctx was canceled post-commit")
			}
			if mode := att.Mode(); mode != AttachModeWebSocket {
				t.Fatalf("Mode() = %q, want %q", mode, AttachModeWebSocket)
			}
		})
	})

	t.Run("close_concurrent_with_cancel_at_commit_point", func(t *testing.T) {
		t.Parallel()
		for _, wsOK := range []bool{false, true} {
			name := "polling"
			if wsOK {
				name = "websocket"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				var pollHits atomic.Int32
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if strings.HasSuffix(r.URL.Path, "/terminal/read") {
						pollHits.Add(1)
						w.Header().Set("Content-Type", "application/json")
						_, _ = w.Write([]byte(`{"text":"leaked","complete":true}`))
						return
					}
					if !wsOK {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					conn, rw, ok := upgradeInternalTestWS(w, r)
					if !ok {
						return
					}
					defer conn.Close()
					writeInternalTestWSFrame(rw, wsOpText, []byte(`{"type":"attached","cols":80,"rows":24,"observe":false}`))
					_ = rw.Flush()
					_, _ = io.Copy(io.Discard, rw)
				}))
				defer srv.Close()

				cl, err := NewClient(ClientConfig{
					BaseURL:        srv.URL,
					Mode:           api.AuthModeCompanion,
					Token:          "tok",
					AllowPlainHTTP: true,
					ComputerID:     "comp_1",
				})
				if err != nil {
					t.Fatalf("NewClient: %v", err)
				}

				for i := range 10 {
					var modeMu sync.Mutex
					var modes []AttachMode
					att := cl.NewAttachClient("t1", AttachOptions{
						Cols:         80,
						Rows:         24,
						PollInterval: 10 * time.Millisecond,
					}, AttachCallbacks{
						OnModeChanged: func(mode AttachMode) {
							modeMu.Lock()
							modes = append(modes, mode)
							modeMu.Unlock()
						},
					})

					ctx, cancel := context.WithCancel(context.Background())
					closeDone := make(chan error, 1)
					waitForClosed := i == 0
					att.beforeCommitHook = func(AttachMode) {
						go func() {
							closeDone <- att.Close()
						}()
						if waitForClosed {
							for {
								att.mu.Lock()
								closed := att.closed
								att.mu.Unlock()
								if closed {
									break
								}
								runtime.Gosched()
							}
						}
						cancel()
					}

					connErr := att.Connect(ctx)
					if connErr != nil && !errors.Is(connErr, context.Canceled) {
						t.Fatalf("Connect err = %v, want nil or context.Canceled", connErr)
					}
					select {
					case closeErr := <-closeDone:
						if closeErr != nil {
							t.Fatalf("Close err = %v, want nil", closeErr)
						}
					case <-time.After(2 * time.Second):
						t.Fatal("Close hung while racing with canceled Connect at commit point")
					}
					if mode := att.Mode(); mode != AttachModeDisconnected {
						t.Fatalf("Mode() = %q, want %q", mode, AttachModeDisconnected)
					}
					modeMu.Lock()
					gotModes := append([]AttachMode(nil), modes...)
					modeMu.Unlock()
					if len(gotModes) != 0 {
						t.Fatalf("OnModeChanged emitted %v when Close raced canceled Connect", gotModes)
					}
					att.mu.Lock()
					isClosed := att.closed
					leakedWS := att.ws != nil
					leakedCancel := att.cancel != nil
					att.mu.Unlock()
					if !isClosed || leakedWS || leakedCancel {
						t.Fatalf("unexpected post-close state: closed=%v ws!=nil:%v cancel!=nil:%v",
							isClosed, leakedWS, leakedCancel)
					}
				}
				if hits := pollHits.Load(); hits != 0 {
					t.Fatalf("Close+cancel race leaked %d /terminal/read request(s)", hits)
				}
			})
		}
	})
}
