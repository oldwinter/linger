package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func allMountedAgentAPIRoutes() []contractRoute {
	a := &App{}
	var all []contractRoute
	all = append(all, a.agentAPIRoutes()...)
	all = append(all, a.agentFileRoutes()...)
	all = append(all, a.localMediaAgentRoutes()...)
	return all
}

func TestReadOnlySweepRoutePolicyMatchesActionPolicyTable(t *testing.T) {
	t.Parallel()

	mounted := allMountedAgentAPIRoutes()
	mountedSet := make(map[string]struct{}, len(mounted))
	for _, r := range mounted {
		key := r.method + " " + r.path
		if _, dup := mountedSet[key]; dup {
			t.Fatalf("duplicate mounted Agent API route %q", key)
		}
		mountedSet[key] = struct{}{}
		if _, ok := agentAPIRoutePolicyTable[key]; !ok {
			t.Errorf("mounted Agent API route %q missing from agentAPIRoutePolicyTable", key)
		}
	}

	policies := agentauth.AllActionPolicies()
	coveredSweepActions := make(map[string]bool)

	for routeKey, entry := range agentAPIRoutePolicyTable {
		if _, ok := mountedSet[routeKey]; !ok {
			t.Errorf("stale route %q in agentAPIRoutePolicyTable is not mounted", routeKey)
		}
		method, path, ok := strings.Cut(routeKey, " ")
		if !ok || path == "" {
			t.Fatalf("malformed route key %q", routeKey)
		}

		allowed := readOnlySweepAllowedRoute(method, path, path)

		// No mutating HTTP verb may ever pass read_only_sweep middleware.
		if allowed && method != http.MethodGet && method != http.MethodPost {
			t.Errorf("route %q with non-GET/POST method %s must never be allowed in read_only_sweep", routeKey, method)
		}

		// Every override or actionless route must document its rationale.
		if (entry.ReadOnlySweepOverride != nil || entry.Action == "") && strings.TrimSpace(entry.OverrideReason) == "" {
			t.Errorf("route %q has override or empty Action without OverrideReason", routeKey)
		}

		if entry.Action == "" {
			continue
		}

		policy, exists := policies[entry.Action]
		if !exists {
			t.Errorf("route %q references unknown action %q not in agentauth.actionPolicyTable", routeKey, entry.Action)
			continue
		}

		// Never allow a positive override on Tier B or Tier C mutations.
		if entry.ReadOnlySweepOverride != nil && *entry.ReadOnlySweepOverride {
			if policy.Tier == agentauth.ActionTierB || policy.Tier == agentauth.ActionTierC {
				t.Errorf("route %q (%s) must never override ReadOnlySweepAllowed to true for %s", routeKey, entry.Action, policy.Tier)
			}
			// Only call_herdr_core uses a handler-level read-only tool allowlist.
			if entry.Action != "call_herdr_core" {
				t.Errorf("route %q (%s) unexpectedly overrides ReadOnlySweepAllowed=true", routeKey, entry.Action)
			}
		}

		if policy.ReadOnlySweepAllowed {
			if allowed {
				coveredSweepActions[entry.Action] = true
			} else if entry.ReadOnlySweepOverride == nil || *entry.ReadOnlySweepOverride {
				t.Errorf("route %q (action %q has ReadOnlySweepAllowed=true) was silently denied by readOnlySweepAllowedRoute", routeKey, entry.Action)
			}
		} else {
			if allowed && entry.Action != "call_herdr_core" {
				t.Errorf("route %q (action %q has ReadOnlySweepAllowed=false) was unexpectedly permitted by readOnlySweepAllowedRoute", routeKey, entry.Action)
			}
		}
	}

	// Every action with ReadOnlySweepAllowed == true in actionPolicyTable must
	// have at least one live Agent API route admitted by readOnlySweepAllowedRoute.
	for action, policy := range policies {
		if policy.ReadOnlySweepAllowed && !coveredSweepActions[action] {
			t.Errorf("action %q has ReadOnlySweepAllowed=true in actionPolicyTable but no permitted route in agentAPIRoutePolicyTable", action)
		}
	}

	// Verify previously drifting Tier A and legacy read routes are now permitted.
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/api/agent/v1/privacy/status"},
		{http.MethodGet, "/api/agent/v1/privacy/savings"},
		{http.MethodGet, "/api/agent/v1/models/status"},
		{http.MethodGet, "/api/agent/v1/models/list"},
		{http.MethodGet, "/api/agent/v1/models/mirror"},
		{http.MethodGet, "/api/agent/v1/models/kit/status"},
		{http.MethodGet, "/api/agent/v1/models/magpie/status"},
		{http.MethodGet, "/api/agent/v1/models/magpie/models"},
		{http.MethodGet, "/api/agent/v1/models/accel"},
		{http.MethodGet, "/api/agent/v1/models/multimodal"},
		{http.MethodGet, "/api/agent/v1/models/custom"},
		{http.MethodPost, "/api/agent/v1/models/custom/probe"},
		{http.MethodGet, "/api/agent/v1/system/status"},
		{http.MethodGet, "/api/agent/v1/local-arena/guard"},
		{http.MethodGet, "/api/agent/v1/routines/trigger-options"},
		{http.MethodPost, "/api/agent/v1/work-items/query"},
		{http.MethodPost, "/api/agent/v1/work-items/get"},
		{http.MethodPost, "/api/agent/v1/agents/avatars/query"},
		{http.MethodPost, "/api/agent/v1/webhooks/check"},
		{http.MethodPost, "/api/agent/v1/meetings/list"},
		{http.MethodPost, "/api/agent/v1/personal-pulse/goals/query"},
	} {
		if !readOnlySweepAllowedRoute(tc.method, tc.path, tc.path) {
			t.Errorf("expected fixed read_only_sweep route %s %s to be allowed", tc.method, tc.path)
		}
	}

	// Verify non-sweep Tier A, Tier B, Tier C, and legacy non-sweep routes fail closed.
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/agent/v1/models/byok/list"},
		{http.MethodPost, "/api/agent/v1/models/byok/test"},
		{http.MethodPost, "/api/agent/v1/models/load"},
		{http.MethodPost, "/api/agent/v1/models/switch"},
		{http.MethodPost, "/api/agent/v1/models/download"},
		{http.MethodPost, "/api/agent/v1/privacy/policy"},
		{http.MethodPost, "/api/agent/v1/privacy/glossary/add"},
		{http.MethodPost, "/api/agent/v1/privacy/vault/clear"},
		{http.MethodPost, "/api/agent/v1/local-arena/debates"},
		{http.MethodPost, "/api/agent/v1/work-items"},
		{http.MethodPost, "/api/agent/v1/work-items/updates"},
		{http.MethodPost, "/api/agent/v1/work-items/transitions"},
		{http.MethodPost, "/api/agent/v1/agents/avatar"},
		{http.MethodPost, "/api/agent/v1/apps/auto-reminders/list"},
		{http.MethodPost, "/api/agent/v1/apps/account"},
		{http.MethodPost, "/api/agent/v1/web/connect"},
		{http.MethodGet, "/api/agent/v1/briefing/latest"},
		{http.MethodPost, "/api/agent/v1/briefing/asr/refresh"},
		{http.MethodPost, "/api/agent/v1/computer/local-media/models"},
		{http.MethodPost, "/api/agent/v1/computer/local-media/images/generations"},
		{http.MethodPost, "/api/agent/v1/computer/local-media/jobs/:jobId"},
		{http.MethodGet, "/api/agent/v1/computer/local-media/artifacts/:artifactId"},
	} {
		if readOnlySweepAllowedRoute(tc.method, tc.path, tc.path) {
			t.Errorf("expected non-sweep route %s %s to be denied", tc.method, tc.path)
		}
	}

	// Feature-specific read-only allowlist slices used by existing test suites
	// must all remain permitted by the unified route policy table.
	for _, slice := range [][]string{
		crewReadOnlyAllowlistRoutes,
		sidebarReadOnlyAllowlistRoutes,
		roomInboxPinsReadOnlyAllowlistRoutes,
		wikiPersonalReadOnlyAllowlistRoutes,
		studioAlchemyWidgetsReadOnlyAllowlistRoutes,
		briefingReadOnlyAllowlistRoutes,
	} {
		for _, routeKey := range slice {
			method, path, _ := strings.Cut(routeKey, " ")
			if !readOnlySweepAllowedRoute(method, path, path) {
				t.Errorf("feature allowlist route %q was denied by readOnlySweepAllowedRoute", routeKey)
			}
		}
	}
}

