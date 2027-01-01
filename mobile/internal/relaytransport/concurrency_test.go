package relaytransport

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6455 test server handshake
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"net"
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

// inMemoryWire pairs two endpoints in memory for deterministic protocol and
// concurrency testing without socket timing nondeterminism.
type inMemoryWire struct {
	in        chan []byte
	out       chan []byte
	closed    chan struct{}
	closeOnce sync.Once
}

func newInMemoryWirePair() (*inMemoryWire, *inMemoryWire) {
	aToB := make(chan []byte, 64)
	bToA := make(chan []byte, 64)
	a := &inMemoryWire{in: bToA, out: aToB, closed: make(chan struct{})}
	b := &inMemoryWire{in: aToB, out: bToA, closed: make(chan struct{})}
	return a, b
}

func (w *inMemoryWire) Read(ctx context.Context) ([]byte, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	select {
	case msg := <-w.in:
		return msg, nil
	case <-w.closed:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}

func (w *inMemoryWire) Write(ctx context.Context, message []byte) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	cp := append([]byte(nil), message...)
	select {
	case w.out <- cp:
		return nil
	case <-w.closed:
		return io.EOF
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

func (w *inMemoryWire) Close(_ int, _ string) {
	w.closeOnce.Do(func() {
		close(w.closed)
	})
}

// handshakeInMemoryPair completes a Noise_XK handshake over an in-memory wire
// pair and returns the live client Session alongside the responder wire and
// transport ciphers.
func handshakeInMemoryPair(t *testing.T) (sess *Session, serverWire *inMemoryWire, serverRecv, serverSend *noise.CipherState) {
	t.Helper()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	clientWire, srvWire := newInMemoryWirePair()

	type serverResult struct {
		recv *noise.CipherState
		send *noise.CipherState
		err  error
	}
	resCh := make(chan serverResult, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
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
			resCh <- serverResult{err: err}
			return
		}
		first, err := srvWire.Read(ctx)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if err := srvWire.Write(ctx, second); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		third, err := srvWire.Read(ctx)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		_, rCipher, sCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_mem"})
		welcomeCT, err := sCipher.Encrypt(nil, nil, welcomeRaw)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if err := srvWire.Write(ctx, welcomeCT); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		resCh <- serverResult{recv: rCipher, send: sCipher}
	}()

	sess, err = Dial(context.Background(), DialConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		Wire:              clientWire,
		KeepaliveInterval: -1,
	})
	if err != nil {
		srvWire.Close(CloseNormal, "")
		t.Fatalf("Dial in-memory: %v", err)
	}
	res := <-resCh
	if res.err != nil {
		_ = sess.Close()
		srvWire.Close(CloseNormal, "")
		t.Fatalf("server handshake: %v", res.err)
	}
	t.Cleanup(func() {
		srvWire.Close(CloseNormal, "")
		_ = sess.Close()
	})
	return sess, srvWire, res.recv, res.send
}

// TestStreamBodyReaderPreCanceledContextAndConcurrentCloseRace deterministically
// reproduces the context.AfterFunc race between newStreamBodyReader writing
// r.stopCtx and abortAndReset / Read accessing r.stopCtx when reqCtx is already
// canceled or cancels concurrently with Close() and teardown.
func TestStreamBodyReaderPreCanceledContextAndConcurrentCloseRace(t *testing.T) {
	t.Parallel()
	sess, _, _, _ := handshakeInMemoryPair(t)

	// Phase 1: pre-canceled reqCtx passed into newStreamBodyReader + concurrent Close and Read.
	for range 200 {
		reqCtx, cancel := context.WithCancel(context.Background())
		cancel()

		st, err := sess.openStream(reqCtx)
		if err != nil {
			t.Fatalf("openStream: %v", err)
		}
		st.deliverResponse(ResponseHead{Status: http.StatusOK})

		reader := newStreamBodyReader(reqCtx, sess, st)

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_ = reader.Close()
		}()
		go func() {
			defer wg.Done()
			buf := make([]byte, 16)
			_, _ = reader.Read(buf)
		}()
		wg.Wait()
	}

	// Phase 2: concurrent reqCtx cancel, data/EOF delivery, Read, and Close.
	for i := range 200 {
		reqCtx, cancel := context.WithCancel(context.Background())
		st, err := sess.openStream(reqCtx)
		if err != nil {
			cancel()
			t.Fatalf("openStream: %v", err)
		}
		st.deliverResponse(ResponseHead{Status: http.StatusOK})
		reader := newStreamBodyReader(reqCtx, sess, st)

		var wg sync.WaitGroup
		wg.Add(4)
		go func() {
			defer wg.Done()
			cancel()
		}()
		go func() {
			defer wg.Done()
			st.deliverData([]byte("chunk"))
			if i%2 == 0 {
				st.deliverEOF()
			}
		}()
		go func() {
			defer wg.Done()
			buf := make([]byte, 16)
			_, _ = reader.Read(buf)
		}()
		go func() {
			defer wg.Done()
			_ = reader.Close()
		}()
		wg.Wait()
	}
}

// TestSessionRoundTripConcurrentCloseNoPanicOrLeak verifies that concurrent
// Session.Close() during active RoundTrips, SSE streams, and openStream calls
// never panics on a nil stream and cleanly shuts down every transport loop.
func TestSessionRoundTripConcurrentCloseNoPanicOrLeak(t *testing.T) {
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
	mux.HandleFunc("GET /fast", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("GET /sse", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: hello\n\n"))
		<-r.Context().Done()
	})
	gw := &mockGatewayServer{key: hostKey, handler: mux}
	srv := gw.start(t)

	for round := range 8 {
		sess, err := Dial(context.Background(), DialConfig{
			EndpointURL:       srv.URL,
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			KeepaliveInterval: 10 * time.Millisecond,
			RouteLabel:        RouteRelay,
		})
		if err != nil {
			t.Fatalf("round %d Dial: %v", round, err)
		}

		var wg sync.WaitGroup
		start := make(chan struct{})
		for worker := range 12 {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				<-start
				for range 8 {
					ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
					target := "http://mobile.invalid/fast"
					if id%3 == 0 {
						target = "http://mobile.invalid/sse"
					}
					req, _ := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
					resp, err := sess.RoundTrip(req)
					if err == nil {
						buf := make([]byte, 32)
						_, _ = resp.Body.Read(buf)
						_ = resp.Body.Close()
					}
					cancel()
				}
			}(worker)
		}

		close(start)
		time.Sleep(time.Duration(round%4) * 3 * time.Millisecond)
		if err := sess.Close(); err != nil {
			t.Fatalf("round %d Close: %v", round, err)
		}
		if sess.Err() == nil {
			t.Fatalf("round %d expected non-nil sess.Err() after Close", round)
		}
		wg.Wait()
	}
}

type trackingReadCloser struct {
	r      io.Reader
	closed chan struct{}
	once   sync.Once
}

func (tr *trackingReadCloser) Read(p []byte) (int, error) {
	return tr.r.Read(p)
}

func (tr *trackingReadCloser) Close() error {
	tr.once.Do(func() { close(tr.closed) })
	return nil
}

