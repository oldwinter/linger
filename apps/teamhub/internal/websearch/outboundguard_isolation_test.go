package websearch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

func TestWebSearchOutboundGuardIsolatesTenantContext1511(t *testing.T) {
	t.Parallel()
	ctxA := WithTenantID(context.Background(), "tenant_A")
	if got := tenantIDFromContext(ctxA); got != "tenant_A" {
		t.Fatalf("tenantIDFromContext = %q, want tenant_A", got)
	}

	now := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.UpdateTenantConfig("tenant_A", outboundguard.Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      1,
		MaxRequestsPerHour:        10,
		ConsecutiveErrorThreshold: 1,
		BaseCooldownSeconds:       600,
		MaxCooldownSeconds:        3600,
	})
	tenantA := tenantIDFromContext(ctxA)
	_ = guard.CheckAndConsume(tenantA, "https://secretcorp.com/docs")
	if res := guard.CheckAndConsume(tenantA, "https://secretcorp.com/docs"); res.Allowed {
		t.Fatalf("expected second tenant_A web open to trip breaker")
	}
	if alertsA := guard.ActiveAlerts("tenant_A"); len(alertsA) != 1 || alertsA[0].Target != "secretcorp.com" {
		t.Fatalf("expected tenant_A alert for secretcorp.com, got %+v", alertsA)
	}
	if alertsB := guard.ActiveAlerts("tenant_B"); len(alertsB) != 0 {
		t.Fatalf("tenant_B must never see tenant_A websearch domain alerts: %+v", alertsB)
	}
}

func TestRunRustXNGEnforcesOutboundGuard(t *testing.T) {
	t.Parallel()
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		results := make([]map[string]any, 0, 6)
		for i := range 6 {
			results = append(results, map[string]any{
				"title":   fmt.Sprintf("Result %d", i),
				"url":     fmt.Sprintf("https://example-%d.org/page", i),
				"content": "Useful snippet content for RustXNG quality gate verification.",
				"engine":  "duckduckgo",
			})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"results": results})
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 18, 2, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.UpdateTenantConfig("tenant_A", outboundguard.Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      1,
		MaxRequestsPerHour:        10,
		ConsecutiveErrorThreshold: 2,
		BaseCooldownSeconds:       60,
		MaxCooldownSeconds:        300,
	})

	svc := New(nil, nil, Endpoints{RustXNG: srv.URL, Client: srv.Client()}, nil)
	svc.SetOutboundGuard(guard)

	ctxA := WithTenantID(context.Background(), "tenant_A")
	out, passed, err := svc.RunRustXNG(ctxA, Request{Command: CommandSearch, Query: "first query", Limit: 6})
	if err != nil || !passed || len(out.Results) < 5 {
		t.Fatalf("first RunRustXNG = (passed=%v, len=%d, err=%v), want passed with >=5 results", passed, len(out.Results), err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 RustXNG request, got %d", hits.Load())
	}

	_, passed, err = svc.RunRustXNG(ctxA, Request{Command: CommandSearch, Query: "second distinct query", Limit: 6})
	var failure *Failure
	if passed || !errors.As(err, &failure) || failure.Code != CodeRateLimited {
		t.Fatalf("second RunRustXNG = (passed=%v, err=%v), want CodeRateLimited", passed, err)
	}
	if hits.Load() != 1 {
		t.Fatalf("rate-limited tenant_A request must not reach RustXNG sidecar (hits=%d)", hits.Load())
	}

	// Another tenant stays isolated and can still dispatch.
	ctxB := WithTenantID(context.Background(), "tenant_B")
	if _, passedB, errB := svc.RunRustXNG(ctxB, Request{Command: CommandSearch, Query: "tenant b query", Limit: 6}); errB != nil || !passedB {
		t.Fatalf("tenant_B RunRustXNG = (passed=%v, err=%v), want passed", passedB, errB)
	}
	if hits.Load() != 2 {
		t.Fatalf("expected tenant_B request to reach RustXNG (hits=%d)", hits.Load())
	}
}

