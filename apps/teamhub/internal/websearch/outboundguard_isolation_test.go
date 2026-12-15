package websearch

import (
	"context"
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
