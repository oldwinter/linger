package integration_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type sec3539Env struct {
	t           *testing.T
	pool        *pgxpool.Pool
	app         *app.App
	server      *httptest.Server
	ownerClient *http.Client
	credSvc     *agentcredential.Service
	authSvc     *agentauth.Service
	signingKey  []byte
}

func newSec3539Env(t *testing.T, enterpriseMode bool, rustXNGURL string) *sec3539Env {
	t.Helper()
	artifactRoot := integrationArtifactRoot(t)
	databaseURL := newIntegrationDatabase(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("connect isolated db: %v", err)
	}
	t.Cleanup(pool.Close)

	secretKey := make([]byte, 32)
	if _, err := rand.Read(secretKey); err != nil {
		t.Fatalf("generate secret key: %v", err)
	}
	signingKey := []byte("sec3539-signing-key-32-bytes!!!!")

	var (
		licPubB64 string
		licEnv    license.Envelope
	)
	if enterpriseMode {
		pub, priv, err := license.GenerateKeyPair()
		if err != nil {
			t.Fatalf("GenerateKeyPair: %v", err)
		}
		licPubB64 = license.EncodePublicKey(pub)
		now := time.Now().UTC()
		licEnv, _, err = license.SignPayload("sec3539-k1", priv, license.Payload{
			Schema:            license.PayloadSchemaV1,
			LicenseID:         "lic_sec3539_" + now.Format("20060102150405"),
			CustomerName:      "Acme Security 3539 Corp",
			CustomerOrgID:     "org_sec3539",
			Edition:           license.EditionEnterprise,
			SeatCap:           25,
			MaxInferenceNodes: 4,
			IssuedAt:          now.Add(-time.Hour),
			NotBefore:         now.Add(-time.Hour),
			ExpiresAt:         now.Add(30 * 24 * time.Hour),
			GracePeriodDays:   14,
			Modules:           license.AllModules(),
		})
		if err != nil {
			t.Fatalf("SignPayload: %v", err)
		}
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen sec3539 server: %v", err)
	}
	serverURL := "http://" + listener.Addr().String()
	serverStarted := false
	defer func() {
		if !serverStarted {
			_ = listener.Close()
		}
	}()

	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.ArtifactStorageRoot = artifactRoot
		c.PublicWebURL = serverURL
		c.SigningKey = string(signingKey)
		c.CookieName = "teamhub_session"
		c.CookieSecure = false
		c.SessionTTL = 2 * time.Hour
		c.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(secretKey)
		c.Enterprise.Mode = enterpriseMode
		c.Enterprise.OrgSlug = "acme-sec3539"
		c.Enterprise.OrgName = "Acme Security 3539"
		c.Enterprise.AuditRetentionDays = 365
		if enterpriseMode {
			c.Enterprise.LicensePublicKey = "sec3539-k1=" + licPubB64
		}
		if rustXNGURL != "" {
			c.WebSearch.RustXNGURL = rustXNGURL
		}
	})

	var opts []appOption
	if rustXNGURL != "" {
		opts = append(opts, withDeps(func(d *app.Deps) {
			d.WebSearch = websearch.Endpoints{RustXNG: rustXNGURL}
		}))
	}
	application, err := newIntegrationApp(ctx, cfg, opts...)
	if err != nil {
		t.Fatalf("newIntegrationApp: %v", err)
	}
	t.Cleanup(application.Close)

	server := httptest.NewUnstartedServer(application.Handler())
	server.Listener = listener
	server.Start()
	serverStarted = true
	registerIntegrationServerCleanup(t, server)

	ownerClient := newSec3539CookieClient(t)
	credSvc := agentcredential.NewWithSigningKey(pool, signingKey)
	authSvc := agentauth.New(pool)
	authSvc.SetSigningKey(signingKey)

	env := &sec3539Env{
		t:           t,
		pool:        pool,
		app:         application,
		server:      server,
		ownerClient: ownerClient,
		credSvc:     credSvc,
		authSvc:     authSvc,
		signingKey:  signingKey,
	}

	env.login(ownerClient, "alice@example.com", alicePassword)
	meStatus, meBody := env.doJSON(ownerClient, http.MethodGet, "/v0/me", nil, nil)
	if meStatus != http.StatusOK {
		t.Fatalf("owner /v0/me: status=%d body=%s", meStatus, string(meBody))
	}
	if enterpriseMode {
		if !strings.Contains(string(meBody), `"org_role":"owner"`) {
			t.Fatalf("expected owner enterprise role in /v0/me, got %s", string(meBody))
		}
		licStatus, licBody := env.doJSON(ownerClient, http.MethodPut, "/v0/tenants/"+acmeTenant+"/enterprise/license", map[string]any{
			"envelope": licEnv,
		}, nil)
		if licStatus != http.StatusOK {
			t.Fatalf("install signed license: status=%d body=%s", licStatus, string(licBody))
		}
	}
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
		VALUES ('room_3539_ctx', $1, 'Security 3539 Context Room', 'actor_acme_alice')`,
		acmeTenant,
	); err != nil {
		t.Fatalf("insert context room: %v", err)
	}
	return env
}

func newSec3539CookieClient(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookiejar.New: %v", err)
	}
	return &http.Client{Jar: jar, Timeout: 20 * time.Second}
}

func (e *sec3539Env) login(client *http.Client, email, password string) {
	e.t.Helper()
	status, body := e.doJSON(client, http.MethodPost, "/v0/auth/login", map[string]string{
		"identifier": email,
		"password":   password,
	}, nil)
	if status != http.StatusOK {
		e.t.Fatalf("login %s failed: status=%d body=%s", email, status, string(body))
	}
}

func (e *sec3539Env) doJSON(client *http.Client, method, path string, payload any, headers map[string]string) (int, []byte) {
	e.t.Helper()
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	var reader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			e.t.Fatalf("marshal %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, e.server.URL+path, reader)
	if err != nil {
		e.t.Fatalf("NewRequest %s %s: %v", method, path, err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		e.t.Fatalf("Do %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatalf("ReadAll %s %s: %v", method, path, err)
	}
	return resp.StatusCode, raw
}

func (e *sec3539Env) doAgent(t *testing.T, token, method, path string, payload any) (int, http.Header, []byte) {
	t.Helper()
	return e.doAgentWithHeaders(t, token, method, path, nil, payload)
}

func (e *sec3539Env) doAgentWithHeaders(t *testing.T, token, method, path string, headers map[string]string, payload any) (int, http.Header, []byte) {
	t.Helper()
	var reader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal agent %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, e.server.URL+path, reader)
	if err != nil {
		t.Fatalf("NewRequest agent %s %s: %v", method, path, err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("Do agent %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll agent %s %s: %v", method, path, err)
	}
	return resp.StatusCode, resp.Header, raw
}

type sec3539User struct {
	client       *http.Client
	memberID     string
	accountID    string
	actorID      string
	email        string
	agentActorID string
	agentMgmtID  string
	agentToken   string
}

func (e *sec3539Env) inviteEnterpriseUser(email, role, displayName string) sec3539User {
	e.t.Helper()
	base := "/v0/tenants/" + acmeTenant + "/enterprise"
	invStatus, invBody := e.doJSON(e.ownerClient, http.MethodPost, base+"/members/invitations", map[string]any{
		"email": email,
		"role":  role,
	}, nil)
	if invStatus != http.StatusCreated {
		e.t.Fatalf("invite %s (%s): status=%d body=%s", email, role, invStatus, string(invBody))
	}
	var invResp httpapi.CreateEnterpriseMemberInvitationResponse
	decode(e.t, invBody, &invResp)

	const pass = "EnterprisePass3539!"
	accStatus, accBody := e.doJSON(nil, http.MethodPost, "/v0/enterprise/invitations/accept", map[string]any{
		"invite_token": invResp.InviteToken,
		"display_name": displayName,
		"password":     pass,
	}, nil)
	if accStatus != http.StatusOK {
		e.t.Fatalf("accept invite %s: status=%d body=%s", email, accStatus, string(accBody))
	}
	var accepted struct {
		Member httpapi.EnterpriseMember `json:"member"`
	}
	decode(e.t, accBody, &accepted)

	client := newSec3539CookieClient(e.t)
	e.login(client, email, pass)
	actorID := ""
	if accepted.Member.ActorId != nil {
		actorID = *accepted.Member.ActorId
	}
	return sec3539User{
		client:    client,
		memberID:  accepted.Member.Id,
		accountID: accepted.Member.AccountId,
		actorID:   actorID,
		email:     email,
	}
}

func (e *sec3539Env) provisionAnotherMeCredential(prefix, ownerActorID, creatorActorID string) (agentActorID, agentMgmtID, token string) {
	e.t.Helper()
	ctx := e.t.Context()
	agentActorID = "actor_am_3539_" + prefix
	agentMgmtID = "agent_am_3539_" + prefix
	computerID := "comp_3539_" + prefix
	handle := "am3539_" + prefix
	if _, err := e.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', $3, $4)`,
		agentActorID, acmeTenant, "AnotherMe "+prefix, handle,
	); err != nil {
		e.t.Fatalf("insert agent actor %s: %v", prefix, err)
	}
	if _, err := e.pool.Exec(ctx, `
		INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at)
		VALUES ($1, $2, 'online', $3, $4, now())`,
		computerID, "Workstation "+prefix, acmeTenant, ownerActorID,
	); err != nil {
		e.t.Fatalf("insert local_computers %s: %v", prefix, err)
	}
	if _, err := e.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id,
			agent_management_id, runtime_model, computer_id, local_runtime_type, workspace_grant_id, assignment_revision
		) VALUES ($1, $2, 'anotherme', 'active', 'AnotherMe agent for test', $3, $4, $4, $5, 'codex-default', $6, 'codex', 'grant_files', 1)`,
		agentActorID, acmeTenant, creatorActorID, ownerActorID, agentMgmtID, computerID,
	); err != nil {
		e.t.Fatalf("insert agent_registrations %s: %v", prefix, err)
	}
	if _, err := e.pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ('room_3539_ctx', $1, $2, 'member', $3)`,
		acmeTenant, agentActorID, creatorActorID,
	); err != nil {
		e.t.Fatalf("insert room_members %s: %v", prefix, err)
	}
	issued, err := e.credSvc.IssueManaged(ctx, agentMgmtID, "sec3539-"+prefix)
	if err != nil {
		e.t.Fatalf("IssueManaged(%s): %v", prefix, err)
	}
	return agentActorID, agentMgmtID, issued.AccessToken
}

