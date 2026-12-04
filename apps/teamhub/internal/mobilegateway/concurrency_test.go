package mobilegateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"golang.org/x/crypto/curve25519"
)

func newLoopbackWSWirePair(t *testing.T) (*wsWire, *websocket.Conn) {
	t.Helper()
	serverWireCh := make(chan *wsWire, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		serverWireCh <- newWSWire(conn)
	}))
	t.Cleanup(srv.Close)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	clientConn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	t.Cleanup(func() { _ = clientConn.Close() })

	var serverWire *wsWire
	select {
	case serverWire = <-serverWireCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for upgraded wsWire")
	}
	t.Cleanup(func() { serverWire.Close(closeNormal, "") })
	return serverWire, clientConn
}

func TestWSWireReadWriteCancelAndConcurrentClose(t *testing.T) {
	// 1. Pre-canceled Read/Write return immediately without blocking.
	serverWire, clientConn := newLoopbackWSWirePair(t)
	canceledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if _, err := serverWire.Read(canceledCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Read(canceled) = %v, want context.Canceled", err)
	}
	if err := serverWire.Write(canceledCtx, []byte("skip")); !errors.Is(err, context.Canceled) {
		t.Fatalf("Write(canceled) = %v, want context.Canceled", err)
	}

	// 2. Successful Read racing with ctx cancellation waits for AfterFunc before
	// returning so it never poisons the next Read's deadline.
	for i := range 20 {
		msg := []byte{byte(i), 'o', 'k'}
		if err := clientConn.WriteMessage(websocket.BinaryMessage, msg); err != nil {
			t.Fatalf("client write %d: %v", i, err)
		}
		readCtx, cancelRead := context.WithCancel(context.Background())
		got, err := serverWire.Read(readCtx)
		cancelRead()
		if err != nil {
			t.Fatalf("Read %d failed: %v", i, err)
		}
		if !bytes.Equal(got, msg) {
			t.Fatalf("Read %d = %q, want %q", i, got, msg)
		}
	}

	// 3. Blocked Read honors context timeout promptly and reports DeadlineExceeded.
	timeoutWire, _ := newLoopbackWSWirePair(t)
	readCtx, cancelRead := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancelRead()
	if _, err := timeoutWire.Read(readCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Read(timeout) = %v, want context.DeadlineExceeded", err)
	}

	// 4. Close does not deadlock when racing with concurrent Write calls.
	var wg sync.WaitGroup
	writeCtx, cancelWrites := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelWrites()
	wg.Add(1)
	go func() {
		defer wg.Done()
		chunk := bytes.Repeat([]byte("w"), 8192)
		for range 128 {
			if err := serverWire.Write(writeCtx, chunk); err != nil {
				return
			}
		}
	}()
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		serverWire.Close(closeNormal, "bye")
	}()
	select {
	case <-closeDone:
	case <-time.After(3 * time.Second):
		t.Fatal("wsWire.Close blocked behind concurrent Write")
	}
	cancelWrites()
	wg.Wait()
}

type blockingWriteWire struct {
	writeStarted chan struct{}
	writeRelease chan struct{}
	writes       atomic.Int32
	closed       atomic.Bool
}

func (w *blockingWriteWire) Read(ctx context.Context) ([]byte, error) {
	<-ctx.Done()
	return nil, context.Cause(ctx)
}

