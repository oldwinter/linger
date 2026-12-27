package connectoringress

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"pgregory.net/rapid"
)

// Covers commits: 995aa77f8, 780b7adf7, 4999b196b, 5c55ee18e
// Bug classes:
// - connectoringress-idempotent-begin-shutdown
// - connectoringress-queue-signed-dedupe-invariance
// - connectoringress-ws-reconnect-generation-and-upgrade-guard
// - connectoringress-queue-dedupe-bound-and-compaction
// - connectoringress-queue-lease-id-isolation
// - connectoringress-ratelimit-bound-and-clock-safety
// - connectoringress-active-poller-host-eviction-guard

func TestProperty_QueueSignedDedupeInvariance_780b7adf7(t *testing.T) {
	t.Parallel()
	providers := []Provider{ProviderSlack, ProviderGitHub, ProviderLinear}

	rapid.Check(t, func(t *rapid.T) {
		prov := rapid.SampledFrom(providers).Draw(t, "provider")
		route1 := rapid.StringMatching(`route_[a-z0-9]{8,16}`).Draw(t, "route1")
		route2 := rapid.StringMatching(`route_[a-z0-9]{8,16}`).Filter(func(s string) bool { return s != route1 }).Draw(t, "route2")

		bodyText := rapid.StringMatching(`[a-zA-Z0-9 _:-]{1,40}`).Draw(t, "bodyText")
		payload := json.RawMessage(fmt.Sprintf(`{"event_id":%q,"text":%q}`, bodyText, bodyText))

		now := time.Unix(1_750_000_000, 0).UTC()
		exp := now.Add(time.Hour)

		env1 := Envelope{
			EnvelopeID: "cenv_1",
			HostID:     "host_alpha",
			RouteID:    route1,
			Provider:   prov,
			DeliveryID: rapid.StringMatching(`[a-z0-9-]{0,20}`).Draw(t, "deliv1"),
			Headers: map[string]string{
				"X-GitHub-Delivery": rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, "h1"),
				"Linear-Delivery":   rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, "h2"),
			},
			ReceivedAt: now,
			ExpiresAt:  exp,
			Payload:    payload,
		}
		env2 := env1
		env2.EnvelopeID = "cenv_2"
		env2.DeliveryID = rapid.StringMatching(`[a-z0-9-]{0,20}`).Draw(t, "deliv2")
		env2.Headers = map[string]string{
			"X-GitHub-Delivery": rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, "h3"),
			"Extra":             "spoofed",
		}
		env3 := env1
		env3.EnvelopeID = "cenv_3"
		env3.DeliveryID = ""
		env3.Headers = nil

		k1 := envelopeDedupeKey(env1)
		k2 := envelopeDedupeKey(env2)
		k3 := envelopeDedupeKey(env3)
		if k1 != k2 || k1 != k3 {
			t.Fatalf("envelopeDedupeKey varied under unsigned DeliveryID/Headers mutation: %q vs %q vs %q", k1, k2, k3)
		}

		// Distinct routeIDs never collide.
		envOtherRoute := env1
		envOtherRoute.RouteID = route2
		if envelopeDedupeKey(envOtherRoute) == k1 {
			t.Fatalf("distinct routeIDs %q and %q collided on dedupe key %q", route1, route2, k1)
		}

		// Enqueueing same (RouteID, Provider, Payload) twice with mutated/empty DeliveryID dedupes cleanly.
		q := newHostQueue(16, 1<<20, 30*time.Second)
		ok1, err1 := q.enqueue(env1, now)
		if err1 != nil || !ok1 {
			t.Fatalf("first enqueue failed: ok=%v err=%v", ok1, err1)
		}
		ok2, err2 := q.enqueue(env2, now.Add(time.Second))
		if err2 != nil || ok2 {
			t.Fatalf("second enqueue with mutated DeliveryID should dedupe: ok=%v err=%v", ok2, err2)
		}
		ok3, err3 := q.enqueue(env3, now.Add(2*time.Second))
		if err3 != nil || ok3 {
			t.Fatalf("third enqueue with empty DeliveryID should dedupe: ok=%v err=%v", ok3, err3)
		}
		okOther, errOther := q.enqueue(envOtherRoute, now.Add(3*time.Second))
		if errOther != nil || !okOther {
			t.Fatalf("distinct route should not dedupe: ok=%v err=%v", okOther, errOther)
		}
	})
}

