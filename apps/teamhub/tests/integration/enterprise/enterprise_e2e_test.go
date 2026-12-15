package enterprise_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// TestEnterpriseMigrationsAndAppendOnlyAuditTrigger proves migrations 00990 and
// 00991 apply cleanly to real PostgreSQL and that the append-only trigger on
// enterprise_audit_events blocks direct SQL UPDATE and DELETE mutations.
func TestEnterpriseMigrationsAndAppendOnlyAuditTrigger(t *testing.T) {
	env := newEnterprisePGEnv(t, enterpriseEnvOptions{})
	ctx := t.Context()

	// 1. Confirm goose applied both 00990 and 00991.
	for _, version := range []int64{990, 991} {
		var applied bool
		if err := env.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM goose_db_version
				WHERE version_id = $1 AND is_applied = true
			)`, version).Scan(&applied); err != nil {
			t.Fatalf("query goose_db_version %d: %v", version, err)
		}
		if !applied {
			t.Fatalf("expected migration %d to be applied in PostgreSQL", version)
		}
	}

	// 2. Confirm all core and inference pool tables exist in public schema.
	requiredTables := []string{
		"enterprise_organizations",
		"enterprise_sso_providers",
		"enterprise_oidc_states",
		"enterprise_memberships",
		"enterprise_member_invitations",
		"enterprise_licenses",
		"enterprise_license_state",
		"enterprise_security_policies",
		"enterprise_audit_events",
		"enterprise_inference_nodes",
		"enterprise_inference_quotas",
		"enterprise_inference_tokens",
		"enterprise_inference_usage_daily",
	}
	for _, table := range requiredTables {
		var exists bool
		if err := env.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM information_schema.tables
				WHERE table_schema = 'public' AND table_name = $1
			)`, table).Scan(&exists); err != nil {
			t.Fatalf("check table %s: %v", table, err)
		}
		if !exists {
			t.Fatalf("expected table public.%s to exist after migrations 00990 & 00991", table)
		}
	}

	// 3. Produce a real audit event row via HTTP API.
	status, body := env.doJSON(env.ownerClient, http.MethodPatch, "/v0/tenants/"+e2eTenantID+"/enterprise/organization", map[string]any{
		"display_name": "Acme Immutable Audit Corp",
	})
	if status != http.StatusOK {
		t.Fatalf("PATCH organization: status=%d body=%s", status, string(body))
	}

	var eventID, origAction string
	if err := env.pool.QueryRow(ctx, `
		SELECT id, action FROM enterprise_audit_events
		WHERE tenant_id = $1
		ORDER BY chain_seq ASC
		LIMIT 1`, e2eTenantID).Scan(&eventID, &origAction); err != nil {
		t.Fatalf("load inserted enterprise_audit_events row: %v", err)
	}

	// 4. Direct SQL UPDATE must be rejected by the PostgreSQL append-only trigger.
	_, updateErr := env.pool.Exec(ctx, `UPDATE enterprise_audit_events SET action = 'tampered.action' WHERE id = $1`, eventID)
	if updateErr == nil || !strings.Contains(updateErr.Error(), "enterprise_audit_events is append-only") {
		t.Fatalf("expected UPDATE to fail with 'enterprise_audit_events is append-only', got: %v", updateErr)
	}

	// 5. Direct SQL DELETE must be rejected by the PostgreSQL append-only trigger.
	_, deleteErr := env.pool.Exec(ctx, `DELETE FROM enterprise_audit_events WHERE id = $1`, eventID)
	if deleteErr == nil || !strings.Contains(deleteErr.Error(), "enterprise_audit_events is append-only") {
		t.Fatalf("expected DELETE to fail with 'enterprise_audit_events is append-only', got: %v", deleteErr)
	}

	// 6. Confirm row remains unchanged.
	var afterAction string
	if err := env.pool.QueryRow(ctx, `SELECT action FROM enterprise_audit_events WHERE id = $1`, eventID).Scan(&afterAction); err != nil {
		t.Fatalf("re-read audit row after blocked mutations: %v", err)
	}
	if afterAction != origAction {
		t.Fatalf("audit row changed unexpectedly: got %q, want %q", afterAction, origAction)
	}
}