func (w *blockingWriteWire) Write(ctx context.Context, _ []byte) error {
	w.writes.Add(1)
	select {
	case w.writeStarted <- struct{}{}:
	default:
	}
	select {
	case <-w.writeRelease:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

func (w *blockingWriteWire) Close(int, string) { w.closed.Store(true) }

func newCipherPair(t *testing.T) (*noise.CipherState, *noise.CipherState) {
	t.Helper()
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	staticKey, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := newResponder(staticKey)
	if err != nil {
		t.Fatal(err)
	}
	phoneStatic := phoneKey(t)
	initState, err := noise.NewHandshakeState(noise.Config{
		CipherSuite: cipherSuite, Pattern: noise.HandshakeXK, Initiator: true,
		Prologue: prologue(staticKey.Public()), StaticKeypair: phoneStatic, PeerStatic: staticKey.Public(),
	})
	if err != nil {
		t.Fatal(err)
	}
	m1, _, _, err := initState.WriteMessage(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := resp.readFirst(m1); err != nil {
		t.Fatal(err)
	}
	m2, err := resp.writeSecond()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := initState.ReadMessage(nil, m2); err != nil {
		t.Fatal(err)
	}
	m3, _, _, err := initState.WriteMessage(nil, []byte(`{"type":"resume"}`))
	if err != nil {
		t.Fatal(err)
	}
	_, _, recv, send, err := resp.readThird(m3)
	if err != nil {
		t.Fatal(err)
	}
	return recv, send
}

func TestWriteLoopExitsImmediatelyOnShutdownDespiteUrgentBacklog(t *testing.T) {
	recv, send := newCipherPair(t)
	ctx, cancel := context.WithCancelCause(context.Background())
	wire := &blockingWriteWire{
		writeStarted: make(chan struct{}, 1),
		writeRelease: make(chan struct{}),
	}
	s := &session{
		wire:    wire,
		recv:    recv,
		send:    send,
		logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
		ctx:     ctx,
		cancel:  cancel,
		out:     make(chan []byte, sendQueueDepth),
		urgent:  make(chan []byte, sendQueueDepth),
		streams: map[uint32]*stream{},
	}
	for range 64 {
		s.urgent <- []byte("urgent-frame")
		s.out <- []byte("out-frame")
	}
	s.shutdown(errors.New("shutdown before writeLoop"))

	done := make(chan struct{})
	go func() {
		defer close(done)
		s.writeLoop()
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("writeLoop did not exit on canceled session")
	}
	if got := wire.writes.Load(); got != 0 {
		t.Fatalf("writeLoop wrote %d frames after shutdown, want 0", got)
	}
}

func TestSessionPingAndPendingFloodBoundsGoroutines(t *testing.T) {
	recv, send := newCipherPair(t)
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)

	s := &session{
		phone:       Phone{ID: "phone_flood", Pending: true},
		recv:        recv,
		send:        send,
		logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		ctx:         ctx,
		cancel:      cancel,
		out:         make(chan []byte, 4),
		urgent:      make(chan []byte, 4),
		asyncResets: make(chan struct{}, 8),
		streams:     map[uint32]*stream{},
	}

	before := runtime.NumGoroutine()
	pingPayload := []byte(`{"type":"ping"}`)
	reqPayload := []byte(`{"method":"GET","path":"/v0/me"}`)
	for i := range 300 {
		if err := s.handle(frame{kind: frameControl, stream: controlStream, payload: pingPayload}); err != nil {
			t.Fatalf("handle ping %d: %v", i, err)
		}
		if err := s.handle(frame{kind: frameRequest, stream: uint32(2*i + 1), payload: reqPayload}); err != nil {
			t.Fatalf("handle pending request %d: %v", i, err)
		}
	}
	afterFlood := runtime.NumGoroutine()
	if delta := afterFlood - before; delta > 20 {
		t.Fatalf("goroutines grew by %d during ping+pending flood (want <= 20)", delta)
	}

	// Shutting down cancels all bounded async reset waiters promptly.
	s.shutdown(io.EOF)
	deadlineAt := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadlineAt) {
		if len(s.asyncResets) == 0 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("asyncResets still had %d stuck slots after shutdown", len(s.asyncResets))
}

func TestStreamBodyReaderCloseUnblocksReadAndAllowsResponse(t *testing.T) {
	readErrCh := make(chan error, 1)
	g := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		readStarted := make(chan struct{})
		go func() {
			close(readStarted)
			buf := make([]byte, 16)
			_, err := r.Body.Read(buf)
			readErrCh <- err
		}()
		<-readStarted
		time.Sleep(15 * time.Millisecond)
		if err := r.Body.Close(); err != nil {
			t.Errorf("Body.Close() = %v", err)
		}
		// Prove Body.Close() itself unblocks the concurrent Read before ServeHTTP returns.
		select {
		case err := <-readErrCh:
			if !errors.Is(err, http.ErrBodyReadAfterClose) {
				t.Errorf("concurrent Body.Read after Close = %v, want http.ErrBodyReadAfterClose", err)
			}
		case <-time.After(2 * time.Second):
			t.Errorf("blocked Body.Read did not unblock on Body.Close")
		}
		// Closing the request body must NOT cancel the request context.
		if r.Context().Err() != nil {
			t.Errorf("r.Context() canceled after Body.Close(): %v", r.Context().Err())
		}
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte("accepted-without-body"))
	}), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})

	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "i"}, phoneKey(t))
	head, _ := json.Marshal(requestHead{Method: "POST", Path: "/v0/rooms/r1/messages"})
	phone.write(frameRequest, 1, head)

	resp, body := phone.response(1)
	if resp.Status != http.StatusAccepted || body != "accepted-without-body" {
		t.Fatalf("response = %+v body=%q", resp, body)
	}
}