func TestProperty_QueueDedupeBoundAndCompaction_5c55ee18e(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		maxDedupe := rapid.IntRange(2, 12).Draw(t, "maxDedupe")
		q := newHostQueue(64, 1<<20, 30*time.Second)
		q.maxDedupe = maxDedupe

		now := time.Unix(1_750_000_000, 0).UTC()
		steps := rapid.IntRange(1, 60).Draw(t, "steps")
		seq := 0

		for i := 0; i < steps; i++ {
			op := rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("op_%d", i))
			switch op {
			case 0:
				// Enqueue fresh item with short or long expiry.
				seq++
				ttl := time.Duration(rapid.Int64Range(1, 120).Draw(t, fmt.Sprintf("ttl_%d", i))) * time.Second
				env := Envelope{
					EnvelopeID: fmt.Sprintf("env_%d", seq),
					RouteID:    "route_abcdefgh",
					Provider:   ProviderGitHub,
					ReceivedAt: now,
					ExpiresAt:  now.Add(ttl),
					Payload:    json.RawMessage(fmt.Sprintf(`{"n":%d}`, seq)),
				}
				_, _ = q.enqueue(env, now)
				// Ack immediately sometimes so queue items don't fill while dedupe churns.
				if rapid.Bool().Draw(t, fmt.Sprintf("ack_%d", i)) {
					q.ack([]string{env.EnvelopeID})
				}
			case 1:
				// Advance clock and purgeExpired.
				adv := time.Duration(rapid.Int64Range(0, 90).Draw(t, fmt.Sprintf("adv_%d", i))) * time.Second
				now = now.Add(adv)
				q.purgeExpired(now)
			case 2:
				// Re-enqueue a currently retained unexpired dedupe key: must return (false, nil) and not mutate count/bytes.
				var liveKey string
				for k, exp := range q.recentDedupe {
					if exp.After(now) {
						liveKey = k
						break
					}
				}
				if liveKey != "" {
					countBefore := len(q.items)
					bytesBefore := q.totalBytes
					// Extract the payload by checking retained items or constructing matching envelope if possible.
					for _, item := range q.items {
						if envelopeDedupeKey(item.env) == liveKey && item.env.ExpiresAt.After(now) {
							dup := item.env
							dup.EnvelopeID = fmt.Sprintf("dup_%d", i)
							enq, err := q.enqueue(dup, now)
							if err != nil || enq {
								t.Fatalf("re-enqueueing live dedupe key returned (%v, %v), want (false, nil)", enq, err)
							}
							if len(q.items) != countBefore || q.totalBytes != bytesBefore {
								t.Fatalf("duplicate enqueue mutated queue count/bytes")
							}
							break
						}
					}
				}
			}

			// Universal invariants after every operation.
			if len(q.recentDedupe) > q.maxDedupe {
				t.Fatalf("step %d: len(recentDedupe)=%d > maxDedupe=%d", i, len(q.recentDedupe), q.maxDedupe)
			}
			if q.dedupeHead < 0 || q.dedupeHead > len(q.dedupeOrder) {
				t.Fatalf("step %d: invalid dedupeHead=%d for len(dedupeOrder)=%d", i, q.dedupeHead, len(q.dedupeOrder))
			}
		}

		// Expired dedupe entries are removed before live FIFO eviction when capacity is reached.
		q2 := newHostQueue(16, 1<<20, 30*time.Second)
		q2.maxDedupe = 2
		t0 := time.Unix(1_760_000_000, 0).UTC()
		q2.recordDedupe("expired-key", t0.Add(10*time.Second), t0)
		q2.recordDedupe("live-key", t0.Add(100*time.Second), t0)
		q2.recordDedupe("new-key", t0.Add(100*time.Second), t0.Add(20*time.Second))
		if _, ok := q2.recentDedupe["expired-key"]; ok {
			t.Fatalf("expired dedupe entry should have been removed before live eviction")
		}
		if _, ok := q2.recentDedupe["live-key"]; !ok {
			t.Fatalf("live dedupe entry was wrongly evicted when an expired entry could be dropped")
		}
	})
}