func (e *sec3539Env) setSecurityPolicy(t *testing.T, allowWebSearch, allowExternalChannels, allowExternalApps bool) {
	t.Helper()
	status, body := e.doJSON(e.ownerClient, http.MethodPut, "/v0/tenants/"+acmeTenant+"/enterprise/security-policy", map[string]any{
		"airgap_zero_egress":           false,
		"block_public_cloud_models":    false,
		"allowed_model_providers":      []string{},
		"allowed_egress_cidrs":         []string{},
		"allow_external_mcp":           true,
		"allowed_mcp_servers":          []string{},
		"allow_web_search":             allowWebSearch,
		"allow_mobile_relay":           true,
		"allow_skill_external_install": true,
		"require_sso_login":            false,
		"max_session_ttl_hours":        24,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
		"locked_fields":                []string{},
		"custom_rules": map[string]any{
			"allow_external_channels": allowExternalChannels,
			"allow_external_apps":     allowExternalApps,
		},
	}, nil)
	if status != http.StatusOK {
		t.Fatalf("update security policy: status=%d body=%s", status, string(body))
	}
}

func (e *sec3539Env) auditEventCount(t *testing.T, action, targetPath, reasonCode string) int {
	t.Helper()
	var count int
	err := e.pool.QueryRow(t.Context(), `
		SELECT COUNT(*) FROM enterprise_audit_events
		WHERE tenant_id = $1
		  AND action = $2
		  AND ($3 = '' OR target_id LIKE '%' || $3)
		  AND ($4 = '' OR metadata_json->>'reason_code' = $4)`,
		acmeTenant, action, targetPath, reasonCode,
	).Scan(&count)
	if err != nil {
		t.Fatalf("count audit events (%s, %s, %s): %v", action, targetPath, reasonCode, err)
	}
	return count
}

