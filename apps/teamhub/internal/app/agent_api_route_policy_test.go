package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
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
		{http.MethodGet, "/api/agent/v1/brief/today"},
		{http.MethodGet, "/api/agent/v1/rooms/:roomId/catchup"},
		{http.MethodGet, "/api/agent/v1/library/gallery"},
		{http.MethodGet, "/api/agent/v1/meetings/memo"},
		{http.MethodGet, "/api/agent/v1/meetings/transcript"},
		{http.MethodGet, "/api/agent/v1/meetings/preferences"},
		{http.MethodGet, "/api/agent/v1/meetings/templates"},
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
		{http.MethodPost, "/api/agent/v1/library/gallery/hide"},
		{http.MethodPost, "/api/agent/v1/library/gallery/restore"},
		{http.MethodPost, "/api/agent/v1/library/gallery/restore-all"},
		{http.MethodPost, "/api/agent/v1/library/gallery/clear"},
		{http.MethodPost, "/api/agent/v1/meetings/memo"},
		{http.MethodPost, "/api/agent/v1/meetings/transcript/edits"},
		{http.MethodPost, "/api/agent/v1/meetings/speakers/set"},
		{http.MethodPost, "/api/agent/v1/meetings/speakers/delete"},
		{http.MethodPost, "/api/agent/v1/meetings/hide"},
		{http.MethodPut, "/api/agent/v1/meetings/preferences"},
		{http.MethodPost, "/api/agent/v1/meetings/templates"},
		{http.MethodPatch, "/api/agent/v1/meetings/templates/:templateId"},
		{http.MethodDelete, "/api/agent/v1/meetings/templates/:templateId"},
		{http.MethodPut, "/api/agent/v1/meetings/templates/:templateId/favorite"},
		{http.MethodPut, "/api/agent/v1/meetings/series-defaults/:calendarSeriesId"},
		{http.MethodDelete, "/api/agent/v1/meetings/series-defaults/:calendarSeriesId"},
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
		libraryGalleryReadOnlyAllowlistRoutes,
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