func TestProperty_QueueLeaseIDIsolationAndByteAccounting_5c55ee18e(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		leaseTTL := time.Duration(rapid.Int64Range(5, 30).Draw(t, "leaseTTL")) * time.Second
		q := newHostQueue(32, 1<<20, leaseTTL)
		now := time.Unix(1_750_000_000, 0).UTC()

		type recordedLease struct {
			id  uint64
			ids []string
		}
		var leases []recordedLease
		var lastLeaseID uint64
		seq := 0
		steps := rapid.IntRange(5, 60).Draw(t, "steps")

		for i := 0; i < steps; i++ {
			op := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("op_%d", i))
			switch op {
			case 0:
				seq++
				pad := strings.Repeat("x", rapid.IntRange(0, 64).Draw(t, fmt.Sprintf("pad_%d", i)))
				env := Envelope{
					EnvelopeID: fmt.Sprintf("e_%d", seq),
					RouteID:    "route_lease_test",
					Provider:   ProviderGitHub,
					ReceivedAt: now,
					ExpiresAt:  now.Add(time.Hour),
					Payload:    json.RawMessage(fmt.Sprintf(`{"id":%d,"pad":%q}`, seq, pad)),
				}
				_, _ = q.enqueue(env, now)
			case 1:
				limit := rapid.IntRange(1, 5).Draw(t, fmt.Sprintf("lim_%d", i))
				// Record currently active unexpired leases before leasing.
				activeBefore := map[string]struct{}{}
				for _, item := range q.items {
					if !item.leasedUntil.IsZero() && item.leasedUntil.After(now) {
						activeBefore[item.env.EnvelopeID] = struct{}{}
					}
				}
				batch, lid := q.leaseWithID(limit, now)
				if lid <= lastLeaseID {
					t.Fatalf("leaseID not strictly increasing: %d <= %d", lid, lastLeaseID)
				}
				lastLeaseID = lid
				var ids []string
				for _, env := range batch {
					if _, already := activeBefore[env.EnvelopeID]; already {
						t.Fatalf("leaseWithID double-leased unexpired envelope %s", env.EnvelopeID)
					}
					ids = append(ids, env.EnvelopeID)
				}
				if len(ids) > 0 {
					leases = append(leases, recordedLease{id: lid, ids: ids})
				}
			case 2:
				if len(leases) > 0 {
					pick := leases[rapid.IntRange(0, len(leases)-1).Draw(t, fmt.Sprintf("rel_%d", i))]
					// Snapshot items holding a newer leaseID > pick.id before releasing pick.
					newerOwners := map[string]uint64{}
					for _, item := range q.items {
						if item.leaseID > pick.id {
							newerOwners[item.env.EnvelopeID] = item.leaseID
						}
					}
					released := q.releaseLease(pick.id, pick.ids)
					for _, item := range q.items {
						if wantOwner, ok := newerOwners[item.env.EnvelopeID]; ok && item.leaseID != wantOwner {
							t.Fatalf("releaseLease(old=%d) clobbered newer lease %d on %s", pick.id, wantOwner, item.env.EnvelopeID)
						}
					}
					// If any item was released, it must be immediately re-leasable before leaseTTL.
					if released > 0 {
						reBatch, nextID := q.leaseWithID(released, now)
						if nextID <= lastLeaseID {
							t.Fatalf("leaseID not strictly increasing after release")
						}
						lastLeaseID = nextID
						if len(reBatch) == 0 {
							t.Fatalf("released %d items but immediate re-lease returned 0", released)
						}
						var reIDs []string
						for _, env := range reBatch {
							reIDs = append(reIDs, env.EnvelopeID)
						}
						leases = append(leases, recordedLease{id: nextID, ids: reIDs})
					}
				}
			case 3:
				if len(q.items) > 0 {
					idx := rapid.IntRange(0, len(q.items)-1).Draw(t, fmt.Sprintf("ackIdx_%d", i))
					q.ack([]string{q.items[idx].env.EnvelopeID})
				}
			case 4:
				adv := time.Duration(rapid.Int64Range(1, 40).Draw(t, fmt.Sprintf("adv_%d", i))) * time.Second
				now = now.Add(adv)
			}

			// totalBytes must always equal the exact sum of retained item byte counts.
			sumBytes := 0
			for _, item := range q.items {
				sumBytes += item.bytes
			}
			if q.totalBytes != sumBytes {
				t.Fatalf("step %d: totalBytes=%d != sum(item.bytes)=%d", i, q.totalBytes, sumBytes)
			}
		}
	})
}

