package herdr

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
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
