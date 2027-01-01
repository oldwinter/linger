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