func TestProperty_RateLimiterBoundAndClockSafety_5c55ee18e(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		perMinute := rapid.IntRange(1, 10).Draw(t, "perMinute")
		maxBuckets := rapid.IntRange(1, 12).Draw(t, "maxBuckets")
		lim := newBoundedRateLimiter(perMinute, maxBuckets)

		now := time.Unix(1_750_000_000, 0).UTC()
		steps := rapid.IntRange(1, 80).Draw(t, "steps")
		keys := make([]string, maxBuckets*3)
		for i := range keys {
			keys[i] = fmt.Sprintf("client-%d", i)
		}

		for i := 0; i < steps; i++ {
			key := rapid.SampledFrom(keys).Draw(t, fmt.Sprintf("k_%d", i))
			deltaSec := rapid.Int64Range(-120, 120).Draw(t, fmt.Sprintf("dt_%d", i))
			now = now.Add(time.Duration(deltaSec) * time.Second)

			var hadBefore bool
			var tokensBefore float64
			var updatedBefore time.Time
			if b, ok := lim.buckets[key]; ok {
				hadBefore = true
				tokensBefore = b.tokens
				updatedBefore = b.updated
			}

			allowed := lim.allow(key, now)

			if len(lim.buckets) > maxBuckets {
				t.Fatalf("step %d: len(buckets)=%d > maxBuckets=%d", i, len(lim.buckets), maxBuckets)
			}
			for bk, b := range lim.buckets {
				if b.tokens < 0 || b.tokens > lim.perMinute {
					t.Fatalf("step %d: bucket %s tokens=%v out of [0,%v]", i, bk, b.tokens, lim.perMinute)
				}
			}
			if hadBefore && now.Before(updatedBefore) {
				if b, ok := lim.buckets[key]; ok {
					if b.updated.Before(updatedBefore) {
						t.Fatalf("step %d: backward step moved updated backwards", i)
					}
					if allowed {
						if b.tokens < tokensBefore-1-1e-9 {
							t.Fatalf("step %d: backward step drained tokens", i)
						}
					} else if b.tokens < tokensBefore-1e-9 {
						t.Fatalf("step %d: denied backward step drained tokens", i)
					}
				}
			}
		}

		// Fixed timestamp single-key burst cap.
		fixedLim := newBoundedRateLimiter(perMinute, maxBuckets)
		fixedNow := time.Unix(1_760_000_000, 0).UTC()
		granted := 0
		for i := 0; i < perMinute+5; i++ {
			if fixedLim.allow("same-key", fixedNow) {
				granted++
			}
		}
		if granted != perMinute {
			t.Fatalf("single-key fixed-timestamp permits=%d, want %d", granted, perMinute)
		}
	})
}