func TestReadOnlySweepPrivacyStatusAndSavingsAvoidMutations(t *testing.T) {
	t.Parallel()

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	signToken := func(jti, contextKind, mode string) string {
		t.Helper()
		tok, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
			JTI:                "run_token_" + jti,
			TenantID:           "tenant_1",
			AgentActorID:       "actor_agent_1",
			AgentID:            "agent_1",
			RunID:              "run_" + jti,
			ContextKind:        contextKind,
			ContextID:          "ctx_" + jti,
			PolicyMode:         mode,
			AssignmentRevision: 1,
			IAT:                now.Unix(),
			EXP:                now.Add(10 * time.Minute).Unix(),
		})
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	sweepToken := signToken("sweep_privacy_1", agentcredential.ContextKindLookAround, agentcredential.PolicyModeReadOnlySweep)
	defaultToken := signToken("default_privacy_1", agentcredential.ContextKindRoom, agentcredential.PolicyModeDefault)

	var (
		mu              sync.Mutex
		daemonActions   []string
		overviewQueries []string
	)
	fakeNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/internal/v1/hybrid-router/overview" {
			mu.Lock()
			overviewQueries = append(overviewQueries, r.URL.RawQuery)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"savings": map[string]any{
					"monthKey":                "2026-12",
					"referenceModelId":        "gpt-5",
					"month_saved_usd":         12.5,
					"total_saved_tokens":      42000,
					"local_offload_ratio_pct": 75.0,
					"month_cloud_spent_usd":   3.25,
					"total_local_calls":       15,
					"total_cloud_calls":       5,
					"total_escalated_calls":   1,
				},
				"pricing_models": []map[string]any{
					{
						"modelId":             "gpt-5",
						"displayName":         "GPT-5",
						"inputUsdPerMillion":  1.25,
						"outputUsdPerMillion": 10.0,
					},
				},
			})
			return
		}
		if strings.HasSuffix(r.URL.Path, "/local-ai-control") {
			var body struct {
				Action string `json:"action"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			daemonActions = append(daemonActions, body.Action)
			mu.Unlock()
			if body.Action == "airlock_status" {
				// Intentionally return drifted daemon policy & glossary so
				// non-sweep triggers reconcileDaemonAirlockConfig while
				// read_only_sweep must skip reconciliation completely.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"result": map[string]any{
						"policy": map[string]any{
							"mode":                       "standard",
							"block_categories":           []string{},
							"max_high_risk_before_block": 5,
							"local_classifier_enabled":   false,
							"classifier_engine":          "l1_only",
						},
						"glossary": []any{},
						"pending_decisions": []map[string]any{
							{"id": "dec_pending_1"},
						},
						"session_audit": map[string]any{
							"total_requests":      9,
							"pseudonymized_count": 4,
							"blocked_count":       1,
							"allowed_count":       4,
							"total_masked":        6,
							"total_rehydrated":    6,
						},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"ok": true}})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer fakeNodeServices.Close()

	application, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	application.signingKey = signingKey
	application.cfg.NodeServicesURL = fakeNodeServices.URL
	application.cfg.NodeServicesInternalToken = "test-internal-token"

	// Seed drifted policy, glossary, and reference_model_id in TeamHub state.
	cfg, err := application.localAiLab.GetPrivacyRouterConfig(context.Background(), "tenant_1", "lc_test_1")
	if err != nil {
		t.Fatal(err)
	}
	cfg.Policy.Mode = "strict"
	cfg.Glossary = []localailab.GlossaryEntry{{Term: "ProjectApollo", Category: "project_code"}}
	cfg.ReferenceModelID = "claude-sonnet-4-6"
	if _, err := application.localAiLab.SavePrivacyRouterConfig(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}

	var currentPolicyMode string
	application.agentAuth = &fakeMcpContextService{
		authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
			return agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
				SponsorAccountID: "acct_host_1",
				RoomID:           "room_1",
				PolicyMode:       currentPolicyMode,
			}, nil
		},
	}

	router := newAgentAPITargetRouter()
	router.GET("/api/agent/v1/privacy/status", application.agentAPITarget, application.getAgentPrivacyStatus)
	router.GET("/api/agent/v1/privacy/savings", application.agentAPITarget, application.getAgentPrivacySavings)

	// 1. Under read_only_sweep: privacy/status returns 200 and dispatches ONLY
	// airlock_status (zero update_policy / update_glossary / update_org_policy writes).
	currentPolicyMode = agentcredential.PolicyModeReadOnlySweep
	statusReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/privacy/status", nil)
	statusReq.Header.Set("Authorization", "Bearer "+sweepToken)
	statusRec := httptest.NewRecorder()
	router.ServeHTTP(statusRec, statusReq)
	if statusRec.Code != http.StatusOK {
		t.Fatalf("sweep privacy/status code=%d want 200; body=%s", statusRec.Code, statusRec.Body.String())
	}
	var statusResp teamhubagentapi.AgentPrivacyStatusResponse
	if err := json.Unmarshal(statusRec.Body.Bytes(), &statusResp); err != nil {
		t.Fatal(err)
	}
	if statusResp.PendingDecisionCount != 1 || statusResp.SessionAudit.TotalRequests != 9 || statusResp.GlossaryCount != 1 {
		t.Fatalf("unexpected sweep privacy/status response: %+v", statusResp)
	}
	mu.Lock()
	gotSweepActions := append([]string(nil), daemonActions...)
	daemonActions = nil
	mu.Unlock()
	if len(gotSweepActions) != 1 || gotSweepActions[0] != "airlock_status" {
		t.Fatalf("read_only_sweep privacy/status dispatched actions=%v, want [airlock_status] only", gotSweepActions)
	}

	// 2. Under read_only_sweep: privacy/savings returns 200 and calls
	// /internal/v1/hybrid-router/overview WITHOUT reference_model_id query param.
	savingsReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/privacy/savings", nil)
	savingsReq.Header.Set("Authorization", "Bearer "+sweepToken)
	savingsRec := httptest.NewRecorder()
	router.ServeHTTP(savingsRec, savingsReq)
	if savingsRec.Code != http.StatusOK {
		t.Fatalf("sweep privacy/savings code=%d want 200; body=%s", savingsRec.Code, savingsRec.Body.String())
	}
	var savingsResp teamhubagentapi.AgentPrivacySavingsResponse
	if err := json.Unmarshal(savingsRec.Body.Bytes(), &savingsResp); err != nil {
		t.Fatal(err)
	}
	if savingsResp.TotalSavedTokens != 42000 || savingsResp.ReferenceModelId != "gpt-5" || len(savingsResp.PricingModels) != 1 {
		t.Fatalf("unexpected sweep privacy/savings response: %+v", savingsResp)
	}
	mu.Lock()
	gotSweepQueries := append([]string(nil), overviewQueries...)
	overviewQueries = nil
	mu.Unlock()
	if len(gotSweepQueries) != 1 || gotSweepQueries[0] != "" {
		t.Fatalf("read_only_sweep privacy/savings queries=%q, want single empty query (no reference_model_id)", gotSweepQueries)
	}

	// 3. Control check under PolicyModeDefault: privacy/status still reconciles
	// drifted daemon airlock state, and privacy/savings still passes reference_model_id.
	currentPolicyMode = agentcredential.PolicyModeDefault
	defaultStatusReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/privacy/status", nil)
	defaultStatusReq.Header.Set("Authorization", "Bearer "+defaultToken)
	defaultStatusRec := httptest.NewRecorder()
	router.ServeHTTP(defaultStatusRec, defaultStatusReq)
	if defaultStatusRec.Code != http.StatusOK {
		t.Fatalf("default privacy/status code=%d want 200; body=%s", defaultStatusRec.Code, defaultStatusRec.Body.String())
	}
	mu.Lock()
	gotDefaultActions := append([]string(nil), daemonActions...)
	mu.Unlock()
	if len(gotDefaultActions) < 2 || gotDefaultActions[0] != "airlock_status" {
		t.Fatalf("default privacy/status expected drift reconciliation actions after airlock_status, got %v", gotDefaultActions)
	}

	defaultSavingsReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/privacy/savings", nil)
	defaultSavingsReq.Header.Set("Authorization", "Bearer "+defaultToken)
	defaultSavingsRec := httptest.NewRecorder()
	router.ServeHTTP(defaultSavingsRec, defaultSavingsReq)
	if defaultSavingsRec.Code != http.StatusOK {
		t.Fatalf("default privacy/savings code=%d want 200; body=%s", defaultSavingsRec.Code, defaultSavingsRec.Body.String())
	}
	mu.Lock()
	gotDefaultQueries := append([]string(nil), overviewQueries...)
	mu.Unlock()
	if len(gotDefaultQueries) != 1 || gotDefaultQueries[0] != "reference_model_id=claude-sonnet-4-6" {
		t.Fatalf("default privacy/savings queries=%q, want [reference_model_id=claude-sonnet-4-6]", gotDefaultQueries)
	}
}

type legacySweepAwareAuthorizer struct {
	auth               agentauth.Authorization
	activeSweep        atomic.Bool
	sweepCheckErr      error
	sweepCheckCalls    atomic.Int64
	authorizeCalls     atomic.Int64
	allowRouteOverride bool
}

func (s *legacySweepAwareAuthorizer) IsLegacyReadOnlySweep(_ context.Context, token string) (bool, error) {
	if !strings.HasPrefix(token, "th_agent_") {
		return false, nil
	}
	s.sweepCheckCalls.Add(1)
	if s.sweepCheckErr != nil {
		return false, s.sweepCheckErr
	}
	return s.activeSweep.Load(), nil
}

func (s *legacySweepAwareAuthorizer) Authorize(ctx context.Context, _ string, action string) (agentauth.Authorization, error) {
	s.authorizeCalls.Add(1)
	auth := s.auth
	if s.activeSweep.Load() {
		auth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	} else {
		auth.PolicyMode = agentcredential.PolicyModeDefault
	}
	if auth.IsReadOnlySweep() && !s.allowRouteOverride && !agentauth.ReadOnlySweepAllowedAction(ctx, action) {
		return agentauth.Authorization{}, agentauth.ErrReadOnlySweepForbidden
	}
	return auth, nil
}

func (s *legacySweepAwareAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token, action string) (agentauth.Authorization, error) {
	return s.Authorize(ctx, token, action)
}

func TestIssue2688LegacyTokenReadOnlySweepRouteParity(t *testing.T) {
	t.Parallel()

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	sweepRunToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_sweep_2688",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_agent_1",
		AgentID:            "agent_1",
		RunID:              "la_run_2688",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "la_run_2688",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	legacyToken := "th_agent_" + strings.Repeat("b", 43)

	pressure := nodeservicesinternal.SystemTelemetryMemoryPressureNormal
	thermal := nodeservicesinternal.SystemTelemetryThermalStateNominal
	freeDisk := int64(120 * 1024 * 1024 * 1024)
	computers := &fakeW1AComputers{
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

	var (
		accountListCalls   atomic.Int64
		decisionCardCalls  atomic.Int64
		localMediaCalls    atomic.Int64
		autoReminderCalled atomic.Int64
	)

	application, _ := newW1ATestApp(t, computers, nil)
	application.signingKey = signingKey
	application.logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	application.externalSources = externalsource.New(nil, nil)
	application.webSearch = websearch.New(nil, nil, websearch.Endpoints{}, nil)
	application.connectorAccountList = func(_ context.Context, _ string) ([]agentconnectedapps.ConnectedApp, error) {
		accountListCalls.Add(1)
		return []agentconnectedapps.ConnectedApp{
			{
				ConnectionID: "external_connection_feishu_1",
				AppKey:       externalsource.FeishuMailAppKey,
				DisplayName:  "Feishu Mail",
				Identity:     "alice@example.com",
			},
		}, nil
	}
	application.connectorCreateDecision = func(_ context.Context, _, _, _ string, _ []byte, _ typedcard.DecisionCommand) (typedcard.CreateResult, error) {
		decisionCardCalls.Add(1)
		return typedcard.CreateResult{DecisionID: "dec_2688", MessageID: "msg_2688"}, nil
	}
	application.localMediaPlacement = func(_ context.Context, _, _ string) (string, string, error) {
		localMediaCalls.Add(1)
		return "comp_1", "actor_sponsor_1", nil
	}

	baseAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "actor_sponsor_1",
		},
		SponsorAccountID: "acct_host_1",
		RoomID:           "room_1",
	}
	authz := &legacySweepAwareAuthorizer{auth: baseAuth}
	application.agentAuth = authz

	router := newAgentAPITargetRouter()
	router.POST("/api/agent/v1/apps/mail-body", application.agentAPITarget, application.prepareConnectorMailBody)
	router.POST("/api/agent/v1/apps/notion-body", application.agentAPITarget, application.prepareConnectorNotionBody)
	router.POST("/api/agent/v1/apps/account", application.agentAPITarget, application.resolveConnectorAccount)
	router.POST("/api/agent/v1/web/connect", application.agentAPITarget, application.connectAgentWebBackend)
	router.POST("/api/agent/v1/apps/auto-reminders/list", application.agentAPITarget, func(c *gin.Context) {
		autoReminderCalled.Add(1)
		application.listConnectorAutoReminders(c)
	})
	router.POST("/api/agent/v1/computer/local-media/models", application.agentAPITarget, application.listAgentLocalMediaModels)
	router.POST("/api/agent/v1/computer/local-media/images/generations", application.agentAPITarget, application.generateAgentLocalMediaImage)
	router.POST("/api/agent/v1/computer/local-media/jobs/:jobId", application.agentAPITarget, application.getAgentLocalMediaJob)
	router.GET("/api/agent/v1/computer/local-media/artifacts/:artifactId", application.agentAPITarget, application.downloadAgentLocalMediaArtifact)
	router.POST("/api/agent/v1/computer/progress-screenshot", application.agentAPITarget, application.postAgentComputerProgressScreenshot)
	router.POST("/api/agent/v1/apps/connections", application.agentAPITarget, func(c *gin.Context) {
		if _, err := application.agentAuth.Authorize(c.Request.Context(), legacyToken, "list_connected_apps"); application.writeAgentAuthError(c, "list_connected_apps", err) {
			return
		}
		c.JSON(http.StatusOK, gin.H{"connections": []any{}})
	})
	router.GET("/api/agent/v1/system/status", application.agentAPITarget, application.getAgentSystemStatus)
	router.GET("/api/agent/v1/privacy/status", application.agentAPITarget, application.getAgentPrivacyStatus)

	deniedRoutes := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{name: "apps_mail_body", method: http.MethodPost, path: "/api/agent/v1/apps/mail-body", body: `{"content":"# Hello\nworld"}`},
		{name: "apps_notion_body", method: http.MethodPost, path: "/api/agent/v1/apps/notion-body", body: `{"content":"# Heading\nparagraph","markdown":true}`},
		{name: "apps_account", method: http.MethodPost, path: "/api/agent/v1/apps/account", body: `{"app_key":"feishu_mail"}`},
		{name: "web_connect", method: http.MethodPost, path: "/api/agent/v1/web/connect", body: `{"backend":"tavily"}`},
		{name: "apps_auto_reminders_list", method: http.MethodPost, path: "/api/agent/v1/apps/auto-reminders/list", body: `{}`},
		{name: "local_media_models", method: http.MethodPost, path: "/api/agent/v1/computer/local-media/models", body: `{}`},
		{name: "local_media_images", method: http.MethodPost, path: "/api/agent/v1/computer/local-media/images/generations", body: `{"prompt":"cat"}`},
		{name: "local_media_job_param", method: http.MethodPost, path: "/api/agent/v1/computer/local-media/jobs/job_1", body: `{}`},
		{name: "local_media_artifact_param", method: http.MethodGet, path: "/api/agent/v1/computer/local-media/artifacts/art_1", body: ``},
		{name: "progress_screenshot", method: http.MethodPost, path: "/api/agent/v1/computer/progress-screenshot", body: `{}`},
	}

	// 1. Active read_only_sweep: th_run_* and legacy th_agent_* MUST return
	// identical 403 operation_forbidden before reading the body or running handlers.
	authz.activeSweep.Store(true)
	for _, tc := range deniedRoutes {
		for _, tokCase := range []struct {
			label string
			token string
		}{
			{label: "th_run_sweep", token: sweepRunToken},
			{label: "legacy_th_agent_sweep", token: legacyToken},
		} {
			t.Run("denied_parity/"+tc.name+"/"+tokCase.label, func(t *testing.T) {
				body := &countingReadCloser{r: strings.NewReader(tc.body)}
				req := httptest.NewRequest(tc.method, tc.path, body)
				if tc.body != "" {
					req.Header.Set("Content-Type", "application/json")
				}
				req.Header.Set("Authorization", "Bearer "+tokCase.token)
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)

				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s %s (%s) got status %d, want 403; body=%s", tc.method, tc.path, tokCase.label, rec.Code, rec.Body.String())
				}
				var env teamhubagentapi.AgentApiErrorEnvelope
				if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
					t.Fatalf("decode error envelope for %s (%s): %v; body=%s", tc.path, tokCase.label, err, rec.Body.String())
				}
				if env.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden {
					t.Fatalf("%s (%s) error code=%q, want %q", tc.path, tokCase.label, env.Error.Code, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
				}
				if body.n.Load() != 0 {
					t.Fatalf("%s (%s) consumed %d body bytes before sweep rejection, want 0", tc.path, tokCase.label, body.n.Load())
				}
			})
		}
	}
	if accountListCalls.Load() != 0 || decisionCardCalls.Load() != 0 || localMediaCalls.Load() != 0 || autoReminderCalled.Load() != 0 {
		t.Fatalf("sweep-denied routes executed handler side effects: accountList=%d cards=%d localMedia=%d autoReminders=%d",
			accountListCalls.Load(), decisionCardCalls.Load(), localMediaCalls.Load(), autoReminderCalled.Load())
	}

	// 2. Positive control: legacy th_agent_* WITH active read_only_sweep still
	// succeeds (200) on allowed Tier A read routes and allowed list_connected_apps
	// route (/apps/connections) without extra sweep middleware queries.
	beforeSweepChecks := authz.sweepCheckCalls.Load()
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/agent/v1/system/status", ""},
		{http.MethodGet, "/api/agent/v1/privacy/status", ""},
		{http.MethodPost, "/api/agent/v1/apps/connections", `{}`},
	} {
		var bodyReader io.Reader
		if tc.body != "" {
			bodyReader = strings.NewReader(tc.body)
		}
		req := httptest.NewRequest(tc.method, tc.path, bodyReader)
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Authorization", "Bearer "+legacyToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s with legacy token during active sweep got %d, want 200; body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
	if gotChecks := authz.sweepCheckCalls.Load() - beforeSweepChecks; gotChecks != 0 {
		t.Fatalf("allowed sweep read routes triggered %d legacy sweep middleware checks, want 0", gotChecks)
	}

	// 3. Positive control: legacy th_agent_* WITHOUT active read_only_sweep
	// still succeeds (200) on mail-body, notion-body, and apps/account.
	authz.activeSweep.Store(false)
	t.Run("non_sweep_legacy_mail_body_succeeds", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/mail-body", strings.NewReader(`{"content":"# Hello\nworld"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+legacyToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"html"`) {
			t.Fatalf("non-sweep mail-body got %d body=%s, want 200 with html", rec.Code, rec.Body.String())
		}
	})
	t.Run("non_sweep_legacy_notion_body_succeeds", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/notion-body", strings.NewReader(`{"content":"# Heading\nparagraph","markdown":true}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+legacyToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"blocks"`) {
			t.Fatalf("non-sweep notion-body got %d body=%s, want 200 with blocks", rec.Code, rec.Body.String())
		}
	})
	t.Run("non_sweep_legacy_apps_account_succeeds", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/account", strings.NewReader(`{"app_key":"feishu_mail"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+legacyToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ready"`) {
			t.Fatalf("non-sweep apps/account got %d body=%s, want 200 ready", rec.Code, rec.Body.String())
		}
	})

	// 4. Fail-closed middleware error mapping when legacy sweep check fails.
	for _, errCase := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   teamhubagentapi.AgentApiErrorCode
	}{
		{"invalid_credential", agentauth.ErrCredentialInvalid, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid},
		{"forbidden", agentauth.ErrForbidden, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden},
		{"db_unavailable", &pgconn.PgError{Code: "57P01", Message: "admin shutdown"}, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable},
	} {
		t.Run("fail_closed_error/"+errCase.name, func(t *testing.T) {
			authz.sweepCheckErr = errCase.err
			defer func() { authz.sweepCheckErr = nil }()
			body := &countingReadCloser{r: strings.NewReader(`{"content":"hello"}`)}
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/mail-body", body)
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+legacyToken)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != errCase.wantStatus {
				t.Fatalf("status=%d want %d; body=%s", rec.Code, errCase.wantStatus, rec.Body.String())
			}
			var env teamhubagentapi.AgentApiErrorEnvelope
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatalf("decode error envelope: %v", err)
			}
			if env.Error.Code != errCase.wantCode {
				t.Fatalf("code=%q want %q", env.Error.Code, errCase.wantCode)
			}
			if body.n.Load() != 0 {
				t.Fatalf("consumed %d body bytes on failed legacy sweep check, want 0", body.n.Load())
			}
		})
	}

	// 5. Defense-in-depth: even with a bare Authorizer stub (without
	// IsLegacyReadOnlySweep) returning PolicyModeReadOnlySweep, connector and
	// local-media handlers still fail closed with 403 operation_forbidden.
	t.Run("defense_in_depth_bare_stub_authorizer", func(t *testing.T) {
		sweepAuth := baseAuth
		sweepAuth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
		bareApp := &App{
			signingKey:      signingKey,
			logger:          slog.New(slog.NewTextHandler(io.Discard, nil)),
			externalSources: externalsource.New(nil, nil),
			webSearch:       websearch.New(nil, nil, websearch.Endpoints{}, nil),
			agentAuth:       stubConnectorAuthorizer{auth: sweepAuth},
		}
		var bareSideEffects atomic.Int64
		bareApp.connectorAccountList = func(_ context.Context, _ string) ([]agentconnectedapps.ConnectedApp, error) {
			bareSideEffects.Add(1)
			return nil, nil
		}
		bareApp.localMediaPlacement = func(_ context.Context, _, _ string) (string, string, error) {
			bareSideEffects.Add(1)
			return "comp_1", "actor_sponsor_1", nil
		}
		bareRouter := newAgentAPITargetRouter()
		bareRouter.POST("/api/agent/v1/apps/mail-body", bareApp.agentAPITarget, bareApp.prepareConnectorMailBody)
		bareRouter.POST("/api/agent/v1/apps/notion-body", bareApp.agentAPITarget, bareApp.prepareConnectorNotionBody)
		bareRouter.POST("/api/agent/v1/apps/account", bareApp.agentAPITarget, bareApp.resolveConnectorAccount)
		bareRouter.POST("/api/agent/v1/web/connect", bareApp.agentAPITarget, bareApp.connectAgentWebBackend)
		bareRouter.POST("/api/agent/v1/computer/local-media/models", bareApp.agentAPITarget, bareApp.listAgentLocalMediaModels)

		for _, tc := range []struct{ path, body string }{
			{"/api/agent/v1/apps/mail-body", `{"content":"hello"}`},
			{"/api/agent/v1/apps/notion-body", `{"content":"hello","markdown":true}`},
			{"/api/agent/v1/apps/account", `{"app_key":"feishu_mail"}`},
			{"/api/agent/v1/web/connect", `{"backend":"tavily"}`},
			{"/api/agent/v1/computer/local-media/models", `{}`},
		} {
			req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+legacyToken)
			rec := httptest.NewRecorder()
			bareRouter.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("bare stub %s got %d, want 403; body=%s", tc.path, rec.Code, rec.Body.String())
			}
		}
		if bareSideEffects.Load() != 0 {
			t.Fatalf("bare stub executed %d side effects, want 0", bareSideEffects.Load())
		}
	})
}