// TestStreamEarlyEOFUnblocksWindowedUploadAndReleasesContext verifies that:
//  1. An early server response + FrameEnd (e.g. 413) while uploading > StreamWindow
//     unblocks sendRequestBody instead of leaking it in takeWindow.
//  2. Normal completed responses release st.ctx so child contexts do not accumulate
//     on Session.ctx across requests.
//  3. A peer sending FrameEnd before FrameResponse fails promptly with
//     io.ErrUnexpectedEOF instead of hanging waitResponse.
func TestStreamEarlyEOFUnblocksWindowedUploadAndReleasesContext(t *testing.T) {
	t.Parallel()
	hostKey, _ := GenerateKeyPair()
	phoneKey, _ := GenerateKeyPair()

	mux := http.NewServeMux()
	mux.HandleFunc("POST /reject-large", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		_, _ = w.Write([]byte("too large"))
	})
	mux.HandleFunc("GET /ok", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("done"))
	})
	gw := &mockGatewayServer{key: hostKey, handler: mux}
	srv := gw.start(t)

	sess, err := Dial(context.Background(), DialConfig{
		EndpointURL:       srv.URL,
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = sess.Close() }()

	// 1. Upload larger than StreamWindow (256 KiB) to a handler that responds immediately
	// without reading the request body.
	bodyClosed := make(chan struct{})
	body := &trackingReadCloser{
		r:      bytes.NewReader(bytes.Repeat([]byte("X"), 512*1024)),
		closed: bodyClosed,
	}
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/reject-large", body)
	resp, err := sess.RoundTrip(req)
	if err != nil {
		t.Fatalf("POST /reject-large: %v", err)
	}
	gotBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || resp.StatusCode != http.StatusRequestEntityTooLarge || string(gotBody) != "too large" {
		t.Fatalf("unexpected 413 response: status=%d body=%q err=%v", resp.StatusCode, gotBody, err)
	}
	select {
	case <-bodyClosed:
	case <-time.After(2 * time.Second):
		t.Fatalf("sendRequestBody leaked waiting for flow-control window after early server FrameEnd")
	}

	// 2. Normal completed response must cancel clientStream.ctx upon EOF / Close.
	st, err := sess.openStream(context.Background())
	if err != nil {
		t.Fatalf("openStream: %v", err)
	}
	st.deliverResponse(ResponseHead{Status: http.StatusOK})
	st.deliverData([]byte("hello"))
	st.deliverEOF()
	sess.removeStream(st.id)

	reader := newStreamBodyReader(context.Background(), sess, st)
	data, err := io.ReadAll(reader)
	if err != nil || string(data) != "hello" {
		t.Fatalf("ReadAll: data=%q err=%v", data, err)
	}
	if st.ctx.Err() == nil {
		t.Fatalf("expected clientStream.ctx to be canceled after reading to EOF")
	}
	_ = reader.Close()

	// Closing a completed response without reading must also cancel clientStream.ctx
	// and release buffered chunks.
	st2, err := sess.openStream(context.Background())
	if err != nil {
		t.Fatalf("openStream st2: %v", err)
	}
	st2.deliverResponse(ResponseHead{Status: http.StatusOK})
	st2.deliverData([]byte("unread"))
	st2.deliverEOF()
	sess.removeStream(st2.id)

	reader2 := newStreamBodyReader(context.Background(), sess, st2)
	_ = reader2.Close()
	if st2.ctx.Err() == nil {
		t.Fatalf("expected clientStream.ctx to be canceled after Close on finished stream")
	}
	st2.mu.Lock()
	remaining := len(st2.chunks)
	st2.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected buffered chunks cleared on Close, got %d", remaining)
	}

	// 3. FrameEnd before FrameResponse fails waitResponse promptly with io.ErrUnexpectedEOF.
	memSess, srvWire, srvRecv, srvSend := handshakeInMemoryPair(t)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		for {
			ct, err := srvWire.Read(ctx)
			if err != nil {
				return
			}
			plain, err := srvRecv.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := DecodeFrame(plain)
			if err != nil {
				return
			}
			if f.Kind == FrameRequest {
				endFrame, _ := EncodeFrame(FrameEnd, f.Stream, nil)
				endCT, _ := srvSend.Encrypt(nil, nil, endFrame)
				_ = srvWire.Write(ctx, endCT)
				return
			}
		}
	}()

	waitCtx, waitCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer waitCancel()
	req3, _ := http.NewRequestWithContext(waitCtx, http.MethodGet, "http://mobile.invalid/premature-end", nil)
	_, err = memSess.RoundTrip(req3)
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("expected io.ErrUnexpectedEOF on FrameEnd before FrameResponse, got %v", err)
	}
}

// TestStreamWindowOverflowSaturation ensures large FrameWindow increments
// saturate safely without wrapping negative.
func TestStreamWindowOverflowSaturation(t *testing.T) {
	t.Parallel()
	sess, _, _, _ := handshakeInMemoryPair(t)
	st, err := sess.openStream(context.Background())
	if err != nil {
		t.Fatalf("openStream: %v", err)
	}
	defer func() {
		sess.removeStream(st.id)
		st.abort(io.EOF)
	}()

	st.mu.Lock()
	st.sendWindow = math.MaxInt64 - 10
	st.mu.Unlock()

	st.addWindow(math.MaxUint32)
	st.mu.Lock()
	got := st.sendWindow
	st.mu.Unlock()
	if got != math.MaxInt64 {
		t.Fatalf("sendWindow = %d, want %d", got, int64(math.MaxInt64))
	}
	allowed, err := st.takeWindow(context.Background(), DataChunk)
	if err != nil || allowed != DataChunk {
		t.Fatalf("takeWindow = (%d, %v), want (%d, nil)", allowed, err, DataChunk)
	}
}

// TestWSWireContextCancellationAndClose exercises WSWire.Read and WSWire.Write
// cancellation semantics and verifies WSWire.Close unblocks promptly even when
// called concurrently with active writes.
func TestWSWireContextCancellationAndClose(t *testing.T) {
	t.Parallel()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	serverDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		<-serverDone
	}))
	defer func() {
		close(serverDone)
		srv.Close()
	}()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	wire := NewWSWire(conn)
	defer wire.Close(CloseNormal, "")

	// Pre-canceled Read and Write must fail immediately with context.Canceled.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := wire.Read(canceledCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Read(canceled) err = %v, want context.Canceled", err)
	}
	if err := wire.Write(canceledCtx, []byte("ping")); !errors.Is(err, context.Canceled) {
		t.Fatalf("Write(canceled) err = %v, want context.Canceled", err)
	}

	// Blocking Read must unblock when ctx is canceled mid-read.
	readCtx, readCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer readCancel()
	start := time.Now()
	_, err = wire.Read(readCtx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Read(timeout) err = %v, want context.DeadlineExceeded", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("Read took too long to unblock on timeout: %v", elapsed)
	}

	// Concurrent Close while writing must finish promptly without deadlocking on writeMu.
	var writeWG sync.WaitGroup
	writeWG.Add(1)
	go func() {
		defer writeWG.Done()
		payload := bytes.Repeat([]byte("W"), 32*1024)
		for range 512 {
			if err := wire.Write(context.Background(), payload); err != nil {
				return
			}
		}
	}()
	time.Sleep(10 * time.Millisecond)
	closeStart := time.Now()
	wire.Close(CloseNormal, "bye")
	if elapsed := time.Since(closeStart); elapsed > 2*time.Second {
		t.Fatalf("WSWire.Close blocked too long: %v", elapsed)
	}
	writeWG.Wait()
}

// TestTransportCloseConcurrentWithDialNoPhoneKeyRaceOrSessionLeak verifies that
// Transport.Close() racing with in-flight Dial attempts neither races on
// phoneKey.Zero() nor leaks a newly dialed Session into the closed Transport,
// and promptly cancels stalled dials.
func TestTransportCloseConcurrentWithDialNoPhoneKeyRaceOrSessionLeak(t *testing.T) {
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
	gw := &mockGatewayServer{key: hostKey, handler: mux}
	srv := gw.start(t)

	// 1. Race Transport.Close() against concurrent EnsureConnected / ProbeAndSelect / RoundTrip.
	for i := range 20 {
		tr, err := NewTransport(TransportConfig{
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			RelayEndpoints:    []string{srv.URL},
			DialTimeout:       2 * time.Second,
			KeepaliveInterval: -1,
		})
		if err != nil {
			t.Fatalf("iter %d NewTransport: %v", i, err)
		}

		var wg sync.WaitGroup
		start := make(chan struct{})
		for worker := range 4 {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				<-start
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				switch id {
				case 0:
					_, _ = tr.EnsureConnected(ctx)
				case 1:
					_, _, _ = tr.ProbeAndSelect(ctx)
				default:
					req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://mobile.invalid/v0/me", nil)
					resp, err := tr.RoundTrip(req)
					if err == nil {
						_ = resp.Body.Close()
					}
				}
			}(worker)
		}

		close(start)
		if i%3 != 0 {
			time.Sleep(time.Duration(i%3) * time.Millisecond)
		}
		_ = tr.Close()
		wg.Wait()

		if sess := tr.Session(); sess != nil {
			t.Fatalf("iter %d closed Transport leaked active session %p", i, sess)
		}
	}

	// 2. Stalled handshake must abort immediately when Transport.Close() is called.
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	releaseStall := make(chan struct{})
	handshakeReached := make(chan struct{}, 1)
	stallSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		select {
		case handshakeReached <- struct{}{}:
		default:
		}
		<-releaseStall
	}))
	defer func() {
		close(releaseStall)
		stallSrv.Close()
	}()

	trStall, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{stallSrv.URL},
		DialTimeout:       5 * time.Second,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatal(err)
	}

	dialDone := make(chan error, 1)
	go func() {
		_, err := trStall.EnsureConnected(context.Background())
		dialDone <- err
	}()

	select {
	case <-handshakeReached:
	case <-time.After(2 * time.Second):
		t.Fatalf("stalled server never received dial")
	}

	closeStart := time.Now()
	_ = trStall.Close()
	select {
	case err := <-dialDone:
		if !errors.Is(err, ErrSessionClosed) {
			t.Fatalf("expected ErrSessionClosed when Transport closed mid-dial, got %v", err)
		}
		if elapsed := time.Since(closeStart); elapsed > time.Second {
			t.Fatalf("in-flight dial took too long to cancel on Close: %v", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("EnsureConnected did not return promptly after Transport.Close()")
	}
}

// TestTransportConcurrentReconnectCoalescesSession verifies that when multiple
// concurrent requests observe a dropped session and trigger automatic reconnect,
// they share a single newly dialed replacement session instead of tearing each
// other's new sessions down.
func TestTransportConcurrentReconnectCoalescesSession(t *testing.T) {
	t.Parallel()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	var requests atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ping", func(w http.ResponseWriter, _ *http.Request) {
		n := requests.Add(1)
		_, _ = fmt.Fprintf(w, "pong-%d", n)
	})
	gw := &mockGatewayServer{key: hostKey, handler: mux}
	srv := gw.start(t)

	tr, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{srv.URL},
		DialTimeout:       2 * time.Second,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tr.Close() }()

	// Establish initial session, then force-close it to simulate a sudden drop.
	initial, err := tr.EnsureConnected(context.Background())
	if err != nil {
		t.Fatalf("initial EnsureConnected: %v", err)
	}
	if err := initial.Close(); err != nil {
		t.Fatalf("close initial session: %v", err)
	}

	const concurrency = 8
	var wg sync.WaitGroup
	errs := make(chan error, concurrency)
	for range concurrency {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://mobile.invalid/ping", nil)
			resp, err := tr.RoundTrip(req)
			if err != nil {
				errs <- err
				return
			}
			_, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				errs <- readErr
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent reconnect RoundTrip failed: %v", err)
	}
	if calls := gw.activeHostCalls.Load(); calls != 2 {
		t.Fatalf("expected exactly 2 host connections (initial + 1 coalesced reconnect), got %d", calls)
	}
}