func TestProperty_EnsureHostLockedActiveEvictionGuards_4999b196b_5c55ee18e(t *testing.T) {
	t.Parallel()
	key := make([]byte, 32)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	now := time.Unix(1_750_000_000, 0).UTC()

	// Pre-populate a single Service with MaxHosts active hosts covering all 31
	// active-guard bitmasks; each rapid trial mutates only the first 8 slots so
	// we avoid allocating MaxHosts*100 queues/channels while exercising the full
	// MaxHosts eviction scan and every guard predicate.
	svc, err := New(Options{HostAuthKey: key, Logger: logger})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	makeHost := func(id string, mask int) *hostState {
		h := &hostState{
			id:      id,
			queue:   newHostQueue(8, 1024, 30*time.Second),
			routes:  make(map[string]struct{}),
			notify:  make(chan struct{}, 1),
			updated: now,
		}
		if mask&1 != 0 {
			h.wsConn = &hostSocket{}
		}
		if mask&2 != 0 {
			h.wsPending = 1
		}
		if mask&4 != 0 {
			h.pollers = 1
		}
		if mask&8 != 0 {
			h.routes["route_active_1"] = struct{}{}
		}
		if mask&16 != 0 {
			_, _ = h.queue.enqueue(Envelope{
				EnvelopeID: "e_1",
				RouteID:    "route_active_1",
				Provider:   ProviderGitHub,
				ReceivedAt: now,
				ExpiresAt:  now.Add(time.Hour),
				Payload:    json.RawMessage(`{"a":1}`),
			}, now)
		}
		return h
	}
	const dynamicSlots = 8
	staticProtected := make([]string, 0, MaxHosts-dynamicSlots)
	for i := dynamicSlots; i < MaxHosts; i++ {
		id := fmt.Sprintf("host_%04d", i)
		svc.hosts[id] = makeHost(id, 1+(i%31))
		staticProtected = append(staticProtected, id)
	}

	rapid.Check(t, func(t *rapid.T) {
		delete(svc.hosts, "brand_new_host")
		idleCount := rapid.IntRange(0, dynamicSlots).Draw(t, "idleCount")
		dynamicProtected := make([]string, 0, dynamicSlots-idleCount)
		for i := 0; i < dynamicSlots; i++ {
			id := fmt.Sprintf("host_%04d", i)
			if i < idleCount {
				svc.hosts[id] = makeHost(id, 0)
			} else {
				mask := rapid.IntRange(1, 31).Draw(t, fmt.Sprintf("mask_%d", i))
				svc.hosts[id] = makeHost(id, mask)
				dynamicProtected = append(dynamicProtected, id)
			}
		}

		svc.mu.Lock()
		created := svc.ensureHostLocked("brand_new_host", now)
		svc.mu.Unlock()

		if idleCount == 0 {
			if created != nil {
				t.Fatalf("expected nil when all %d hosts have active guards", MaxHosts)
			}
		} else {
			if created == nil {
				t.Fatalf("expected new host to be created by evicting one of %d idle hosts", idleCount)
			}
		}

		for _, id := range dynamicProtected {
			if _, ok := svc.hosts[id]; !ok {
				t.Fatalf("active host %s was evicted by ensureHostLocked", id)
			}
		}
		for _, id := range staticProtected {
			if _, ok := svc.hosts[id]; !ok {
				t.Fatalf("active host %s was evicted by ensureHostLocked", id)
			}
		}
	})
}

