package connectoringress

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestShutdownUnblocksLongPollAndActiveWSAndIsIdempotent(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	svc, ts, key := newTestServer(t, Options{
		Now:           clock.Now,
		DeliveryLease: 5 * time.Second,
		MaxPollWait:   10 * time.Second,
	})

	hostID := "host_shutdown_01"
	tok := DeriveHostToken(key, hostID)

	// Start an active HTTP long-poll (10s wait).
	pollDone := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/connectors/hosts/"+hostID+"/poll?wait_ms=10000&limit=10", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			pollDone <- -1
			return
		}
		_ = resp.Body.Close()
		pollDone <- resp.StatusCode
	}()

	// Connect an active outbound WebSocket host tunnel.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/connectors/hosts/" + hostID + "/ws"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization": []string{"Bearer " + tok},
	})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.Close()

	// Wait until long-poller is registered on hostState.
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		svc.mu.Lock()
		pollers := 0
		if h := svc.hosts[hostID]; h != nil {
			pollers = h.pollers
		}
		svc.mu.Unlock()
		if pollers > 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Concurrent Shutdown calls must finish promptly without deadlock or double-close panic.
	start := time.Now()
	var shutWG sync.WaitGroup
	for range 2 {
		shutWG.Add(1)
		go func() {
			defer shutWG.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := svc.Shutdown(ctx); err != nil {
				t.Errorf("Shutdown returned %v", err)
			}
		}()
	}
	shutWG.Wait()
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("Shutdown took %v, expected prompt completion", elapsed)
	}

	select {
	case status := <-pollDone:
		if status != http.StatusOK {
			t.Fatalf("long-poll status after Shutdown = %d, want 200", status)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("long-poll did not unblock on Service.Shutdown")
	}
}

func TestHostWSReconnectDeliversWithoutStolenNotifyAndReleasesUnsentLeases(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	_, ts, key := newTestServer(t, Options{
		Now:              clock.Now,
		DeliveryLease:    30 * time.Second, // long lease so any missed notify or leaked lease causes timeout
		IngressPerMinute: 1000,
	})

	hostID := "host_reconnect_01"
	routeID := "ecrt_github_reconn01"
	secret := "gh_reconn_secret_123456"
	tok := DeriveHostToken(key, hostID)

	regResp := registerRouteHTTP(t, ts.URL, hostID, tok, []RouteRegistration{{
		RouteID:       routeID,
		Provider:      ProviderGitHub,
		SigningSecret: secret,
	}})
	_ = regResp.Body.Close()
	if regResp.StatusCode != http.StatusOK {
		t.Fatalf("register route status = %d", regResp.StatusCode)
	}

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/connectors/hosts/" + hostID + "/ws"
	dialWS := func() *websocket.Conn {
		t.Helper()
		c, r, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
			"Authorization": []string{"Bearer " + tok},
		})
		if r != nil && r.Body != nil {
			_ = r.Body.Close()
		}
		if err != nil {
			t.Fatalf("ws dial: %v", err)
		}
		return c
	}

	// Connect WS #1, then immediately replace it with WS #2 while concurrently
	// posting 10 signed webhooks. WS #2 must receive all of them promptly (<< 30s).
	conn1 := dialWS()
	defer conn1.Close()

	conn2 := dialWS()
	defer conn2.Close()

	const totalEvents = 10
	for i := range totalEvents {
		body := []byte(fmt.Sprintf(`{"action":"created","seq":%d}`, i))
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/github/"+routeID, bytes.NewReader(body))
		req.Header = signGitHub(secret, body)
		req.Header.Set("X-GitHub-Event", "issue_comment")
		req.Header.Set("X-GitHub-Delivery", fmt.Sprintf("reconn-del-%d", i))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("ingress %d: %v", i, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("ingress %d status = %d", i, resp.StatusCode)
		}
	}

	received := make(map[string]bool)
	_ = conn2.SetReadDeadline(time.Now().Add(3 * time.Second))
	for len(received) < totalEvents {
		var frame struct {
			Type     string   `json:"type"`
			Envelope Envelope `json:"envelope"`
		}
		if err := conn2.ReadJSON(&frame); err != nil {
			t.Fatalf("conn2 read after %d/%d envelopes: %v", len(received), totalEvents, err)
		}
		if frame.Type == "envelope" {
			received[frame.Envelope.DeliveryID] = true
			_ = conn2.WriteJSON(map[string]any{
				"type":         "ack",
				"envelope_ids": []string{frame.Envelope.EnvelopeID},
			})
		}
	}
}