func handshakeInMemoryPairWithConfig(
	t *testing.T,
	customize func(*DialConfig),
) (sess *Session, serverWire *inMemoryWire, serverRecv, serverSend *noise.CipherState) {
	t.Helper()
	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	clientWire, srvWire := newInMemoryWirePair()

	type serverResult struct {
		recv *noise.CipherState
		send *noise.CipherState
		err  error
	}
	resCh := make(chan serverResult, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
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
			resCh <- serverResult{err: err}
			return
		}
		first, err := srvWire.Read(ctx)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if err := srvWire.Write(ctx, second); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		third, err := srvWire.Read(ctx)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		_, rCipher, sCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		welcomeRaw, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_mem_cfg"})
		welcomeCT, err := sCipher.Encrypt(nil, nil, welcomeRaw)
		if err != nil {
			resCh <- serverResult{err: err}
			return
		}
		if err := srvWire.Write(ctx, welcomeCT); err != nil {
			resCh <- serverResult{err: err}
			return
		}
		resCh <- serverResult{recv: rCipher, send: sCipher}
	}()

	cfg := DialConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		Wire:              clientWire,
		KeepaliveInterval: -1,
	}
	if customize != nil {
		customize(&cfg)
	}
	sess, err = Dial(context.Background(), cfg)
	if err != nil {
		srvWire.Close(CloseNormal, "")
		t.Fatalf("Dial in-memory: %v", err)
	}
	res := <-resCh
	if res.err != nil {
		_ = sess.Close()
		srvWire.Close(CloseNormal, "")
		t.Fatalf("server handshake: %v", res.err)
	}
	t.Cleanup(func() {
		srvWire.Close(CloseNormal, "")
		_ = sess.Close()
	})
	return sess, srvWire, res.recv, res.send
}

// TestSessionStreamRecvBufferByteCapResetsOnlyOffendingStream verifies that an
// inbound stream exceeding MaxStreamRecvBuffer is aborted with
// ErrStreamRecvBufferExceeded, releases buffered memory, emits FrameReset
// RECV_BUFFER_OVERFLOW, and leaves the session and sibling streams healthy.
func TestSessionStreamRecvBufferByteCapResetsOnlyOffendingStream(t *testing.T) {
	t.Parallel()
	const recvCap = 4096
	sess, srvWire, srvRecv, srvSend := handshakeInMemoryPairWithConfig(t, func(cfg *DialConfig) {
		cfg.MaxStreamRecvBuffer = recvCap
	})

	type resetEvent struct {
		stream uint32
		code   string
	}
	resetCh := make(chan resetEvent, 4)

	var sendMu sync.Mutex
	sendFrame := func(kind FrameType, stream uint32, payload []byte) error {
		encoded, err := EncodeFrame(kind, stream, payload)
		if err != nil {
			return err
		}
		sendMu.Lock()
		defer sendMu.Unlock()
		ct, err := srvSend.Encrypt(nil, nil, encoded)
		if err != nil {
			return err
		}
		return srvWire.Write(context.Background(), ct)
	}

	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		for {
			ct, err := srvWire.Read(context.Background())
			if err != nil {
				return
			}
			plain, err := srvRecv.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := DecodeFrame(plain)
			if err != nil {
				return
			}
			switch f.Kind {
			case FrameRequest:
				var head RequestHead
				_ = json.Unmarshal(f.Payload, &head)
				respRaw, _ := json.Marshal(ResponseHead{Status: http.StatusOK})
				_ = sendFrame(FrameResponse, f.Stream, respRaw)
				if head.Path == "/flood" {
					// Flood 5 KiB (> 4 KiB cap) without waiting for consumer reads.
					chunk := bytes.Repeat([]byte("F"), 1024)
					for range 5 {
						_ = sendFrame(FrameData, f.Stream, chunk)
					}
				} else {
					_ = sendFrame(FrameData, f.Stream, []byte("healthy-sibling"))
					_ = sendFrame(FrameEnd, f.Stream, nil)
				}
			case FrameReset:
				var rp ResetPayload
				_ = json.Unmarshal(f.Payload, &rp)
				resetCh <- resetEvent{stream: f.Stream, code: rp.Code}
			}
		}
	}()
	t.Cleanup(func() {
		srvWire.Close(CloseNormal, "")
		<-srvDone
	})

	req1, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://mobile.invalid/flood", nil)
	resp1, err := sess.RoundTrip(req1)
	if err != nil {
		t.Fatalf("RoundTrip(/flood): %v", err)
	}

	// Wait for the client to detect the overflow and reset the offending stream.
	select {
	case ev := <-resetCh:
		if ev.code != "RECV_BUFFER_OVERFLOW" {
			t.Fatalf("expected FrameReset RECV_BUFFER_OVERFLOW, got %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for FrameReset RECV_BUFFER_OVERFLOW")
	}

	_, readErr := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if !errors.Is(readErr, ErrStreamRecvBufferExceeded) {
		t.Fatalf("resp1.Body read err=%v, want ErrStreamRecvBufferExceeded", readErr)
	}

	// Sibling request on the SAME session must still succeed cleanly.
	req2, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://mobile.invalid/healthy", nil)
	resp2, err := sess.RoundTrip(req2)
	if err != nil {
		t.Fatalf("RoundTrip(/healthy) after sibling overflow: %v", err)
	}
	body2, err := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if err != nil || resp2.StatusCode != http.StatusOK || string(body2) != "healthy-sibling" {
		t.Fatalf("healthy sibling mismatch: status=%d body=%q err=%v", resp2.StatusCode, body2, err)
	}
}

