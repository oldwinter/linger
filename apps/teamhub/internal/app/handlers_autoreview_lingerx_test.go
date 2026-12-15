package app

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

func TestAutoReviewHandlersMergeOutboundGuardAndManualReset(t *testing.T) {
	now := time.Date(2026, 12, 15, 11, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.UpdateTenantConfig("tenant_space", outboundguard.Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      1,
		MaxRequestsPerHour:        10,
		ConsecutiveErrorThreshold: 2,
		BaseCooldownSeconds:       900,
		MaxCooldownSeconds:        3600,
	})
	_ = guard.CheckAndConsume("tenant_space", "https://api.resy.com/4/find")
	if res := guard.CheckAndConsume("tenant_space", "https://api.resy.com/4/find"); res.Allowed {
		t.Fatalf("expected second request in minute to trip resy.com breaker")
	}

	origLookup := lookupLocalAiComputer
	t.Cleanup(func() { lookupLocalAiComputer = origLookup })
	lookupLocalAiComputer = func(_ context.Context, _ *App, computerID string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{
			ComputerID: computerID,
			Status:     "offline",
			Owner: agentruntimestate.LocalComputerOwner{
				TenantID:     "tenant_space",
				OwnerActorID: "actor_alice",
			},
		}, nil
	}

	application := &App{
		outboundGuard: guard,
	}

	params := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_1"},
	}

	// GET overview merges active TeamHub outbound guard alert for resy.com even when computer is offline.
	c, rec := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview", nil, params)
	application.getAutoReviewOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET autoreview status=%d body=%s", rec.Code, rec.Body.String())
	}
	var overview struct {
		ComputerID           string                `json:"computer_id"`
		CircuitBreakerAlerts []outboundguard.Alert `json:"circuit_breaker_alerts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &overview); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	if overview.ComputerID != "comp_1" || len(overview.CircuitBreakerAlerts) != 1 || overview.CircuitBreakerAlerts[0].Target != "resy.com" {
		t.Fatalf("expected resy.com alert in overview, got %+v", overview)
	}

	// POST manual reset clears resy.com alert.
	cReset, recReset := localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_1/autoreview/circuit-breaker/reset",
		map[string]any{"target": "resy.com"},
		params,
	)
	application.resetAutoReviewCircuitBreaker(cReset)
	if recReset.Code != http.StatusOK {
		t.Fatalf("POST breaker reset status=%d body=%s", recReset.Code, recReset.Body.String())
	}
	var resetResp struct {
		Cleared              int                   `json:"cleared"`
		CircuitBreakerAlerts []outboundguard.Alert `json:"circuit_breaker_alerts"`
	}
	if err := json.Unmarshal(recReset.Body.Bytes(), &resetResp); err != nil {
		t.Fatalf("decode reset response: %v", err)
	}
	if resetResp.Cleared != 1 || len(resetResp.CircuitBreakerAlerts) != 0 {
		t.Fatalf("expected 1 cleared and 0 remaining alerts, got %+v", resetResp)
	}

	// POST autonomy revoke with NUL byte or control chars MUST return 400 INVALID_REQUEST (never 200).
	for _, badCat := range []string{"shell\x00evil", "shell\nevil", ""} {
		cRevoke, recRevoke := localAiTestContext(
			http.MethodPost,
			"/v0/tenants/tenant_space/local-computers/comp_1/autoreview/autonomy/revoke",
			map[string]any{"category": badCat},
			params,
		)
		application.revokeAutoReviewAutonomy(cRevoke)
		if recRevoke.Code != http.StatusBadRequest {
			t.Fatalf("POST autonomy revoke (%q) status=%d want 400 body=%s", badCat, recRevoke.Code, recRevoke.Body.String())
		}
	}
}