func assertSec3539ErrorEnvelope(t *testing.T, label string, status int, hdr http.Header, body []byte, wantCode, wantField, wantReason string) {
	t.Helper()
	if status != http.StatusForbidden {
		t.Fatalf("[%s] status=%d want 403; body=%s", label, status, string(body))
	}
	if !strings.Contains(hdr.Get("Cache-Control"), "no-store") {
		t.Fatalf("[%s] Cache-Control=%q want no-store", label, hdr.Get("Cache-Control"))
	}
	var env httpapi.ErrorResponse
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("[%s] decode error envelope: %v; body=%s", label, err, string(body))
	}
	if env.Error.Code != wantCode {
		t.Fatalf("[%s] error.code=%q want %q; body=%s", label, env.Error.Code, wantCode, string(body))
	}
	if wantField != "" || wantReason != "" {
		if env.Error.Details == nil || len(*env.Error.Details) == 0 {
			t.Fatalf("[%s] missing error.details; body=%s", label, string(body))
		}
		detail := (*env.Error.Details)[0]
		if wantField != "" && detail.Field != wantField {
			t.Fatalf("[%s] details[0].field=%q want %q; body=%s", label, detail.Field, wantField, string(body))
		}
		if wantReason != "" && detail.Reason != wantReason {
			t.Fatalf("[%s] details[0].reason=%q want %q; body=%s", label, detail.Reason, wantReason, string(body))
		}
	}
}