// TestSessionStreamRecvChunkCapAndQueueCompaction verifies chunkHead compaction
// preserves exact FIFO ordering and maxStreamRecvChunks fails closed with
// ErrStreamRecvBufferExceeded even for tiny payloads below the byte cap.
func TestSessionStreamRecvChunkCapAndQueueCompaction(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	s := &Session{ctx: ctx, cancel: cancel, maxStreamRecvBytes: 1 << 20}

	// 1. Staggered produce/consume exercising chunkHead >= 32 compaction and empty reset.
	st := newClientStream(context.Background(), s, 1)
	defer st.finish(nil)

	const total = 200
	sent := 0
	for batch := 0; batch < total; batch += 40 {
		for j := 0; j < 40; j++ {
			msg := fmt.Sprintf("msg-%03d", sent)
			if err := st.deliverData([]byte(msg)); err != nil {
				t.Fatalf("deliverData(%d): %v", sent, err)
			}
			sent++
		}
		// Consume 35 chunks to trigger head compaction while 5 remain queued.
		for j := 0; j < 35; j++ {
			got, err := st.nextChunk()
			want := fmt.Sprintf("msg-%03d", batch/40*35+j)
			if err != nil || string(got) != want {
				t.Fatalf("nextChunk got=(%q, %v), want=(%q, nil)", got, err, want)
			}
		}
	}
	// Drain remaining 25 queued chunks.
	for idx := total - 25; idx < total; idx++ {
		got, err := st.nextChunk()
		want := fmt.Sprintf("msg-%03d", idx)
		if err != nil || string(got) != want {
			t.Fatalf("drain nextChunk got=(%q, %v), want=(%q, nil)", got, err, want)
		}
	}
	st.mu.Lock()
	if st.bufferedBytes != 0 || st.chunkHead != 0 || len(st.chunks) != 0 {
		t.Fatalf("expected empty stream queue after drain, got len=%d head=%d bytes=%d", len(st.chunks), st.chunkHead, st.bufferedBytes)
	}
	st.mu.Unlock()

	// 2. Exceeding maxStreamRecvChunks with 1-byte chunks (16 KiB << 1 MiB byte cap)
	// must trigger ErrStreamRecvBufferExceeded and clear all buffered slices.
	stCap := newClientStream(context.Background(), s, 3)
	defer stCap.finish(nil)
	oneByte := []byte("x")
	for i := 0; i < maxStreamRecvChunks; i++ {
		if err := stCap.deliverDataOwned(oneByte); err != nil {
			t.Fatalf("deliverDataOwned(%d) unexpectedly failed: %v", i, err)
		}
	}
	if err := stCap.deliverDataOwned(oneByte); !errors.Is(err, ErrStreamRecvBufferExceeded) {
		t.Fatalf("expected ErrStreamRecvBufferExceeded at chunk %d, got %v", maxStreamRecvChunks+1, err)
	}
	stCap.mu.Lock()
	if len(stCap.chunks) != 0 || stCap.chunkHead != 0 || stCap.bufferedBytes != 0 {
		t.Fatalf("expected cleared buffers after chunk cap overflow, got len=%d head=%d bytes=%d", len(stCap.chunks), stCap.chunkHead, stCap.bufferedBytes)
	}
	stCap.mu.Unlock()
	if !errors.Is(context.Cause(stCap.ctx), ErrStreamRecvBufferExceeded) {
		t.Fatalf("expected stream ctx canceled with ErrStreamRecvBufferExceeded, got %v", context.Cause(stCap.ctx))
	}
}

// TestSessionControlPingCoalescesPongAndRTTCallbackLifecycle verifies that burst
// control pings emit coalesced pongs via pongCh without spawning goroutines and
// that OnRTTUpdated runs on a single coalesced goroutine that stops cleanly on
// Close without firing new callbacks after shutdown.
func TestSessionControlPingCoalescesPongAndRTTCallbackLifecycle(t *testing.T) {
	t.Parallel()
	var (
		rttCalls       atomic.Int32
		afterCloseFlag atomic.Bool
		firedAfterStop atomic.Bool
		rttReady       = make(chan struct{}, 1)
	)
	sess, srvWire, srvRecv, srvSend := handshakeInMemoryPairWithConfig(t, func(cfg *DialConfig) {
		cfg.OnRTTUpdated = func(time.Duration) {
			if afterCloseFlag.Load() {
				firedAfterStop.Store(true)
			}
			rttCalls.Add(1)
			select {
			case rttReady <- struct{}{}:
			default:
			}
		}
	})

	pongCh := make(chan struct{}, 32)
	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		for {
			ct, err := srvWire.Read(context.Background())
			if err != nil {
				return
			}
			plain, err := srvRecv.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := DecodeFrame(plain)
			if err != nil {
				return
			}
			if f.Stream == ControlStream && f.Kind == FrameControl {
				var msg ControlMessage
				if json.Unmarshal(f.Payload, &msg) == nil && msg.Type == "pong" {
					select {
					case pongCh <- struct{}{}:
					default:
					}
				}
			}
		}
	}()
	t.Cleanup(func() {
		srvWire.Close(CloseNormal, "")
		<-srvDone
	})

	sendControl := func(typ string) {
		t.Helper()
		payload, _ := json.Marshal(ControlMessage{Type: typ})
		encoded, err := EncodeFrame(FrameControl, ControlStream, payload)
		if err != nil {
			t.Fatal(err)
		}
		ct, err := srvSend.Encrypt(nil, nil, encoded)
		if err != nil {
			t.Fatal(err)
		}
		if err := srvWire.Write(context.Background(), ct); err != nil {
			t.Fatal(err)
		}
	}

	// Burst 16 control pings from the peer; client must reply with control pong(s).
	for range 16 {
		sendControl("ping")
	}
	select {
	case <-pongCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for coalesced control pong")
	}

	// Trigger client Ping and reply with burst control pongs to exercise rttNotifyLoop.
	if err := sess.Ping(context.Background()); err != nil {
		t.Fatalf("Ping: %v", err)
	}
	for range 8 {
		sendControl("pong")
	}
	select {
	case <-rttReady:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnRTTUpdated callback")
	}

	// Close must stop rttNotifyLoop cleanly without leaking goroutines or starting
	// new callbacks after shutdown.
	if err := sess.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	select {
	case <-sess.rttDone:
	case <-time.After(1 * time.Second):
		t.Fatal("rttNotifyLoop did not exit promptly after Session.Close()")
	}
	afterCloseFlag.Store(true)
	sess.recordPong()
	if rttCalls.Load() == 0 {
		t.Fatal("expected at least one OnRTTUpdated callback before Close")
	}
	if firedAfterStop.Load() {
		t.Fatal("OnRTTUpdated fired after rttNotifyLoop stopped on Session.Close()")
	}
}