func TestHostQueueLeaseReleaseRespectsLeaseIDAndBoundsDedupe(t *testing.T) {
	now := time.Unix(1_750_000_000, 0).UTC()
	q := newHostQueue(8, 1<<20, 30*time.Second)
	q.maxDedupe = 32

	// 1. Test leaseWithID + releaseLease isolation across lease generations.
	for i := range 3 {
		ok, err := q.enqueue(Envelope{
			EnvelopeID: fmt.Sprintf("env_%d", i),
			RouteID:    "route_1",
			DeliveryID: fmt.Sprintf("del_%d", i),
			ExpiresAt:  now.Add(24 * time.Hour),
			Payload:    []byte(`{"ok":true}`),
		}, now)
		if err != nil || !ok {
			t.Fatalf("enqueue %d: ok=%v err=%v", i, ok, err)
		}
	}
	batch1, lease1 := q.leaseWithID(3, now)
	if len(batch1) != 3 {
		t.Fatalf("lease1 got %d, want 3", len(batch1))
	}
	// Release unsent tail (env_1, env_2) using lease1.
	if rel := q.releaseLease(lease1, []string{"env_1", "env_2"}); rel != 2 {
		t.Fatalf("releaseLease(lease1) = %d, want 2", rel)
	}
	// New connection immediately leases env_1 and env_2 under lease2.
	batch2, lease2 := q.leaseWithID(3, now.Add(time.Second))
	if len(batch2) != 2 || lease2 == lease1 {
		t.Fatalf("lease2 got %d (lease2=%d, lease1=%d), want 2", len(batch2), lease2, lease1)
	}
	// Stale release with lease1 MUST NOT clobber lease2's active leases!
	if rel := q.releaseLease(lease1, []string{"env_1", "env_2"}); rel != 0 {
		t.Fatalf("stale releaseLease(lease1) clobbered %d active leases", rel)
	}
	if again, _ := q.leaseWithID(3, now.Add(2*time.Second)); len(again) != 0 {
		t.Fatalf("expected 0 available while leased by lease2, got %d", len(again))
	}
	q.ack([]string{"env_0", "env_1", "env_2"})

	// 2. High-churn online deliveries must keep recentDedupe and dedupeOrder strictly bounded.
	for i := range 500 {
		envID := fmt.Sprintf("churn_%d", i)
		delID := fmt.Sprintf("churn_del_%d", i)
		ts := now.Add(time.Duration(i) * time.Millisecond)
		ok, err := q.enqueue(Envelope{
			EnvelopeID: envID,
			RouteID:    "route_1",
			DeliveryID: delID,
			ExpiresAt:  ts.Add(24 * time.Hour),
			Payload:    []byte(`{"n":1}`),
		}, ts)
		if err != nil || !ok {
			t.Fatalf("churn enqueue %d: ok=%v err=%v", i, ok, err)
		}
		q.ack([]string{envID})
		if len(q.recentDedupe) > q.maxDedupe {
			t.Fatalf("recentDedupe grew to %d, want <= %d", len(q.recentDedupe), q.maxDedupe)
		}
		if len(q.dedupeOrder) > q.maxDedupe*2 {
			t.Fatalf("dedupeOrder grew to %d, want <= %d", len(q.dedupeOrder), q.maxDedupe*2)
		}
	}

	// Most recent delivery is still deduplicated.
	dupOK, err := q.enqueue(Envelope{
		EnvelopeID: "dup_check",
		RouteID:    "route_1",
		DeliveryID: "churn_del_499",
		ExpiresAt:  now.Add(25 * time.Hour),
		Payload:    []byte(`{"n":1}`),
	}, now.Add(time.Second))
	if err != nil || dupOK {
		t.Fatalf("expected recent delivery deduplicated, got ok=%v err=%v", dupOK, err)
	}

	// Advancing past 24h retention purges all dedupe entries cleanly.
	q.purgeExpired(now.Add(26 * time.Hour))
	if len(q.recentDedupe) != 0 || len(q.dedupeOrder) != 0 {
		t.Fatalf("expected dedupe structures empty after expiry, map=%d order=%d", len(q.recentDedupe), len(q.dedupeOrder))
	}
}

