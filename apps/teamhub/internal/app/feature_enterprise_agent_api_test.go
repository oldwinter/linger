package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubEnterpriseAgentAuthorizer struct {
	byToken map[string]agentauth.Authorization
}

func (s *stubEnterpriseAgentAuthorizer) Authorize(_ context.Context, token, _ string) (agentauth.Authorization, error) {
	if auth, ok := s.byToken[token]; ok {
		return auth, nil
	}
	return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
}

func (s *stubEnterpriseAgentAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token, action string) (agentauth.Authorization, error) {
	return s.Authorize(ctx, token, action)
}

func TestEnterpriseAgentAPIRouteClassificationCompleteness(t *testing.T) {
	t.Parallel()

	a := &App{}
	var webhookWrites, externalChannels, webRoutes, appRoutes int
	for _, r := range a.agentAPIRoutes() {
		switch {
		case strings.HasPrefix(r.path, "/api/agent/v1/external-channels/"):
			externalChannels++
			capName, ok := enterpriseAgentRouteCapability(r.path)
			if !ok || capName != policy.CapabilityExternalChannels {
				t.Errorf("route %s missing CapabilityExternalChannels classification", r.path)
			}
		case strings.HasPrefix(r.path, "/api/agent/v1/web/"):
			webRoutes++
			capName, ok := enterpriseAgentRouteCapability(r.path)
			if !ok || capName != policy.CapabilityWebSearch {
				t.Errorf("route %s missing CapabilityWebSearch classification", r.path)
			}
		case strings.HasPrefix(r.path, "/api/agent/v1/apps/"):
			appRoutes++
			capName, ok := enterpriseAgentRouteCapability(r.path)
			if !ok || capName != policy.CapabilityExternalApps {
				t.Errorf("route %s missing CapabilityExternalApps classification", r.path)
			}
		case strings.HasPrefix(r.path, "/api/agent/v1/webhooks"):
			if isEnterpriseAgentAdminWritePath(r.path) {
				webhookWrites++
			}
		}
	}
	if webhookWrites != 4 {
		t.Fatalf("expected 4 agent webhook write routes, got %d", webhookWrites)
	}
	if externalChannels < 10 {
		t.Fatalf("expected >= 10 external-channel agent routes, got %d", externalChannels)
	}
	if webRoutes < 8 {
		t.Fatalf("expected >= 8 web agent routes, got %d", webRoutes)
	}
	if appRoutes < 12 {
		t.Fatalf("expected >= 12 connected-app agent routes, got %d", appRoutes)
	}
}