func TestWebSearchHalfOpenProbeReleasedOnCancelAndErrors(t *testing.T) {
	t.Parallel()

	newHalfOpenGuard := func(target string) (*outboundguard.Service, *time.Time) {
		now := time.Date(2026, 12, 26, 22, 0, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		// Three consecutive 429s open the websearch bucket with a 30s cooldown.
		for range 3 {
			_ = guard.RecordOutcome("tenant_ws", target, http.StatusTooManyRequests, 30*time.Second)
		}
		if peek := guard.Peek("tenant_ws", target); peek.Allowed {
			t.Fatalf("expected %s open before cooldown", target)
		}
		now = now.Add(30 * time.Second)
		return guard, &now
	}

	t.Run("runSingleBackend releases half_open probe on context.Canceled", func(t *testing.T) {
		t.Parallel()
		const target = outboundguard.WebSearchTargetPrefix + string(Tavily)
		guard, _ := newHalfOpenGuard(target)

		inFlight := make(chan struct{}, 1)
		releaseHandler := make(chan struct{})
		var firstHit atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if firstHit.CompareAndSwap(false, true) {
				inFlight <- struct{}{}
				select {
				case <-r.Context().Done():
				case <-releaseHandler:
				}
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"results": []map[string]any{
					{"title": "Recovered", "url": "https://example.org/ok", "content": "ok"},
				},
			})
		}))
		defer srv.Close()
		defer close(releaseHandler)

		svc := New(nil, nil, Endpoints{Tavily: srv.URL, Client: srv.Client()}, nil)
		svc.SetOutboundGuard(guard)
		ring := keyring{Tavily: {key: "tvly-key", state: "verified"}}

		cancelCtx, cancel := context.WithCancel(WithTenantID(context.Background(), "tenant_ws"))
		go func() {
			<-inFlight
			cancel()
		}()
		if _, err := svc.runSingleBackend(cancelCtx, ring, Tavily, false, Request{Command: CommandSearch, Query: "canceled", Limit: 5}); err == nil {
			t.Fatal("expected canceled search error")
		}

		// Probe MUST be released immediately (NOT wedged for 60s): immediate next call runs and closes circuit.
		if peek := guard.Peek("tenant_ws", target); !peek.Allowed {
			t.Fatalf("half_open probe leaked after context.Canceled: %+v", peek)
		}
		out, err := svc.runSingleBackend(WithTenantID(context.Background(), "tenant_ws"), ring, Tavily, false, Request{Command: CommandSearch, Query: "retry", Limit: 5})
		if err != nil || len(out.Results) != 1 {
			t.Fatalf("expected immediate retry to succeed and close circuit, out=%+v err=%v", out, err)
		}
		if states := guard.TargetStates("tenant_ws"); len(states) != 1 || states[0].State != "closed" {
			t.Fatalf("expected circuit closed after successful recovery probe, got %+v", states)
		}
	})

	t.Run("runSingleBackend releases half_open probe on CodeProviderUnavailable", func(t *testing.T) {
		t.Parallel()
		const target = outboundguard.WebSearchTargetPrefix + string(Tavily)
		guard, _ := newHalfOpenGuard(target)

		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if calls.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"results": []map[string]any{
					{"title": "Recovered", "url": "https://example.org/ok", "content": "ok"},
				},
			})
		}))
		defer srv.Close()

		svc := New(nil, nil, Endpoints{Tavily: srv.URL, Client: srv.Client()}, nil)
		svc.SetOutboundGuard(guard)
		ring := keyring{Tavily: {key: "tvly-key", state: "verified"}}

		_, err := svc.runSingleBackend(WithTenantID(context.Background(), "tenant_ws"), ring, Tavily, false, Request{Command: CommandSearch, Query: "unavailable"})
		var failure *Failure
		if !errors.As(err, &failure) || failure.Code != CodeProviderUnavailable {
			t.Fatalf("expected CodeProviderUnavailable, got %v", err)
		}
		if peek := guard.Peek("tenant_ws", target); !peek.Allowed {
			t.Fatalf("half_open probe leaked after CodeProviderUnavailable: %+v", peek)
		}
		if _, err := svc.runSingleBackend(WithTenantID(context.Background(), "tenant_ws"), ring, Tavily, false, Request{Command: CommandSearch, Query: "retry", Limit: 5}); err != nil {
			t.Fatalf("expected immediate re-probe after CodeProviderUnavailable to succeed, got %v", err)
		}
	})

	t.Run("runSingleBackend releases half_open probe on non-Failure error", func(t *testing.T) {
		t.Parallel()
		const target = outboundguard.WebSearchTargetPrefix + string(Tavily)
		guard, _ := newHalfOpenGuard(target)

		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"results": []map[string]any{
					{"title": "Recovered", "url": "https://example.org/ok", "content": "ok"},
				},
			})
		}))
		defer srv.Close()

		client := &http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if calls.Add(1) == 1 {
					return nil, errors.New("simulated non-failure transport error")
				}
				return srv.Client().Transport.RoundTrip(req)
			}),
		}
		svc := New(nil, nil, Endpoints{Tavily: srv.URL, Client: client}, nil)
		svc.SetOutboundGuard(guard)
		ring := keyring{Tavily: {key: "tvly-key", state: "verified"}}

		_, err := svc.runSingleBackend(WithTenantID(context.Background(), "tenant_ws"), ring, Tavily, false, Request{Command: CommandSearch, Query: "nonfailure"})
		if err == nil {
			t.Fatal("expected error on first transport failure")
		}
		if peek := guard.Peek("tenant_ws", target); !peek.Allowed {
			t.Fatalf("half_open probe leaked after non-Failure error: %+v", peek)
		}
		if _, err := svc.runSingleBackend(WithTenantID(context.Background(), "tenant_ws"), ring, Tavily, false, Request{Command: CommandSearch, Query: "retry", Limit: 5}); err != nil {
			t.Fatalf("expected immediate re-probe after transport error to succeed, got %v", err)
		}
	})

	t.Run("RunRustXNG releases half_open probe on context.Canceled", func(t *testing.T) {
		t.Parallel()
		const target = outboundguard.WebSearchTargetPrefix + string(RustXNG)
		guard, _ := newHalfOpenGuard(target)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			results := make([]map[string]any, 0, 6)
			for i := range 6 {
				results = append(results, map[string]any{
					"title":   fmt.Sprintf("Result %d", i),
					"url":     fmt.Sprintf("https://recover-%d.org/page", i),
					"content": "Recovered RustXNG search result snippet.",
					"engine":  "duckduckgo",
				})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"results": results})
		}))
		defer srv.Close()

		svc := New(nil, nil, Endpoints{RustXNG: srv.URL, Client: srv.Client()}, nil)
		svc.SetOutboundGuard(guard)

		cancelCtx, cancel := context.WithCancel(WithTenantID(context.Background(), "tenant_ws"))
		cancel()
		_, _, _ = svc.RunRustXNG(cancelCtx, Request{Command: CommandSearch, Query: "canceled rustxng", Limit: 6})

		if peek := guard.Peek("tenant_ws", target); !peek.Allowed {
			t.Fatalf("RunRustXNG half_open probe leaked after cancel: %+v", peek)
		}
		out, passed, err := svc.RunRustXNG(WithTenantID(context.Background(), "tenant_ws"), Request{Command: CommandSearch, Query: "retry rustxng", Limit: 6})
		if err != nil || !passed || len(out.Results) < 5 {
			t.Fatalf("expected immediate RunRustXNG re-probe to succeed, passed=%v len=%d err=%v", passed, len(out.Results), err)
		}
	})
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}