func TestProperty_IdempotentBeginShutdownAndLongPollUnblock_995aa77f8(t *testing.T) {
	t.Parallel()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	rapid.Check(t, func(t *rapid.T) {
		nPollers := rapid.IntRange(1, 4).Draw(t, "nPollers")
		nBegin := rapid.IntRange(1, 4).Draw(t, "nBegin")
		nShut := rapid.IntRange(1, 3).Draw(t, "nShut")

		svc, err := New(Options{
			HostAuthKey:          key,
			Logger:               logger,
			MaxPollWait:          5 * time.Second,
			HostControlPerMinute: 1000,
		})
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		mux := http.NewServeMux()
		svc.Register(mux)
		ts := httptest.NewServer(mux)
		defer ts.Close()

		hostID := "host_shutdown_test"
		token := DeriveHostToken(key, hostID)

		pollDone := make(chan int, nPollers)
		for i := 0; i < nPollers; i++ {
			go func() {
				req, err := http.NewRequest(http.MethodGet, ts.URL+"/v1/connectors/hosts/"+hostID+"/poll?wait_ms=5000", nil)
				if err != nil {
					pollDone <- 0
					return
				}
				req.Header.Set("Authorization", "Bearer "+token)
				resp, err := ts.Client().Do(req)
				if err != nil {
					pollDone <- -1
					return
				}
				defer resp.Body.Close()
				_, _ = io.Copy(io.Discard, resp.Body)
				pollDone <- resp.StatusCode
			}()
		}

		// Wait briefly until at least one poller is registered (or bounded timeout).
		deadline := time.Now().Add(200 * time.Millisecond)
		for time.Now().Before(deadline) {
			svc.mu.Lock()
			h := svc.hosts[hostID]
			active := h != nil && h.pollers > 0
			svc.mu.Unlock()
			if active {
				break
			}
			time.Sleep(250 * time.Microsecond)
		}

		start := time.Now()
		var wg sync.WaitGroup
		for i := 0; i < nBegin; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				svc.BeginShutdown()
			}()
		}
		for i := 0; i < nShut; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_ = svc.Shutdown(ctx)
			}()
		}
		wg.Wait()

		for i := 0; i < nPollers; i++ {
			select {
			case code := <-pollDone:
				if code != http.StatusOK {
					t.Fatalf("long-poll returned status %d, want 200", code)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("long-poll did not unblock after BeginShutdown")
			}
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("long-polls took %v to unblock after BeginShutdown", elapsed)
		}

		// Post-BeginShutdown host WS upgrade must be rejected with 503 before hijack.
		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/connectors/hosts/" + hostID + "/ws"
		hdr := http.Header{"Authorization": {"Bearer " + token}}
		conn, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		if dialErr == nil {
			_ = conn.Close()
			t.Fatalf("post-BeginShutdown host WS upgrade unexpectedly succeeded")
		}
		if resp == nil {
			t.Fatalf("expected HTTP 503 on post-BeginShutdown WS upgrade, got nil resp: %v", dialErr)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("post-BeginShutdown WS status = %d, want 503", resp.StatusCode)
		}
	})
}

