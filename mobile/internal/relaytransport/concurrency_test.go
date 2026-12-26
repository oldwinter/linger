package relaytransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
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