// TestEnterpriseOfflineEd25519LicenseLifecycle exercises real offline Ed25519
// license generation via lingerx-license-tool, HTTP activation, and all four
// runtime states (unlicensed 5-seat fallback, active, grace, expired_readonly)
// backed by real PostgreSQL.
func TestEnterpriseOfflineEd25519LicenseLifecycle(t *testing.T) {
	env := newEnterprisePGEnv(t, enterpriseEnvOptions{strictAirgap: true})
	base := "/v0/tenants/" + e2eTenantID + "/enterprise"
	now := time.Now().UTC()

	// State 1: unlicensed -> 5-seat community fallback.
	status, body := env.doJSON(env.ownerClient, http.MethodGet, base+"/license", nil)
	if status != http.StatusOK {
		t.Fatalf("GET unlicensed /license: status=%d body=%s", status, string(body))
	}
	var unlicensedResp httpapi.EnterpriseLicenseResponse
	if err := json.Unmarshal(body, &unlicensedResp); err != nil {
		t.Fatalf("decode unlicensed response: %v", err)
	}
	if unlicensedResp.Decision.State != httpapi.EnterpriseLicenseStateUnlicensed ||
		unlicensedResp.Decision.EffectiveSeatCap != 5 ||
		unlicensedResp.Decision.AllowSharedInference {
		t.Fatalf("unexpected unlicensed decision: %+v", unlicensedResp.Decision)
	}

	// State 2: active -> signed with lingerx-license-tool and uploaded via HTTP.
	activePath, activeEnv := env.issueLicenseFile(
		now.Add(-time.Hour),
		now.Add(30*24*time.Hour),
		14,
		25,
		4,
		"all",
	)
	// Also verify offline CLI agrees with the issued active .lingerx-license file.
	vCode, vOut, vErr := runLicenseTool(t, "verify", "--file", activePath, "--public-key", env.pubKeyPath)
	if vCode != 0 || !strings.Contains(vOut, `"valid": true`) {
		t.Fatalf("license-tool verify active failed (exit %d): stdout=%s stderr=%s", vCode, vOut, vErr)
	}

	activeResp := env.installLicenseEnvelope(activeEnv)
	if activeResp.Decision.State != httpapi.EnterpriseLicenseStateActive ||
		activeResp.Decision.EffectiveSeatCap != 25 ||
		!activeResp.Decision.AllowAdminWrite ||
		!activeResp.Decision.AllowSharedInference {
		t.Fatalf("unexpected active license decision: %+v", activeResp.Decision)
	}

	// While active, configure strict Org Policy Lock and provision a normal member.
	polStatus, polBody := env.doJSON(env.ownerClient, http.MethodPut, base+"/security-policy", map[string]any{
		"airgap_zero_egress":           true,
		"block_public_cloud_models":    true,
		"allowed_model_providers":      []string{"local", "inference_pool"},
		"allowed_egress_cidrs":         []string{},
		"allow_external_mcp":           false,
		"allowed_mcp_servers":          []string{},
		"allow_web_search":             false,
		"allow_mobile_relay":           false,
		"allow_skill_external_install": false,
		"require_sso_login":            false,
		"max_session_ttl_hours":        24,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
		"locked_fields":                []string{"airgap_zero_egress", "privacy_mode"},
		"custom_rules": map[string]any{
			"privacy_airlock_locked": true,
			"privacy_min_mode":       "strict",
		},
	})
	if polStatus != http.StatusOK {
		t.Fatalf("save security policy while active: status=%d body=%s", polStatus, string(polBody))
	}
	member := env.inviteAndLoginMember("bob-lic@acme.example", ent.RoleMember, "Bob Lic", "EnterprisePass123!")

	// State 3: grace -> expired 2 days ago with 14-day grace period.
	_, graceEnv := env.issueLicenseFile(
		now.Add(-30*24*time.Hour),
		now.Add(-2*24*time.Hour),
		14,
		25,
		4,
		"all",
	)
	graceResp := env.installLicenseEnvelope(graceEnv)
	if graceResp.Decision.State != httpapi.EnterpriseLicenseStateGrace ||
		graceResp.Decision.GraceDaysRemaining <= 0 ||
		!graceResp.Decision.AllowAdminWrite {
		t.Fatalf("unexpected grace license decision: %+v", graceResp.Decision)
	}

	// State 4: expired_readonly -> expired 20 days ago with 14-day grace period.
	_, expiredEnv := env.issueLicenseFile(
		now.Add(-60*24*time.Hour),
		now.Add(-20*24*time.Hour),
		14,
		25,
		4,
		"all",
	)
	expiredResp := env.installLicenseEnvelope(expiredEnv)
	if expiredResp.Decision.State != httpapi.EnterpriseLicenseStateExpiredReadOnly ||
		expiredResp.Decision.AllowAdminWrite ||
		expiredResp.Decision.AllowSharedInference ||
		!expiredResp.Decision.AllowAuditExport ||
		!expiredResp.Decision.EnforceSecurityPolicyLock {
		t.Fatalf("unexpected expired_readonly license decision: %+v", expiredResp.Decision)
	}

	// Confirm persisted license state in PostgreSQL matches expired_readonly.
	var dbState string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT s.status FROM enterprise_license_state s
		JOIN enterprise_organizations o ON o.id = s.org_id
		WHERE o.tenant_id = $1`, e2eTenantID).Scan(&dbState); err != nil {
		t.Fatalf("query enterprise_license_state: %v", err)
	}
	if dbState != string(license.StateExpiredReadOnly) {
		t.Fatalf("enterprise_license_state.status = %q, want %q", dbState, license.StateExpiredReadOnly)
	}

	// Admin mutations must fail with 403 LICENSE_EXPIRED_READONLY.
	invStatus, invBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/members/invitations", map[string]any{
		"email": "blocked-expired@acme.example",
		"role":  "member",
	})
	if invStatus != http.StatusForbidden || !strings.Contains(string(invBody), "LICENSE_EXPIRED_READONLY") {
		t.Fatalf("invite during expired_readonly: status=%d body=%s, want 403 LICENSE_EXPIRED_READONLY", invStatus, string(invBody))
	}

	// Global web-search key writes must reject normal Enterprise members with 403 FORBIDDEN (#1320),
	// while Security Policy Lock MUST remain enforced for owners even in expired_readonly.
	memWSStatus, memWSBody := env.doJSON(member.client, http.MethodPut, "/v0/web-search/backends/tavily/key", map[string]any{
		"api_key": "tvly-expired-member",
	})
	if memWSStatus != http.StatusForbidden || !strings.Contains(string(memWSBody), `"code":"FORBIDDEN"`) {
		t.Fatalf("member web-search key during expired_readonly: status=%d body=%s, want 403 FORBIDDEN", memWSStatus, string(memWSBody))
	}
	wsStatus, wsBody := env.doJSON(env.ownerClient, http.MethodPut, "/v0/web-search/backends/tavily/key", map[string]any{
		"api_key": "tvly-expired-test",
	})
	if wsStatus != http.StatusForbidden || !strings.Contains(string(wsBody), "POLICY_LOCKED") {
		t.Fatalf("owner web-search key during expired_readonly: status=%d body=%s, want 403 POLICY_LOCKED", wsStatus, string(wsBody))
	}

	// Compliance audit exports (both raw chain and multi-format report) MUST still return 200 OK!
	rawExpStatus, rawExpBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit-events/export", map[string]any{})
	if rawExpStatus != http.StatusOK {
		t.Fatalf("audit-events/export during expired_readonly: status=%d body=%s", rawExpStatus, string(rawExpBody))
	}
	compStatus, compBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit/report", map[string]any{"format": "json"})
	if compStatus != http.StatusOK {
		t.Fatalf("audit/report during expired_readonly: status=%d body=%s", compStatus, string(compBody))
	}

	// Offline renewal from expired_readonly back to active must remain permanently open.
	renewed := env.installActiveLicense(50, 8)
	if renewed.Decision.State != httpapi.EnterpriseLicenseStateActive || renewed.Decision.EffectiveSeatCap != 50 {
		t.Fatalf("expected renewed active 50-seat license, got %+v", renewed.Decision)
	}
}

// TestEnterpriseOIDCSSORBACAndAtomicOffboarding verifies full OIDC PKCE +
// browser-binding-cookie login with JIT provisioning against a local fake IdP,
// auditor 403 isolation from private rooms, and one-click atomic offboarding
// immediately returning 401 and freeing 1 seat.
func TestEnterpriseOIDCSSORBACAndAtomicOffboarding(t *testing.T) {
	env := newEnterprisePGEnv(t, enterpriseEnvOptions{})
	env.installActiveLicense(25, 4)
	idp := startFakeOIDCIdP(t)
	base := "/v0/tenants/" + e2eTenantID + "/enterprise"

	// 1. Owner registers the OIDC provider backed by our local fake IdP.
	createStatus, createBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/sso/providers", map[string]any{
		"slug":                     "corp-oidc",
		"display_name":             "Acme Corporate OIDC",
		"protocol":                 "oidc",
		"enabled":                  true,
		"issuer_url":               idp.server.URL,
		"client_id":                "linger-e2e-client",
		"client_secret":            "linger-e2e-secret",
		"scopes":                   []string{"openid", "profile", "email"},
		"allowed_email_domains":    []string{"acme.example"},
		"default_role":             "member",
		"role_claim_name":          "groups",
		"role_mapping":             map[string]string{"corp-auditors": "auditor", "corp-engineers": "member"},
		"jit_provisioning_enabled": true,
		"enforce_sso_only":         false,
		"extra_config":             map[string]any{"allow_private_lan_issuer": true, "require_https": false},
	})
	if createStatus != http.StatusCreated {
		t.Fatalf("create OIDC provider: status=%d body=%s", createStatus, string(createBody))
	}

	// Verify public login discovery advertises the enabled provider.
	pubStatus, pubBody := env.doJSON(nil, http.MethodGet, "/v0/enterprise/sso/providers", nil)
	if pubStatus != http.StatusOK || !strings.Contains(string(pubBody), `"slug":"corp-oidc"`) {
		t.Fatalf("public SSO discovery: status=%d body=%s", pubStatus, string(pubBody))
	}

	// 2. Owner creates a private Room and posts a confidential message in it.
	roomStatus, roomBody := env.doJSON(env.ownerClient, http.MethodPost, "/v0/tenants/"+e2eTenantID+"/rooms", map[string]any{
		"name":        "Executive Strategy Room",
		"description": "Confidential private room",
	}, [2]string{"Idempotency-Key", "e2e-private-room-1"})
	if roomStatus != http.StatusCreated {
		t.Fatalf("create private room: status=%d body=%s", roomStatus, string(roomBody))
	}
	var createdRoom struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(roomBody, &createdRoom); err != nil || createdRoom.ID == "" {
		t.Fatalf("decode created room: err=%v body=%s", err, string(roomBody))
	}

	// 3. Negative CSRF check: callback without linger_oidc_bind cookie must fail with 401.
	idp.setNextUser(fakeOIDCUser{Sub: "sub-csrf", Email: "csrf@acme.example", Name: "CSRF", Groups: []string{"corp-engineers"}})
	csrfClient := newCookieClient(t)
	redirectURI := env.server.URL + "/v0/enterprise/sso/corp-oidc/callback"
	stCode, stBody := env.doJSON(csrfClient, http.MethodPost, "/v0/enterprise/sso/corp-oidc/start", map[string]any{
		"redirect_uri": redirectURI,
	})
	if stCode != http.StatusOK {
		t.Fatalf("CSRF start failed: status=%d body=%s", stCode, string(stBody))
	}
	var stResp httpapi.StartEnterpriseSSOLoginResponse
	_ = json.Unmarshal(stBody, &stResp)
	noFollow := &http.Client{
		Timeout:       10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	authResp, err := noFollow.Get(stResp.AuthorizationUrl)
	if err != nil {
		t.Fatalf("CSRF IdP authorize: %v", err)
	}
	_ = authResp.Body.Close()
	parsedCSRFCB, _ := url.Parse(authResp.Header.Get("Location"))
	// Send callback using a fresh client WITHOUT the binding cookie.
	noCookieStatus, noCookieBody := env.doJSON(nil, http.MethodGet, parsedCSRFCB.Path+"?"+parsedCSRFCB.RawQuery, nil)
	if noCookieStatus != http.StatusUnauthorized {
		t.Fatalf("callback without binding cookie: status=%d body=%s, want 401", noCookieStatus, string(noCookieBody))
	}

	// 4. Complete real PKCE + binding-cookie OIDC login for Auditor -> JIT member created as auditor.
	auditorClient, _, auditorCBPath := completeOIDCLoginFlow(t, env, idp, "corp-oidc", fakeOIDCUser{
		Sub:    "sub-auditor-001",
		Email:  "auditor@acme.example",
		Name:   "Compliance Auditor",
		Groups: []string{"corp-auditors"},
	})

	// Replay of the already-consumed OIDC callback state must fail with 401.
	replayStatus, _ := env.doJSON(auditorClient, http.MethodGet, auditorCBPath, nil)
	if replayStatus != http.StatusUnauthorized {
		t.Fatalf("replayed OIDC state: status=%d, want 401", replayStatus)
	}

	// Auditor can read enterprise audit events (200) but MUST get 403 on private Room messages!
	audOKStatus, audOKBody := env.doJSON(auditorClient, http.MethodGet, base+"/audit-events", nil)
	if audOKStatus != http.StatusOK {
		t.Fatalf("auditor list audit events: status=%d body=%s", audOKStatus, string(audOKBody))
	}
	audRoomStatus, audRoomBody := env.doJSON(auditorClient, http.MethodGet, "/v0/rooms/"+createdRoom.ID+"/messages", nil)
	if audRoomStatus != http.StatusForbidden {
		t.Fatalf("auditor GET private room messages: status=%d body=%s, want 403", audRoomStatus, string(audRoomBody))
	}
	audPostStatus, audPostBody := env.doJSON(auditorClient, http.MethodPost, "/v0/rooms/"+createdRoom.ID+"/messages", map[string]any{
		"text": "auditor write attempt",
	}, [2]string{"Idempotency-Key", "aud-deny-1"})
	if audPostStatus != http.StatusForbidden {
		t.Fatalf("auditor POST private room message: status=%d body=%s, want 403", audPostStatus, string(audPostBody))
	}

	// 5. Complete real PKCE + binding-cookie OIDC login for Engineer -> JIT member created as member.
	engClient, engAccountID, _ := completeOIDCLoginFlow(t, env, idp, "corp-oidc", fakeOIDCUser{
		Sub:    "sub-eng-002",
		Email:  "engineer@acme.example",
		Name:   "Jane Engineer",
		Groups: []string{"corp-engineers"},
	})

	// Confirm occupied_seats == 3 (owner + auditor + engineer) and locate engineer's member ID.
	memStatus, memBody := env.doJSON(env.ownerClient, http.MethodGet, base+"/members", nil)
	if memStatus != http.StatusOK {
		t.Fatalf("list members before offboard: status=%d body=%s", memStatus, string(memBody))
	}
	var beforeMembers httpapi.EnterpriseMemberListResponse
	if err := json.Unmarshal(memBody, &beforeMembers); err != nil {
		t.Fatalf("decode members before offboard: %v", err)
	}
	if beforeMembers.OccupiedSeats != 3 {
		t.Fatalf("expected occupied_seats=3 before offboarding, got %d", beforeMembers.OccupiedSeats)
	}
	var engMemberID string
	for _, m := range beforeMembers.Members {
		if m.AccountId == engAccountID {
			engMemberID = m.Id
			break
		}
	}
	if engMemberID == "" {
		t.Fatalf("could not locate JIT member for account %s", engAccountID)
	}

	// Engineer mints an lxpool_ inference token and verifies active session + token before offboarding.
	tokStatus, tokBody := env.doJSON(engClient, http.MethodPost, base+"/inference-pool/tokens", map[string]any{
		"label": "eng-workstation",
	})
	if tokStatus != http.StatusCreated {
		t.Fatalf("engineer mint inference token: status=%d body=%s", tokStatus, string(tokBody))
	}
	var engTok httpapi.CreateEnterpriseInferenceTokenResponse
	_ = json.Unmarshal(tokBody, &engTok)

	if st, body := env.doJSON(engClient, http.MethodGet, "/v0/me", nil); st != http.StatusOK {
		t.Fatalf("engineer /v0/me before offboard: status=%d body=%s", st, string(body))
	}
	if st, body := env.doJSON(nil, http.MethodGet, "/v1/enterprise/inference/v1/models", nil, [2]string{"Authorization", "Bearer " + engTok.RawToken}); st != http.StatusOK {
		t.Fatalf("engineer lxpool token before offboard: status=%d body=%s", st, string(body))
	}

	// 6. Owner executes one-click atomic offboarding.
	offStatus, offBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/members/"+engMemberID+"/offboard", map[string]any{
		"reason": "employee_departed",
	})
	if offStatus != http.StatusOK {
		t.Fatalf("offboard engineer: status=%d body=%s", offStatus, string(offBody))
	}
	var offResp httpapi.OffboardEnterpriseMemberResponse
	if err := json.Unmarshal(offBody, &offResp); err != nil {
		t.Fatalf("decode offboard response: %v", err)
	}
	if offResp.Member.Status != "offboarded" || offResp.Member.SeatOccupied ||
		offResp.RevokedSessionsCount < 1 || offResp.RevokedInferenceTokensCount < 1 {
		t.Fatalf("unexpected offboard result: %+v", offResp)
	}

	// Immediately after offboarding: original session returns 401, lxpool_ token returns 401, and 1 seat is freed!
	if st, body := env.doJSON(engClient, http.MethodGet, "/v0/me", nil); st != http.StatusUnauthorized {
		t.Fatalf("engineer /v0/me after offboard: status=%d body=%s, want 401", st, string(body))
	}
	if st, body := env.doJSON(nil, http.MethodGet, "/v1/enterprise/inference/v1/models", nil, [2]string{"Authorization", "Bearer " + engTok.RawToken}); st != http.StatusUnauthorized {
		t.Fatalf("engineer lxpool token after offboard: status=%d body=%s, want 401", st, string(body))
	}

	// Confirm PostgreSQL auth_sessions revoked_reason='offboarded' and seat count dropped from 3 to 2.
	var revokedReason string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT revoked_reason FROM auth_sessions
		WHERE account_id = $1 AND revoked_at IS NOT NULL
		ORDER BY revoked_at DESC
		LIMIT 1`, engAccountID).Scan(&revokedReason); err != nil {
		t.Fatalf("query revoked auth_sessions row: %v", err)
	}
	if revokedReason != "offboarded" {
		t.Fatalf("auth_sessions.revoked_reason = %q, want offboarded", revokedReason)
	}

	afterStatus, afterBody := env.doJSON(env.ownerClient, http.MethodGet, base+"/members", nil)
	if afterStatus != http.StatusOK {
		t.Fatalf("list members after offboard: status=%d body=%s", afterStatus, string(afterBody))
	}
	var afterMembers httpapi.EnterpriseMemberListResponse
	_ = json.Unmarshal(afterBody, &afterMembers)
	if afterMembers.OccupiedSeats != beforeMembers.OccupiedSeats-1 {
		t.Fatalf("expected 1 seat released (from %d to %d), got %d",
			beforeMembers.OccupiedSeats, beforeMembers.OccupiedSeats-1, afterMembers.OccupiedSeats)
	}
}

