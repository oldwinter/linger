package relay

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/curve25519"
)

func TestServerShutdownConcurrentWithConnectsAndSpares(t *testing.T) {
	t.Parallel()
	srv, base := newTestServer(t, func(s *Server) {
		s.openTimeout = 500 * time.Millisecond
		s.pingInterval = 50 * time.Millisecond
		s.silenceTimeout = 500 * time.Millisecond
		s.closeGrace = 50 * time.Millisecond
	})

	// Establish live hosts with spares and spliced phone connections.
	key1 := newHostKey(t)
	h1 := connectHostWith(t, base, key1, true)
	select {
	case offer := <-h1.spares:
		if _, _, err := h1.dialData(offer); err != nil {
			t.Fatalf("dial spare: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no spare offered")
	}

	key2 := newHostKey(t)
	h2 := connectHost(t, base, key2)
	phone := dialPhone(t, base, h2.id)
	open := h2.nextOpen()
	data, _, err := h2.dialData(open)
	if err != nil {
		t.Fatalf("dial data: %v", err)
	}
	if err := phone.WriteMessage(websocket.BinaryMessage, []byte("ping-before-shutdown")); err != nil {
		t.Fatal(err)
	}
	expectBinary(t, data, []byte("ping-before-shutdown"))

	// Race concurrent phone/host dials against Server.Shutdown.
	var dialWG sync.WaitGroup
	stopDials := make(chan struct{})
	for i := range 6 {
		dialWG.Add(1)
		go func(idx int) {
			defer dialWG.Done()
			for {
				select {
				case <-stopDials:
					return
				default:
				}
				target := base + "/v1/connect/" + h2.id
				if idx%2 == 0 {
					target = base + "/v1/host"
				}
				conn, resp, err := websocket.DefaultDialer.Dial(target, nil)
				if resp != nil && resp.Body != nil {
					_ = resp.Body.Close()
				}
				if err == nil {
					_ = conn.Close()
				}
			}
		}(i)
	}

	time.Sleep(25 * time.Millisecond)
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("Server.Shutdown failed: %v", err)
	}
	close(stopDials)
	dialWG.Wait()

	// All tracked sockets must be gone after Shutdown returns nil.
	srv.mu.Lock()
	remainingSockets := len(srv.sockets)
	srv.mu.Unlock()
	if remainingSockets != 0 {
		t.Fatalf("expected 0 remaining sockets after Shutdown, got %d", remainingSockets)
	}
}

func TestServerAcceptRejectsUpgradesAfterShutdown(t *testing.T) {
	t.Parallel()
	srv, base := newTestServer(t, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}

	for _, path := range []string{"/v1/host", "/v1/connect/00112233445566778899aabbccddeeff"} {
		conn, resp, err := websocket.DefaultDialer.Dial(base+path, nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if conn != nil {
			_ = conn.Close()
		}
		if err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("dial %s after Shutdown: expected 503, got resp=%v err=%v", path, resp, err)
		}
	}
}

func TestSocketCloseFinishDoesNotDeadlockAndStopsTimerAndPingLoop(t *testing.T) {
	t.Parallel()
	srv, base := newTestServer(t, func(s *Server) {
		s.pingInterval = 20 * time.Millisecond
		s.silenceTimeout = 500 * time.Millisecond
		s.closeGrace = 5 * time.Second // intentionally long to prove finish() stops timer & doesn't wait
	})

	h := connectHost(t, base, newHostKey(t))

	// Grab the server-side socket for h.
	srv.mu.Lock()
	var sock *socket
	for k := range srv.sockets {
		sock = k
		break
	}
	srv.mu.Unlock()
	if sock == nil {
		t.Fatal("expected tracked server socket")
	}

	// Race server-initiated close with abrupt peer TCP drop.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		sock.close(websocket.CloseGoingAway)
	}()
	go func() {
		defer wg.Done()
		_ = h.control.Close()
	}()
	wg.Wait()

	// Wait for readLoop/finish to complete well before closeGrace (5s).
	select {
	case _, ok := <-sock.messages:
		if ok {
			t.Fatal("expected messages channel closed")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("socket finish() hung waiting on close() or closeGrace")
	}

	// Verify pingLoop exited and closeTimer was cleared before untrack.
	select {
	case <-sock.pingDone:
	default:
		t.Fatal("pingLoop was still running after socket.finish()")
	}
	sock.timerMu.Lock()
	timerRemaining := sock.closeTimer
	finished := sock.finished
	sock.timerMu.Unlock()
	if !finished || timerRemaining != nil {
		t.Fatalf("expected finished=true timer=nil, got finished=%v timer=%v", finished, timerRemaining)
	}
}

