package app

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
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

func TestAutoReviewOutboundGuardRBACPartialPatchAndZeroBypass1511(t *testing.T) {
	now := time.Date(2026, 12, 15, 11, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.UpdateTenantConfig("tenant_space", outboundguard.Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      5,
		MaxRequestsPerHour:        20,
		ConsecutiveErrorThreshold: 2,
		BaseCooldownSeconds:       600,
		MaxCooldownSeconds:        3600,
	})
	_ = guard.RecordOutcome("tenant_space", "https://api.stripe.com/v1", 429, time.Minute)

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
		cfg:           config.Config{Enterprise: config.EnterpriseConfig{Mode: true}},
		outboundGuard: guard,
	}
	params := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_1"},
	}

	setRole := func(c *gin.Context, role string) {
		p := currentPrincipal(c)
		p.OrgRole = role
		c.Set(principalKey, p)
	}

	// 1. Enterprise RoleMember / RoleAuditor CANNOT mutate tenant-wide circuit breaker config or reset it.
	for _, role := range []string{ent.RoleMember, ent.RoleAuditor} {
		cPatch, recPatch := localAiTestContext(
			http.MethodPatch,
			"/v0/tenants/tenant_space/local-computers/comp_1/autoreview/config",
			map[string]any{"circuit_breaker": map[string]any{"max_requests_per_minute": 0, "max_cooldown_seconds": 10000000000}},
			params,
		)
		setRole(cPatch, role)
		application.updateAutoReviewConfig(cPatch)
		if recPatch.Code != http.StatusForbidden {
			t.Fatalf("role %s PATCH circuit_breaker status=%d want 403 body=%s", role, recPatch.Code, recPatch.Body.String())
		}

		cReset, recReset := localAiTestContext(
			http.MethodPost,
			"/v0/tenants/tenant_space/local-computers/comp_1/autoreview/circuit-breaker/reset",
			map[string]any{"target": "stripe.com"},
			params,
		)
		setRole(cReset, role)
		application.resetAutoReviewCircuitBreaker(cReset)
		if recReset.Code != http.StatusForbidden {
			t.Fatalf("role %s POST circuit-breaker/reset status=%d want 403 body=%s", role, recReset.Code, recReset.Body.String())
		}
	}
	if cfg := guard.GetTenantConfig("tenant_space"); cfg.MaxRequestsPerMinute != 5 {
		t.Fatalf("tenant_space config mutated by non-admin: %+v", cfg)
	}
	if alerts := guard.ActiveAlerts("tenant_space"); len(alerts) != 1 || alerts[0].Target != "stripe.com" {
		t.Fatalf("tenant_space alert cleared by non-admin: %+v", alerts)
	}

	// 2. Benign partial PATCH without circuit_breaker succeeds for RoleMember without overwriting outboundGuard.
	cBenign, recBenign := localAiTestContext(
		http.MethodPatch,
		"/v0/tenants/tenant_space/local-computers/comp_1/autoreview/config",
		map[string]any{"local_model": map[string]any{"timeout_ms": 2000}},
		params,
	)
	setRole(cBenign, ent.RoleMember)
	application.updateAutoReviewConfig(cBenign)
	if recBenign.Code != http.StatusOK {
		t.Fatalf("RoleMember benign local_model PATCH status=%d want 200 body=%s", recBenign.Code, recBenign.Body.String())
	}

	// 3. Enterprise Admin PATCH with huge max_cooldown_seconds clamps safely against int64 overflow.
	cAdmin, recAdmin := localAiTestContext(
		http.MethodPatch,
		"/v0/tenants/tenant_space/local-computers/comp_1/autoreview/config",
		map[string]any{"circuit_breaker": map[string]any{"max_cooldown_seconds": 10000000000}},
		params,
	)
	setRole(cAdmin, ent.RoleAdmin)
	application.updateAutoReviewConfig(cAdmin)
	if recAdmin.Code != http.StatusOK {
		t.Fatalf("RoleAdmin PATCH status=%d want 200 body=%s", recAdmin.Code, recAdmin.Body.String())
	}
	if cfg := guard.GetTenantConfig("tenant_space"); cfg.MaxCooldownSeconds != outboundguard.MaxAllowedCooldownSeconds {
		t.Fatalf("expected MaxCooldownSeconds clamped to %d, got %+v", outboundguard.MaxAllowedCooldownSeconds, cfg)
	}

	// 4. Enterprise ceiling validation: partial PATCH succeeds under MaxOutboundRPM=5, while explicit 0 cannot bypass ceiling.
	lock := policy.NormalizeAutoReviewLock(policy.AutoReviewLock{
		Locked:               true,
		MaxOutboundRPM:       5,
		MaxOutboundRPH:       20,
		MaxConsecutiveErrors: 2,
	})
	clamped := clampOutboundConfigWithEnterpriseLock(outboundguard.DefaultConfig(), lock)
	if err := policy.ValidateAutoReviewConfigUpdate(lock, true, true, clamped.Enabled, clamped.MaxRequestsPerMinute, clamped.MaxRequestsPerHour, clamped.ConsecutiveErrorThreshold); err != nil {
		t.Fatalf("benign partial PATCH under MaxOutboundRPM=5 must not false-positive POLICY_LOCKED: %v", err)
	}
	zeroAttempt := clamped
	zeroAttempt.MaxRequestsPerMinute = 0
	normalizedZero := outboundguard.NormalizeConfig(zeroAttempt)
	if err := policy.ValidateAutoReviewConfigUpdate(lock, true, true, normalizedZero.Enabled, normalizedZero.MaxRequestsPerMinute, normalizedZero.MaxRequestsPerHour, normalizedZero.ConsecutiveErrorThreshold); err == nil {
		t.Fatalf("passing max_requests_per_minute=0 under ceiling 5 must be rejected after normalization (got RPM=%d)", normalizedZero.MaxRequestsPerMinute)
	}
	if err := policy.ValidateAutoReviewConfigUpdate(lock, true, true, true, 0, 10, 1); err == nil {
		t.Fatalf("direct ValidateAutoReviewConfigUpdate(maxRPM=0) under ceiling 5 must be rejected")
	}
}