func TestStreamFinishAndContextCancelUnblockNextAndClearQueue(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	s := &session{
		ctx:     ctx,
		cancel:  cancel,
		out:     make(chan []byte, 4),
		urgent:  make(chan []byte, 4),
		streams: map[uint32]*stream{},
	}

	// Case 1: finish() unblocks next() and clears queued payload.
	st1 := newStream(s, 1)
	s.streams[1] = st1
	if err := st1.deliver(frameData, []byte("queued-data")); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	st1.finish()
	if st1.queued != 0 || len(st1.queue) != 0 {
		t.Fatalf("expected queue cleared after finish(), queued=%d len=%d", st1.queued, len(st1.queue))
	}
	if _, err := st1.next(); !errors.Is(err, io.EOF) {
		t.Fatalf("next() after finish() = %v, want io.EOF", err)
	}

	// Case 2: external session context cancel wakes a blocked next().
	st2 := newStream(s, 3)
	s.streams[3] = st2
	nextErr := make(chan error, 1)
	go func() {
		_, err := st2.next()
		nextErr <- err
	}()
	time.Sleep(15 * time.Millisecond)
	wantErr := errors.New("parent session closed")
	cancel(wantErr)
	select {
	case err := <-nextErr:
		if !errors.Is(err, wantErr) {
			t.Fatalf("next() after session cancel = %v, want %v", err, wantErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("next() hung after session context cancellation")
	}
}

func TestDispatchRequestPanicRecoveryAndStreamResetNoSpuriousAbort(t *testing.T) {
	inSSE := make(chan struct{})
	sseDone := make(chan struct{})
	g := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0/me":
			panic("boom handler panic")
		case "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			close(inSSE)
			cn := w.(http.CloseNotifier).CloseNotify()
			<-cn
			_, _ = w.Write([]byte("late-write-after-reset"))
			close(sseDone)
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("still-alive"))
		}
	}), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})

	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "i"}, phoneKey(t))

	// 1. Panicking handler recovers cleanly, resets stream with ABORTED, and keeps session alive.
	panicHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/me"})
	phone.write(frameRequest, 1, panicHead)
	phone.write(frameEnd, 1, nil)
	f := phone.next()
	if f.stream != 1 || f.kind != frameReset || !strings.Contains(string(f.payload), "ABORTED") {
		t.Fatalf("panic response frame = %+v %s, want stream 1 reset ABORTED", f, f.payload)
	}

	// 2. Subsequent request succeeds after panic recovery.
	okHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/session"})
	phone.write(frameRequest, 3, okHead)
	phone.write(frameEnd, 3, nil)
	resp, body := phone.response(3)
	if resp.Status != http.StatusOK || body != "still-alive" {
		t.Fatalf("post-panic response = %+v %q", resp, body)
	}

	// 3. Phone-initiated reset wakes CloseNotify and does NOT produce a spurious ABORTED reset.
	sseHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/events"})
	phone.write(frameRequest, 5, sseHead)
	phone.write(frameEnd, 5, nil)
	<-inSSE
	if rf := phone.next(); rf.stream != 5 || rf.kind != frameResponse {
		t.Fatalf("expected frameResponse for SSE, got %+v", rf)
	}
	phone.write(frameReset, 5, nil)
	select {
	case <-sseDone:
	case <-time.After(2 * time.Second):
		t.Fatal("SSE handler did not observe CloseNotify on phone frameReset")
	}

	// Send another request so any spurious reset on stream 5 would arrive before stream 7's response.
	phone.write(frameRequest, 7, okHead)
	phone.write(frameEnd, 7, nil)
	for {
		fr := phone.next()
		if fr.stream == 5 && fr.kind == frameReset {
			t.Fatalf("unexpected spurious reset on phone-reset stream 5: %s", fr.payload)
		}
		if fr.stream == 7 && fr.kind == frameEnd {
			break
		}
	}
}

