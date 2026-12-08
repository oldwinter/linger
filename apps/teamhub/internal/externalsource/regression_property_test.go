package externalsource

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"pgregory.net/rapid"
)

// Regression commits: 6d1d00e96
func TestPropertyConnectionCheckSlotExclusivity(t *testing.T) {
	t.Parallel()

	t.Run("model_check_claim_and_release", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			svc := &Service{}
			numIDs := rapid.IntRange(1, 10).Draw(t, "numIDs")
			ids := make([]string, numIDs)
			for i := range numIDs {
				ids[i] = fmt.Sprintf("up_%d_%s", i, rapid.StringMatching(`[a-z0-9]{2,8}`).Draw(t, fmt.Sprintf("id_%d", i)))
			}
			held := make(map[string]bool, numIDs)

			ops := rapid.IntRange(10, 80).Draw(t, "ops")
			for i := range ops {
				id := rapid.SampledFrom(ids).Draw(t, fmt.Sprintf("opID_%d", i))
				if rapid.Bool().Draw(t, fmt.Sprintf("isClaim_%d", i)) {
					got := svc.tryClaimConnectionCheck(id)
					want := !held[id]
					if got != want {
						t.Fatalf("step %d: tryClaimConnectionCheck(%q) = %v, want %v", i, id, got, want)
					}
					held[id] = true
				} else {
					svc.releaseConnectionCheck(id)
					delete(held, id)
					// Re-claiming immediately after release MUST succeed.
					if !svc.tryClaimConnectionCheck(id) {
						t.Fatalf("step %d: tryClaimConnectionCheck(%q) failed right after release", i, id)
					}
					svc.releaseConnectionCheck(id)
				}
			}

			// Releasing every held slot leaves the tracking map empty.
			for id := range held {
				svc.releaseConnectionCheck(id)
			}
			svc.connectionChecksMu.Lock()
			remaining := len(svc.connectionChecks)
			svc.connectionChecksMu.Unlock()
			if remaining != 0 {
				t.Fatalf("connectionChecks leaked %d slots after full release", remaining)
			}
		})
	})

	t.Run("concurrent_slot_exclusivity_and_independent_upstreams", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			svc := &Service{}
			numIDs := rapid.IntRange(2, 6).Draw(t, "numIDs")
			workers := rapid.IntRange(4, 12).Draw(t, "workers")
			rounds := rapid.IntRange(4, 12).Draw(t, "rounds")

			ids := make([]string, numIDs)
			active := make([]atomic.Int32, numIDs)
			for i := range numIDs {
				ids[i] = fmt.Sprintf("up_conc_%d", i)
			}

			// Distinct upstream IDs must be claimable simultaneously without blocking.
			for _, id := range ids {
				if !svc.tryClaimConnectionCheck(id) {
					t.Fatalf("distinct upstream %q blocked by other upstreams", id)
				}
			}
			for _, id := range ids {
				if svc.tryClaimConnectionCheck(id) {
					t.Fatalf("already-claimed upstream %q admitted a second owner", id)
				}
			}
			for _, id := range ids {
				svc.releaseConnectionCheck(id)
			}

			var violation atomic.Bool
			var wg sync.WaitGroup
			for w := range workers {
				wg.Add(1)
				go func(workerIdx int) {
					defer wg.Done()
					for r := range rounds {
						idx := (workerIdx + r) % numIDs
						id := ids[idx]
						if !svc.tryClaimConnectionCheck(id) {
							runtime.Gosched()
							continue
						}
						if cur := active[idx].Add(1); cur != 1 {
							violation.Store(true)
						}
						runtime.Gosched()
						active[idx].Add(-1)
						svc.releaseConnectionCheck(id)
					}
				}(w)
			}
			wg.Wait()

			if violation.Load() {
				t.Fatal("concurrent tryClaimConnectionCheck admitted >1 owner for the same upstreamID")
			}
			svc.connectionChecksMu.Lock()
			remaining := len(svc.connectionChecks)
			svc.connectionChecksMu.Unlock()
			if remaining != 0 {
				t.Fatalf("connectionChecks leaked %d entries after concurrent workers finished", remaining)
			}
		})
	})
}

type propFlightRound struct {
	configID string
	hits     atomic.Int32
	started  chan struct{}
	release  chan struct{}
	canceled chan struct{}
	onceRel  sync.Once
}

func newPropFlightRound(configID string) *propFlightRound {
	return &propFlightRound{
		configID: configID,
		started:  make(chan struct{}, 8),
		release:  make(chan struct{}),
		canceled: make(chan struct{}, 8),
	}
}