// TestEnterpriseOrgPolicyLockAndAuditLedger proves strict_airgap + Privacy
// Airlock strict + org RE2 regex rules persist in PostgreSQL, reject member
// downgrades with 403 POLICY_LOCKED, and record every denial in the SHA-256
// audit hash chain.
func TestEnterpriseOrgPolicyLockAndAuditLedger(t *testing.T) {
	env := newEnterprisePGEnv(t, enterpriseEnvOptions{strictAirgap: true})
	env.installActiveLicense(25, 4)
	base := "/v0/tenants/" + e2eTenantID + "/enterprise"

	member := env.inviteAndLoginMember("pol-member@acme.example", ent.RoleMember, "Policy Member", "EnterprisePass123!")

	// Register a real local_computers row owned by the member in PostgreSQL.
	compID := "comp_e2e_policy_1"
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at)
		VALUES($1, 'Member Workstation', 'online', $2, $3, now())`,
		compID, e2eTenantID, member.actorID); err != nil {
		t.Fatalf("insert local_computers row: %v", err)
	}

	// Owner locks strict_airgap + Privacy Airlock strict + required categories + org glossary + RE2 regex.
	saveStatus, saveBody := env.doJSON(env.ownerClient, http.MethodPut, base+"/security-policy", map[string]any{
		"airgap_zero_egress":           true,
		"block_public_cloud_models":    true,
		"allowed_model_providers":      []string{"local", "inference_pool"},
		"allowed_egress_cidrs":         []string{},
		"allow_external_mcp":           false,
		"allowed_mcp_servers":          []string{"internal-git"},
		"allow_web_search":             false,
		"allow_mobile_relay":           false,
		"allow_skill_external_install": false,
		"require_sso_login":            false,
		"max_session_ttl_hours":        12,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
		"locked_fields":                []string{"airgap_zero_egress", "privacy_mode", "org_glossary", "block_public_cloud_models"},
		"custom_rules": map[string]any{
			"network_mode":                      "strict_airgap",
			"privacy_airlock_locked":            true,
			"privacy_min_mode":                  "strict",
			"privacy_required_block_categories": []string{"SECRET", "PII"},
			"privacy_disallow_cloud_override":   true,
			"privacy_org_glossary": []map[string]any{
				{"term": "ProjectHelios", "category": "INTERNAL_PROJECT", "whole_word": true},
			},
			"privacy_org_regex_rules": []map[string]any{
				{"id": "wafer-lot", "name": "Wafer Lot", "pattern": `WAFER-[0-9]{6}`, "category": "INTERNAL_PROJECT"},
			},
		},
	})
	if saveStatus != http.StatusOK {
		t.Fatalf("PUT /security-policy: status=%d body=%s", saveStatus, string(saveBody))
	}

	// Verify persisted RE2 regex rule round-trips cleanly from PostgreSQL.
	getPolStatus, getPolBody := env.doJSON(member.client, http.MethodGet, base+"/security-policy", nil)
	if getPolStatus != http.StatusOK || !strings.Contains(string(getPolBody), `WAFER-[0-9]{6}`) {
		t.Fatalf("GET /security-policy: status=%d body=%s", getPolStatus, string(getPolBody))
	}

	compBase := "/v0/tenants/" + e2eTenantID + "/local-computers/" + compID
	downgradeAttempts := []struct {
		name   string
		client *http.Client
		method string
		path   string
		body   any
	}{
		{"disable_privacy_airlock", member.client, http.MethodPatch, compBase + "/privacy-router/policy", map[string]any{"mode": "off"}},
		{"downgrade_privacy_mode", member.client, http.MethodPatch, compBase + "/privacy-router/policy", map[string]any{"mode": "standard"}},
		{"drop_required_block_category", member.client, http.MethodPatch, compBase + "/privacy-router/policy", map[string]any{"mode": "strict", "block_categories": []string{"SECRET"}}},
		{"delete_org_glossary_term", member.client, http.MethodPut, compBase + "/privacy-router/glossary", map[string]any{"entries": []any{}}},
		{"force_cloud_override", member.client, http.MethodPost, compBase + "/privacy-router/decisions/dec_e2e_1", map[string]any{"choice": "pseudonymize_and_send"}},
		{"public_cloud_byok_source", member.client, http.MethodPost, compBase + "/model-source", map[string]any{
			"mode": "byok",
			"byok": map[string]any{
				"base_url": "https://api.openai.com",
				"path":     "/v1",
				"endpoint": "/chat/completions",
				"protocol": "openai-chat",
				"model_id": "gpt-4o",
				"api_key":  "sk-public-denied",
			},
		}},
		{"enable_web_search_key_owner_policy", env.ownerClient, http.MethodPut, "/v0/web-search/backends/tavily/key", map[string]any{"api_key": "tvly-denied"}},
		{"delete_web_search_key_owner_policy", env.ownerClient, http.MethodDelete, "/v0/web-search/backends/tavily/key", nil},
		{"clear_web_search_default_owner_policy", env.ownerClient, http.MethodDelete, "/v0/web-search/default", nil},
		{"disable_local_airgap_mode", member.client, http.MethodPut, "/v0/local/airgap", map[string]any{"enabled": false, "source": "topbar"}},
	}

	for _, tc := range downgradeAttempts {
		st, body := env.doJSON(tc.client, tc.method, tc.path, tc.body)
		if st != http.StatusForbidden || !strings.Contains(string(body), "POLICY_LOCKED") {
			t.Fatalf("[%s] %s %s: status=%d body=%s, want 403 POLICY_LOCKED", tc.name, tc.method, tc.path, st, string(body))
		}
	}

	// Enterprise normal member must be rejected by RBAC (403 FORBIDDEN) on all 4 global config/secret write groups (#1320).
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"member_delete_web_search_key", http.MethodDelete, "/v0/web-search/backends/tavily/key", nil},
		{"member_delete_web_search_default", http.MethodDelete, "/v0/web-search/default", nil},
		{"member_put_external_apps_key", http.MethodPut, "/v0/external-apps/provider-key", map[string]any{"api_key": "cmp-denied"}},
		{"member_put_voice_provider_key", http.MethodPut, "/v0/voice-provider-keys/openai", map[string]any{"api_key": "sk-denied"}},
	} {
		st, body := env.doJSON(member.client, tc.method, tc.path, tc.body)
		if st != http.StatusForbidden || !strings.Contains(string(body), `"code":"FORBIDDEN"`) {
			t.Fatalf("[%s] %s %s: status=%d body=%s, want 403 FORBIDDEN", tc.name, tc.method, tc.path, st, string(body))
		}
	}

	// Verify all blocked attempts landed in the PostgreSQL SHA-256 hash-chained audit ledger.
	audStatus, audBody := env.doJSON(env.ownerClient, http.MethodGet, base+"/audit-events?action=policy.violation_blocked&limit=50", nil)
	if audStatus != http.StatusOK {
		t.Fatalf("list policy violations: status=%d body=%s", audStatus, string(audBody))
	}
	var audList httpapi.EnterpriseAuditEventListResponse
	if err := json.Unmarshal(audBody, &audList); err != nil {
		t.Fatalf("decode policy violation list: %v", err)
	}
	if len(audList.Events) < len(downgradeAttempts) {
		t.Fatalf("expected >=%d policy.violation_blocked events, got %d", len(downgradeAttempts), len(audList.Events))
	}

	// Verify the full hash chain stored in PostgreSQL is unbroken.
	expStatus, expBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit-events/export", map[string]any{})
	if expStatus != http.StatusOK {
		t.Fatalf("export audit chain: status=%d body=%s", expStatus, string(expBody))
	}
	res, err := license.VerifyAuditExportJSON(expBody, license.AuditVerifyOptions{})
	if err != nil || !res.Valid || res.Status != license.AuditVerifyStatusValid {
		t.Fatalf("PostgreSQL audit hash chain failed verification: res=%+v err=%v", res, err)
	}

	// Verify allowlist_only partial PATCH without name resolves persisted server Name from DB (#1321).
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET agent_type = 'anotherme',
		    receives_all_messages = true,
		    represented_human_actor_id = 'actor_acme_alice',
		    user_artifact_owner_actor_id = 'actor_acme_alice'
		WHERE tenant_id = $1 AND actor_id = 'actor_acme_official'
	`, e2eTenantID); err != nil {
		t.Fatalf("seed owner anotherme agent for MCP test: %v", err)
	}
	var ownerAnotherMeID string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT actor_id
		FROM agent_registrations
		WHERE tenant_id = $1 AND agent_type = 'anotherme' AND status = 'active'
		LIMIT 1`, e2eTenantID).Scan(&ownerAnotherMeID); err != nil {
		t.Fatalf("find owner anotherme agent for MCP test: %v", err)
	}
	mcpBase := "/v0/tenants/" + e2eTenantID + "/agents/" + ownerAnotherMeID + "/mcp-servers"
	createMCPStatus, createMCPBody := env.doJSON(env.ownerClient, http.MethodPost, mcpBase, map[string]any{
		"name":      "internal-git",
		"transport": "streamable_http",
		"url":       "https://mcp.example.com/v1",
	})
	if createMCPStatus != http.StatusCreated {
		t.Fatalf("create allowlisted MCP server: status=%d body=%s", createMCPStatus, string(createMCPBody))
	}
	var createdMCP httpapi.AgentMcpServer
	if err := json.Unmarshal(createMCPBody, &createdMCP); err != nil || createdMCP.McpServerId == "" {
		t.Fatalf("decode created MCP server: err=%v body=%s", err, string(createMCPBody))
	}
	patchMCPStatus, patchMCPBody := env.doJSON(env.ownerClient, http.MethodPatch, mcpBase+"/"+createdMCP.McpServerId, map[string]any{
		"enabled": false,
	})
	if patchMCPStatus != http.StatusOK {
		t.Fatalf("partial PATCH disable allowlisted MCP server: status=%d body=%s, want 200", patchMCPStatus, string(patchMCPBody))
	}
	var patchedMCP httpapi.AgentMcpServer
	if err := json.Unmarshal(patchMCPBody, &patchedMCP); err != nil || patchedMCP.Enabled {
		t.Fatalf("expected enabled=false after partial PATCH: %+v err=%v", patchedMCP, err)
	}
	renameStatus, renameBody := env.doJSON(env.ownerClient, http.MethodPatch, mcpBase+"/"+createdMCP.McpServerId, map[string]any{
		"name": "unapproved-external-mcp",
	})
	if renameStatus != http.StatusForbidden || !strings.Contains(string(renameBody), "mcp_server_not_allowlisted") {
		t.Fatalf("rename to unallowlisted MCP server: status=%d body=%s, want 403 mcp_server_not_allowlisted", renameStatus, string(renameBody))
	}
}

// TestEnterpriseAuditHashChainComplianceReportsAndOfflineCLI verifies JSON, CSV,
// and printable HTML compliance certificate exports, ZERO_EXFILTRATION_VERIFIED
// verdict computation, and offline lingerx-license-tool verify-audit passing on
// valid exports while catching any single-byte tamper.
func TestEnterpriseAuditHashChainComplianceReportsAndOfflineCLI(t *testing.T) {
	env := newEnterprisePGEnv(t, enterpriseEnvOptions{strictAirgap: true})
	env.installActiveLicense(25, 4)
	base := "/v0/tenants/" + e2eTenantID + "/enterprise"

	// Configure strict airgap policy so all ledger events operate under continuous airgap lock.
	polStatus, polBody := env.doJSON(env.ownerClient, http.MethodPut, base+"/security-policy", map[string]any{
		"airgap_zero_egress":           true,
		"block_public_cloud_models":    true,
		"allowed_model_providers":      []string{"local", "inference_pool"},
		"allowed_egress_cidrs":         []string{},
		"allow_external_mcp":           false,
		"allowed_mcp_servers":          []string{},
		"allow_web_search":             false,
		"allow_mobile_relay":           false,
		"allow_skill_external_install": false,
		"require_sso_login":            false,
		"max_session_ttl_hours":        24,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
		"locked_fields":                []string{"airgap_zero_egress", "privacy_mode"},
		"custom_rules": map[string]any{
			"privacy_airlock_locked": true,
			"privacy_min_mode":       "strict",
		},
	})
	if polStatus != http.StatusOK {
		t.Fatalf("save strict airgap policy: status=%d body=%s", polStatus, string(polBody))
	}

	// Zero-plaintext sanitizer must reject raw prompt/secret material on daemon ingest.
	badIngestStatus, _ := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit/ingest", map[string]any{
		"events": []map[string]any{{
			"event_type":    "airlock.decision",
			"computer_id":   "comp_airgap_1",
			"action":        "airlock.redacted",
			"outcome":       "success",
			"domain_class":  "loopback",
			"airgap_locked": true,
			"attributes":    map[string]string{"prompt": "raw secret prompt must fail"},
		}},
	})
	if badIngestStatus != http.StatusBadRequest {
		t.Fatalf("plaintext daemon audit ingest: status=%d, want 400", badIngestStatus)
	}

	// Ingest clean zero-plaintext airlock & local inference telemetry events.
	ingestStatus, ingestBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit/ingest", map[string]any{
		"events": []map[string]any{
			{
				"event_type":               "airlock.decision",
				"computer_id":              "comp_airgap_1",
				"action":                   "airlock.redacted",
				"outcome":                  "success",
				"network_mode":             "strict_airgap",
				"domain_class":             "loopback",
				"model_source":             "local",
				"model_id":                 "qwen2.5-32b",
				"local_tokens":             512,
				"redacted_total":           3,
				"redacted_category_counts": map[string]int{"SECRET": 2, "INTERNAL_PROJECT": 1},
				"airgap_locked":            true,
			},
			{
				"event_type":    "egress.attempt",
				"computer_id":   "comp_airgap_1",
				"action":        "egress.blocked",
				"outcome":       "denied",
				"network_mode":  "strict_airgap",
				"domain_class":  "internet",
				"target_host":   "api.openai.com",
				"bytes_sent":    0,
				"airgap_locked": true,
			},
		},
	})
	if ingestStatus != http.StatusOK {
		t.Fatalf("ingest clean daemon audit events: status=%d body=%s", ingestStatus, string(ingestBody))
	}

	// 1. Export JSON compliance certificate and assert ZERO_EXFILTRATION_VERIFIED.
	jsonStatus, jsonBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit/report", map[string]any{
		"format": "json",
	})
	if jsonStatus != http.StatusOK {
		t.Fatalf("export compliance JSON: status=%d body=%s", jsonStatus, string(jsonBody))
	}
	var compReport audit.ComplianceReport
	if err := json.Unmarshal(jsonBody, &compReport); err != nil {
		t.Fatalf("decode compliance JSON report: %v", err)
	}
	if compReport.Summary.Verdict != audit.VerdictZeroExfiltrationVerified {
		t.Fatalf("expected ZERO_EXFILTRATION_VERIFIED, got %s (reasons=%v)", compReport.Summary.Verdict, compReport.Summary.VerdictReasons)
	}
	if !compReport.Summary.ChainVerified || compReport.Summary.InternetBytesSent != 0 || compReport.Summary.CloudTokens != 0 ||
		!compReport.Summary.AirgapLockContinuous || compReport.Summary.TotalRedacted != 3 || compReport.Summary.BlockedEgressCount < 1 {
		t.Fatalf("unexpected compliance summary: %+v", compReport.Summary)
	}

	// 2. Export CSV compliance report.
	csvStatus, csvBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit/report", map[string]any{
		"format": "csv",
	})
	if csvStatus != http.StatusOK || !strings.Contains(string(csvBody), "airlock.redacted") || !strings.Contains(string(csvBody), "event_hash") {
		t.Fatalf("export compliance CSV: status=%d body_len=%d", csvStatus, len(csvBody))
	}

	// 3. Export printable zero-external-dependency HTML compliance certificate.
	htmlStatus, htmlBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit/report", map[string]any{
		"format": "html",
	})
	htmlText := string(htmlBody)
	if htmlStatus != http.StatusOK ||
		!strings.Contains(htmlText, "ZERO_EXFILTRATION_VERIFIED") ||
		!strings.Contains(htmlText, "@media print") ||
		!strings.Contains(htmlText, "lingerx-license-tool verify-audit") {
		t.Fatalf("export compliance HTML missing expected markers: status=%d len=%d", htmlStatus, len(htmlBody))
	}
	if strings.Contains(htmlText, "<script") || strings.Contains(htmlText, "https://") || strings.Contains(htmlText, "http://") {
		t.Fatalf("printable compliance HTML must contain zero scripts or external URLs")
	}

	// 4. Export raw PostgreSQL hash-chain JSON (lingerx.audit.export/v1).
	rawExportStatus, rawExportBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/audit-events/export", map[string]any{})
	if rawExportStatus != http.StatusOK {
		t.Fatalf("export raw audit chain: status=%d body=%s", rawExportStatus, string(rawExportBody))
	}

	tmpDir := t.TempDir()
	rawExportPath := filepath.Join(tmpDir, "raw-audit-export.json")
	compReportPath := filepath.Join(tmpDir, "compliance-report.json")
	if err := os.WriteFile(rawExportPath, rawExportBody, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(compReportPath, jsonBody, 0o600); err != nil {
		t.Fatal(err)
	}

	// 5. Run real lingerx-license-tool verify-audit on BOTH valid JSON exports -> CHAIN VALID!
	for _, tc := range []struct {
		name string
		path string
	}{
		{"raw_audit_export_v1", rawExportPath},
		{"compliance_report_v1", compReportPath},
	} {
		code, stdout, stderr := runLicenseTool(t, "verify-audit", "--file", tc.path)
		if code != 0 || !strings.Contains(stdout, license.AuditVerifyStatusValid) || !strings.Contains(stdout, `"valid": true`) {
			t.Fatalf("[%s] verify-audit valid failed (exit %d): stdout=%s stderr=%s", tc.name, code, stdout, stderr)
		}
	}

	// 6. Single-byte tamper in raw audit export JSON -> MUST fail offline verification!
	tamperedRaw := strings.Replace(string(rawExportBody), `"airlock.redacted"`, `"airlock.redactee"`, 1)
	if tamperedRaw == string(rawExportBody) {
		t.Fatal("failed to construct single-byte tamper for raw audit export")
	}
	tamperedRawPath := filepath.Join(tmpDir, "tampered-raw.json")
	if err := os.WriteFile(tamperedRawPath, []byte(tamperedRaw), 0o600); err != nil {
		t.Fatal(err)
	}
	badCode, badOut, _ := runLicenseTool(t, "verify-audit", "--file", tamperedRawPath)
	if badCode == 0 || !strings.Contains(badOut, license.AuditVerifyStatusInvalid) || !strings.Contains(badOut, `"valid": false`) {
		t.Fatalf("expected raw single-byte tamper to fail verify-audit: exit=%d stdout=%s", badCode, badOut)
	}

	// 7. Single-byte tamper in compliance report JSON -> MUST fail offline verification!
	tamperedComp := strings.Replace(string(jsonBody), `"airlock.redacted"`, `"airlock.redactee"`, 1)
	if tamperedComp == string(jsonBody) {
		t.Fatal("failed to construct single-byte tamper for compliance report")
	}
	tamperedCompPath := filepath.Join(tmpDir, "tampered-compliance.json")
	if err := os.WriteFile(tamperedCompPath, []byte(tamperedComp), 0o600); err != nil {
		t.Fatal(err)
	}
	badCompCode, badCompOut, _ := runLicenseTool(t, "verify-audit", "--file", tamperedCompPath)
	if badCompCode == 0 || !strings.Contains(badCompOut, license.AuditVerifyStatusInvalid) || !strings.Contains(badCompOut, `"valid": false`) {
		t.Fatalf("expected compliance single-byte tamper to fail verify-audit: exit=%d stdout=%s", badCompCode, badCompOut)
	}
}

// TestEnterpriseSharedInferencePoolConcurrencyQuotaFailoverAndUsage proves
// end-to-end LAN shared inference pool operation against PostgreSQL with two
// fake OpenAI/oMLX nodes: scoped lxpool_ tokens, SSE pass-through, member
// concurrency limits, priority queueing, automatic backup node failover,
// 429 QUOTA_EXCEEDED enforcement, and exact enterprise_inference_usage_daily
// accounting.
func TestEnterpriseSharedInferencePoolConcurrencyQuotaFailoverAndUsage(t *testing.T) {
	env := newEnterprisePGEnv(t, enterpriseEnvOptions{})
	env.installActiveLicense(25, 4)
	base := "/v0/tenants/" + e2eTenantID + "/enterprise"

	primary := startFakeInferenceNode(t, "omlx-primary", 20, 10)
	backup := startFakeInferenceNode(t, "omlx-backup", 15, 5)

	// 1. Register both LAN inference nodes via HTTP API.
	registerNode := func(name, endpointURL, kind string, weight, maxConc int) string {
		t.Helper()
		st, body := env.doJSON(env.ownerClient, http.MethodPost, base+"/inference-pool/nodes", map[string]any{
			"name":            name,
			"endpoint_url":    endpointURL,
			"provider_kind":   kind,
			"models":          []string{"qwen2.5-32b"},
			"weight":          weight,
			"max_concurrency": maxConc,
			"status":          "active",
		})
		if st != http.StatusCreated {
			t.Fatalf("create inference node %s: status=%d body=%s", name, st, string(body))
		}
		var created httpapi.EnterpriseInferenceNode
		if err := json.Unmarshal(body, &created); err != nil {
			t.Fatalf("decode node %s: %v", name, err)
		}
		return created.Id
	}

	primaryID := registerNode("Mac Studio Primary", primary.server.URL, "omlx", 200, 1)
	backupID := registerNode("Mac Studio Backup", backup.server.URL, "openai_compatible", 100, 1)

	// 2. Provision a normal member and configure member concurrency + daily request quota.
	member := env.inviteAndLoginMember("pool-member@acme.example", ent.RoleMember, "Pool Member", "EnterprisePass123!")

	// Account quota for member: max_concurrent_requests=1, daily_request_limit=4.
	qStatus, qBody := env.doJSON(env.ownerClient, http.MethodPut, base+"/inference-pool/quotas", map[string]any{
		"scope_type":              "account",
		"scope_id":                member.accountID,
		"daily_token_limit":       5000,
		"monthly_token_limit":     50000,
		"daily_request_limit":     4,
		"max_concurrent_requests": 1,
		"allowed_models":          []string{"qwen2.5-32b"},
		"enabled":                 true,
	})
	if qStatus != http.StatusOK {
		t.Fatalf("upsert member quota: status=%d body=%s", qStatus, string(qBody))
	}
	// Role quota for owner: high capacity so owner can saturate pool slots during priority test.
	oqStatus, oqBody := env.doJSON(env.ownerClient, http.MethodPut, base+"/inference-pool/quotas", map[string]any{
		"scope_type":              "role",
		"scope_id":                "owner",
		"daily_token_limit":       100000,
		"monthly_token_limit":     1000000,
		"daily_request_limit":     100,
		"max_concurrent_requests": 4,
		"allowed_models":          []string{"qwen2.5-32b"},
		"enabled":                 true,
	})
	if oqStatus != http.StatusOK {
		t.Fatalf("upsert owner quota: status=%d body=%s", oqStatus, string(oqBody))
	}

	// 3. Mint scoped lxpool_ tokens for Member and Owner.
	mintToken := func(client *http.Client, label string) string {
		t.Helper()
		st, body := env.doJSON(client, http.MethodPost, base+"/inference-pool/tokens", map[string]any{
			"label":          label,
			"allowed_models": []string{"qwen2.5-32b"},
		})
		if st != http.StatusCreated {
			t.Fatalf("mint token %s: status=%d body=%s", label, st, string(body))
		}
		var resp httpapi.CreateEnterpriseInferenceTokenResponse
		if err := json.Unmarshal(body, &resp); err != nil {
			t.Fatalf("decode token %s: %v", label, err)
		}
		if !strings.HasPrefix(resp.RawToken, ent.InferenceTokenPrefix) {
			t.Fatalf("expected token prefix %q, got %q", ent.InferenceTokenPrefix, resp.RawToken)
		}
		return resp.RawToken
	}

	memberToken := mintToken(member.client, "member-ide")
	ownerToken := mintToken(env.ownerClient, "owner-ide")

	// Verify /v1/models lists qwen2.5-32b for member token.
	modStatus, modBody := env.doJSON(nil, http.MethodGet, "/v1/enterprise/inference/v1/models", nil, [2]string{"Authorization", "Bearer " + memberToken})
	if modStatus != http.StatusOK || !strings.Contains(string(modBody), `"qwen2.5-32b"`) {
		t.Fatalf("GET /v1/models: status=%d body=%s", modStatus, string(modBody))
	}

	callChat := func(token, userTag string, stream bool) (*http.Response, string) {
		t.Helper()
		payload := map[string]any{
			"model":  "qwen2.5-32b",
			"stream": stream,
			"user":   userTag,
			"messages": []map[string]string{{
				"role":    "user",
				"content": "ping",
			}},
		}
		raw, _ := json.Marshal(payload)
		req, err := http.NewRequest(http.MethodPost, env.server.URL+"/v1/enterprise/inference/v1/chat/completions", bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("build chat request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
		if err != nil {
			t.Fatalf("chat request %s failed: %v", userTag, err)
		}
		defer resp.Body.Close()
		var out strings.Builder
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			out.WriteString(scanner.Text())
			out.WriteByte('\n')
		}
		return resp, out.String()
	}

	// 4. Member concurrency limit (max_concurrent_requests=1) across 2 available nodes:
	// Request #1 (SSE) blocks on primary while backup is free; Request #2 for the same member
	// MUST wait in queue instead of entering backup concurrently!
	relMemberGate := primary.setGate(true)
	var memberWG sync.WaitGroup
	memberWG.Add(2)
	var sseResp1 *http.Response
	var sseBody1 string
	var resp2 *http.Response
	go func() {
		defer memberWG.Done()
		sseResp1, sseBody1 = callChat(memberToken, "member-sse-1", true)
	}()
	select {
	case tag := <-primary.enteredCh:
		if tag != "member-sse-1" {
			t.Fatalf("expected member-sse-1 on primary, got %s", tag)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for member-sse-1 to enter primary")
	}

	// Fire 2nd concurrent request for same member while request #1 holds member's only slot.
	go func() {
		defer memberWG.Done()
		resp2, _ = callChat(memberToken, "member-conc-2", false)
	}()
	time.Sleep(120 * time.Millisecond)
	if backup.totalServedCount.Load() != 0 || backup.active.Load() != 0 {
		t.Fatalf("member concurrency limit=1 violated: backup saw traffic while member request 1 was in flight")
	}
	primary.setGate(false)
	close(relMemberGate)
	memberWG.Wait()

	if sseResp1.StatusCode != http.StatusOK || !strings.Contains(sseResp1.Header.Get("Content-Type"), "text/event-stream") ||
		!strings.Contains(sseBody1, "hello from omlx-primary") || !strings.Contains(sseBody1, "data: [DONE]") {
		t.Fatalf("SSE pass-through failed: status=%d ct=%s body=%s", sseResp1.StatusCode, sseResp1.Header.Get("Content-Type"), sseBody1)
	}
	if !primary.sawIncludeUsage.Load() {
		t.Fatal("expected pool proxy to inject stream_options.include_usage=true on SSE upstream request")
	}
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("member queued request 2 failed: status=%d", resp2.StatusCode)
	}
	if primary.memberMaxActive.Load() > 1 || backup.memberMaxActive.Load() > 1 {
		t.Fatalf("member exceeded max_concurrent_requests=1: primary=%d backup=%d", primary.memberMaxActive.Load(), backup.memberMaxActive.Load())
	}

	// 5. Priority queue test: saturate both nodes (primary slot 1/1 + backup slot 1/1),
	// enqueue Member (normal priority) FIRST and Owner (high priority) SECOND, then release
	// primary -> Owner (high priority) MUST be dispatched before Member!
	relP := primary.setGate(true)
	relB := backup.setGate(true)
	var prioWG sync.WaitGroup
	prioWG.Add(4)
	go func() {
		defer prioWG.Done()
		r, _ := callChat(ownerToken, "holder-1", false)
		if r.StatusCode != http.StatusOK {
			t.Errorf("holder-1 status=%d", r.StatusCode)
		}
	}()
	go func() {
		defer prioWG.Done()
		r, _ := callChat(ownerToken, "holder-2", false)
		if r.StatusCode != http.StatusOK {
			t.Errorf("holder-2 status=%d", r.StatusCode)
		}
	}()
	// Wait until both primary and backup hold 1 in-flight request each.
	select {
	case <-primary.enteredCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for primary slot saturation")
	}
	select {
	case <-backup.enteredCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for backup slot saturation")
	}

	// Record arrival baseline before queueing member (normal) then owner (high).
	primary.arrivalMu.Lock()
	primaryBaseCount := len(primary.arrivals)
	primary.arrivalMu.Unlock()

	// Enqueue normal-priority member request #3 first.
	go func() {
		defer prioWG.Done()
		r, _ := callChat(memberToken, "queued-member-normal", false)
		if r.StatusCode != http.StatusOK {
			t.Errorf("queued-member-normal status=%d", r.StatusCode)
		}
	}()
	time.Sleep(80 * time.Millisecond)

	// Enqueue high-priority owner request second.
	go func() {
		defer prioWG.Done()
		r, _ := callChat(ownerToken, "queued-owner-high", false)
		if r.StatusCode != http.StatusOK {
			t.Errorf("queued-owner-high status=%d", r.StatusCode)
		}
	}()
	time.Sleep(80 * time.Millisecond)

	// Release ONLY primary first so one queued request dispatches immediately to primary.
	primary.setGate(false)
	close(relP)

	// Wait until primary receives the next dispatched waiter, then release backup.
	deadline := time.Now().Add(5 * time.Second)
	var firstDispatched string
	for time.Now().Before(deadline) {
		primary.arrivalMu.Lock()
		if len(primary.arrivals) > primaryBaseCount {
			firstDispatched = primary.arrivals[primaryBaseCount]
		}
		primary.arrivalMu.Unlock()
		if firstDispatched != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	backup.setGate(false)
	close(relB)
	prioWG.Wait()

	if firstDispatched != "queued-owner-high" {
		t.Fatalf("priority queue ordering failed: expected queued-owner-high first, got %q", firstDispatched)
	}

	// 6. Primary node failure -> automatic pre-first-byte failover to Backup node (streaming SSE).
	primary.failMode.Store(true)
	failoverResp, failoverBody := callChat(memberToken, "member-failover-4", true)
	if failoverResp.StatusCode != http.StatusOK {
		t.Fatalf("failover SSE request failed: status=%d body=%s", failoverResp.StatusCode, failoverBody)
	}
	if gotNode := failoverResp.Header.Get("X-Linger-Pool-Node"); gotNode != backupID {
		t.Fatalf("expected automatic failover to backup node %q, got %q (primary=%q)", backupID, gotNode, primaryID)
	}
	if !strings.Contains(failoverBody, "hello from omlx-backup") || !strings.Contains(failoverBody, "data: [DONE]") {
		t.Fatalf("expected backup SSE stream content, got: %s", failoverBody)
	}

	// 7. Member has now completed 4 requests (daily_request_limit=4); request #5 MUST return 429 QUOTA_EXCEEDED!
	quotaResp, quotaBody := callChat(memberToken, "member-over-quota-5", false)
	if quotaResp.StatusCode != http.StatusTooManyRequests || !strings.Contains(quotaBody, "QUOTA_EXCEEDED") {
		t.Fatalf("expected 429 QUOTA_EXCEEDED on 5th member request, got status=%d body=%s", quotaResp.StatusCode, quotaBody)
	}
	if strings.TrimSpace(quotaResp.Header.Get("Retry-After")) == "" {
		t.Fatal("expected Retry-After header on 429 QUOTA_EXCEEDED response")
	}

	// 8. Verify exact daily usage accounting in PostgreSQL enterprise_inference_usage_daily AND GET /usage API!
	var pgReqCount, pgPromptTok, pgCompTok, pgTotalTok int64
	if err := env.pool.QueryRow(t.Context(), `
		SELECT COALESCE(SUM(request_count), 0),
		       COALESCE(SUM(prompt_tokens), 0),
		       COALESCE(SUM(completion_tokens), 0),
		       COALESCE(SUM(total_tokens), 0)
		FROM enterprise_inference_usage_daily
		WHERE tenant_id = $1 AND account_id = $2`,
		e2eTenantID, member.accountID).Scan(&pgReqCount, &pgPromptTok, &pgCompTok, &pgTotalTok); err != nil {
		t.Fatalf("query enterprise_inference_usage_daily: %v", err)
	}
	if pgReqCount != 4 {
		t.Fatalf("PostgreSQL member request_count = %d, want 4", pgReqCount)
	}
	// Member ran 3 calls against primary (20+10=30 tok each) or backup (15+5=20 tok each),
	// with at least call #4 on backup (20 tok) and call #1 on primary (30 tok).
	if pgTotalTok != pgPromptTok+pgCompTok || pgTotalTok < 80 || pgTotalTok > 110 {
		t.Fatalf("unexpected PostgreSQL member token totals: prompt=%d completion=%d total=%d", pgPromptTok, pgCompTok, pgTotalTok)
	}

	today := time.Now().UTC().Format("2006-01-02")
	usageStatus, usageBody := env.doJSON(env.ownerClient, http.MethodGet,
		fmt.Sprintf("%s/inference-pool/usage?from_date=%s&to_date=%s&account_id=%s", base, today, today, member.accountID), nil)
	if usageStatus != http.StatusOK {
		t.Fatalf("GET /inference-pool/usage: status=%d body=%s", usageStatus, string(usageBody))
	}
	var usageResp httpapi.EnterpriseInferenceUsageResponse
	if err := json.Unmarshal(usageBody, &usageResp); err != nil {
		t.Fatalf("decode usage response: %v", err)
	}
	var apiReqs, apiTokens int64
	for _, rec := range usageResp.Records {
		apiReqs += rec.RequestCount
		apiTokens += rec.TotalTokens
	}
	if apiReqs != pgReqCount || apiTokens != pgTotalTok {
		t.Fatalf("usage API totals (reqs=%d tokens=%d) disagree with PostgreSQL (reqs=%d tokens=%d)",
			apiReqs, apiTokens, pgReqCount, pgTotalTok)
	}
}
