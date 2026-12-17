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
