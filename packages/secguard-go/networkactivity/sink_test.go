package networkactivity

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestLedgerSinkReceivesEventsAndUnregistersCleanly(t *testing.T) {
	var ledger Ledger
	var mu sync.Mutex
	var got []ObservedEvent

	unregister := ledger.RegisterSink(func(obs ObservedEvent) {
		mu.Lock()
		got = append(got, obs)
		mu.Unlock()
	})

	ledger.record(Event{
		ID:       "evt-1",
		Source:   "search",
		Kind:     "query",
		Target:   "api.tavily.com",
		Boundary: "internet",
		Sent:     128,
		State:    "sent",
		owner:    "acc-owner-1",
	})
	ledger.record(Event{
		ID:       "evt-2",
		Source:   "search",
		Kind:     "query",
		Target:   "10.0.0.5",
		Boundary: "lan",
		Sent:     64,
		Received: 256,
		State:    "complete",
		owner:    "acc-owner-2",
	})

	unregister()
	// Idempotent unregister must not panic or affect subsequent events.
	unregister()

	ledger.record(Event{
		ID:       "evt-3",
		Source:   "search",
		Kind:     "query",
		Target:   "api.openai.com",
		Boundary: "blocked",
		State:    "blocked",
		owner:    "acc-owner-1",
	})

	mu.Lock()
	defer mu.Unlock()
	if len(got) != 2 {
		t.Fatalf("observed %d events, want 2: %+v", len(got), got)
	}
	if got[0].Owner != "acc-owner-1" || got[0].Event.Boundary != "internet" || got[0].Event.Sent != 128 {
		t.Fatalf("unexpected first observed event: %+v", got[0])
	}
	if got[1].Owner != "acc-owner-2" || got[1].Event.Boundary != "lan" || got[1].Event.Received != 256 {
		t.Fatalf("unexpected second observed event: %+v", got[1])
	}
	// Ring buffer still holds all 3 events unchanged.
	if snap := ledger.Snapshot("acc-owner-1"); len(snap) != 2 {
		t.Fatalf("owner-1 snapshot len=%d, want 2", len(snap))
	}
}

func TestLedgerSinkIncrementalBytesDuringCoalescing(t *testing.T) {
	var ledger Ledger
	var totalObservedRecv int64

	unreg := ledger.RegisterSink(func(obs ObservedEvent) {
		totalObservedRecv += obs.Event.Received
	})
	defer unreg()

	ledger.record(Event{ID: "stream-1", Boundary: "internet", State: "receiving", Received: 100, owner: "acc-1"})
	ledger.record(Event{ID: "stream-1", Boundary: "internet", State: "receiving", Received: 150, owner: "acc-1"})
	ledger.record(Event{ID: "stream-1", Boundary: "internet", State: "receiving", Received: 250, owner: "acc-1"})

	if totalObservedRecv != 500 {
		t.Fatalf("totalObservedRecv=%d, want 500 (incremental without double-counting)", totalObservedRecv)
	}
	snap := ledger.Snapshot("acc-1")
	if len(snap) != 1 || snap[0].Received != 500 {
		t.Fatalf("coalesced ring buffer snapshot=%+v, want 1 event with Received=500", snap)
	}
}

func TestLedgerSinkPanicIsolationAndReentrancy(t *testing.T) {
	var ledger Ledger
	var secondCalled atomic.Bool
	var snapshotLen atomic.Int64

	unreg1 := ledger.RegisterSink(func(ObservedEvent) {
		panic("simulated observer failure")
	})
	defer unreg1()

	unreg2 := ledger.RegisterSink(func(obs ObservedEvent) {
		// Re-entering ledger.Snapshot must not deadlock.
		snapshotLen.Store(int64(len(ledger.Snapshot(obs.Owner))))
		secondCalled.Store(true)
	})
	defer unreg2()

	ledger.record(Event{ID: "evt-safe", Boundary: "blocked", State: "blocked", owner: "acc-safe"})

	if !secondCalled.Load() {
		t.Fatal("second sink was not invoked after first sink panicked")
	}
	if snapshotLen.Load() != 1 {
		t.Fatalf("reentrant snapshotLen=%d, want 1", snapshotLen.Load())
	}
}

func TestLedgerSinkWithServerTransportBlockedAndAllowed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "hello enterprise")
	}))
	defer srv.Close()

	var ledger Ledger
	var mu sync.Mutex
	var observed []ObservedEvent
	unreg := ledger.RegisterSink(func(obs ObservedEvent) {
		mu.Lock()
		observed = append(observed, obs)
		mu.Unlock()
	})
	defer unreg()

	client := &http.Client{Transport: ServerTransport(srv.Client().Transport, "search", "query")}

	// 1. Denied request produces a blocked event in the sink.
	deniedCtx := ledger.WithScope(context.Background(), Scope{Owner: "acc-deny"}, func(context.Context, Event) bool {
		return false
	})
	reqDenied, err := http.NewRequestWithContext(deniedCtx, http.MethodPost, srv.URL, strings.NewReader("payload"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Do(reqDenied); err == nil {
		t.Fatal("expected blocked request to fail")
	}

	// 2. Allowed request produces sent + receiving/complete events in the sink.
	allowCtx := ledger.WithScope(context.Background(), Scope{Owner: "acc-allow"}, func(context.Context, Event) bool {
		return true
	})
	reqAllow, err := http.NewRequestWithContext(allowCtx, http.MethodPost, srv.URL, strings.NewReader("hello"))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(reqAllow)
	if err != nil {
		t.Fatalf("allowed request failed: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	mu.Lock()
	defer mu.Unlock()
	var sawBlocked, sawAllowedRecv bool
	for _, obs := range observed {
		if obs.Owner == "acc-deny" && obs.Event.Boundary == "blocked" && obs.Event.State == "blocked" {
			sawBlocked = true
		}
		if obs.Owner == "acc-allow" && obs.Event.Received > 0 {
			sawAllowedRecv = true
		}
	}
	if !sawBlocked {
		t.Fatalf("expected blocked event in sink, got %+v", observed)
	}
	if !sawAllowedRecv {
		t.Fatalf("expected allowed received bytes in sink, got %+v", observed)
	}
}

func TestLedgerSinkConcurrentRaceSafety(t *testing.T) {
	var ledger Ledger
	var nilLedger *Ledger
	nilLedger.RegisterSink(func(ObservedEvent) {})()
	ledger.RegisterSink(nil)()

	var count atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			unreg := ledger.RegisterSink(func(ObservedEvent) {
				count.Add(1)
			})
			defer unreg()
			for j := 0; j < 25; j++ {
				ledger.record(Event{
					ID:       "race",
					Boundary: "internet",
					Sent:     10,
					State:    "sent",
					owner:    "acc-race",
				})
				_ = ledger.Snapshot("acc-race")
			}
		}(i)
	}
	wg.Wait()
	if count.Load() == 0 {
		t.Fatal("expected concurrent sink observations")
	}
}

func TestIsAuditableBoundary(t *testing.T) {
	for _, b := range []string{"internet", "lan", "blocked", "proxy"} {
		if !IsAuditableBoundary(b) {
			t.Fatalf("expected %q to be auditable", b)
		}
	}
	for _, b := range []string{"local", "unknown", ""} {
		if IsAuditableBoundary(b) {
			t.Fatalf("expected %q not to be auditable", b)
		}
	}
}