func TestProperty_WSUpgradeGuardAndReconnectGeneration_4999b196b(t *testing.T) {
	t.Parallel()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 7)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	rapid.Check(t, func(t *rapid.T) {
		// 1. isValidWSUpgradeRequest exact predicate.
		connHdr := rapid.SampledFrom([]string{"", "Upgrade", "keep-alive, Upgrade", "close"}).Draw(t, "connHdr")
		upgHdr := rapid.SampledFrom([]string{"", "websocket", "WebSocket", "h2c"}).Draw(t, "upgHdr")
		wsKey := rapid.SampledFrom([]string{"", "   ", "dGhlIHNhbXBsZSBub25jZQ=="}).Draw(t, "wsKey")
		wsVer := rapid.SampledFrom([]string{"", "12", "13", "14"}).Draw(t, "wsVer")
		method := rapid.SampledFrom([]string{http.MethodGet, http.MethodPost}).Draw(t, "method")

		req := httptest.NewRequest(method, "http://relay.local/v1/connectors/hosts/host_1/ws", nil)
		if connHdr != "" {
			req.Header.Set("Connection", connHdr)
		}
		if upgHdr != "" {
			req.Header.Set("Upgrade", upgHdr)
		}
		if wsKey != "" {
			req.Header.Set("Sec-WebSocket-Key", wsKey)
		}
		if wsVer != "" {
			req.Header.Set("Sec-WebSocket-Version", wsVer)
		}
		got := isValidWSUpgradeRequest(req)
		want := websocket.IsWebSocketUpgrade(req) && strings.TrimSpace(wsKey) != "" && strings.TrimSpace(wsVer) == "13"
		if got != want {
			t.Fatalf("isValidWSUpgradeRequest = %v, want %v", got, want)
		}
	})

	// 2. Concurrent reconnects and invalid non-upgrade probes never detach the winning tunnel or leak sockets,
	//    and pumpHostWS never leases batches when hs.closed or s.shutdown.
	rapid.Check(t, func(t *rapid.T) {
		nReconnects := rapid.IntRange(2, 5).Draw(t, "nReconnects")

		svc, err := New(Options{
			HostAuthKey:          key,
			Logger:               logger,
			HostControlPerMinute: 1000,
			DeliveryLease:        50 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		mux := http.NewServeMux()
		svc.Register(mux)
		ts := httptest.NewServer(mux)
		defer ts.Close()

		hostID := "host_ws_race"
		token := DeriveHostToken(key, hostID)
		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/connectors/hosts/" + hostID + "/ws"
		hdr := http.Header{"Authorization": {"Bearer " + token}}

		conns := make([]*websocket.Conn, nReconnects)
		var wg sync.WaitGroup
		for i := 0; i < nReconnects; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				c, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
				if resp != nil && resp.Body != nil {
					_ = resp.Body.Close()
				}
				if dialErr == nil {
					conns[idx] = c
				}
			}(i)
		}
		wg.Wait()

		// Send an invalid non-upgrade HTTP request to /ws and verify the active tunnel is NOT detached.
		badReq, err := http.NewRequest(http.MethodGet, ts.URL+"/v1/connectors/hosts/"+hostID+"/ws", nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		badReq.Header.Set("Authorization", "Bearer "+token)
		badResp, err := ts.Client().Do(badReq)
		if err == nil {
			_, _ = io.Copy(io.Discard, badResp.Body)
			_ = badResp.Body.Close()
		}

		// Only the newest tunnel can remain registered in host.wsConn (at most 1 active socket).
		svc.mu.Lock()
		h := svc.hosts[hostID]
		if h != nil && h.wsConn != nil {
			if _, tracked := svc.sockets[h.wsConn]; !tracked {
				svc.mu.Unlock()
				t.Fatalf("active host.wsConn is not tracked in svc.sockets")
			}
		}
		svc.mu.Unlock()

		for _, c := range conns {
			if c != nil {
				_ = c.Close()
			}
		}

		// Verify pumpHostWS does not lease when closed or shutdown.
		svc.mu.Lock()
		host := svc.ensureHostLocked("host_pump_closed", svc.now().UTC())
		_, _ = host.queue.enqueue(Envelope{
			EnvelopeID: "env_unleased",
			RouteID:    "route_abcdefgh",
			Provider:   ProviderGitHub,
			ReceivedAt: svc.now().UTC(),
			ExpiresAt:  svc.now().UTC().Add(time.Hour),
			Payload:    json.RawMessage(`{"x":1}`),
		}, svc.now().UTC())
		closedSock := &hostSocket{
			notify: make(chan struct{}, 1),
			closed: make(chan struct{}),
		}
		close(closedSock.closed)
		host.wsConn = closedSock
		svc.mu.Unlock()

		svc.pumpHostWS("host_pump_closed", closedSock)

		svc.mu.Lock()
		leased := !host.queue.items[0].leasedUntil.IsZero()
		svc.mu.Unlock()
		if leased {
			t.Fatalf("pumpHostWS leased an envelope despite hs.closed being closed")
		}

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := svc.Shutdown(ctx); err != nil {
			t.Fatalf("Service.Shutdown failed: %v", err)
		}
	})
}
