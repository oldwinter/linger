package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func newEnterpriseUnitTestService(t *testing.T, tenantID string, polInput ent.UpdateSecurityPolicyInput) *ent.Service {
	t.Helper()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	pub, priv, err := license.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	payload := license.Payload{
		Schema:            license.PayloadSchemaV1,
		LicenseID:         "lic-unit-1320",
		CustomerName:      "Acme Unit",
		CustomerOrgID:     "acme-unit",
		Edition:           license.EditionEnterprise,
		SeatCap:           25,
		MaxInferenceNodes: 4,
		Modules:           license.AllModules(),
		IssuedAt:          now.Add(-time.Hour),
		NotBefore:         now.Add(-time.Hour),
		ExpiresAt:         now.Add(30 * 24 * time.Hour),
		GracePeriodDays:   7,
	}
	env, _, err := license.SignPayload("unit-k1", priv, payload)
	if err != nil {
		t.Fatalf("license.SignPayload: %v", err)
	}
	repo := ent.NewMemoryRepository()
	svc := ent.New(repo, ent.Config{
		Enterprise: config.EnterpriseConfig{
			Mode:               true,
			OrgSlug:            "acme-unit",
			OrgName:            "Acme Unit",
			LicensePublicKey:   "unit-k1=" + base64.StdEncoding.EncodeToString(pub),
			AuditRetentionDays: 365,
		},
		SessionTTL:         time.Hour,
		SessionMaxLifetime: 24 * time.Hour,
	}, ent.Options{
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Clock:  func() time.Time { return now },
	})
	actor := ent.AuditActor{AccountID: "acc_owner", ActorID: "actor_owner", Role: ent.RoleOwner}
	if _, err := svc.InstallLicense(context.Background(), tenantID, env, actor); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	if _, err := svc.UpdateSecurityPolicy(context.Background(), tenantID, polInput, actor); err != nil {
		t.Fatalf("UpdateSecurityPolicy: %v", err)
	}
	return svc
}

func makeEnterpriseTestContext(method, targetPath, body string, role, tenantID string, params gin.Params) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, targetPath, bytes.NewBufferString(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	c.Request = req
	c.Params = params
	c.Set("request_id", "req_ent_unit_test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acc_user_1",
			HumanTenantID: tenantID,
			HumanActorID:  "actor_user_1",
			Email:         "user@acme.example",
		},
		OrgID:   "org_unit_1",
		OrgRole: role,
	})
	return c, rec
}