// TestSessionCloseInsideOnRTTUpdatedDoesNotDeadlock verifies that invoking
// Session.Close() synchronously from inside OnRTTUpdated never deadlocks on
// rttNotifyLoop teardown and allows rttNotifyLoop to exit cleanly.
func TestSessionCloseInsideOnRTTUpdatedDoesNotDeadlock(t *testing.T) {
	t.Parallel()
	var (
		sessMu    sync.Mutex
		sessRef   *Session
		rttCalls  atomic.Int32
		ready     = make(chan struct{})
		closeDone = make(chan error, 1)
		closeOnce sync.Once
	)
	sess, srvWire, srvRecv, srvSend := handshakeInMemoryPairWithConfig(t, func(cfg *DialConfig) {
		cfg.OnRTTUpdated = func(time.Duration) {
			rttCalls.Add(1)
			closeOnce.Do(func() {
				<-ready
				sessMu.Lock()
				s := sessRef
				sessMu.Unlock()
				err := s.Close()
				// Even if another pong is recorded before this callback returns,
				// rttNotifyLoop must exit without starting a new callback.
				s.recordPong()
				closeDone <- err
			})
		}
	})
	sessMu.Lock()
	sessRef = sess
	sessMu.Unlock()
	close(ready)

	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		for {
			ct, err := srvWire.Read(context.Background())
			if err != nil {
				return
			}
			plain, err := srvRecv.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := DecodeFrame(plain)
			if err != nil {
				return
			}
			if f.Stream == ControlStream && f.Kind == FrameControl {
				var msg ControlMessage
				if json.Unmarshal(f.Payload, &msg) == nil && msg.Type == "ping" {
					pongPayload, _ := json.Marshal(ControlMessage{Type: "pong"})
					encoded, encErr := EncodeFrame(FrameControl, ControlStream, pongPayload)
					if encErr == nil {
						outCT, err := srvSend.Encrypt(nil, nil, encoded)
						if err == nil {
							_ = srvWire.Write(context.Background(), outCT)
						}
					}
				}
			}
		}
	}()
	t.Cleanup(func() {
		srvWire.Close(CloseNormal, "")
		<-srvDone
	})

	if err := sess.Ping(context.Background()); err != nil {
		t.Fatalf("Ping: %v", err)
	}

	select {
	case err := <-closeDone:
		if err != nil {
			t.Fatalf("synchronous Close inside OnRTTUpdated returned error: %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("synchronous Session.Close() inside OnRTTUpdated deadlocked")
	}

	select {
	case <-sess.Closed():
	case <-time.After(1 * time.Second):
		t.Fatal("Session.Closed() not closed after synchronous Close inside OnRTTUpdated")
	}

	select {
	case <-sess.rttDone:
	case <-time.After(1 * time.Second):
		t.Fatal("rttNotifyLoop did not exit cleanly after synchronous Close inside OnRTTUpdated")
	}
	if got := rttCalls.Load(); got != 1 {
		t.Fatalf("expected exactly 1 OnRTTUpdated call before Close, got %d", got)
	}
}

// TestSessionStreamRecvBufferAccountsForLeftoverBytes verifies that partially
// read leftover bytes held in the stream reader count toward MaxStreamRecvBuffer
// so a peer cannot exceed the cap by sending additional frames while unread
// leftover bytes remain.
func TestSessionStreamRecvBufferAccountsForLeftoverBytes(t *testing.T) {
	t.Parallel()
	const recvCap = 4
	sess, srvWire, srvRecv, srvSend := handshakeInMemoryPairWithConfig(t, func(cfg *DialConfig) {
		cfg.MaxStreamRecvBuffer = recvCap
	})

	type resetEvent struct {
		stream uint32
		code   string
	}
	resetCh := make(chan resetEvent, 4)
	sendOverflowSecond := make(chan struct{})
	sendExactSecond := make(chan struct{})

	var sendMu sync.Mutex
	sendFrame := func(kind FrameType, stream uint32, payload []byte) error {
		encoded, err := EncodeFrame(kind, stream, payload)
		if err != nil {
			return err
		}
		sendMu.Lock()
		defer sendMu.Unlock()
		ct, err := srvSend.Encrypt(nil, nil, encoded)
		if err != nil {
			return err
		}
		return srvWire.Write(context.Background(), ct)
	}

	srvStop := make(chan struct{})
	var sendWG sync.WaitGroup
	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		for {
			ct, err := srvWire.Read(context.Background())
			if err != nil {
				return
			}
			plain, err := srvRecv.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := DecodeFrame(plain)
			if err != nil {
				return
			}
			switch f.Kind {
			case FrameRequest:
				var head RequestHead
				_ = json.Unmarshal(f.Payload, &head)
				respRaw, _ := json.Marshal(ResponseHead{Status: http.StatusOK})
				_ = sendFrame(FrameResponse, f.Stream, respRaw)
				switch head.Path {
				case "/leftover-overflow":
					_ = sendFrame(FrameData, f.Stream, []byte("1234"))
					streamID := f.Stream
					sendWG.Add(1)
					go func() {
						defer sendWG.Done()
						select {
						case <-sendOverflowSecond:
							_ = sendFrame(FrameData, streamID, []byte("5678"))
						case <-srvStop:
						}
					}()
				case "/leftover-exact":
					_ = sendFrame(FrameData, f.Stream, []byte("1234"))
					streamID := f.Stream
					sendWG.Add(1)
					go func() {
						defer sendWG.Done()
						select {
						case <-sendExactSecond:
							_ = sendFrame(FrameData, streamID, []byte("5"))
							_ = sendFrame(FrameEnd, streamID, nil)
						case <-srvStop:
						}
					}()
				}
			case FrameReset:
				var rp ResetPayload
				_ = json.Unmarshal(f.Payload, &rp)
				resetCh <- resetEvent{stream: f.Stream, code: rp.Code}
			}
		}
	}()
	t.Cleanup(func() {
		close(srvStop)
		srvWire.Close(CloseNormal, "")
		<-srvDone
		sendWG.Wait()
	})

	// Case 1: Enqueue "1234", read 1 byte (leaving 3 bytes in leftover), then
	// enqueue "5678" (3 + 4 = 7 > 4) -> must reset with RECV_BUFFER_OVERFLOW.
	req1, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://mobile.invalid/leftover-overflow", nil)
	resp1, err := sess.RoundTrip(req1)
	if err != nil {
		t.Fatalf("RoundTrip(/leftover-overflow): %v", err)
	}
	one := make([]byte, 1)
	n, err := resp1.Body.Read(one)
	if err != nil || n != 1 || one[0] != '1' {
		t.Fatalf("first 1-byte Read = (%d, %q, %v), want (1, '1', nil)", n, one, err)
	}
	close(sendOverflowSecond)

	select {
	case ev := <-resetCh:
		if ev.code != "RECV_BUFFER_OVERFLOW" {
			t.Fatalf("expected FrameReset RECV_BUFFER_OVERFLOW, got %+v", ev)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("expected FrameReset RECV_BUFFER_OVERFLOW when leftover + next chunk exceeds cap")
	}

	_, readErr := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if !errors.Is(readErr, ErrStreamRecvBufferExceeded) {
		t.Fatalf("resp1.Body read err=%v, want ErrStreamRecvBufferExceeded", readErr)
	}

	// Case 2: Enqueue "1234", read 1 byte (3 leftover), then enqueue "5" (3 + 1 == 4)
	// -> exact boundary succeeds cleanly and yields "2345".
	req2, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://mobile.invalid/leftover-exact", nil)
	resp2, err := sess.RoundTrip(req2)
	if err != nil {
		t.Fatalf("RoundTrip(/leftover-exact): %v", err)
	}
	n, err = resp2.Body.Read(one)
	if err != nil || n != 1 || one[0] != '1' {
		t.Fatalf("exact first 1-byte Read = (%d, %q, %v), want (1, '1', nil)", n, one, err)
	}
	close(sendExactSecond)

	rest, err := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if err != nil || string(rest) != "2345" {
		t.Fatalf("exact boundary ReadAll = (%q, %v), want (\"2345\", nil)", rest, err)
	}

	// Case 3: Direct unit check for zero-length reads, exact accounting without
	// underflow, and chunk-count cap inclusion of non-empty leftover.
	unitCtx, unitCancel := context.WithCancelCause(context.Background())
	defer unitCancel(nil)
	unitSess := &Session{ctx: unitCtx, cancel: unitCancel, maxStreamRecvBytes: 1 << 20}
	st := newClientStream(context.Background(), unitSess, 99)
	defer st.finish(nil)

	if err := st.deliverData([]byte("abcd")); err != nil {
		t.Fatalf("deliverData: %v", err)
	}
	if n, err := st.readInto(nil); n != 0 || err != nil {
		t.Fatalf("zero-length readInto = (%d, %v), want (0, nil)", n, err)
	}
	st.mu.Lock()
	if st.bufferedBytes != 4 || len(st.leftover) != 4 {
		st.mu.Unlock()
		t.Fatalf("after zero-length read: bufferedBytes=%d leftover=%d, want 4/4", st.bufferedBytes, len(st.leftover))
	}
	st.mu.Unlock()

	two := make([]byte, 2)
	if n, err := st.readInto(two); err != nil || n != 2 || string(two) != "ab" {
		t.Fatalf("first 2-byte readInto = (%d, %q, %v), want (2, \"ab\", nil)", n, two, err)
	}
	// Leftover now holds 1 partially consumed chunk ("cd"); maxStreamRecvChunks-1
	// additional chunks fit, and the next must overflow.
	for i := range maxStreamRecvChunks - 1 {
		if err := st.deliverDataOwned([]byte("x")); err != nil {
			t.Fatalf("deliverDataOwned(%d) unexpectedly failed: %v", i, err)
		}
	}
	if err := st.deliverDataOwned([]byte("x")); !errors.Is(err, ErrStreamRecvBufferExceeded) {
		t.Fatalf("expected ErrStreamRecvBufferExceeded with leftover + maxStreamRecvChunks-1 queued, got %v", err)
	}
	st.mu.Lock()
	if st.bufferedBytes != 0 || len(st.leftover) != 0 || len(st.chunks) != 0 {
		st.mu.Unlock()
		t.Fatalf("expected zeroed buffers on overflow, got bytes=%d leftover=%d chunks=%d", st.bufferedBytes, len(st.leftover), len(st.chunks))
	}
	st.mu.Unlock()
}

// TestStreamBodyReaderCloseAfterContextCancelReturnsContextCause verifies that
// racing resp.Body.Close() against reqCtx cancellation never downgrades
// context.Canceled to io.EOF, while closing an uncanceled stream still yields io.EOF.
func TestStreamBodyReaderCloseAfterContextCancelReturnsContextCause(t *testing.T) {
	t.Parallel()
	sess, _, _, _ := handshakeInMemoryPair(t)

	for i := range 50 {
		reqCtx, cancel := context.WithCancel(context.Background())
		st, err := sess.openStream(reqCtx)
		if err != nil {
			cancel()
			t.Fatalf("iter %d openStream: %v", i, err)
		}
		st.deliverResponse(ResponseHead{Status: http.StatusOK})
		reader := newStreamBodyReader(reqCtx, sess, st)

		stopClose := context.AfterFunc(reqCtx, func() {
			_ = reader.Close()
		})

		readErrCh := make(chan error, 1)
		go func() {
			var buf [16]byte
			_, err := reader.Read(buf[:])
			readErrCh <- err
		}()
		cancel()

		select {
		case err := <-readErrCh:
			if !errors.Is(err, context.Canceled) {
				stopClose()
				t.Fatalf("iter %d Read after racing cancel+Close = %v, want context.Canceled", i, err)
			}
		case <-time.After(2 * time.Second):
			stopClose()
			t.Fatalf("iter %d Read did not unblock on cancel+Close", i)
		}
		stopClose()
	}

	// Closing a live stream whose reqCtx is still active must continue yielding io.EOF.
	st, err := sess.openStream(context.Background())
	if err != nil {
		t.Fatalf("openStream live: %v", err)
	}
	st.deliverResponse(ResponseHead{Status: http.StatusOK})
	reader := newStreamBodyReader(context.Background(), sess, st)
	_ = reader.Close()
	var buf [8]byte
	if _, err := reader.Read(buf[:]); !errors.Is(err, io.EOF) {
		t.Fatalf("Read after Close without ctx cancel = %v, want io.EOF", err)
	}
}

type blockingUploadBody struct {
	readEntered chan struct{}
	readExited  chan struct{}
	closed      chan struct{}
	enterOnce   sync.Once
	exitOnce    sync.Once
	closeOnce   sync.Once
	closeCount  atomic.Int32
}

func newBlockingUploadBody() *blockingUploadBody {
	return &blockingUploadBody{
		readEntered: make(chan struct{}),
		readExited:  make(chan struct{}),
		closed:      make(chan struct{}),
	}
}

func (b *blockingUploadBody) Read(_ []byte) (int, error) {
	b.enterOnce.Do(func() { close(b.readEntered) })
	defer b.exitOnce.Do(func() { close(b.readExited) })
	<-b.closed
	return 0, io.ErrClosedPipe
}

func (b *blockingUploadBody) Close() error {
	b.closeCount.Add(1)
	b.closeOnce.Do(func() { close(b.closed) })
	return nil
}

type failingWriteWire struct {
	Wire
	failWrites *atomic.Bool
}

func (f *failingWriteWire) Write(ctx context.Context, message []byte) error {
	if f.failWrites.Load() {
		return errors.New("simulated wire write failure")
	}
	return f.Wire.Write(ctx, message)
}

type countCloseReadCloser struct {
	r          io.Reader
	closeCount atomic.Int32
	closed     chan struct{}
	once       sync.Once
}

func (c *countCloseReadCloser) Read(p []byte) (int, error) {
	return c.r.Read(p)
}

func (c *countCloseReadCloser) Close() error {
	c.closeCount.Add(1)
	c.once.Do(func() {
		if c.closed != nil {
			close(c.closed)
		}
	})
	return nil
}

// TestSessionBlockedUploadBodyUnblocksOnEarlyTermination verifies that a
// blocking req.Body.Read inside sendRequestBody is always unblocked by closing
// req.Body strictly once whenever the stream terminates early (peer FrameReset,
// recv buffer overflow, resp.Body.Close, Session.Close, or req.Context cancel),
// while preserving normal upload, nil/http.NoBody, and concurrent Close safety.
func TestSessionBlockedUploadBodyUnblocksOnEarlyTermination(t *testing.T) {
	t.Parallel()

	sendServerFrame := func(srvWire *inMemoryWire, srvSend *noise.CipherState, kind FrameType, stream uint32, payload []byte) error {
		encoded, err := EncodeFrame(kind, stream, payload)
		if err != nil {
			return err
		}
		ct, err := srvSend.Encrypt(nil, nil, encoded)
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		return srvWire.Write(ctx, ct)
	}

	readServerRequestStream := func(t *testing.T, srvWire *inMemoryWire, srvRecv *noise.CipherState) uint32 {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		for {
			ct, err := srvWire.Read(ctx)
			if err != nil {
				t.Fatalf("server Read: %v", err)
			}
			plain, err := srvRecv.Decrypt(nil, nil, ct)
			if err != nil {
				t.Fatalf("server Decrypt: %v", err)
			}
			f, err := DecodeFrame(plain)
			if err != nil {
				t.Fatalf("server DecodeFrame: %v", err)
			}
			if f.Kind == FrameRequest {
				return f.Stream
			}
		}
	}

	waitBlockedUploadExit := func(t *testing.T, body *blockingUploadBody) {
		t.Helper()
		select {
		case <-body.readExited:
		case <-time.After(1 * time.Second):
			t.Fatal("blocked req.Body.Read did not unblock promptly (upload goroutine leaked)")
		}
		// Give any deferred close path a brief window to settle before asserting single-close.
		time.Sleep(15 * time.Millisecond)
		if got := body.closeCount.Load(); got != 1 {
			t.Fatalf("req.Body.Close count = %d, want 1", got)
		}
	}

	t.Run("peer_reset", func(t *testing.T) {
		t.Parallel()
		sess, srvWire, srvRecv, srvSend := handshakeInMemoryPair(t)
		body := newBlockingUploadBody()
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/upload", body)

		rtDone := make(chan error, 1)
		go func() {
			_, err := sess.RoundTrip(req)
			rtDone <- err
		}()

		streamID := readServerRequestStream(t, srvWire, srvRecv)
		select {
		case <-body.readEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for sendRequestBody to enter body.Read")
		}

		resetPayload, _ := json.Marshal(ResetPayload{Code: "ABORTED"})
		if err := sendServerFrame(srvWire, srvSend, FrameReset, streamID, resetPayload); err != nil {
			t.Fatalf("send FrameReset: %v", err)
		}

		select {
		case err := <-rtDone:
			var resetErr *StreamResetError
			if !errors.As(err, &resetErr) || resetErr.Code != "ABORTED" {
				t.Fatalf("RoundTrip err = %v, want StreamResetError(ABORTED)", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("RoundTrip did not return after peer FrameReset")
		}
		waitBlockedUploadExit(t, body)
	})

	t.Run("recv_buffer_overflow", func(t *testing.T) {
		t.Parallel()
		sess, srvWire, srvRecv, srvSend := handshakeInMemoryPairWithConfig(t, func(cfg *DialConfig) {
			cfg.MaxStreamRecvBuffer = 64
		})
		body := newBlockingUploadBody()
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/upload-overflow", body)

		type rtRes struct {
			resp *http.Response
			err  error
		}
		rtDone := make(chan rtRes, 1)
		go func() {
			resp, err := sess.RoundTrip(req)
			rtDone <- rtRes{resp, err}
		}()

		streamID := readServerRequestStream(t, srvWire, srvRecv)
		select {
		case <-body.readEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for sendRequestBody to enter body.Read")
		}

		respHead, _ := json.Marshal(ResponseHead{Status: http.StatusOK})
		if err := sendServerFrame(srvWire, srvSend, FrameResponse, streamID, respHead); err != nil {
			t.Fatalf("send FrameResponse: %v", err)
		}
		res := <-rtDone
		if res.err != nil {
			t.Fatalf("RoundTrip: %v", res.err)
		}
		defer func() { _ = res.resp.Body.Close() }()

		// Exceed MaxStreamRecvBuffer (64 bytes) while req.Body.Read is blocked.
		if err := sendServerFrame(srvWire, srvSend, FrameData, streamID, bytes.Repeat([]byte("Z"), 128)); err != nil {
			t.Fatalf("send overflowing FrameData: %v", err)
		}

		waitBlockedUploadExit(t, body)
		if _, err := io.ReadAll(res.resp.Body); !errors.Is(err, ErrStreamRecvBufferExceeded) {
			t.Fatalf("resp.Body.Read err = %v, want ErrStreamRecvBufferExceeded", err)
		}
	})

	t.Run("resp_body_close", func(t *testing.T) {
		t.Parallel()
		sess, srvWire, srvRecv, srvSend := handshakeInMemoryPair(t)
		body := newBlockingUploadBody()
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/upload-close-resp", body)

		type rtRes struct {
			resp *http.Response
			err  error
		}
		rtDone := make(chan rtRes, 1)
		go func() {
			resp, err := sess.RoundTrip(req)
			rtDone <- rtRes{resp, err}
		}()

		streamID := readServerRequestStream(t, srvWire, srvRecv)
		select {
		case <-body.readEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for sendRequestBody to enter body.Read")
		}

		respHead, _ := json.Marshal(ResponseHead{Status: http.StatusOK})
		if err := sendServerFrame(srvWire, srvSend, FrameResponse, streamID, respHead); err != nil {
			t.Fatalf("send FrameResponse: %v", err)
		}
		res := <-rtDone
		if res.err != nil {
			t.Fatalf("RoundTrip: %v", res.err)
		}

		if err := res.resp.Body.Close(); err != nil {
			t.Fatalf("resp.Body.Close: %v", err)
		}
		waitBlockedUploadExit(t, body)
	})

	t.Run("session_close", func(t *testing.T) {
		t.Parallel()
		sess, srvWire, srvRecv, _ := handshakeInMemoryPair(t)
		body := newBlockingUploadBody()
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/upload-session-close", body)

		rtDone := make(chan error, 1)
		go func() {
			_, err := sess.RoundTrip(req)
			rtDone <- err
		}()

		_ = readServerRequestStream(t, srvWire, srvRecv)
		select {
		case <-body.readEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for sendRequestBody to enter body.Read")
		}

		if err := sess.Close(); err != nil {
			t.Fatalf("Session.Close: %v", err)
		}
		select {
		case err := <-rtDone:
			if err == nil {
				t.Fatal("expected RoundTrip error after Session.Close")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("RoundTrip did not return after Session.Close")
		}
		waitBlockedUploadExit(t, body)
	})

	t.Run("req_ctx_cancel_before_and_after_response", func(t *testing.T) {
		t.Parallel()
		// 1) Cancel while awaiting response headers.
		sess, srvWire, srvRecv, srvSend := handshakeInMemoryPair(t)
		reqCtx, cancel := context.WithCancel(context.Background())
		body1 := newBlockingUploadBody()
		req1, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, "http://mobile.invalid/upload-cancel-pre", body1)

		rtDone := make(chan error, 1)
		go func() {
			_, err := sess.RoundTrip(req1)
			rtDone <- err
		}()
		_ = readServerRequestStream(t, srvWire, srvRecv)
		select {
		case <-body1.readEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for body1.Read")
		}
		cancel()
		select {
		case err := <-rtDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("RoundTrip err = %v, want context.Canceled", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("RoundTrip did not return on reqCtx cancel")
		}
		waitBlockedUploadExit(t, body1)

		// 2) Cancel after response headers arrived while upload body is still blocked.
		reqCtx2, cancel2 := context.WithCancel(context.Background())
		body2 := newBlockingUploadBody()
		req2, _ := http.NewRequestWithContext(reqCtx2, http.MethodPost, "http://mobile.invalid/upload-cancel-post", body2)
		type rtRes struct {
			resp *http.Response
			err  error
		}
		rtDone2 := make(chan rtRes, 1)
		go func() {
			resp, err := sess.RoundTrip(req2)
			rtDone2 <- rtRes{resp, err}
		}()
		streamID2 := readServerRequestStream(t, srvWire, srvRecv)
		select {
		case <-body2.readEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for body2.Read")
		}
		respHead, _ := json.Marshal(ResponseHead{Status: http.StatusOK})
		if err := sendServerFrame(srvWire, srvSend, FrameResponse, streamID2, respHead); err != nil {
			t.Fatalf("send FrameResponse: %v", err)
		}
		res2 := <-rtDone2
		if res2.err != nil {
			t.Fatalf("RoundTrip 2: %v", res2.err)
		}
		defer func() { _ = res2.resp.Body.Close() }()

		cancel2()
		waitBlockedUploadExit(t, body2)
	})

	t.Run("normal_upload_and_nobody_single_close", func(t *testing.T) {
		t.Parallel()
		hostKey, _ := GenerateKeyPair()
		phoneKey, _ := GenerateKeyPair()
		mux := http.NewServeMux()
		mux.HandleFunc("POST /echo", func(w http.ResponseWriter, r *http.Request) {
			data, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			_, _ = w.Write(data)
		})
		gw := &mockGatewayServer{key: hostKey, handler: mux}
		srv := gw.start(t)

		sess, err := Dial(context.Background(), DialConfig{
			EndpointURL:       srv.URL,
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			KeepaliveInterval: -1,
		})
		if err != nil {
			t.Fatalf("Dial: %v", err)
		}
		defer func() { _ = sess.Close() }()

		want := "streaming-upload-payload"
		body := &countCloseReadCloser{r: strings.NewReader(want), closed: make(chan struct{})}
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/echo", body)
		resp, err := sess.RoundTrip(req)
		if err != nil {
			t.Fatalf("RoundTrip echo: %v", err)
		}
		got, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil || string(got) != want {
			t.Fatalf("echo got=%q err=%v, want %q", got, err, want)
		}
		select {
		case <-body.closed:
		case <-time.After(2 * time.Second):
			t.Fatal("normal upload req.Body was not closed")
		}
		if gotClose := body.closeCount.Load(); gotClose != 1 {
			t.Fatalf("normal upload close count = %d, want 1", gotClose)
		}

		// http.NoBody and nil body must continue working cleanly.
		for _, emptyBody := range []io.ReadCloser{nil, http.NoBody} {
			reqEmpty, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/echo", emptyBody)
			respEmpty, err := sess.RoundTrip(reqEmpty)
			if err != nil {
				t.Fatalf("RoundTrip empty body: %v", err)
			}
			_, _ = io.ReadAll(respEmpty.Body)
			_ = respEmpty.Body.Close()
		}
	})

	t.Run("wire_write_failure_unblocks_upload", func(t *testing.T) {
		t.Parallel()
		hostKey, _ := GenerateKeyPair()
		phoneKey, _ := GenerateKeyPair()
		baseClientWire, srvWire := newInMemoryWirePair()
		var failWrites atomic.Bool
		clientWire := &failingWriteWire{Wire: baseClientWire, failWrites: &failWrites}

		type srvCiphers struct {
			recv *noise.CipherState
			err  error
		}
		srvDone := make(chan srvCiphers, 1)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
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
				srvDone <- srvCiphers{err: err}
				return
			}
			first, err := srvWire.Read(ctx)
			if err != nil {
				srvDone <- srvCiphers{err: err}
				return
			}
			if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
				srvDone <- srvCiphers{err: err}
				return
			}
			second, _, _, err := hs.WriteMessage(nil, nil)
			if err != nil || srvWire.Write(ctx, second) != nil {
				srvDone <- srvCiphers{err: errors.New("write second failed")}
				return
			}
			third, err := srvWire.Read(ctx)
			if err != nil {
				srvDone <- srvCiphers{err: err}
				return
			}
			_, recvC, sendC, err := hs.ReadMessage(nil, third)
			if err != nil {
				srvDone <- srvCiphers{err: err}
				return
			}
			welcomeBytes, _ := json.Marshal(WelcomePayload{Type: "welcome", PhoneID: "phone_write_fail"})
			ct, err := sendC.Encrypt(nil, nil, welcomeBytes)
			if err != nil || srvWire.Write(ctx, ct) != nil {
				srvDone <- srvCiphers{err: errors.New("write welcome failed")}
				return
			}
			srvDone <- srvCiphers{recv: recvC}
		}()

		sess, err := Dial(context.Background(), DialConfig{
			Wire:              clientWire,
			HostPublicKey:     hostKey.Public,
			PhoneKey:          phoneKey,
			KeepaliveInterval: -1,
		})
		if err != nil {
			t.Fatalf("Dial: %v", err)
		}
		defer func() { _ = sess.Close() }()
		srvRes := <-srvDone
		if srvRes.err != nil {
			t.Fatalf("server handshake: %v", srvRes.err)
		}

		body := newBlockingUploadBody()
		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/upload-wire-fail", body)

		rtDone := make(chan error, 1)
		go func() {
			_, err := sess.RoundTrip(req)
			rtDone <- err
		}()
		_ = readServerRequestStream(t, srvWire, srvRes.recv)
		select {
		case <-body.readEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for body.Read")
		}

		// Trigger a wire write failure inside writeLoop via Ping.
		failWrites.Store(true)
		_ = sess.Ping(context.Background())

		select {
		case err := <-rtDone:
			if err == nil {
				t.Fatal("expected RoundTrip error on wire write failure")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("RoundTrip did not fail after wire write error")
		}
		waitBlockedUploadExit(t, body)
	})

	t.Run("concurrent_close_and_cancel_single_close", func(t *testing.T) {
		t.Parallel()
		for range 15 {
			sess, srvWire, srvRecv, srvSend := handshakeInMemoryPair(t)
			reqCtx, cancel := context.WithCancel(context.Background())
			body := newBlockingUploadBody()
			req, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, "http://mobile.invalid/upload-race", body)

			type rtRes struct {
				resp *http.Response
				err  error
			}
			rtDone := make(chan rtRes, 1)
			go func() {
				resp, err := sess.RoundTrip(req)
				rtDone <- rtRes{resp, err}
			}()
			streamID := readServerRequestStream(t, srvWire, srvRecv)
			select {
			case <-body.readEntered:
			case <-time.After(2 * time.Second):
				cancel()
				t.Fatal("timed out waiting for body.Read")
			}
			respHead, _ := json.Marshal(ResponseHead{Status: http.StatusOK})
			if err := sendServerFrame(srvWire, srvSend, FrameResponse, streamID, respHead); err != nil {
				cancel()
				t.Fatalf("send FrameResponse: %v", err)
			}
			res := <-rtDone
			if res.err != nil {
				cancel()
				t.Fatalf("RoundTrip: %v", res.err)
			}

			var wg sync.WaitGroup
			wg.Add(3)
			go func() {
				defer wg.Done()
				_ = res.resp.Body.Close()
			}()
			go func() {
				defer wg.Done()
				cancel()
			}()
			go func() {
				defer wg.Done()
				_ = sess.Close()
			}()
			wg.Wait()
			waitBlockedUploadExit(t, body)
		}
	})
}

// TestTransportRoundTripClosesBodyOnEnsureConnectedError verifies that
// Transport.RoundTrip honors http.RoundTripper's body-close contract even when
// EnsureConnected fails before reaching Session.RoundTrip.
func TestTransportRoundTripClosesBodyOnEnsureConnectedError(t *testing.T) {
	t.Parallel()
	hostKey, _ := GenerateKeyPair()
	phoneKey, _ := GenerateKeyPair()
	tr, err := NewTransport(TransportConfig{
		HostPublicKey: hostKey.Public,
		PhoneKey:      phoneKey,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = tr.Close() }()

	body := &countCloseReadCloser{r: strings.NewReader("payload"), closed: make(chan struct{})}
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://mobile.invalid/fail-connect", body)
	if _, err := tr.RoundTrip(req); err == nil {
		t.Fatal("expected Transport.RoundTrip error when no endpoints are configured")
	}
	if got := body.closeCount.Load(); got != 1 {
		t.Fatalf("req.Body.Close count = %d, want 1 on EnsureConnected error", got)
	}
}

func newTestTLSPipePair(t *testing.T) (clientTLS *tls.Conn, serverTLS *tls.Conn, clientPipe net.Conn, serverPipe net.Conn) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "relay.test"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"relay.test"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}

	p1, p2 := net.Pipe()
	srvTLS := tls.Server(p2, &tls.Config{
		Certificates:           []tls.Certificate{cert},
		MinVersion:             tls.VersionTLS13,
		SessionTicketsDisabled: true,
	})
	cliTLS := tls.Client(p1, &tls.Config{
		ServerName:         "relay.test",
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

func dialTestWSWireOverTLSConn(t *testing.T, cliTLS, srvTLS *tls.Conn) (*WSWire, *bufio.Reader) {
	t.Helper()
	srvBR := bufio.NewReader(srvTLS)
	upgradeErr := make(chan error, 1)
	go func() {
		req, err := http.ReadRequest(srvBR)
		if err != nil {
			upgradeErr <- err
			return
		}
		key := req.Header.Get("Sec-WebSocket-Key")
		h := sha1.New() //nolint:gosec // RFC 6455 test server handshake
		_, _ = io.WriteString(h, key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
		accept := base64.StdEncoding.EncodeToString(h.Sum(nil))
		_, err = io.WriteString(srvTLS,
			"HTTP/1.1 101 Switching Protocols\r\n"+
				"Upgrade: websocket\r\n"+
				"Connection: Upgrade\r\n"+
				"Sec-WebSocket-Accept: "+accept+"\r\n\r\n")
		upgradeErr <- err
	}()

	d := websocket.Dialer{
		NetDialTLSContext: func(_ context.Context, _, _ string) (net.Conn, error) {
			return cliTLS, nil
		},
	}
	conn, resp, err := d.DialContext(context.Background(), "wss://relay.test/v1/connect/host", nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("DialContext over TLS pipe: %v", err)
	}
	if err := <-upgradeErr; err != nil {
		_ = conn.Close()
		t.Fatalf("server WS upgrade: %v", err)
	}
	return NewWSWire(conn), srvBR
}

// TestWSWireStalledTLSPeerCloseAndDeadlineClear verifies that WSWire.Close
// returns promptly against a stalled TLS peer (instead of blocking ~6s across
// WriteControl + tls.Conn.closeNotify) and that WSWire.Write clears per-write
// deadlines after success so idle TLS 1.3 KeyUpdate writes never hit stale timeouts.
func TestWSWireStalledTLSPeerCloseAndDeadlineClear(t *testing.T) {
	t.Parallel()

	t.Run("close_stalled_tls_peer_idle", func(t *testing.T) {
		t.Parallel()
		cliTLS, srvTLS, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		wire, _ := dialTestWSWireOverTLSConn(t, cliTLS, srvTLS)

		// Peer stops reading completely after WS upgrade.
		start := time.Now()
		wire.Close(CloseNormal, "bye")
		elapsed := time.Since(start)
		if elapsed > 300*time.Millisecond {
			t.Fatalf("WSWire.Close blocked for %v on stalled TLS peer (want <300ms)", elapsed)
		}
	})

	t.Run("close_stalled_tls_peer_with_blocked_write", func(t *testing.T) {
		t.Parallel()
		cliTLS, srvTLS, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		wire, _ := dialTestWSWireOverTLSConn(t, cliTLS, srvTLS)

		writeDone := make(chan error, 1)
		go func() {
			writeDone <- wire.Write(context.Background(), bytes.Repeat([]byte("X"), 1024))
		}()
		time.Sleep(25 * time.Millisecond)

		start := time.Now()
		wire.Close(CloseHostSilent, "keepalive timeout")
		elapsed := time.Since(start)
		if elapsed > 300*time.Millisecond {
			t.Fatalf("WSWire.Close with blocked Write stalled for %v (want <300ms)", elapsed)
		}
		select {
		case err := <-writeDone:
			if err == nil {
				t.Fatal("expected blocked WSWire.Write to fail after Close")
			}
		case <-time.After(1 * time.Second):
			t.Fatal("blocked WSWire.Write did not unblock after Close")
		}
	})

	t.Run("close_healthy_tls_peer_clean_close_and_eof", func(t *testing.T) {
		t.Parallel()
		cliTLS, srvTLS, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		wire, srvBR := dialTestWSWireOverTLSConn(t, cliTLS, srvTLS)

		serverResult := make(chan error, 1)
		go func() {
			// Read raw WebSocket close frame header + payload, then expect clean TLS EOF.
			var hdr [2]byte
			if _, err := io.ReadFull(srvBR, hdr[:]); err != nil {
				serverResult <- fmt.Errorf("read close hdr: %w", err)
				return
			}
			if op := hdr[0] & 0x0f; op != 0x8 {
				serverResult <- fmt.Errorf("got opcode 0x%x, want 0x8 (close)", op)
				return
			}
			n := int(hdr[1] & 0x7f)
			rest := make([]byte, 4+n) // 4-byte client mask + payload
			if _, err := io.ReadFull(srvBR, rest); err != nil {
				serverResult <- fmt.Errorf("read close payload: %w", err)
				return
			}
			var eofBuf [1]byte
			_, err := srvBR.Read(eofBuf[:])
			if !errors.Is(err, io.EOF) {
				serverResult <- fmt.Errorf("post-close TLS read err = %v, want io.EOF", err)
				return
			}
			serverResult <- nil
		}()

		wire.Close(CloseNormal, "bye")
		select {
		case err := <-serverResult:
			if err != nil {
				t.Fatalf("healthy TLS close verification failed: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for healthy TLS peer to observe close frame and EOF")
		}
	})

	t.Run("write_clears_deadline_for_idle_tls_control_writes", func(t *testing.T) {
		t.Parallel()
		cliTLS, srvTLS, p1, p2 := newTestTLSPipePair(t)
		defer func() {
			_ = p1.Close()
			_ = p2.Close()
		}()
		wire, srvBR := dialTestWSWireOverTLSConn(t, cliTLS, srvTLS)
		defer wire.Close(CloseNormal, "")

		// Drain the peer continuously so both the WS frame and the later TLS write succeed.
		readDone := make(chan struct{})
		go func() {
			defer close(readDone)
			_, _ = io.Copy(io.Discard, srvBR)
		}()

		shortCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		if err := wire.Write(shortCtx, []byte("keepalive-ping")); err != nil {
			t.Fatalf("wire.Write: %v", err)
		}

		// Idle past the 30ms write deadline, then perform a direct write on cliTLS
		// (modeling a TLS 1.3 KeyUpdate reply triggered inside tls.Conn.Read).
		time.Sleep(70 * time.Millisecond)
		if _, err := cliTLS.Write([]byte("post-idle-tls-control-write")); err != nil {
			t.Fatalf("post-idle TLS write failed (stale write deadline still armed): %v", err)
		}
		wire.Close(CloseNormal, "")
		<-readDone
	})
}