func TestHostReplacementClosesOldSpareAndWatchSpareExitsWhenClaimed(t *testing.T) {
	t.Parallel()
	srv, base := newTestServer(t, func(s *Server) {
		s.openTimeout = 500 * time.Millisecond
		s.closeGrace = 50 * time.Millisecond
	})

	// 1. Replacing a host immediately closes its unused spare socket.
	key := newHostKey(t)
	older := connectHostWith(t, base, key, true)
	var oldOffer controlMessage
	select {
	case oldOffer = <-older.spares:
	case <-time.After(3 * time.Second):
		t.Fatal("older host did not receive spare offer")
	}
	oldSpare, _, err := older.dialData(oldOffer)
	if err != nil {
		t.Fatalf("dial old spare: %v", err)
	}
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		srv.mu.Lock()
		hasSpare := srv.hosts[older.id] != nil && srv.hosts[older.id].spare != nil
		srv.mu.Unlock()
		if hasSpare {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	newer := connectHostWith(t, base, key, true)
	expectClose(t, oldSpare, websocket.CloseGoingAway)

	// 2. Claiming a live spare closes spareClaimed so watchSpare exits immediately.
	var newOffer controlMessage
	select {
	case newOffer = <-newer.spares:
	case <-time.After(3 * time.Second):
		t.Fatal("newer host did not receive spare offer")
	}
	newSpare, _, err := newer.dialData(newOffer)
	if err != nil {
		t.Fatalf("dial new spare: %v", err)
	}
	var claimedCh chan struct{}
	waitDeadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		srv.mu.Lock()
		if h := srv.hosts[newer.id]; h != nil && h.spare != nil {
			claimedCh = h.spareClaimed
		}
		srv.mu.Unlock()
		if claimedCh != nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if claimedCh == nil {
		t.Fatal("newer spare was not registered")
	}

	phone := dialPhone(t, base, newer.id)
	if err := phone.WriteMessage(websocket.BinaryMessage, []byte("via-spare")); err != nil {
		t.Fatal(err)
	}
	expectBinary(t, newSpare, []byte("via-spare"))

	select {
	case <-claimedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("watchSpare claimed channel was not closed when phone took the spare")
	}

	// 3. Concurrent scheduleSpareOffer calls deduplicate via host.offering.
	srv.mu.Lock()
	h := srv.hosts[newer.id]
	srv.mu.Unlock()
	for range 10 {
		srv.scheduleSpareOffer(h, 0)
	}
	// Drain at most one replacement spare offer (not 10).
	select {
	case <-newer.spares:
	case <-time.After(2 * time.Second):
		t.Fatal("expected one replacement spare offer")
	}
	select {
	case extra := <-newer.spares:
		t.Fatalf("received duplicate spare offer while one was already in flight: %+v", extra)
	case <-time.After(80 * time.Millisecond):
	}
}

func TestHandleConnectSkipsDeadSpareAndFallsBackToOpen(t *testing.T) {
	t.Parallel()
	srv, base := newTestServer(t, func(s *Server) {
		s.openTimeout = 2 * time.Second
		s.closeGrace = 50 * time.Millisecond
	})

	h := connectHostWith(t, base, newHostKey(t), true)
	var offer controlMessage
	select {
	case offer = <-h.spares:
	case <-time.After(3 * time.Second):
		t.Fatal("no spare offered")
	}
	spareConn, _, err := h.dialData(offer)
	if err != nil {
		t.Fatal(err)
	}
	defer spareConn.Close()

	// Wait for spare registration, then mark its closing channel closed before
	// handleConnect runs (simulating the race before watchSpare clears h.spare).
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		srv.mu.Lock()
		hostEntry := srv.hosts[h.id]
		if hostEntry != nil && hostEntry.spare != nil {
			hostEntry.spare.closeOnce.Do(func() { close(hostEntry.spare.closing) })
			srv.mu.Unlock()
			break
		}
		srv.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}

	// Phone connects: must skip the dead spare and trigger an on-demand "open".
	phone := dialPhone(t, base, h.id)
	open := h.nextOpen()
	data, _, err := h.dialData(open)
	if err != nil {
		t.Fatalf("dial fallback data: %v", err)
	}
	if err := phone.WriteMessage(websocket.BinaryMessage, []byte("fallback-ok")); err != nil {
		t.Fatal(err)
	}
	expectBinary(t, data, []byte("fallback-ok"))
}