func TestEnterpriseGlobalSecretConfigRBACAndWebSearchPolicy1320(t *testing.T) {
	t.Parallel()

	const tenantID = "ten_ent_1320"
	entSvc := newEnterpriseUnitTestService(t, tenantID, ent.UpdateSecurityPolicyInput{
		AllowWebSearch:            false,
		AllowExternalMCP:          true,
		AllowMobileRelay:          false,
		AllowSkillExternalInstall: false,
		MaxSessionTTLHours:        24,
		AuditRetentionDays:        365,
		DLPRedactSecrets:          true,
	})
	app := &App{
		cfg: config.Config{
			Enterprise: config.EnterpriseConfig{Mode: true},
		},
		enterprise: entSvc,
		logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	}

	globalWriteRoutes := []struct {
		name   string
		method string
		path   string
	}{
		{"put_web_search_key", http.MethodPut, "/v0/web-search/backends/tavily/key"},
		{"delete_web_search_key", http.MethodDelete, "/v0/web-search/backends/tavily/key"},
		{"put_web_search_default", http.MethodPut, "/v0/web-search/default"},
		{"delete_web_search_default", http.MethodDelete, "/v0/web-search/default"},
		{"put_external_apps_provider_key", http.MethodPut, "/v0/external-apps/provider-key"},
		{"put_voice_provider_key", http.MethodPut, "/v0/voice-provider-keys/openai"},
	}

	// 1. Enterprise RoleMember and RoleAuditor MUST be rejected with 403 FORBIDDEN on all 4 global write groups (#1320).
	for _, role := range []string{ent.RoleMember, ent.RoleAuditor} {
		for _, tc := range globalWriteRoutes {
			t.Run(role+"_denied_"+tc.name, func(t *testing.T) {
				t.Parallel()
				c, rec := makeEnterpriseTestContext(tc.method, tc.path, "", role, tenantID, nil)
				allowed := app.enforceEnterprisePublicRouteAccess(c, currentPrincipal(c))
				if allowed || rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"code":"FORBIDDEN"`) {
					t.Fatalf("%s %s %s: allowed=%v status=%d body=%s, want false / 403 FORBIDDEN",
						role, tc.method, tc.path, allowed, rec.Code, rec.Body.String())
				}
			})
		}
	}

	// 2. RoleMember retains read-only access to GET /v0/web-search/backends.
	readCtx, readRec := makeEnterpriseTestContext(http.MethodGet, "/v0/web-search/backends", "", ent.RoleMember, tenantID, nil)
	if !app.enforceEnterprisePublicRouteAccess(readCtx, currentPrincipal(readCtx)) || readRec.Code != http.StatusOK {
		t.Fatalf("member GET /v0/web-search/backends unexpectedly blocked: status=%d body=%s", readRec.Code, readRec.Body.String())
	}

	// 3. RoleOwner and RoleAdmin pass RBAC on web-search & voice-provider-keys (external policy still governs web-search).
	for _, role := range []string{ent.RoleOwner, ent.RoleAdmin} {
		for _, tc := range []struct {
			method string
			path   string
		}{
			{http.MethodDelete, "/v0/web-search/backends/tavily/key"},
			{http.MethodDelete, "/v0/web-search/default"},
			{http.MethodPut, "/v0/voice-provider-keys/openai"},
		} {
			c, rec := makeEnterpriseTestContext(tc.method, tc.path, "", role, tenantID, nil)
			if !app.enforceEnterprisePublicRouteAccess(c, currentPrincipal(c)) {
				t.Fatalf("%s %s %s blocked by RBAC unexpectedly: status=%d body=%s", role, tc.method, tc.path, rec.Code, rec.Body.String())
			}
		}
	}

	// 4. deleteWebSearchKey and clearWebSearchDefault MUST enforce EnforceExternalCapability (403 POLICY_LOCKED when web search is disabled, #1320).
	delKeyCtx, delKeyRec := makeEnterpriseTestContext(
		http.MethodDelete,
		"/v0/web-search/backends/tavily/key",
		"",
		ent.RoleOwner,
		tenantID,
		gin.Params{{Key: "backend", Value: "tavily"}},
	)
	app.deleteWebSearchKey(delKeyCtx)
	if delKeyRec.Code != http.StatusForbidden || !strings.Contains(delKeyRec.Body.String(), "POLICY_LOCKED") {
		t.Fatalf("deleteWebSearchKey under allow_web_search=false: status=%d body=%s, want 403 POLICY_LOCKED", delKeyRec.Code, delKeyRec.Body.String())
	}

	clearDefCtx, clearDefRec := makeEnterpriseTestContext(
		http.MethodDelete,
		"/v0/web-search/default",
		"",
		ent.RoleOwner,
		tenantID,
		nil,
	)
	app.clearWebSearchDefault(clearDefCtx)
	if clearDefRec.Code != http.StatusForbidden || !strings.Contains(clearDefRec.Body.String(), "POLICY_LOCKED") {
		t.Fatalf("clearWebSearchDefault under allow_web_search=false: status=%d body=%s, want 403 POLICY_LOCKED", clearDefRec.Code, clearDefRec.Body.String())
	}
}

type fakeAgentMCPServerMutator struct {
	serversByID map[string]httpapi.AgentMcpServer
	lookupErr   error
	updateCalls int
}

func (f *fakeAgentMCPServerMutator) LookupAgentServerNameForWrite(_ context.Context, _, _, _, mcpServerID string) (string, error) {
	if f.lookupErr != nil {
		return "", f.lookupErr
	}
	srv, ok := f.serversByID[mcpServerID]
	if !ok {
		return "", mcpserver.ErrNotFound
	}
	return srv.Name, nil
}

func (f *fakeAgentMCPServerMutator) UpdateAgentServer(_ context.Context, _, _, _, mcpServerID string, req httpapi.AgentMcpServerUpdateRequest) (httpapi.AgentMcpServer, error) {
	f.updateCalls++
	srv, ok := f.serversByID[mcpServerID]
	if !ok {
		return httpapi.AgentMcpServer{}, mcpserver.ErrNotFound
	}
	if req.Name != nil {
		srv.Name = strings.TrimSpace(*req.Name)
	}
	if req.Enabled != nil {
		srv.Enabled = *req.Enabled
	}
	f.serversByID[mcpServerID] = srv
	return srv, nil
}

func TestEnterpriseMCPAllowlistPartialPatchResolvesServerName1321(t *testing.T) {
	t.Parallel()

	const (
		tenantID   = "ten_ent_1321"
		agentID    = "actor_ent_mcp_agent"
		approvedID = "mcp_18fc0433fc588cd0790a3d546c14567b"
		blockedID  = "mcp_99990000111122223333444455556666"
	)

	entSvc := newEnterpriseUnitTestService(t, tenantID, ent.UpdateSecurityPolicyInput{
		AllowExternalMCP:          false,
		AllowedMCPServers:         []string{"approved_github"},
		AllowWebSearch:            true,
		AllowMobileRelay:          false,
		AllowSkillExternalInstall: false,
		MaxSessionTTLHours:        24,
		AuditRetentionDays:        365,
		DLPRedactSecrets:          true,
	})

	newAppWithMutator := func(m *fakeAgentMCPServerMutator) *App {
		return &App{
			cfg: config.Config{
				Enterprise: config.EnterpriseConfig{Mode: true},
			},
			enterprise:            entSvc,
			agentMCPServerMutator: m,
			logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		}
	}

	patchParams := func(id string) gin.Params {
		return gin.Params{
			{Key: "tenantId", Value: tenantID},
			{Key: "agentId", Value: agentID},
			{Key: "mcpServerId", Value: id},
		}
	}

	// 1. Exact #1321 repro: partial PATCH {"enabled":false} without name on allowlisted server MUST succeed (200 OK).
	t.Run("partial_patch_disable_allowlisted_server_succeeds", func(t *testing.T) {
		t.Parallel()
		mutator := &fakeAgentMCPServerMutator{
			serversByID: map[string]httpapi.AgentMcpServer{
				approvedID: {McpServerId: approvedID, Name: "approved_github", Enabled: true},
			},
		}
		app := newAppWithMutator(mutator)
		c, rec := makeEnterpriseTestContext(
			http.MethodPatch,
			"/v0/tenants/"+tenantID+"/agents/"+agentID+"/mcp-servers/"+approvedID,
			`{"enabled":false}`,
			ent.RoleOwner,
			tenantID,
			patchParams(approvedID),
		)
		app.updateAgentMcpServer(c)
		if rec.Code != http.StatusOK || mutator.updateCalls != 1 {
			t.Fatalf("partial PATCH allowlisted server: status=%d calls=%d body=%s, want 200 / 1", rec.Code, mutator.updateCalls, rec.Body.String())
		}
		var updated httpapi.AgentMcpServer
		if err := json.Unmarshal(rec.Body.Bytes(), &updated); err != nil || updated.Enabled || updated.Name != "approved_github" {
			t.Fatalf("unexpected updated server payload: %+v err=%v", updated, err)
		}
	})

	// 2. Partial PATCH without name on a non-allowlisted server MUST still fail with 403 POLICY_LOCKED.
	t.Run("partial_patch_unallowlisted_server_blocked", func(t *testing.T) {
		t.Parallel()
		mutator := &fakeAgentMCPServerMutator{
			serversByID: map[string]httpapi.AgentMcpServer{
				blockedID: {McpServerId: blockedID, Name: "unapproved_legacy", Enabled: false},
			},
		}
		app := newAppWithMutator(mutator)
		c, rec := makeEnterpriseTestContext(
			http.MethodPatch,
			"/v0/tenants/"+tenantID+"/agents/"+agentID+"/mcp-servers/"+blockedID,
			`{"enabled":true}`,
			ent.RoleOwner,
			tenantID,
			patchParams(blockedID),
		)
		app.updateAgentMcpServer(c)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "mcp_server_not_allowlisted") || mutator.updateCalls != 0 {
			t.Fatalf("partial PATCH unallowlisted server: status=%d calls=%d body=%s, want 403 mcp_server_not_allowlisted", rec.Code, mutator.updateCalls, rec.Body.String())
		}
	})

	// 3. Rename PATCH attempting to rename an allowlisted server to an unallowlisted name MUST fail with 403 POLICY_LOCKED.
	t.Run("rename_to_unallowlisted_name_blocked", func(t *testing.T) {
		t.Parallel()
		mutator := &fakeAgentMCPServerMutator{
			serversByID: map[string]httpapi.AgentMcpServer{
				approvedID: {McpServerId: approvedID, Name: "approved_github", Enabled: true},
			},
		}
		app := newAppWithMutator(mutator)
		c, rec := makeEnterpriseTestContext(
			http.MethodPatch,
			"/v0/tenants/"+tenantID+"/agents/"+agentID+"/mcp-servers/"+approvedID,
			`{"name":"rogue_external_mcp"}`,
			ent.RoleOwner,
			tenantID,
			patchParams(approvedID),
		)
		app.updateAgentMcpServer(c)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "mcp_server_not_allowlisted") || mutator.updateCalls != 0 {
			t.Fatalf("rename to unallowlisted: status=%d calls=%d body=%s, want 403 mcp_server_not_allowlisted", rec.Code, mutator.updateCalls, rec.Body.String())
		}
	})

	// 4. Blank name returns 400 INVALID_REQUEST; missing server returns 404 NOT_FOUND; non-sponsor returns 403 FORBIDDEN.
	t.Run("blank_name_not_found_and_non_sponsor_errors", func(t *testing.T) {
		t.Parallel()
		mutator := &fakeAgentMCPServerMutator{serversByID: map[string]httpapi.AgentMcpServer{}}
		app := newAppWithMutator(mutator)

		cBlank, recBlank := makeEnterpriseTestContext(http.MethodPatch, "/v0/tenants/"+tenantID+"/agents/"+agentID+"/mcp-servers/"+approvedID, `{"name":"   "}`, ent.RoleOwner, tenantID, patchParams(approvedID))
		app.updateAgentMcpServer(cBlank)
		if recBlank.Code != http.StatusBadRequest {
			t.Fatalf("blank name status=%d want 400 body=%s", recBlank.Code, recBlank.Body.String())
		}

		cMissing, recMissing := makeEnterpriseTestContext(http.MethodPatch, "/v0/tenants/"+tenantID+"/agents/"+agentID+"/mcp-servers/mcp_missing", `{"enabled":false}`, ent.RoleOwner, tenantID, patchParams("mcp_missing"))
		app.updateAgentMcpServer(cMissing)
		if recMissing.Code != http.StatusNotFound {
			t.Fatalf("missing server status=%d want 404 body=%s", recMissing.Code, recMissing.Body.String())
		}

		mutator.lookupErr = mcpserver.ErrForbidden
		cForbid, recForbid := makeEnterpriseTestContext(http.MethodPatch, "/v0/tenants/"+tenantID+"/agents/"+agentID+"/mcp-servers/"+approvedID, `{"enabled":false}`, ent.RoleOwner, tenantID, patchParams(approvedID))
		app.updateAgentMcpServer(cForbid)
		if recForbid.Code != http.StatusForbidden || !strings.Contains(recForbid.Body.String(), `"code":"FORBIDDEN"`) {
			t.Fatalf("non-sponsor lookup status=%d want 403 FORBIDDEN body=%s", recForbid.Code, recForbid.Body.String())
		}
	})
}