func TestDispatchSocketWaitsForGoroutinesBeforeRelease(t *testing.T) {
	bridgeClosed := make(chan struct{})
	bridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		defer close(bridgeClosed)
		for {
			kind, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if err := conn.WriteMessage(kind, append([]byte("echo:"), msg...)); err != nil {
				return
			}
		}
	}))
	t.Cleanup(bridgeSrv.Close)

	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	g := New(Config{
		Key:              key,
		ComputerName:     "Studio Mac",
		VoiceBridgeURL:   "ws" + strings.TrimPrefix(bridgeSrv.URL, "http"),
		VoiceBridgeToken: "voice-token",
	}, http.NotFoundHandler(), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}}, slog.New(slog.NewTextHandler(io.Discard, nil)))

	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "i"}, phoneKey(t))
	head, _ := json.Marshal(socketHead{Path: voiceBridgePath})
	phone.write(frameSocket, 1, head)

	// Wait for 101 Switching Protocols response frame.
	if f := phone.next(); f.stream != 1 || f.kind != frameResponse {
		t.Fatalf("expected switching protocols frameResponse, got %+v", f)
	}
	phone.write(frameText, 1, []byte("hello"))
	for {
		f := phone.next()
		if f.kind == frameWindow && f.stream == 1 {
			continue
		}
		if f.stream != 1 || f.kind != frameText || string(f.payload) != "echo:hello" {
			t.Fatalf("unexpected echoed frame: %+v %q", f, f.payload)
		}
		break
	}

	// Phone closes the socket stream -> bridge exits and phone receives frameEnd.
	phone.write(frameEnd, 1, nil)
	for {
		f := phone.next()
		if f.kind == frameWindow && f.stream == 1 {
			continue
		}
		if f.stream != 1 || f.kind != frameEnd {
			t.Fatalf("expected frameEnd after phone close, got %+v", f)
		}
		break
	}
	select {
	case <-bridgeClosed:
	case <-time.After(2 * time.Second):
		t.Fatal("voice bridge connection did not close promptly")
	}

	// Concurrent Disconnect while another voice bridge stream is active closes cleanly.
	g.Disconnect("phone_1")
	select {
	case <-phone.frames:
	case <-time.After(2 * time.Second):
		t.Fatal("session did not close on Disconnect")
	}
}

func TestRelayControlSpareHeldResetWhenDataSlotsFullAndCleanShutdown(t *testing.T) {
	relayPrivate := make([]byte, 32)
	_, _ = rand.Read(relayPrivate)
	relayPublic, err := curve25519.X25519(relayPrivate, curve25519.Basepoint)
	if err != nil {
		t.Fatal(err)
	}

	var (
		dataMu      sync.Mutex
		dataConns   = map[string]*websocket.Conn{}
		openCount   atomic.Int32
		allOpensHit = make(chan struct{})
		spareHit    = make(chan string, 4)
	)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/host", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		nonce := make([]byte, 24)
		_, _ = rand.Read(nonce)
		_ = conn.WriteJSON(relayMessage{
			Type:     "challenge",
			RelayKey: base64.RawURLEncoding.EncodeToString(relayPublic),
			Nonce:    base64.RawURLEncoding.EncodeToString(nonce),
		})
		var hello relayMessage
		if err := conn.ReadJSON(&hello); err != nil || hello.Type != "hello" {
			return
		}
		_ = conn.WriteJSON(relayMessage{Type: "ready"})

		// Fill all maxRelayDataSockets slots with open data sockets.
		for i := range maxRelayDataSockets {
			_ = conn.WriteJSON(relayMessage{
				Type:   "open",
				Conn:   "open_" + string(rune('a'+i/26)) + string(rune('a'+i%26)),
				Ticket: "ticket",
			})
		}
		select {
		case <-allOpensHit:
		case <-time.After(5 * time.Second):
			return
		}

		// Send a spare while all 32 slots are occupied -> withSlot refuses it,
		// and spareHeld MUST be reset to false.
		_ = conn.WriteJSON(relayMessage{Type: "spare", Conn: "spare_dropped", Ticket: "t1"})
		time.Sleep(50 * time.Millisecond)

		// Close one open socket to free a slot, then offer a second spare.
		dataMu.Lock()
		for id, dc := range dataConns {
			_ = dc.Close()
			delete(dataConns, id)
			break
		}
		dataMu.Unlock()
		time.Sleep(50 * time.Millisecond)

		_ = conn.WriteJSON(relayMessage{Type: "spare", Conn: "spare_accepted", Ticket: "t2"})
		// Keep control link open until gateway shuts down.
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})
	mux.HandleFunc("GET /v1/host/data/{conn}", func(w http.ResponseWriter, r *http.Request) {
		connID := r.PathValue("conn")
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		if strings.HasPrefix(connID, "spare_") {
			spareHit <- connID
		} else {
			dataMu.Lock()
			dataConns[connID] = conn
			dataMu.Unlock()
			if openCount.Add(1) == maxRelayDataSockets {
				close(allOpensHit)
			}
		}
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")
	gw := New(Config{
		Key:          key,
		ComputerName: "Studio Mac",
		Relays:       []Relay{{ID: "r1", URL: wsBase, Label: "Test"}},
	}, http.NotFoundHandler(), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{}}, slog.New(slog.NewTextHandler(io.Discard, nil)))

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		gw.Run(ctx)
	}()

	select {
	case got := <-spareHit:
		if got != "spare_accepted" {
			t.Fatalf("unexpected spare dialed: %q, want spare_accepted", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("second spare was never dialed; spareHeld stayed stuck after dataSlots rejection")
	}

	cancel()
	select {
	case <-runDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Gateway.Run did not exit cleanly after canceling ctx with active relay data sockets")
	}
}

func TestServeLANWaitsForActiveSessionsOnCancel(t *testing.T) {
	phones := &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"lan-inv": true}}
	gw := newTestGateway(t, http.NotFoundHandler(), phones)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		gw.ServeLAN(ctx, ln)
	}()

	// Dial LAN WebSocket and complete Noise handshake.
	url := "ws://" + ln.Addr().String() + "/v1/connect/" + gw.HostID()
	conn, resp, err := websocket.DefaultDialer.Dial(url, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial LAN: %v", err)
	}
	defer conn.Close()

	static := phoneKey(t)
	state, err := noise.NewHandshakeState(noise.Config{
		CipherSuite: cipherSuite, Pattern: noise.HandshakeXK, Initiator: true,
		Prologue: prologue(gw.PublicKey()), StaticKeypair: static, PeerStatic: gw.PublicKey(),
	})
	if err != nil {
		t.Fatal(err)
	}
	m1, _, _, err := state.WriteMessage(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, m1); err != nil {
		t.Fatal(err)
	}
	_, m2, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := state.ReadMessage(nil, m2); err != nil {
		t.Fatal(err)
	}
	hello, _ := json.Marshal(helloPayload{Type: "pair", Invite: "lan-inv"})
	m3, _, _, err := state.WriteMessage(nil, hello)
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, m3); err != nil {
		t.Fatal(err)
	}
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}

	// Wait until Gateway tracks the live LAN session.
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) && len(gw.Connected()) == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	if len(gw.Connected()) != 1 {
		t.Fatalf("expected 1 tracked LAN session, got %v", gw.Connected())
	}

	cancel()
	select {
	case <-serveDone:
	case <-time.After(3 * time.Second):
		t.Fatal("ServeLAN did not exit promptly after context cancel")
	}
	if connected := gw.Connected(); len(connected) != 0 {
		t.Fatalf("ServeLAN returned with %d sessions still tracked: %v", len(connected), connected)
	}
}