func (r *propFlightRound) releaseNow() {
	r.onceRel.Do(func() { close(r.release) })
}

func waitForFlightWaiters(t *rapid.T, svc *Service, toolkit string, want int) {
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		svc.managed.authMu.Lock()
		fl := svc.managed.authFlights[toolkit]
		got := 0
		if fl != nil {
			got = fl.waiters
		}
		svc.managed.authMu.Unlock()
		if got == want {
			return
		}
		runtime.Gosched()
	}
	t.Fatalf("timed out waiting for %d waiters on toolkit %q", want, toolkit)
}

// Regression commits: 6d1d00e96
func TestPropertyAuthConfigFlightDedupAndCancel(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	var currentRound *propFlightRound

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v3.1/auth_configs" || r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}
		mu.Lock()
		round := currentRound
		mu.Unlock()
		if round == nil {
			http.Error(w, "no active round", http.StatusInternalServerError)
			return
		}
		round.hits.Add(1)
		select {
		case round.started <- struct{}{}:
		default:
		}
		select {
		case <-round.release:
			toolkit := r.URL.Query().Get("toolkit_slug")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []any{map[string]any{
					"id":                  round.configID,
					"name":                r.URL.Query().Get("search"),
					"auth_scheme":         "OAUTH2",
					"is_composio_managed": true,
					"status":              "ENABLED",
					"toolkit":             map[string]any{"slug": toolkit},
				}},
				"next_cursor": "",
			})
		case <-r.Context().Done():
			select {
			case round.canceled <- struct{}{}:
			default:
			}
		}
	}))
	defer server.Close()

	client, err := composio.New(composio.Config{
		APIKey:         "key-initial",
		EnvironmentKey: "test",
		BaseURL:        server.URL,
		HTTPClient:     server.Client(),
	})
	if err != nil {
		t.Fatalf("composio.New: %v", err)
	}

	appKeys := []string{"gmail", "slack", "github", "notion", "linear", "outlook", "outlook_calendar", "google_calendar"}
	var iterSeq atomic.Int64

	rapid.Check(t, func(t *rapid.T) {
		iter := iterSeq.Add(1)
		appKey := rapid.SampledFrom(appKeys).Draw(t, "appKey")
		toolkit := toolkitForApp(appKey)
		scenario := rapid.IntRange(0, 2).Draw(t, "scenario") // 0=dedup+partial cancel, 1=cancel all, 2=key rotation mid-flight

		svc := New(nil, nil)
		svc.managed = &managedCatalog{
			client:      client.WithAPIKey(fmt.Sprintf("key-iter-%d", iter)),
			authConfigs: map[string]string{},
			authFlights: map[string]*authConfigFlight{},
		}

		cfgID := fmt.Sprintf("ac_%s_%d", toolkit, iter)
		round := newPropFlightRound(cfgID)
		mu.Lock()
		currentRound = round
		mu.Unlock()
		defer round.releaseNow()

		switch scenario {
		case 0:
			// Shared flight dedup + partial waiter cancellation does not abort survivors.
			totalWaiters := rapid.IntRange(2, 6).Draw(t, "totalWaiters")
			cancelCount := rapid.IntRange(0, totalWaiters-1).Draw(t, "cancelCount")

			type result struct {
				id  string
				err error
			}
			results := make([]result, totalWaiters)
			cancels := make([]context.CancelFunc, totalWaiters)
			ctxs := make([]context.Context, totalWaiters)
			for i := range totalWaiters {
				ctxs[i], cancels[i] = context.WithCancel(context.Background())
				defer cancels[i]()
			}

			var wg sync.WaitGroup
			// Launch waiter 0 first so the flight is created cleanly.
			wg.Add(1)
			go func() {
				defer wg.Done()
				id, callErr := svc.ensureAuthConfig(ctxs[0], appKey)
				results[0] = result{id: id, err: callErr}
			}()
			select {
			case <-round.started:
			case <-time.After(2 * time.Second):
				t.Fatal("flight did not start")
			}
			for i := 1; i < totalWaiters; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					id, callErr := svc.ensureAuthConfig(ctxs[idx], appKey)
					results[idx] = result{id: id, err: callErr}
				}(i)
			}
			waitForFlightWaiters(t, svc, toolkit, totalWaiters)

			// Cancel the chosen subset of waiters (indices totalWaiters-cancelCount .. totalWaiters-1).
			for i := totalWaiters - cancelCount; i < totalWaiters; i++ {
				cancels[i]()
			}
			if cancelCount > 0 {
				waitForFlightWaiters(t, svc, toolkit, totalWaiters-cancelCount)
			}

			round.releaseNow()
			wg.Wait()

			if hits := round.hits.Load(); hits != 1 {
				t.Fatalf("shared flight made %d upstream calls, want 1", hits)
			}
			for i := 0; i < totalWaiters-cancelCount; i++ {
				if results[i].err != nil || results[i].id != cfgID {
					t.Fatalf("surviving waiter %d got (%q, %v), want (%q, nil)", i, results[i].id, results[i].err, cfgID)
				}
			}
			for i := totalWaiters - cancelCount; i < totalWaiters; i++ {
				if !errors.Is(results[i].err, context.Canceled) {
					t.Fatalf("canceled waiter %d err=%v, want context.Canceled", i, results[i].err)
				}
			}
			// Subsequent lookup must hit cache with zero extra upstream requests.
			cachedID, cacheErr := svc.ensureAuthConfig(context.Background(), appKey)
			if cacheErr != nil || cachedID != cfgID || round.hits.Load() != 1 {
				t.Fatalf("post-flight cache miss: id=%q err=%v hits=%d", cachedID, cacheErr, round.hits.Load())
			}

		case 1:
			// Canceling ALL waiters cancels the underlying orphan flight.
			totalWaiters := rapid.IntRange(1, 4).Draw(t, "cancelAllWaiters")
			errs := make([]error, totalWaiters)
			cancels := make([]context.CancelFunc, totalWaiters)
			ctxs := make([]context.Context, totalWaiters)
			for i := range totalWaiters {
				ctxs[i], cancels[i] = context.WithCancel(context.Background())
				defer cancels[i]()
			}
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, errs[0] = svc.ensureAuthConfig(ctxs[0], appKey)
			}()
			select {
			case <-round.started:
			case <-time.After(2 * time.Second):
				t.Fatal("flight did not start")
			}
			for i := 1; i < totalWaiters; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					_, errs[idx] = svc.ensureAuthConfig(ctxs[idx], appKey)
				}(i)
			}
			waitForFlightWaiters(t, svc, toolkit, totalWaiters)

			for _, cancel := range cancels {
				cancel()
			}
			wg.Wait()

			for i, callErr := range errs {
				if !errors.Is(callErr, context.Canceled) {
					t.Fatalf("waiter %d err=%v, want context.Canceled", i, callErr)
				}
			}
			select {
			case <-round.canceled:
			case <-time.After(2 * time.Second):
				t.Fatal("canceling all waiters did not cancel the upstream flight")
			}

		case 2:
			// Key-generation reset mid-flight rejects stale result and never populates new cache.
			totalWaiters := rapid.IntRange(1, 4).Draw(t, "staleWaiters")
			errs := make([]error, totalWaiters)
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, errs[0] = svc.ensureAuthConfig(context.Background(), appKey)
			}()
			select {
			case <-round.started:
			case <-time.After(2 * time.Second):
				t.Fatal("flight did not start")
			}
			for i := 1; i < totalWaiters; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					_, errs[idx] = svc.ensureAuthConfig(context.Background(), appKey)
				}(i)
			}
			waitForFlightWaiters(t, svc, toolkit, totalWaiters)

			svc.setManagedKey(fmt.Sprintf("rotated-key-%d", iter))
			round.releaseNow()
			wg.Wait()

			for i, callErr := range errs {
				if !errors.Is(callErr, ErrUnavailable) {
					t.Fatalf("stale-generation waiter %d err=%v, want ErrUnavailable", i, callErr)
				}
			}
			svc.managed.authMu.Lock()
			leaked := svc.managed.authConfigs[toolkit]
			svc.managed.authMu.Unlock()
			if leaked != "" {
				t.Fatalf("stale-generation flight polluted cache with %q", leaked)
			}

			// A fresh lookup under the new key succeeds and caches the new ID.
			newID := fmt.Sprintf("ac_fresh_%s_%d", toolkit, iter)
			round2 := newPropFlightRound(newID)
			round2.releaseNow()
			mu.Lock()
			currentRound = round2
			mu.Unlock()
			gotID, gotErr := svc.ensureAuthConfig(context.Background(), appKey)
			if gotErr != nil || gotID != newID {
				t.Fatalf("post-rotation lookup got (%q, %v), want (%q, nil)", gotID, gotErr, newID)
			}
		}
	})
}