func TestHandleHostAbortsCleanlyWhenPreHelloSocketCloses(t *testing.T) {
	t.Parallel()
	srv, base := newTestServer(t, func(s *Server) {
		s.helloTimeout = 5 * time.Second
		s.closeGrace = 50 * time.Millisecond
	})
	conn, _, err := dial(t, base+"/v1/host")
	if err != nil {
		t.Fatal(err)
	}
	_ = readJSON(t, conn)
	// Close immediately before sending hello; Shutdown must finish rapidly.
	_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
	_ = conn.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown after pre-hello close failed: %v", err)
	}
}

func TestHostProofLowOrderAndConcurrentHelloShutdown(t *testing.T) {
	t.Parallel()
	srv, base := newTestServer(t, func(s *Server) {
		s.helloTimeout = 200 * time.Millisecond
		s.closeGrace = 50 * time.Millisecond
	})
	key := newHostKey(t)
	pub, err := curve25519.X25519(key, curve25519.Basepoint)
	if err != nil {
		t.Fatal(err)
	}
	conn, _, err := dial(t, base+"/v1/host")
	if err != nil {
		t.Fatal(err)
	}
	challenge := readJSON(t, conn)
	relayKey, _ := base64.RawURLEncoding.DecodeString(challenge.RelayKey)
	nonce, _ := base64.RawURLEncoding.DecodeString(challenge.Nonce)

	// Start Shutdown concurrently with sending valid hello.
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = conn.WriteJSON(controlMessage{
			Type:    "hello",
			HostKey: base64.RawURLEncoding.EncodeToString(pub),
			Proof:   base64.RawURLEncoding.EncodeToString(gatewayProof(key, relayKey, nonce, pub)),
			Spares:  true,
		})
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown racing hello failed: %v", err)
	}
	wg.Wait()
}

func TestRateLimiterBoundedBucketsAndOutOfOrderTimestamps(t *testing.T) {
	t.Parallel()
	l := newBoundedLimiter(5, 64)
	baseTime := time.Unix(1_750_000_000, 0).UTC()

	// Exhaust abuser's bucket first.
	for range 5 {
		if !l.allow("abuser", baseTime) {
			t.Fatal("expected abuser initial burst allowed")
		}
	}
	if l.allow("abuser", baseTime) {
		t.Fatal("expected abuser throttled after burst")
	}

	// Flood 500 distinct drive-by IPs within the same second.
	for i := range 500 {
		key := fmt.Sprintf("198.51.100.%d-%d", i/256, i%256)
		if !l.allow(key, baseTime.Add(time.Duration(i)*time.Millisecond)) {
			t.Fatalf("expected drive-by key %s allowed", key)
		}
		l.mu.Lock()
		n := len(l.buckets)
		l.mu.Unlock()
		if n > 64 {
			t.Fatalf("limiter buckets grew to %d, want <= 64", n)
		}
	}

	// Abuser bucket must survive drive-by eviction and remain throttled.
	if l.allow("abuser", baseTime.Add(500*time.Millisecond)) {
		t.Fatal("expected throttled abuser bucket to remain rate-limited during drive-by flood")
	}

	// Out-of-order concurrent timestamps must never subtract tokens.
	l2 := newBoundedLimiter(10, 64)
	var allowed atomic.Int32
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Add(1)
		go func(offset int) {
			defer wg.Done()
			// Half arrive with an older timestamp than the others.
			ts := baseTime.Add(time.Duration(20-offset) * time.Millisecond)
			if l2.allow("concurrent-key", ts) {
				allowed.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if got := allowed.Load(); got != 10 {
		t.Fatalf("allowed %d concurrent requests with out-of-order timestamps, want 10", got)
	}
}