func TestRateLimiterBackwardsClockAndLANReleaseIdempotent(t *testing.T) {
	now := time.Unix(1_750_000_000, 0)
	rl := newRateLimiter(2, time.Minute)
	rl.now = func() time.Time { return now }
	rl.last = now

	if !rl.Allow() {
		t.Fatal("first Allow should succeed")
	}
	// Simulate clock stepping backward by 1 hour.
	now = now.Add(-time.Hour)
	if !rl.Allow() {
		t.Fatal("second Allow should succeed despite backwards clock step")
	}
	if rl.Allow() {
		t.Fatal("third Allow should be rate-limited")
	}

	limits := newLANLimits()
	release, ok := limits.admit("127.0.0.1:12345")
	if !ok {
		t.Fatal("first admit should succeed")
	}
	release()
	release() // Idempotent double-release must not underflow open count.
	limits.mu.Lock()
	open := limits.open
	limits.mu.Unlock()
	if open != 0 {
		t.Fatalf("lanLimits.open = %d after double release, want 0", open)
	}
}

type revokeOnSecondResumePhones struct {
	calls atomic.Int32
}

func (p *revokeOnSecondResumePhones) Resume(context.Context, []byte) (Phone, error) {
	if p.calls.Add(1) == 1 {
		return Phone{ID: "phone_revoked", SessionDigest: []byte("d1")}, nil
	}
	return Phone{}, ErrPhoneRevoked
}

func (p *revokeOnSecondResumePhones) Pair(context.Context, PairRequest) (Phone, error) {
	return Phone{}, ErrInviteInvalid
}

func TestServeRevokedAfterAdmissionClosesCleanly(t *testing.T) {
	phones := &revokeOnSecondResumePhones{}
	gw := newTestGateway(t, http.NotFoundHandler(), phones)
	gatewayEnd, phoneEnd := newPipe()

	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		gw.serve(context.Background(), gatewayEnd, "test")
	}()

	_ = dialPhone(t, phoneEnd, gw.PublicKey(), phoneKey(t), helloPayload{Type: "resume"})
	select {
	case <-serveDone:
	case <-time.After(2 * time.Second):
		t.Fatal("serve did not exit after post-admission revocation")
	}
	if got := gw.Connected(); len(got) != 0 {
		t.Fatalf("expected 0 connected phones after revocation, got %v", got)
	}
}