func startSec3539FakeRustXNG(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		items := make([]map[string]any, 0, 8)
		for i := range 8 {
			items = append(items, map[string]any{
				"title":   "Result " + string(rune('A'+i)),
				"url":     "https://host-" + string(rune('a'+i)) + ".example.org/doc",
				"content": "Concise informative snippet for benign search control.",
				"engines": []string{"bing", "keenable"},
			})
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"results": items})
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestSecurity3539AgentAPIEnterprisePolicyAndRBAC(t *testing.T) {
	allowParallelIntegrationTest(t)

	rustXNG := startSec3539FakeRustXNG(t)
	env := newSec3539Env(t, true, rustXNG.URL)
	ctx := t.Context()

	admin := env.inviteEnterpriseUser("admin-3539@acme.example", ent.RoleAdmin, "Admin 3539")
	member := env.inviteEnterpriseUser("member-3539@acme.example", ent.RoleMember, "Member 3539")
	auditor := env.inviteEnterpriseUser("auditor-3539@acme.example", ent.RoleAuditor, "Auditor 3539")
	suspended := env.inviteEnterpriseUser("suspended-3539@acme.example", ent.RoleMember, "Suspended 3539")

	// Provision AnotherMe agents with Alice (owner) as created_by_actor_id to prove
	// member/auditor agents NEVER inherit the owner creator's enterprise role.
	admin.agentActorID, admin.agentMgmtID, admin.agentToken = env.provisionAnotherMeCredential("admin", admin.actorID, "actor_acme_alice")
	member.agentActorID, member.agentMgmtID, member.agentToken = env.provisionAnotherMeCredential("member", member.actorID, "actor_acme_alice")
	auditor.agentActorID, auditor.agentMgmtID, auditor.agentToken = env.provisionAnotherMeCredential("auditor", auditor.actorID, "actor_acme_alice")
	suspended.agentActorID, suspended.agentMgmtID, suspended.agentToken = env.provisionAnotherMeCredential("susp", suspended.actorID, "actor_acme_alice")

	// Issue a server-signed th_run_* Run Token for auditor as well.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_look_around_configs(agent_actor_id, tenant_id, enabled, last_status)
		VALUES ($1, $2, true, 'running')`, auditor.agentActorID, acmeTenant); err != nil {
		t.Fatalf("seed auditor look_around config: %v", err)
	}
	auditorRunTok, err := env.credSvc.IssueRunToken(ctx, agentcredential.IssueRunTokenInput{
		AgentID:     auditor.agentMgmtID,
		RunID:       "run_auditor_3539",
		ContextKind: agentcredential.ContextKindLookAround,
		ContextID:   "sweep_auditor_3539",
		PolicyMode:  agentcredential.PolicyModeReadOnlySweep,
		TTL:         time.Hour,
	})
	if err != nil {
		t.Fatalf("IssueRunToken(auditor): %v", err)
	}

	roomHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "room",
		"X-TeamHub-Context-Id":   "room_3539_ctx",
	}

	// =========================================================================
	// Group 3A: Member org-shared webhook write restriction vs Admin allowed.
	// =========================================================================
	t.Run("3A_member_webhook_writes_blocked_vs_admin_allowed", func(t *testing.T) {
		env.setSecurityPolicy(t, true, true, true)

		// Admin creates, updates, rotates secret, and deletes a webhook via Agent API.
		st, _, rawCreate := env.doAgent(t, admin.agentToken, http.MethodPost, "/api/agent/v1/webhooks", map[string]any{
			"name":    "Admin Agent Hook 3539",
			"adapter": "github",
		})
		if st != http.StatusCreated {
			t.Fatalf("admin create webhook: status=%d body=%s", st, string(rawCreate))
		}
		var created struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
		}
		decode(t, rawCreate, &created)
		if created.Endpoint.ID == "" {
			t.Fatalf("admin create webhook returned empty ID: %s", string(rawCreate))
		}

		st, _, rawUpdate := env.doAgent(t, admin.agentToken, http.MethodPost, "/api/agent/v1/webhooks/updates", map[string]any{
			"webhook_id": created.Endpoint.ID,
			"name":       "Admin Agent Hook Updated",
		})
		if st != http.StatusOK {
			t.Fatalf("admin update webhook: status=%d body=%s", st, string(rawUpdate))
		}
		st, _, rawRotate := env.doAgent(t, admin.agentToken, http.MethodPost, "/api/agent/v1/webhooks/rotate-secret", map[string]any{
			"webhook_id": created.Endpoint.ID,
		})
		if st != http.StatusOK {
			t.Fatalf("admin rotate webhook secret: status=%d body=%s", st, string(rawRotate))
		}

		// Member is blocked across ALL 4 webhook write routes with 403 FORBIDDEN + rbac.access_denied audit.
		for _, tc := range []struct {
			name string
			path string
			body map[string]any
		}{
			{"create", "/api/agent/v1/webhooks", map[string]any{"name": "Member Hook", "adapter": "github"}},
			{"update", "/api/agent/v1/webhooks/updates", map[string]any{"webhook_id": created.Endpoint.ID, "name": "Hijack"}},
			{"rotate", "/api/agent/v1/webhooks/rotate-secret", map[string]any{"webhook_id": created.Endpoint.ID}},
			{"delete", "/api/agent/v1/webhooks/deletion", map[string]any{"webhook_id": created.Endpoint.ID}},
		} {
			before := env.auditEventCount(t, "rbac.access_denied", tc.path, "member_admin_route_denied")
			mSt, mHdr, mBody := env.doAgent(t, member.agentToken, http.MethodPost, tc.path, tc.body)
			assertSec3539ErrorEnvelope(t, "member_webhook_"+tc.name, mSt, mHdr, mBody, "FORBIDDEN", "", "")
			after := env.auditEventCount(t, "rbac.access_denied", tc.path, "member_admin_route_denied")
			if after != before+1 {
				t.Fatalf("member webhook %s audit delta=%d want 1", tc.name, after-before)
			}
		}

		// Benign control: member retains read-only access to /webhooks/query.
		if qSt, _, qBody := env.doAgent(t, member.agentToken, http.MethodPost, "/api/agent/v1/webhooks/query", map[string]any{"limit": 10}); qSt != http.StatusOK {
			t.Fatalf("member webhooks/query benign control: status=%d body=%s, want 200", qSt, string(qBody))
		}

		// Admin deletes the webhook cleanly.
		if delSt, _, delBody := env.doAgent(t, admin.agentToken, http.MethodPost, "/api/agent/v1/webhooks/deletion", map[string]any{
			"webhook_id": created.Endpoint.ID,
		}); delSt != http.StatusOK {
			t.Fatalf("admin delete webhook: status=%d body=%s", delSt, string(delBody))
		}
	})

	// =========================================================================
	// Group 3B: allow_external_channels=false Policy Lock vs enabled allowed.
	// =========================================================================
	t.Run("3B_allow_external_channels_policy_lock", func(t *testing.T) {
		env.setSecurityPolicy(t, true, false, true)

		lockedCases := []struct {
			name string
			path string
			body map[string]any
		}{
			{"bindings_create", "/api/agent/v1/external-channels/bindings", map[string]any{"provider": "slack", "workspace_id": "T3539"}},
			{"bindings_query", "/api/agent/v1/external-channels/bindings/query", map[string]any{}},
			{"bindings_delete", "/api/agent/v1/external-channels/bindings/deletion", map[string]any{"binding_id": "ecb_missing"}},
			{"askers_allow", "/api/agent/v1/external-channels/askers/allow", map[string]any{"provider": "slack", "workspace_id": "T3539", "external_user_id": "U3539"}},
			{"askers_revoke", "/api/agent/v1/external-channels/askers/revoke", map[string]any{"asker_id": "eask_missing"}},
			{"askers_query", "/api/agent/v1/external-channels/askers/query", map[string]any{}},
			{"threads_query", "/api/agent/v1/external-channels/threads/query", map[string]any{}},
			{"threads_leave", "/api/agent/v1/external-channels/threads/leave", map[string]any{"link_id": "elink_missing"}},
			{"threads_bind", "/api/agent/v1/external-channels/threads/bind-work-item", map[string]any{"link_id": "elink_missing", "work_item_id": "wi_missing"}},
			{"replies_prepare", "/api/agent/v1/external-channels/replies/prepare", map[string]any{"link_id": "elink_missing", "body": "hello"}},
		}
		for _, tc := range lockedCases {
			before := env.auditEventCount(t, "policy.violation_blocked", "", "external_channels_disabled_by_policy")
			st, hdr, body := env.doAgentWithHeaders(t, member.agentToken, http.MethodPost, tc.path, roomHeaders, tc.body)
			assertSec3539ErrorEnvelope(t, "ext_channel_"+tc.name, st, hdr, body, "POLICY_LOCKED", "external_channels", "external_channels_disabled_by_policy")
			after := env.auditEventCount(t, "policy.violation_blocked", "", "external_channels_disabled_by_policy")
			if after != before+1 {
				t.Fatalf("external channel %s audit delta=%d want 1", tc.name, after-before)
			}
		}

		// Even admin is blocked when org policy locks allow_external_channels=false.
		st, hdr, body := env.doAgentWithHeaders(t, admin.agentToken, http.MethodPost, "/api/agent/v1/external-channels/bindings", roomHeaders, map[string]any{
			"provider": "slack", "workspace_id": "T3539_ADMIN",
		})
		assertSec3539ErrorEnvelope(t, "admin_ext_channel_locked", st, hdr, body, "POLICY_LOCKED", "external_channels", "external_channels_disabled_by_policy")

		// Benign control: re-enable allow_external_channels=true -> queries and writes work.
		env.setSecurityPolicy(t, true, true, true)
		if bSt, _, bBody := env.doAgentWithHeaders(t, member.agentToken, http.MethodPost, "/api/agent/v1/external-channels/bindings", roomHeaders, map[string]any{
			"provider":       "slack",
			"workspace_id":   "T3539_ENABLED",
			"signing_secret": "slack-signing-secret-3539",
		}); bSt != http.StatusCreated {
			t.Fatalf("enabled external channel create binding: status=%d body=%s, want 201", bSt, string(bBody))
		}
		if aSt, _, aBody := env.doAgentWithHeaders(t, member.agentToken, http.MethodPost, "/api/agent/v1/external-channels/askers/allow", roomHeaders, map[string]any{
			"provider":         "slack",
			"workspace_id":     "T3539_ENABLED",
			"external_user_id": "U3539_ALLOWED",
			"display_name":     "Allowed User",
		}); aSt != http.StatusCreated {
			t.Fatalf("enabled external channel allow asker: status=%d body=%s, want 201", aSt, string(aBody))
		}
	})

	// =========================================================================
	// Group 3C: Strict auditor isolation across ALL /api/agent/v1/* routes +
	// direct agentcredential/agentauth enforcement.
	// =========================================================================
	t.Run("3C_auditor_strict_isolation_and_audit", func(t *testing.T) {
		env.setSecurityPolicy(t, true, true, true)

		auditorCases := []struct {
			name   string
			token  string
			method string
			path   string
			body   any
		}{
			{"meeting_templates_create", auditor.agentToken, http.MethodPost, "/api/agent/v1/meetings/templates", map[string]any{
				"slug":    "auditor-leak-tpl",
				"name_en": "Auditor Leak Template",
			}},
			{"meeting_templates_list_durable", auditor.agentToken, http.MethodGet, "/api/agent/v1/meetings/templates", nil},
			{"meeting_templates_list_runtoken", auditorRunTok.AccessToken, http.MethodGet, "/api/agent/v1/meetings/templates", nil},
			{"webhooks_create", auditor.agentToken, http.MethodPost, "/api/agent/v1/webhooks", map[string]any{"name": "AudHook", "adapter": "github"}},
			{"webhooks_query", auditor.agentToken, http.MethodPost, "/api/agent/v1/webhooks/query", map[string]any{}},
			{"external_channels_bindings", auditor.agentToken, http.MethodPost, "/api/agent/v1/external-channels/bindings", map[string]any{"provider": "slack", "workspace_id": "TAUD"}},
			{"external_channels_askers", auditor.agentToken, http.MethodPost, "/api/agent/v1/external-channels/askers/query", map[string]any{}},
			{"web_search", auditor.agentToken, http.MethodPost, "/api/agent/v1/web/search", map[string]any{"query": "secret query"}},
			{"connected_apps_execute", auditor.agentToken, http.MethodPost, "/api/agent/v1/apps/tools/execute", map[string]any{"connection_id": "c1", "tool_slug": "GMAIL_FETCH", "tool_version": "20260101_01"}},
			{"connected_apps_list", auditor.agentToken, http.MethodPost, "/api/agent/v1/apps/connections", map[string]any{}},
			{"files_list", auditor.agentToken, http.MethodGet, "/api/agent/v1/files", nil},
			{"whoami_capabilities", auditor.agentToken, http.MethodGet, "/api/agent/v1/whoami/capabilities", nil},
		}
		for _, tc := range auditorCases {
			before := env.auditEventCount(t, "rbac.access_denied", tc.path, "auditor_private_scope_denied")
			st, hdr, body := env.doAgent(t, tc.token, tc.method, tc.path, tc.body)
			assertSec3539ErrorEnvelope(t, "auditor_"+tc.name, st, hdr, body, "FORBIDDEN", "", "")
			after := env.auditEventCount(t, "rbac.access_denied", tc.path, "auditor_private_scope_denied")
			if after != before+1 {
				t.Fatalf("auditor %s audit delta=%d want 1", tc.name, after-before)
			}
		}

		// Verify direct agentcredential.AuthenticateInTx, RevalidateInTx, and agentauth.New(pool).Authorize fail closed.
		audPrincipal, authErr := env.credSvc.Authenticate(ctx, auditor.agentToken)
		if !errors.Is(authErr, agentcredential.ErrAuditorForbidden) || !errors.Is(authErr, agentcredential.ErrForbidden) {
			t.Fatalf("credSvc.Authenticate(auditor) err=%v want ErrAuditorForbidden", authErr)
		}
		if audPrincipal.EnterpriseRole != ent.RoleAuditor {
			t.Fatalf("credSvc.Authenticate(auditor) EnterpriseRole=%q want auditor", audPrincipal.EnterpriseRole)
		}
		tx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("pool.Begin: %v", err)
		}
		if revErr := agentcredential.RevalidateInTx(ctx, tx, audPrincipal); !errors.Is(revErr, agentcredential.ErrAuditorForbidden) {
			_ = tx.Rollback(ctx)
			t.Fatalf("RevalidateInTx(auditor) err=%v want ErrAuditorForbidden", revErr)
		}
		_ = tx.Rollback(ctx)

		if _, err := env.authSvc.Authorize(ctx, auditor.agentToken, "meetings_templates_create"); !errors.Is(err, agentauth.ErrForbidden) {
			t.Fatalf("agentauth.Authorize(auditor) err=%v want ErrForbidden", err)
		}

		// Benign control: active member can create and list meeting summary templates.
		tplSt, _, tplBody := env.doAgent(t, member.agentToken, http.MethodPost, "/api/agent/v1/meetings/templates", map[string]any{
			"slug":    "member-benign-tpl",
			"name_en": "Member Benign Template",
			"sections": []map[string]any{
				{"key": "summary", "heading_en": "Summary"},
			},
		})
		if tplSt != http.StatusCreated {
			t.Fatalf("member create meeting template benign control: status=%d body=%s, want 201", tplSt, string(tplBody))
		}
	})

	// =========================================================================
	// Group 3D: allow_web_search=false & allow_external_apps=false Policy Locks
	// vs enabled allowed.
	// =========================================================================
	t.Run("3D_allow_web_search_and_allow_external_apps_policy_locks", func(t *testing.T) {
		env.setSecurityPolicy(t, false, true, false)

		webCases := []struct {
			name string
			path string
			body map[string]any
		}{
			{"search", "/api/agent/v1/web/search", map[string]any{"query": "enterprise policy test"}},
			{"open", "/api/agent/v1/web/open", map[string]any{"backend": "direct", "url": "https://example.com"}},
			{"backends_query", "/api/agent/v1/web/backends/query", map[string]any{}},
			{"connect", "/api/agent/v1/web/connect", map[string]any{"backend": "tavily"}},
			{"site_auth_check", "/api/agent/v1/web/site-authorizations/check", map[string]any{"url": "https://example.com"}},
			{"local_search_config", "/api/agent/v1/web/local-search/config", map[string]any{}},
		}
		for _, tc := range webCases {
			before := env.auditEventCount(t, "policy.violation_blocked", "", "web_search_disabled_by_policy")
			st, hdr, body := env.doAgent(t, member.agentToken, http.MethodPost, tc.path, tc.body)
			assertSec3539ErrorEnvelope(t, "web_"+tc.name, st, hdr, body, "POLICY_LOCKED", "web_search", "web_search_disabled_by_policy")
			after := env.auditEventCount(t, "policy.violation_blocked", "", "web_search_disabled_by_policy")
			if after != before+1 {
				t.Fatalf("web %s audit delta=%d want 1", tc.name, after-before)
			}
		}

		appCases := []struct {
			name string
			path string
			body map[string]any
		}{
			{"tools_execute", "/api/agent/v1/apps/tools/execute", map[string]any{"connection_id": "external_connection_1", "tool_slug": "GMAIL_LIST_MESSAGES", "tool_version": "20260101_01"}},
			{"connections", "/api/agent/v1/apps/connections", map[string]any{}},
			{"tools_search", "/api/agent/v1/apps/tools/search", map[string]any{"query": "send email"}},
			{"account", "/api/agent/v1/apps/account", map[string]any{"app_key": "gmail"}},
			{"tools_bind", "/api/agent/v1/apps/tools/bind", map[string]any{"tools": []string{"GMAIL_LIST_MESSAGES"}}},
			{"mail_body", "/api/agent/v1/apps/mail-body", map[string]any{"content": "hello"}},
			{"notion_body", "/api/agent/v1/apps/notion-body", map[string]any{"content": "hello", "markdown": true}},
			{"auto_reminders_list", "/api/agent/v1/apps/auto-reminders/list", map[string]any{}},
		}
		for _, tc := range appCases {
			before := env.auditEventCount(t, "policy.violation_blocked", "", "external_apps_disabled_by_policy")
			st, hdr, body := env.doAgent(t, member.agentToken, http.MethodPost, tc.path, tc.body)
			assertSec3539ErrorEnvelope(t, "apps_"+tc.name, st, hdr, body, "POLICY_LOCKED", "external_apps", "external_apps_disabled_by_policy")
			after := env.auditEventCount(t, "policy.violation_blocked", "", "external_apps_disabled_by_policy")
			if after != before+1 {
				t.Fatalf("apps %s audit delta=%d want 1", tc.name, after-before)
			}
		}

		// Benign control: re-enable allow_web_search=true & allow_external_apps=true.
		env.setSecurityPolicy(t, true, true, true)
		if wsSt, _, wsBody := env.doAgent(t, member.agentToken, http.MethodPost, "/api/agent/v1/web/search", map[string]any{
			"query": "rust axum middleware",
		}); wsSt != http.StatusOK {
			t.Fatalf("enabled web/search benign control: status=%d body=%s, want 200", wsSt, string(wsBody))
		}
		if wbSt, _, wbBody := env.doAgent(t, member.agentToken, http.MethodPost, "/api/agent/v1/web/backends/query", map[string]any{}); wbSt != http.StatusOK {
			t.Fatalf("enabled web/backends/query benign control: status=%d body=%s, want 200", wbSt, string(wbBody))
		}
		if caSt, _, caBody := env.doAgent(t, member.agentToken, http.MethodPost, "/api/agent/v1/apps/connections", map[string]any{}); caSt != http.StatusOK {
			t.Fatalf("enabled apps/connections benign control: status=%d body=%s, want 200", caSt, string(caBody))
		}
	})

	// =========================================================================
	// Suspended member 401 control.
	// =========================================================================
	t.Run("suspended_member_agent_returns_401", func(t *testing.T) {
		env.setSecurityPolicy(t, true, true, true)

		st, body := env.doJSON(env.ownerClient, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/enterprise/members/"+suspended.memberID, map[string]any{
			"status": "suspended",
		}, nil)
		if st != http.StatusOK {
			t.Fatalf("suspend member: status=%d body=%s", st, string(body))
		}

		for _, tc := range []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodPost, "/api/agent/v1/meetings/templates", map[string]any{"slug": "susp", "name_en": "Susp"}},
			{http.MethodPost, "/api/agent/v1/webhooks", map[string]any{"name": "Susp", "adapter": "github"}},
			{http.MethodPost, "/api/agent/v1/external-channels/bindings", map[string]any{"provider": "slack", "workspace_id": "TSUSP"}},
			{http.MethodPost, "/api/agent/v1/web/search", map[string]any{"query": "suspended"}},
			{http.MethodPost, "/api/agent/v1/apps/connections", map[string]any{}},
			{http.MethodGet, "/api/agent/v1/files", nil},
		} {
			respSt, _, respBody := env.doAgent(t, suspended.agentToken, tc.method, tc.path, tc.body)
			if respSt != http.StatusUnauthorized {
				t.Fatalf("suspended %s %s: status=%d want 401; body=%s", tc.method, tc.path, respSt, string(respBody))
			}
		}
	})

	// =========================================================================
	// Verify SHA-256 hash-chained enterprise audit log exports cleanly offline.
	// =========================================================================
	t.Run("audit_chain_offline_integrity", func(t *testing.T) {
		expSt, expBody := env.doJSON(auditor.client, http.MethodPost, "/v0/tenants/"+acmeTenant+"/enterprise/audit-events/export", map[string]any{}, nil)
		if expSt != http.StatusOK {
			t.Fatalf("export audit chain as auditor: status=%d body=%s", expSt, string(expBody))
		}
		var report license.AuditExportReport
		decode(t, expBody, &report)
		res, err := license.VerifyAuditExportReport(report, license.AuditVerifyOptions{ExpectedOrgID: report.OrgID})
		if err != nil || !res.Valid {
			t.Fatalf("VerifyAuditExportReport failed: valid=%v err=%v", res.Valid, err)
		}
	})
}

func TestSecurity3539NonEnterpriseBenignControl(t *testing.T) {
	allowParallelIntegrationTest(t)

	rustXNG := startSec3539FakeRustXNG(t)
	env := newSec3539Env(t, false, rustXNG.URL)

	_, _, aliceAgentTok := env.provisionAnotherMeCredential("personal", "actor_acme_alice", "actor_acme_alice")

	roomHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "room",
		"X-TeamHub-Context-Id":   "room_3539_ctx",
	}

	// Non-enterprise mode preserves identical behavior across webhooks, external channels, web search, connected apps, and meeting templates.
	st, _, rawHook := env.doAgent(t, aliceAgentTok, http.MethodPost, "/api/agent/v1/webhooks", map[string]any{
		"name":    "Personal Hook 3539",
		"adapter": "github",
	})
	if st != http.StatusCreated {
		t.Fatalf("personal create webhook: status=%d body=%s", st, string(rawHook))
	}
	if st, _, raw := env.doAgentWithHeaders(t, aliceAgentTok, http.MethodPost, "/api/agent/v1/external-channels/bindings", roomHeaders, map[string]any{
		"provider":       "slack",
		"workspace_id":   "TPERSONAL3539",
		"signing_secret": "personal-secret-3539",
	}); st != http.StatusCreated {
		t.Fatalf("personal external channel create: status=%d body=%s", st, string(raw))
	}
	if st, _, raw := env.doAgent(t, aliceAgentTok, http.MethodPost, "/api/agent/v1/web/search", map[string]any{
		"query": "personal web search control",
	}); st != http.StatusOK {
		t.Fatalf("personal web search: status=%d body=%s", st, string(raw))
	}
	if st, _, raw := env.doAgent(t, aliceAgentTok, http.MethodPost, "/api/agent/v1/apps/connections", map[string]any{}); st != http.StatusOK {
		t.Fatalf("personal connected apps list: status=%d body=%s", st, string(raw))
	}
	if st, _, raw := env.doAgent(t, aliceAgentTok, http.MethodPost, "/api/agent/v1/meetings/templates", map[string]any{
		"slug":    "personal-tpl-3539",
		"name_en": "Personal Template 3539",
	}); st != http.StatusCreated {
		t.Fatalf("personal meeting template create: status=%d body=%s", st, string(raw))
	}
}