func TestEnterpriseAgentAPIMiddlewareAndHandlerGuards(t *testing.T) {
	t.Parallel()

	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)
	h.seedUser("admin", "admin@acme.local", ent.RoleAdmin)
	h.seedUser("member", "member@acme.local", ent.RoleMember)
	h.seedUser("auditor", "auditor@acme.local", ent.RoleAuditor)

	tokOwner := "th_agent_" + strings.Repeat("o", 43)
	tokAdmin := "th_agent_" + strings.Repeat("a", 43)
	tokMember := "th_agent_" + strings.Repeat("m", 43)
	tokAuditor := "th_agent_" + strings.Repeat("u", 43)

	makeAuth := func(label string) agentauth.Authorization {
		return agentauth.Authorization{
			Principal: &agentcredential.Principal{
				CredentialID:             "cred_" + label,
				TenantID:                 h.tenantID,
				AgentActorID:             "actor_agent_" + label,
				AgentID:                  "agent_" + label,
				AgentType:                "anotherme",
				SponsorActorID:           h.actorIDs[label],
				UserArtifactOwnerActorID: h.actorIDs[label],
				SponsorAccountID:         h.accountIDs[label],
			},
			SponsorAccountID: h.accountIDs[label],
		}
	}

	h.app.agentAuth = &stubEnterpriseAgentAuthorizer{
		byToken: map[string]agentauth.Authorization{
			tokOwner:   makeAuth("owner"),
			tokAdmin:   makeAuth("admin"),
			tokMember:  makeAuth("member"),
			tokAuditor: makeAuth("auditor"),
		},
	}
	h.app.webSearch = websearch.New(nil, nil, websearch.Endpoints{}, slog.New(slog.NewTextHandler(io.Discard, nil)))

	// Lock external channels, web search, and external apps off.
	base := "/v0/tenants/" + h.tenantID + "/enterprise"
	polRec := h.do("owner", http.MethodPut, base+"/security-policy", map[string]any{
		"airgap_zero_egress":           false,
		"block_public_cloud_models":    false,
		"allowed_model_providers":      []string{},
		"allowed_egress_cidrs":         []string{},
		"allow_external_mcp":           true,
		"allowed_mcp_servers":          []string{},
		"allow_web_search":             false,
		"allow_mobile_relay":           true,
		"allow_skill_external_install": true,
		"require_sso_login":            false,
		"max_session_ttl_hours":        24,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
		"locked_fields":                []string{},
		"custom_rules": map[string]any{
			"allow_external_channels": false,
			"allow_external_apps":     false,
		},
	})
	if polRec.Code != http.StatusOK {
		t.Fatalf("update security policy: status=%d body=%s", polRec.Code, polRec.Body.String())
	}

	router := gin.New()
	router.Use(func(c *gin.Context) {
		c.Set("request_id", "req_ent_agent_unit")
		c.Next()
	})
	passOK := func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) }
	for _, r := range []struct {
		method string
		path   string
		h      gin.HandlerFunc
	}{
		{http.MethodPost, "/api/agent/v1/meetings/templates", passOK},
		{http.MethodGet, "/api/agent/v1/meetings/templates", passOK},
		{http.MethodGet, "/api/agent/v1/files", passOK},
		{http.MethodPost, "/api/agent/v1/webhooks", passOK},
		{http.MethodPost, "/api/agent/v1/webhooks/updates", passOK},
		{http.MethodPost, "/api/agent/v1/webhooks/rotate-secret", passOK},
		{http.MethodPost, "/api/agent/v1/webhooks/deletion", passOK},
		{http.MethodPost, "/api/agent/v1/webhooks/query", passOK},
		{http.MethodPost, "/api/agent/v1/external-channels/bindings", passOK},
		{http.MethodPost, "/api/agent/v1/external-channels/askers/allow", passOK},
		{http.MethodPost, "/api/agent/v1/external-channels/replies/prepare", passOK},
		{http.MethodPost, "/api/agent/v1/web/search", h.app.searchAgentWeb},
		{http.MethodPost, "/api/agent/v1/web/open", h.app.openAgentWebPage},
		{http.MethodPost, "/api/agent/v1/apps/tools/execute", passOK},
		{http.MethodPost, "/api/agent/v1/apps/connections", passOK},
	} {
		router.Handle(r.method, r.path, h.app.enforceEnterpriseAgentAPI, h.app.agentAPITarget, r.h)
	}

	callAgent := func(token, method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// 1. Auditor denied on every Agent API route with 403 FORBIDDEN.
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodPost, "/api/agent/v1/meetings/templates", `{}`},
		{http.MethodGet, "/api/agent/v1/meetings/templates", ""},
		{http.MethodGet, "/api/agent/v1/files", ""},
		{http.MethodPost, "/api/agent/v1/webhooks", `{}`},
		{http.MethodPost, "/api/agent/v1/webhooks/query", `{}`},
		{http.MethodPost, "/api/agent/v1/external-channels/bindings", `{}`},
		{http.MethodPost, "/api/agent/v1/web/search", `{"query":"test"}`},
		{http.MethodPost, "/api/agent/v1/apps/tools/execute", `{}`},
	} {
		rec := callAgent(tokAuditor, tc.method, tc.path, tc.body)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"code":"FORBIDDEN"`) {
			t.Fatalf("auditor %s %s: status=%d body=%s, want 403 FORBIDDEN", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 2. Member denied on all 4 webhook writes, allowed on webhook query; admin/owner allowed on all 4 writes.
	for _, path := range []string{
		"/api/agent/v1/webhooks",
		"/api/agent/v1/webhooks/updates",
		"/api/agent/v1/webhooks/rotate-secret",
		"/api/agent/v1/webhooks/deletion",
	} {
		rec := callAgent(tokMember, http.MethodPost, path, `{}`)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"code":"FORBIDDEN"`) {
			t.Fatalf("member POST %s: status=%d body=%s, want 403 FORBIDDEN", path, rec.Code, rec.Body.String())
		}
		for label, tok := range map[string]string{"owner": tokOwner, "admin": tokAdmin} {
			okRec := callAgent(tok, http.MethodPost, path, `{}`)
			if okRec.Code != http.StatusOK {
				t.Fatalf("%s POST %s: status=%d body=%s, want 200", label, path, okRec.Code, okRec.Body.String())
			}
		}
	}
	if rec := callAgent(tokMember, http.MethodPost, "/api/agent/v1/webhooks/query", `{}`); rec.Code != http.StatusOK {
		t.Fatalf("member POST webhooks/query: status=%d body=%s, want 200", rec.Code, rec.Body.String())
	}

	// 3. Policy locks return 403 POLICY_LOCKED with exact field and reason.
	for _, tc := range []struct {
		path, body, wantField, wantReason string
	}{
		{"/api/agent/v1/external-channels/bindings", `{}`, "external_channels", "external_channels_disabled_by_policy"},
		{"/api/agent/v1/external-channels/askers/allow", `{}`, "external_channels", "external_channels_disabled_by_policy"},
		{"/api/agent/v1/external-channels/replies/prepare", `{}`, "external_channels", "external_channels_disabled_by_policy"},
		{"/api/agent/v1/web/search", `{"query":"golang"}`, "web_search", "web_search_disabled_by_policy"},
		{"/api/agent/v1/web/open", `{"backend":"direct","url":"https://example.com"}`, "web_search", "web_search_disabled_by_policy"},
		{"/api/agent/v1/apps/tools/execute", `{}`, "external_apps", "external_apps_disabled_by_policy"},
		{"/api/agent/v1/apps/connections", `{}`, "external_apps", "external_apps_disabled_by_policy"},
	} {
		rec := callAgent(tokMember, http.MethodPost, tc.path, tc.body)
		if rec.Code != http.StatusForbidden ||
			!strings.Contains(rec.Body.String(), `"code":"POLICY_LOCKED"`) ||
			!strings.Contains(rec.Body.String(), `"field":"`+tc.wantField+`"`) ||
			!strings.Contains(rec.Body.String(), `"reason":"`+tc.wantReason+`"`) {
			t.Fatalf("policy lock %s: status=%d body=%s, want 403 POLICY_LOCKED (%s/%s)",
				tc.path, rec.Code, rec.Body.String(), tc.wantField, tc.wantReason)
		}
	}

	// 4. Direct handler defense-in-depth (bypassing middleware): searchAgentWeb still enforces POLICY_LOCKED (never 503).
	directRec := httptest.NewRecorder()
	directCtx, _ := gin.CreateTestContext(directRec)
	directReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", strings.NewReader(`{"query":"direct bypass"}`))
	directReq.Header.Set("Content-Type", "application/json")
	directReq.Header.Set("Authorization", "Bearer "+tokMember)
	directCtx.Request = directReq
	directCtx.Set("request_id", "req_direct_guard")
	h.app.searchAgentWeb(directCtx)
	if directRec.Code != http.StatusForbidden || !strings.Contains(directRec.Body.String(), `"code":"POLICY_LOCKED"`) {
		t.Fatalf("direct searchAgentWeb bypass check: status=%d body=%s, want 403 POLICY_LOCKED", directRec.Code, directRec.Body.String())
	}

	// 5. Verify both rbac.access_denied and policy.violation_blocked audit events were recorded.
	rbacRec := h.do("auditor", http.MethodGet, base+"/audit-events?action=rbac.access_denied&limit=100", nil)
	var rbacEvents httpapi.EnterpriseAuditEventListResponse
	if err := json.Unmarshal(rbacRec.Body.Bytes(), &rbacEvents); err != nil {
		t.Fatalf("decode rbac audit events: %v", err)
	}
	if len(rbacEvents.Events) < 12 {
		t.Fatalf("expected >= 12 rbac.access_denied events, got %d", len(rbacEvents.Events))
	}

	polAudRec := h.do("auditor", http.MethodGet, base+"/audit-events?action=policy.violation_blocked&limit=100", nil)
	var polEvents httpapi.EnterpriseAuditEventListResponse
	if err := json.Unmarshal(polAudRec.Body.Bytes(), &polEvents); err != nil {
		t.Fatalf("decode policy audit events: %v", err)
	}
	if len(polEvents.Events) < 8 {
		t.Fatalf("expected >= 8 policy.violation_blocked events, got %d", len(polEvents.Events))
	}
}