func TestHostEvictionPreservesActivePollersAndRouteDeleteRace(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	svc, ts, key := newTestServer(t, Options{
		Now:                  clock.Now,
		IngressPerMinute:     1000,
		HostControlPerMinute: 1000,
	})

	// 1. Active long-poller protects an otherwise idle host from eviction at MaxHosts.
	now := clock.Now().UTC()
	svc.mu.Lock()
	polledHost := svc.ensureHostLocked("host_polled_protected", now)
	polledHost.pollers = 1
	for i := range MaxHosts - 1 {
		h := svc.ensureHostLocked(fmt.Sprintf("host_fill_%04d", i), now)
		// Keep filler hosts non-evictable by attaching a route marker.
		h.routes[fmt.Sprintf("r_%04d", i)] = struct{}{}
	}
	// Attempting to add one more host must fail instead of evicting the polled host.
	if extra := svc.ensureHostLocked("host_overflow", now); extra != nil {
		svc.mu.Unlock()
		t.Fatal("expected overflow host rejected while all hosts have routes or active pollers")
	}
	if svc.hosts["host_polled_protected"] != polledHost {
		svc.mu.Unlock()
		t.Fatal("active polled host was evicted")
	}
	// Once the poller finishes, the idle host can be evicted cleanly.
	polledHost.pollers = 0
	if extra := svc.ensureHostLocked("host_after_poll", now); extra == nil {
		svc.mu.Unlock()
		t.Fatal("expected eviction to succeed after poller finished")
	}
	svc.mu.Unlock()

	// 2. Concurrent ingress vs route deletion/re-registration must stay race-free and
	// never leak envelopes into a deleted route's host after deletion.
	svc2, ts2, key2 := newTestServer(t, Options{
		Now:                  clock.Now,
		IngressPerMinute:     10000,
		HostControlPerMinute: 10000,
	})
	_ = svc2
	hostA := "host_race_alpha"
	tokA := DeriveHostToken(key2, hostA)
	routeID := "ecrt_github_race0001"
	secret := "gh_race_secret_123456"

	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			r1 := registerRouteHTTP(t, ts2.URL, hostA, tokA, []RouteRegistration{{
				RouteID:       routeID,
				Provider:      ProviderGitHub,
				SigningSecret: secret,
			}})
			_ = r1.Body.Close()

			delReq, _ := http.NewRequest(http.MethodDelete, ts2.URL+"/v1/connectors/hosts/"+hostA+"/routes/"+routeID, nil)
			delReq.Header.Set("Authorization", "Bearer "+tokA)
			r2, err := http.DefaultClient.Do(delReq)
			if err == nil {
				_ = r2.Body.Close()
			}
		}
	}()

	for i := range 30 {
		body := []byte(fmt.Sprintf(`{"seq":%d}`, i))
		req, _ := http.NewRequest(http.MethodPost, ts2.URL+"/v1/connectors/ingress/github/"+routeID, bytes.NewReader(body))
		req.Header = signGitHub(secret, body)
		req.Header.Set("X-GitHub-Event", "ping")
		req.Header.Set("X-GitHub-Delivery", fmt.Sprintf("race-del-%d", i))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("ingress %d: %v", i, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted && resp.StatusCode != http.StatusNotFound {
			t.Fatalf("unexpected status during delete race: %d", resp.StatusCode)
		}
	}
	close(stop)
	wg.Wait()
	_ = ts
	_ = key
}

func TestRateLimiterBoundedMemoryAndOutOfOrderTimestamps(t *testing.T) {
	rl := newBoundedRateLimiter(4, 32)
	baseTime := time.Unix(1_750_000_000, 0).UTC()

	for range 4 {
		if !rl.allow("throttled-ip", baseTime) {
			t.Fatal("initial burst should pass")
		}
	}
	if rl.allow("throttled-ip", baseTime) {
		t.Fatal("5th request should be throttled")
	}

	for i := range 200 {
		ip := fmt.Sprintf("203.0.113.%d-%d", i/256, i%256)
		if !rl.allow(ip, baseTime.Add(time.Duration(i)*time.Millisecond)) {
			t.Fatalf("drive-by ip %s should pass", ip)
		}
		rl.mu.Lock()
		n := len(rl.buckets)
		rl.mu.Unlock()
		if n > 32 {
			t.Fatalf("buckets grew to %d, want <= 32", n)
		}
	}
	if rl.allow("throttled-ip", baseTime.Add(200*time.Millisecond)) {
		t.Fatal("throttled IP must remain rate-limited after drive-by flood")
	}

	// Out-of-order concurrent timestamps must not subtract tokens.
	rl2 := newBoundedRateLimiter(8, 32)
	var allowed atomic.Int32
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func(offset int) {
			defer wg.Done()
			ts := baseTime.Add(time.Duration(16-offset) * time.Millisecond)
			if rl2.allow("shared-client", ts) {
				allowed.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if got := allowed.Load(); got != 8 {
		t.Fatalf("allowed %d requests under out-of-order timestamps, want 8", got)
	}
}

func TestHostSocketCloseWithCodeDoesNotDeadlockDuringWrites(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	svc, ts, key := newTestServer(t, Options{
		Now:           clock.Now,
		DeliveryLease: 5 * time.Second,
	})
	hostID := "host_ws_close_race"
	tok := DeriveHostToken(key, hostID)
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/connectors/hosts/" + hostID + "/ws"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization": []string{"Bearer " + tok},
	})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.Close()

	// Locate server-side hostSocket.
	var hs *hostSocket
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		svc.mu.Lock()
		if h := svc.hosts[hostID]; h != nil && h.wsConn != nil {
			hs = h.wsConn
		}
		svc.mu.Unlock()
		if hs != nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if hs == nil {
		t.Fatal("hostSocket was not tracked")
	}

	// Race concurrent writeJSON, writePing, and closeWithCode.
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		payload := map[string]any{"type": "pong", "pad": strings.Repeat("x", 4096)}
		for range 64 {
			if err := hs.writeJSON(payload); err != nil {
				return
			}
		}
	}()
	go func() {
		defer wg.Done()
		for range 16 {
			if err := hs.writePing(); err != nil {
				return
			}
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(5 * time.Millisecond)
		hs.closeWithCode(websocket.CloseGoingAway, "race close")
	}()

	done := make(chan struct{})
	go func() {
		defer close(done)
		wg.Wait()
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("hostSocket.closeWithCode deadlocked against concurrent writeJSON/writePing")
	}
}