func TestIssue2688ProductionRouteWiringParity(t *testing.T) {
	t.Parallel()

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	sweepRunToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_sweep_2688_wired",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_agent_1",
		AgentID:            "agent_1",
		RunID:              "la_run_2688_wired",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "la_run_2688_wired",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	legacyToken := "th_agent_" + strings.Repeat("c", 43)

	pressure := nodeservicesinternal.SystemTelemetryMemoryPressureNormal
	thermal := nodeservicesinternal.SystemTelemetryThermalStateNominal
	freeDisk := int64(120 * 1024 * 1024 * 1024)
	computers := &fakeW1AComputers{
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

	var (
		accountListCalls  atomic.Int64
		decisionCardCalls atomic.Int64
	)
	application, _ := newW1ATestApp(t, computers, nil)
	application.signingKey = signingKey
	application.logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	application.externalSources = externalsource.New(nil, nil)
	application.webSearch = websearch.New(nil, nil, websearch.Endpoints{}, nil)
	application.connectorAccountList = func(_ context.Context, _ string) ([]agentconnectedapps.ConnectedApp, error) {
		accountListCalls.Add(1)
		return []agentconnectedapps.ConnectedApp{
			{
				ConnectionID: "external_connection_feishu_wired_1",
				AppKey:       externalsource.FeishuMailAppKey,
				DisplayName:  "Feishu Mail",
				Identity:     "alice@example.com",
			},
		}, nil
	}
	application.connectorCreateDecision = func(_ context.Context, _, _, _ string, _ []byte, _ typedcard.DecisionCommand) (typedcard.CreateResult, error) {
		decisionCardCalls.Add(1)
		return typedcard.CreateResult{DecisionID: "dec_2688_wired", MessageID: "msg_2688_wired"}, nil
	}

	authz := &legacySweepAwareAuthorizer{
		auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:                 "tenant_1",
				AgentID:                  "agent_1",
				AgentActorID:             "actor_agent_1",
				AgentType:                "anotherme",
				SponsorActorID:           "actor_sponsor_1",
				UserArtifactOwnerActorID: "actor_sponsor_1",
			},
			SponsorAccountID: "acct_host_1",
			RoomID:           "room_1",
		},
	}
	application.agentAuth = authz

	// Mount the real production Agent API and Local Media route tables directly.
	router := newAgentAPITargetRouter()
	mountRouteGroup(router, routeGroup{
		contract: "teamhub-agent-api",
		paramError: func(c *gin.Context, _ reflect.Type, _ error) {
			application.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent API request parameters are invalid")
		},
		middleware: []gin.HandlerFunc{application.agentAPITarget},
		routes:     application.agentAPIRoutes(),
	})
	application.registerLocalMediaRoutes(router)

	// 1. Missing, non-agent, and expired/invalid legacy credentials return clean 401
	// (never 403/500) before touching request bodies on real mounted connector routes.
	connectorRoutes := []struct{ path, body string }{
		{"/api/agent/v1/apps/mail-body", `{"content":"# Hello"}`},
		{"/api/agent/v1/apps/notion-body", `{"content":"# Heading","markdown":true}`},
		{"/api/agent/v1/apps/account", `{"app_key":"feishu_mail"}`},
		{"/api/agent/v1/web/connect", `{"backend":"tavily"}`},
	}
	for _, tc := range connectorRoutes {
		for _, authCase := range []struct {
			name   string
			header string
			err    error
		}{
			{"missing_header", "", nil},
			{"non_agent_bearer", "Bearer user_session_token", nil},
			{"invalid_or_expired_legacy_token", "Bearer " + legacyToken, agentauth.ErrCredentialInvalid},
		} {
			t.Run("unauthenticated_401/"+tc.path+"/"+authCase.name, func(t *testing.T) {
				authz.sweepCheckErr = authCase.err
				defer func() { authz.sweepCheckErr = nil }()
				body := &countingReadCloser{r: strings.NewReader(tc.body)}
				req := httptest.NewRequest(http.MethodPost, tc.path, body)
				req.Header.Set("Content-Type", "application/json")
				if authCase.header != "" {
					req.Header.Set("Authorization", authCase.header)
				}
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)
				if rec.Code != http.StatusUnauthorized {
					t.Fatalf("%s (%s) got %d, want 401; body=%s", tc.path, authCase.name, rec.Code, rec.Body.String())
				}
				if body.n.Load() != 0 {
					t.Fatalf("%s (%s) read %d body bytes, want 0", tc.path, authCase.name, body.n.Load())
				}
			})
		}
	}

	// 2. Active read_only_sweep blocks both th_run_* and legacy th_agent_* identically
	// on the real wired routes (403 operation_forbidden, 0 body bytes read, 0 cards).
	authz.activeSweep.Store(true)
	for _, tc := range append(connectorRoutes,
		struct{ path, body string }{"/api/agent/v1/apps/auto-reminders/list", `{}`},
		struct{ path, body string }{"/api/agent/v1/computer/local-media/models", `{}`},
		struct{ path, body string }{"/api/agent/v1/computer/progress-screenshot", `{}`},
	) {
		for _, tokCase := range []struct{ name, token string }{
			{"th_run_sweep", sweepRunToken},
			{"legacy_th_agent_sweep", legacyToken},
		} {
			t.Run("wired_sweep_403/"+tc.path+"/"+tokCase.name, func(t *testing.T) {
				body := &countingReadCloser{r: strings.NewReader(tc.body)}
				req := httptest.NewRequest(http.MethodPost, tc.path, body)
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Authorization", "Bearer "+tokCase.token)
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s (%s) got %d, want 403; body=%s", tc.path, tokCase.name, rec.Code, rec.Body.String())
				}
				if body.n.Load() != 0 {
					t.Fatalf("%s (%s) read %d body bytes, want 0", tc.path, tokCase.name, body.n.Load())
				}
			})
		}
	}
	if accountListCalls.Load() != 0 || decisionCardCalls.Load() != 0 {
		t.Fatalf("wired sweep-denied routes triggered side effects: accountList=%d cards=%d", accountListCalls.Load(), decisionCardCalls.Load())
	}

	// 3. Allowed Tier A read routes stay 200 during active sweep on real wired router.
	for _, path := range []string{"/api/agent/v1/system/status", "/api/agent/v1/privacy/status"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+legacyToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("wired GET %s during active sweep got %d, want 200; body=%s", path, rec.Code, rec.Body.String())
		}
	}

	// 4. Non-sweep legacy th_agent_* succeeds (200) on real wired connector handlers.
	authz.activeSweep.Store(false)
	for _, tc := range []struct{ path, body, wantSubstr string }{
		{"/api/agent/v1/apps/mail-body", `{"content":"# Hello"}`, `"html"`},
		{"/api/agent/v1/apps/notion-body", `{"content":"# Heading","markdown":true}`, `"blocks"`},
		{"/api/agent/v1/apps/account", `{"app_key":"feishu_mail"}`, `"ready"`},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+legacyToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), tc.wantSubstr) {
			t.Fatalf("wired non-sweep %s got %d body=%s, want 200 containing %s", tc.path, rec.Code, rec.Body.String(), tc.wantSubstr)
		}
	}
}