func TestReadOnlySweepHTTPMiddlewareAllowsFixedTierAAndBlocksTierBCWithoutCards(t *testing.T) {
	t.Parallel()

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	sweepToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_sweep_w1_http",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_agent_1",
		AgentID:            "agent_1",
		RunID:              "la_run_w1_1",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "la_run_w1_1",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}

	pressure := nodeservicesinternal.SystemTelemetryMemoryPressureNormal
	thermal := nodeservicesinternal.SystemTelemetryThermalStateNominal
	freeDisk := int64(120 * 1024 * 1024 * 1024)
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeLocal,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: "localmodels/qwen3-4b:Q4_K_M",
		},
		telemetrySnap: nodeservicesinternal.SystemTelemetrySnapshot{
			Hardware: nodeservicesinternal.SystemTelemetryHardware{
				Memory: nodeservicesinternal.SystemTelemetryMemory{
					TotalBytes:     24 * 1024 * 1024 * 1024,
					UsedBytes:      10 * 1024 * 1024 * 1024,
					MemoryPressure: &pressure,
				},
				Disk:    nodeservicesinternal.SystemTelemetryDisk{FreeBytes: &freeDisk},
				Thermal: nodeservicesinternal.SystemTelemetryThermal{State: &thermal},
			},
			Inference: nodeservicesinternal.SystemTelemetryInference{
				Bottleneck:   nodeservicesinternal.SystemTelemetryBottleneck{Kind: nodeservicesinternal.SystemTelemetryBottleneckHealthy},
				LoadedModels: []nodeservicesinternal.SystemTelemetryLoadedModel{{}},
			},
		},
	}
	engine := httpapi.LocalModelEngineLlamaCpp
	modelsSnap, _ := json.Marshal(storedLocalModelsSnapshot{
		Available: true,
		Models: []httpapi.LocalModel{
			{Id: "qwen3-4b:Q4_K_M", Name: "Qwen3 4B", State: httpapi.LocalModelStateLoaded, Quant: "Q4_K_M", DownloadBytes: 2_600_000_000, ContextTokens: 32768, Fit: httpapi.LocalModelFit("fits"), Engine: &engine},
		},
	})
	application, cards := newW1ATestApp(t, computers, modelsSnap)
	application.signingKey = signingKey
	application.agentAuth = stubCliFacadeAuthorizer{
		auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_1",
				AgentID:        "agent_1",
				AgentActorID:   "actor_agent_1",
				AgentType:      "anotherme",
				SponsorActorID: "actor_sponsor_1",
			},
			SponsorAccountID: "acct_host_1",
			RoomID:           "room_1",
			PolicyMode:       agentcredential.PolicyModeReadOnlySweep,
		},
	}

	router := newAgentAPITargetRouter()
	router.GET("/api/agent/v1/system/status", application.agentAPITarget, application.getAgentSystemStatus)
	router.GET("/api/agent/v1/models/status", application.agentAPITarget, application.getAgentModelsStatus)
	router.GET("/api/agent/v1/privacy/status", application.agentAPITarget, application.getAgentPrivacyStatus)
	router.POST("/api/agent/v1/privacy/glossary/add", application.agentAPITarget, application.addAgentPrivacyGlossaryTerm)
	router.POST("/api/agent/v1/privacy/policy", application.agentAPITarget, application.setAgentPrivacyPolicy)
	router.POST("/api/agent/v1/models/switch", application.agentAPITarget, application.switchAgentModelSource)
	router.POST("/api/agent/v1/models/load", application.agentAPITarget, application.loadAgentModel)

	// 1. Newly fixed Tier A read routes return 200 OK under read_only_sweep.
	for _, path := range []string{
		"/api/agent/v1/system/status",
		"/api/agent/v1/models/status",
		"/api/agent/v1/privacy/status",
	} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+sweepToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s under read_only_sweep got %d, want 200; body=%s", path, rec.Code, rec.Body.String())
		}
	}

	// 2. Tier B and Tier C writes return 403 operation_forbidden at middleware
	// without executing side effects or creating any confirmation card.
	blockedWrites := []struct {
		path string
		body string
	}{
		{"/api/agent/v1/privacy/glossary/add", `{"term":"secret","category":"pii"}`},
		{"/api/agent/v1/privacy/policy", `{"mode":"off","reason":"sweep probe"}`},
		{"/api/agent/v1/models/switch", `{"mode":"subscription","runtime":"claude"}`},
		{"/api/agent/v1/models/load", `{"model_id":"qwen3-4b:Q4_K_M"}`},
	}
	for _, tc := range blockedWrites {
		req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+sweepToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("POST %s under read_only_sweep got %d, want 403; body=%s", tc.path, rec.Code, rec.Body.String())
		}
		var env teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode error envelope for %s: %v", tc.path, err)
		}
		if env.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden {
			t.Fatalf("POST %s error code=%q want %q", tc.path, env.Error.Code, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
		}
	}
	if len(*cards) != 0 {
		t.Fatalf("read_only_sweep blocked writes must not create any confirmation cards, got %d", len(*cards))
	}
	if len(computers.modelActions) != 0 {
		t.Fatalf("read_only_sweep blocked writes must not dispatch model actions, got %d", len(computers.modelActions))
	}
}
