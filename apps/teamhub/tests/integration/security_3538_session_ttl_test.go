package integration_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localidentity"
)

type security3538SessionPayload struct {
	ID        string    `json:"id"`
	AccountID string    `json:"account_id"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

func newSecurity3538EnterpriseEnv(t *testing.T, customize func(*config.Config)) (*testEnv, *http.Client) {
	t.Helper()
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatalf("connect integration db: %v", err)
	}
	t.Cleanup(pool.Close)

	pub, priv, err := license.GenerateKeyPair()
	if err != nil {
		t.Fatalf("generate license keypair: %v", err)
	}
	secretKey := make([]byte, 32)
	if _, err := rand.Read(secretKey); err != nil {
		t.Fatalf("generate secretbox key: %v", err)
	}

	const keyID = "sec3538-k1"
	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.ArtifactStorageRoot = integrationArtifactRoot(t)
		c.SessionTTL = config.DefaultSessionTTL
		c.CookieName = "teamhub_session"
		c.CookieSecure = false
		c.Enterprise.Mode = true
		c.Enterprise.OrgSlug = "acme-corp"
		c.Enterprise.OrgName = "Acme Enterprise Corp"
		c.Enterprise.LicensePublicKey = keyID + "=" + license.EncodePublicKey(pub)
		c.Enterprise.AuditRetentionDays = 365
		c.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(secretKey)
		if customize != nil {
			customize(c)
		}
	})

	application, err := newIntegrationApp(context.Background(), cfg)
	if err != nil {
		t.Fatalf("newIntegrationApp: %v", err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{
		t:           t,
		databaseURL: databaseURL,
		pool:        pool,
		server:      server,
		application: application,
	}

	owner := env.login("alice", alicePassword)
	status, _, meBody := env.request(owner, http.MethodGet, "/v0/me", nil, "")
	if status != http.StatusOK || !strings.Contains(string(meBody), `"org_role":"owner"`) {
		t.Fatalf("bootstrap owner /v0/me status=%d body=%s", status, meBody)
	}

	now := time.Now().UTC()
	envelope, _, err := license.SignPayload(keyID, priv, license.Payload{
		Schema:            license.PayloadSchemaV1,
		LicenseID:         fmt.Sprintf("lic_sec3538_%d", now.UnixNano()),
		CustomerName:      "Acme Enterprise Corp",
		CustomerOrgID:     "org_acme_sec3538",
		Edition:           license.EditionEnterprise,
		SeatCap:           50,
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
	status, _, licBody := env.request(owner, http.MethodPut, "/v0/tenants/"+acmeTenant+"/enterprise/license", map[string]any{
		"envelope": map[string]any{
			"envelope_version": envelope.EnvelopeVersion,
			"key_id":           envelope.KeyID,
			"payload_b64":      envelope.PayloadB64,
			"signature_b64":    envelope.SignatureB64,
		},
	}, "")
	if status != http.StatusOK || !strings.Contains(string(licBody), `"state":"active"`) {
		t.Fatalf("install signed enterprise license status=%d body=%s", status, licBody)
	}

	return env, owner
}

func putSecurity3538MaxSessionTTL(t *testing.T, env *testEnv, owner *http.Client, maxHours int) {
	t.Helper()
	status, _, body := env.request(owner, http.MethodPut, "/v0/tenants/"+acmeTenant+"/enterprise/security-policy", map[string]any{
		"airgap_zero_egress":           false,
		"block_public_cloud_models":    false,
		"allowed_model_providers":      []string{},
		"allowed_egress_cidrs":         []string{},
		"allow_external_mcp":           true,
		"allowed_mcp_servers":          []string{},
		"allow_web_search":             true,
		"allow_mobile_relay":           true,
		"allow_skill_external_install": true,
		"require_sso_login":            false,
		"max_session_ttl_hours":        maxHours,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
		"locked_fields":                []string{},
		"custom_rules":                 map[string]any{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT security-policy max_session_ttl_hours=%d status=%d body=%s", maxHours, status, body)
	}
}

func parseSessionSetCookie(t *testing.T, headers http.Header) *http.Cookie {
	t.Helper()
	resp := &http.Response{Header: headers}
	for _, ck := range resp.Cookies() {
		if ck.Name == "teamhub_session" {
			return ck
		}
	}
	t.Fatalf("missing teamhub_session Set-Cookie header in %v", headers.Values("Set-Cookie"))
	return nil
}

func readDBSessionTimes(t *testing.T, env *testEnv, sessionID string) (createdAt, expiresAt time.Time) {
	t.Helper()
	if err := env.pool.QueryRow(
		t.Context(),
		`SELECT created_at, expires_at FROM auth_sessions WHERE id = $1`,
		sessionID,
	).Scan(&createdAt, &expiresAt); err != nil {
		t.Fatalf("query auth_sessions(%s): %v", sessionID, err)
	}
	return createdAt.UTC(), expiresAt.UTC()
}

func loginAndDecodeSession(t *testing.T, env *testEnv, email, password string) (*http.Client, security3538SessionPayload, *http.Cookie) {
	t.Helper()
	client := newClient(t)
	status, headers, body := env.request(client, http.MethodPost, "/v0/auth/login", map[string]any{
		"identifier": email,
		"password":   password,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("POST /v0/auth/login (%s) status=%d body=%s", email, status, body)
	}
	var payload security3538SessionPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode login session: %v body=%s", err, body)
	}
	return client, payload, parseSessionSetCookie(t, headers)
}

func renewAndDecodeSession(t *testing.T, env *testEnv, client *http.Client) (security3538SessionPayload, *http.Cookie, http.Header) {
	t.Helper()
	status, headers, body := env.request(client, http.MethodPost, "/v0/session", nil, "")
	if status != http.StatusOK {
		t.Fatalf("POST /v0/session status=%d body=%s", status, body)
	}
	var payload security3538SessionPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode renewed session: %v body=%s", err, body)
	}
	return payload, parseSessionSetCookie(t, headers), headers
}

func assertSessionCapped(t *testing.T, env *testEnv, label string, payload security3538SessionPayload, cookie *http.Cookie, maxTTL time.Duration) {
	t.Helper()
	dbCreated, dbExpires := readDBSessionTimes(t, env, payload.ID)
	capDeadline := dbCreated.Add(maxTTL)

	if dbExpires.After(capDeadline) {
		t.Fatalf("%s: DB expires_at=%s exceeds created_at+%s (%s)", label, dbExpires, maxTTL, capDeadline)
	}
	if payload.ExpiresAt.UTC().After(capDeadline) {
		t.Fatalf("%s: response expires_at=%s exceeds created_at+%s (%s)", label, payload.ExpiresAt.UTC(), maxTTL, capDeadline)
	}
	if !payload.ExpiresAt.UTC().Equal(dbExpires) {
		t.Fatalf("%s: response expires_at=%s differs from DB expires_at=%s", label, payload.ExpiresAt.UTC(), dbExpires)
	}
	maxSeconds := int(maxTTL.Seconds())
	if cookie.MaxAge <= 0 || cookie.MaxAge > maxSeconds {
		t.Fatalf("%s: Set-Cookie Max-Age=%d outside (0, %d]", label, cookie.MaxAge, maxSeconds)
	}
	if !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("%s: cookie missing HttpOnly/SameSite=Lax: %+v", label, cookie)
	}
}

func TestSecurity3538RenewSessionEnforcesEnterpriseMaxTTL(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner := newSecurity3538EnterpriseEnv(t, nil)
	putSecurity3538MaxSessionTTL(t, env, owner, 1)

	client, loginSess, loginCookie := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	assertSessionCapped(t, env, "login(1h)", loginSess, loginCookie, time.Hour)
	if remaining := time.Until(loginSess.ExpiresAt); remaining < 55*time.Minute {
		t.Fatalf("login remaining TTL=%s unexpectedly short", remaining)
	}

	// Reproduces immediate renewal at T+0s: must never expand a 1h enterprise
	// session to the 30d default idle TTL or 90d absolute max lifetime.
	renewed0, cookie0, headers0 := renewAndDecodeSession(t, env, client)
	if got := headers0.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("POST /v0/session Cache-Control=%q, want no-store", got)
	}
	assertSessionCapped(t, env, "renew at T+0s", renewed0, cookie0, time.Hour)

	// Simulate mid-session activity (30m after login, with an earlier sliding
	// expiry of 20m remaining so the renewal interval has elapsed): renewal may
	// advance up to created_at + 1h, never past the absolute 1h cap.
	backdatedCreated := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Microsecond)
	backdatedExpiry := time.Now().UTC().Add(20 * time.Minute).Truncate(time.Microsecond)
	if _, err := env.pool.Exec(
		t.Context(),
		`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
		loginSess.ID, backdatedCreated, backdatedExpiry,
	); err != nil {
		t.Fatalf("backdate session: %v", err)
	}

	renewed1, cookie1, _ := renewAndDecodeSession(t, env, client)
	assertSessionCapped(t, env, "sliding renew at T+30m", renewed1, cookie1, time.Hour)
	if !renewed1.ExpiresAt.UTC().Equal(backdatedCreated.Add(time.Hour)) {
		t.Fatalf("renew at T+30m expires_at=%s, want exact absolute cap %s", renewed1.ExpiresAt.UTC(), backdatedCreated.Add(time.Hour))
	}
	if cookie1.MaxAge > 1805 {
		t.Fatalf("renew at T+30m Set-Cookie Max-Age=%d, want <= 1805", cookie1.MaxAge)
	}

	// Repeated renewals must remain strictly capped at created_at + 1h.
	for i := range 3 {
		repeated, repCookie, _ := renewAndDecodeSession(t, env, client)
		assertSessionCapped(t, env, fmt.Sprintf("repeated renew #%d", i+1), repeated, repCookie, time.Hour)
		if !repeated.ExpiresAt.UTC().Equal(backdatedCreated.Add(time.Hour)) {
			t.Fatalf("repeated renew #%d moved expires_at to %s, want %s", i+1, repeated.ExpiresAt.UTC(), backdatedCreated.Add(time.Hour))
		}
	}
}

func TestSecurity3538RenewSessionHonorsLoweredEnterpriseTTL(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner := newSecurity3538EnterpriseEnv(t, nil)

	// Start with a 24h enterprise session policy and log in.
	putSecurity3538MaxSessionTTL(t, env, owner, 24)
	client, loginSess, loginCookie := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	assertSessionCapped(t, env, "login(24h)", loginSess, loginCookie, 24*time.Hour)
	if remaining := time.Until(loginSess.ExpiresAt); remaining < 23*time.Hour {
		t.Fatalf("login(24h) remaining TTL=%s, want > 23h", remaining)
	}

	// Admin tightens max_session_ttl_hours from 24h down to 1h after login.
	putSecurity3538MaxSessionTTL(t, env, owner, 1)

	// Case A: session is 10m old (within the new 1h cap) with old 24h expiry.
	// Renewal must clamp DB expires_at, response expires_at, and cookie Max-Age
	// down to created_at + 1h.
	created10mAgo := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Microsecond)
	oldExpiry24h := created10mAgo.Add(24 * time.Hour)
	if _, err := env.pool.Exec(
		t.Context(),
		`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
		loginSess.ID, created10mAgo, oldExpiry24h,
	); err != nil {
		t.Fatalf("set 10m-old 24h session: %v", err)
	}
	clamped, clampedCookie, _ := renewAndDecodeSession(t, env, client)
	assertSessionCapped(t, env, "renew after policy lowered (10m old)", clamped, clampedCookie, time.Hour)
	if !clamped.ExpiresAt.UTC().Equal(created10mAgo.Add(time.Hour)) {
		t.Fatalf("clamped expires_at=%s, want %s", clamped.ExpiresAt.UTC(), created10mAgo.Add(time.Hour))
	}
	if clampedCookie.MaxAge > 3005 {
		t.Fatalf("clamped Set-Cookie Max-Age=%d, want <= 3005", clampedCookie.MaxAge)
	}

	// Case B: session is 2h old (already past the newly lowered 1h cap) with an
	// old 24h expiry still stored. Calling POST /v0/session must clamp the row
	// into expiry and return 401 UNAUTHENTICATED, invalidating further use.
	created2hAgo := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Microsecond)
	staleExpiry24h := created2hAgo.Add(24 * time.Hour)
	if _, err := env.pool.Exec(
		t.Context(),
		`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
		loginSess.ID, created2hAgo, staleExpiry24h,
	); err != nil {
		t.Fatalf("set 2h-old 24h session: %v", err)
	}
	status, _, body := env.request(client, http.MethodPost, "/v0/session", nil, "")
	if status != http.StatusUnauthorized || !strings.Contains(string(body), "UNAUTHENTICATED") {
		t.Fatalf("renew past lowered 1h cap: status=%d body=%s, want 401 UNAUTHENTICATED", status, body)
	}
	_, dbExpiresAfter := readDBSessionTimes(t, env, loginSess.ID)
	if !dbExpiresAfter.Equal(created2hAgo.Add(time.Hour)) {
		t.Fatalf("DB expires_at after clamping expired session = %s, want %s", dbExpiresAfter, created2hAgo.Add(time.Hour))
	}
	status, _, body = env.request(client, http.MethodGet, "/v0/session", nil, "")
	if status != http.StatusUnauthorized {
		t.Fatalf("GET /v0/session after lowered-cap expiration: status=%d body=%s, want 401", status, body)
	}
}

func seedMultiTenantOrgPolicyAndMembership(
	t *testing.T,
	env *testEnv,
	orgID, tenantID, slug, accountID, memberID string,
	maxSessionTTLHours int,
	joinedAt time.Time,
) {
	t.Helper()
	ctx := t.Context()
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, $3, $4, 'active')`,
		orgID, tenantID, slug, "Org "+slug,
	); err != nil {
		t.Fatalf("insert org %s: %v", orgID, err)
	}
	if maxSessionTTLHours > 0 {
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO enterprise_security_policies (org_id, tenant_id, max_session_ttl_hours, audit_retention_days)
			VALUES ($1, $2, $3, 365)`,
			orgID, tenantID, maxSessionTTLHours,
		); err != nil {
			t.Fatalf("insert policy for %s: %v", tenantID, err)
		}
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, joined_at, created_at, updated_at)
		VALUES ($1, $2, $3, $4, NULL, 'member', 'active', true, $5, $5, $5)`,
		memberID, orgID, tenantID, accountID, joinedAt,
	); err != nil {
		t.Fatalf("insert membership %s: %v", memberID, err)
	}
}

func TestSecurity3538MultiTenantStrictestSessionTTLDeterminism(t *testing.T) {
	allowParallelIntegrationTest(t)

	for _, tc := range []struct {
		name               string
		primaryPolicyHours int
		extraOrgs          []struct {
			orgID    string
			tenantID string
			slug     string
			hours    int
			age      time.Duration
		}
	}{
		{
			// Standard 30d (720h) primary tenant first, strict 1h tenant inserted later
			// and lexicographically after tenant_acme.
			name:               "standard_30d_first_then_strict_1h_lex_after",
			primaryPolicyHours: 720,
			extraOrgs: []struct {
				orgID    string
				tenantID string
				slug     string
				hours    int
				age      time.Duration
			}{
				{orgID: "org_zzz_strict", tenantID: "tenant_zzz_strict", slug: "zzz-strict", hours: 1, age: time.Minute},
			},
		},
		{
			// Strict 1h tenant inserted earlier and lexicographically before tenant_acme,
			// followed by an additional standard 30d tenant inserted later.
			name:               "strict_1h_first_lex_before_then_standard_30d",
			primaryPolicyHours: 720,
			extraOrgs: []struct {
				orgID    string
				tenantID string
				slug     string
				hours    int
				age      time.Duration
			}{
				{orgID: "org_aaa_strict", tenantID: "tenant_aaa_strict", slug: "aaa-strict", hours: 1, age: 2 * time.Hour},
				{orgID: "org_zzz_std", tenantID: "tenant_zzz_std", slug: "zzz-std", hours: 720, age: time.Minute},
			},
		},
		{
			// Primary tenant has NO saved security policy row (standard default 30d),
			// while secondary active enterprise tenant enforces 1h.
			name:               "no_override_primary_plus_strict_1h_secondary",
			primaryPolicyHours: 0,
			extraOrgs: []struct {
				orgID    string
				tenantID string
				slug     string
				hours    int
				age      time.Duration
			}{
				{orgID: "org_strict_only", tenantID: "tenant_strict_only", slug: "strict-only", hours: 1, age: time.Minute},
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, owner := newSecurity3538EnterpriseEnv(t, nil)
			if tc.primaryPolicyHours > 0 {
				putSecurity3538MaxSessionTTL(t, env, owner, tc.primaryPolicyHours)
			}

			// Create a dedicated member account in tenant_acme so insertion order of
			// memberships is explicitly controlled across both orderings.
			const memberEmail = "multi-tenant@example.com"
			const memberPass = "MultiTenantPass123!"
			passHash, err := account.HashPassword(memberPass)
			if err != nil {
				t.Fatalf("HashPassword: %v", err)
			}
			const memberAccountID = "account_multi_3538"
			const memberActorID = "actor_acme_multi_3538"
			if _, err := env.pool.Exec(t.Context(), `
				INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, $3)`,
				memberAccountID, memberEmail, passHash,
			); err != nil {
				t.Fatalf("insert account: %v", err)
			}
			if _, err := env.pool.Exec(t.Context(), `
				INSERT INTO actors (id, tenant_id, kind, display_name, account_id)
				VALUES ($1, $2, 'human', 'Multi Tenant User', $3)`,
				memberActorID, acmeTenant, memberAccountID,
			); err != nil {
				t.Fatalf("insert actor: %v", err)
			}

			var acmeOrgID string
			if err := env.pool.QueryRow(t.Context(), `SELECT id FROM enterprise_organizations WHERE tenant_id = $1`, acmeTenant).Scan(&acmeOrgID); err != nil {
				t.Fatalf("load acme org id: %v", err)
			}
			now := time.Now().UTC()
			if _, err := env.pool.Exec(t.Context(), `
				INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, joined_at, created_at, updated_at)
				VALUES ($1, $2, $3, $4, $5, 'member', 'active', true, $6, $6, $6)`,
				"mem_acme_multi", acmeOrgID, acmeTenant, memberAccountID, memberActorID, now.Add(-30*time.Minute),
			); err != nil {
				t.Fatalf("insert acme membership: %v", err)
			}

			for i, extra := range tc.extraOrgs {
				seedMultiTenantOrgPolicyAndMembership(
					t, env,
					extra.orgID, extra.tenantID, extra.slug,
					memberAccountID, fmt.Sprintf("mem_extra_%d", i),
					extra.hours, now.Add(-extra.age),
				)
			}

			client, loginSess, loginCookie := loginAndDecodeSession(t, env, memberEmail, memberPass)
			assertSessionCapped(t, env, tc.name+" login", loginSess, loginCookie, time.Hour)

			renewed, renewCookie, _ := renewAndDecodeSession(t, env, client)
			assertSessionCapped(t, env, tc.name+" renew at T+0s", renewed, renewCookie, time.Hour)
		})
	}
}

func TestSecurity3538BenignControlAndLocalEnterpriseSession(t *testing.T) {
	allowParallelIntegrationTest(t)

	t.Run("non_enterprise_keeps_default_30d_ttl_and_normal_renewal", func(t *testing.T) {
		env := newPersistentSessionEnv(t)
		client, loginSess, loginCookie := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
		if remaining := time.Until(loginSess.ExpiresAt); remaining < 29*24*time.Hour {
			t.Fatalf("non-enterprise login remaining=%s, want > 29d", remaining)
		}
		if loginCookie.MaxAge < int((29 * 24 * time.Hour).Seconds()) {
			t.Fatalf("non-enterprise login cookie Max-Age=%d, want > 29d", loginCookie.MaxAge)
		}

		// Backdate expiry so renewal triggers and extends cleanly back to ~30d.
		if _, err := env.pool.Exec(
			t.Context(),
			`UPDATE auth_sessions SET created_at = now() - interval '2 days', expires_at = now() + interval '5 minutes' WHERE id = $1`,
			loginSess.ID,
		); err != nil {
			t.Fatalf("backdate non-enterprise session: %v", err)
		}
		renewed, renewCookie, _ := renewAndDecodeSession(t, env, client)
		if remaining := time.Until(renewed.ExpiresAt); remaining < 29*24*time.Hour {
			t.Fatalf("non-enterprise renewed remaining=%s, want > 29d", remaining)
		}
		if renewCookie.MaxAge < int((29 * 24 * time.Hour).Seconds()) {
			t.Fatalf("non-enterprise renewed cookie Max-Age=%d, want > 29d", renewCookie.MaxAge)
		}
	})

	t.Run("enterprise_without_policy_override_keeps_default_ttl_and_renewal", func(t *testing.T) {
		env, _ := newSecurity3538EnterpriseEnv(t, nil)
		client, loginSess, loginCookie := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
		if remaining := time.Until(loginSess.ExpiresAt); remaining < 29*24*time.Hour {
			t.Fatalf("no-override enterprise login remaining=%s, want > 29d", remaining)
		}
		if loginCookie.MaxAge < int((29 * 24 * time.Hour).Seconds()) {
			t.Fatalf("no-override enterprise login cookie Max-Age=%d, want > 29d", loginCookie.MaxAge)
		}

		if _, err := env.pool.Exec(
			t.Context(),
			`UPDATE auth_sessions SET created_at = now() - interval '2 days', expires_at = now() + interval '5 minutes' WHERE id = $1`,
			loginSess.ID,
		); err != nil {
			t.Fatalf("backdate no-override session: %v", err)
		}
		renewed, renewCookie, _ := renewAndDecodeSession(t, env, client)
		if remaining := time.Until(renewed.ExpiresAt); remaining < 29*24*time.Hour {
			t.Fatalf("no-override enterprise renewed remaining=%s, want > 29d", remaining)
		}
		if renewCookie.MaxAge < int((29 * 24 * time.Hour).Seconds()) {
			t.Fatalf("no-override enterprise renewed cookie Max-Age=%d, want > 29d", renewCookie.MaxAge)
		}
	})

	t.Run("local_session_enforces_enterprise_max_ttl", func(t *testing.T) {
		rawKey := make([]byte, 32)
		for i := range rawKey {
			rawKey[i] = byte(i + 3)
		}
		const origin = "http://localhost:3000"
		env, owner := newSecurity3538EnterpriseEnv(t, func(c *config.Config) {
			c.PublicWebURL = origin
			c.LocalIdentityKey = base64.StdEncoding.EncodeToString(rawKey)
		})
		putSecurity3538MaxSessionTTL(t, env, owner, 1)

		client := newClient(t)
		nonce := base64.RawURLEncoding.EncodeToString([]byte(strings.Repeat("E", 32)))
		ts := time.Now().UTC().Unix()
		proof := localidentity.SessionProof(rawKey, nonce, ts, origin)
		status, headers, body := env.request(client, http.MethodPost, "/v0/local/session", map[string]any{
			"nonce":     nonce,
			"timestamp": ts,
			"proof":     proof,
		}, "")
		if status != http.StatusOK {
			t.Fatalf("POST /v0/local/session status=%d body=%s", status, body)
		}
		var localSess security3538SessionPayload
		if err := json.Unmarshal(body, &localSess); err != nil {
			t.Fatalf("decode local session: %v body=%s", err, body)
		}
		assertSessionCapped(t, env, "local session(1h)", localSess, parseSessionSetCookie(t, headers), time.Hour)

		renewed, renewCookie, _ := renewAndDecodeSession(t, env, client)
		assertSessionCapped(t, env, "local session renew at T+0s", renewed, renewCookie, time.Hour)
	})
}

func TestSecurity3538SSOSessionEnforcesStrictestEnterpriseTTL(t *testing.T) {
	allowParallelIntegrationTest(t)

	seedSSOMember := func(t *testing.T, env *testEnv, orgID, providerID, accountID, actorID, email, subject string) {
		t.Helper()
		passHash, err := account.HashPassword("SsoMemberPass123!")
		if err != nil {
			t.Fatalf("HashPassword: %v", err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, $3)`,
			accountID, email, passHash,
		); err != nil {
			t.Fatalf("insert sso account: %v", err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO actors (id, tenant_id, kind, display_name, account_id)
			VALUES ($1, $2, 'human', 'SSO Member', $3)`,
			actorID, acmeTenant, accountID,
		); err != nil {
			t.Fatalf("insert sso actor: %v", err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, sso_provider_id, sso_subject, joined_at)
			VALUES ($1, $2, $3, $4, $5, 'member', 'active', true, $6, $7, now())`,
			"mem_"+accountID, orgID, acmeTenant, accountID, actorID, providerID, subject,
		); err != nil {
			t.Fatalf("insert sso membership: %v", err)
		}
	}

	t.Run("multi_tenant_sso_login_and_renew_honor_strictest_1h_policy", func(t *testing.T) {
		env, owner := newSecurity3538EnterpriseEnv(t, nil)
		putSecurity3538MaxSessionTTL(t, env, owner, 720)

		var acmeOrgID string
		if err := env.pool.QueryRow(t.Context(), `SELECT id FROM enterprise_organizations WHERE tenant_id = $1`, acmeTenant).Scan(&acmeOrgID); err != nil {
			t.Fatalf("load acme org id: %v", err)
		}
		const providerID = "sso_prov_3538_multi"
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO enterprise_sso_providers (id, org_id, tenant_id, slug, display_name, protocol, enabled)
			VALUES ($1, $2, $3, 'oidc-multi', 'OIDC Multi', 'oidc', true)`,
			providerID, acmeOrgID, acmeTenant,
		); err != nil {
			t.Fatalf("insert sso provider: %v", err)
		}

		seedSSOMember(t, env, acmeOrgID, providerID, "account_sso_3538", "actor_sso_3538", "sso-member@example.com", "sub-sso-3538")
		// Attach the SSO member to a second strict 1h enterprise org in addition to 720h tenant_acme.
		seedMultiTenantOrgPolicyAndMembership(
			t, env,
			"org_sso_strict", "tenant_sso_strict", "sso-strict",
			"account_sso_3538", "mem_sso_strict",
			1, time.Now().UTC().Add(-time.Minute),
		)

		rawToken := make([]byte, 32)
		if _, err := rand.Read(rawToken); err != nil {
			t.Fatalf("rand.Read: %v", err)
		}
		digest := sha256.Sum256(rawToken)
		repo := ent.NewPostgresRepository(env.pool)
		res, err := repo.ProvisionSSOSessionTx(t.Context(), ent.ProvisionSSOSessionTxParams{
			OrgID:              acmeOrgID,
			TenantID:           acmeTenant,
			ProviderID:         providerID,
			Subject:            "sub-sso-3538",
			Email:              "sso-member@example.com",
			EmailVerified:      true,
			DisplayName:        "SSO Member",
			MappedRole:         ent.RoleMember,
			SeatCap:            50,
			AllowNewSeats:      true,
			SessionTokenHash:   digest[:],
			SessionExpiresAt:   time.Now().UTC().Add(30 * 24 * time.Hour),
			SessionMaxLifetime: 90 * 24 * time.Hour,
			Audit: ent.AppendAuditInput{
				Category: "auth",
				Action:   "auth.sso_login",
				Outcome:  "success",
				Severity: "info",
			},
		})
		if err != nil {
			t.Fatalf("ProvisionSSOSessionTx: %v", err)
		}
		if res.ExpiresAt.After(res.CreatedAt.Add(time.Hour)) {
			t.Fatalf("SSO session expires_at=%s exceeds created_at+1h (%s)", res.ExpiresAt, res.CreatedAt.Add(time.Hour))
		}
		if remaining := time.Until(res.ExpiresAt); remaining < 55*time.Minute {
			t.Fatalf("SSO session remaining TTL=%s unexpectedly short", remaining)
		}

		// Attach SSO session cookie and verify immediate POST /v0/session stays <= 1h.
		client := newClient(t)
		target, err := url.Parse(env.server.URL)
		if err != nil {
			t.Fatalf("parse server url: %v", err)
		}
		client.Jar.SetCookies(target, []*http.Cookie{{
			Name:  "teamhub_session",
			Value: hex.EncodeToString(rawToken),
			Path:  "/",
		}})
		renewed, renewCookie, _ := renewAndDecodeSession(t, env, client)
		assertSessionCapped(t, env, "SSO session renew at T+0s", renewed, renewCookie, time.Hour)
	})

	t.Run("sso_login_without_policy_row_handles_null_min_cleanly", func(t *testing.T) {
		env, _ := newSecurity3538EnterpriseEnv(t, nil)
		var acmeOrgID string
		if err := env.pool.QueryRow(t.Context(), `SELECT id FROM enterprise_organizations WHERE tenant_id = $1`, acmeTenant).Scan(&acmeOrgID); err != nil {
			t.Fatalf("load acme org id: %v", err)
		}
		const providerID = "sso_prov_3538_nopol"
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO enterprise_sso_providers (id, org_id, tenant_id, slug, display_name, protocol, enabled)
			VALUES ($1, $2, $3, 'oidc-nopol', 'OIDC NoPol', 'oidc', true)`,
			providerID, acmeOrgID, acmeTenant,
		); err != nil {
			t.Fatalf("insert sso provider: %v", err)
		}
		seedSSOMember(t, env, acmeOrgID, providerID, "account_sso_nopol", "actor_sso_nopol", "sso-nopol@example.com", "sub-sso-nopol-3538")
		rawToken := make([]byte, 32)
		if _, err := rand.Read(rawToken); err != nil {
			t.Fatalf("rand.Read: %v", err)
		}
		digest := sha256.Sum256(rawToken)
		repo := ent.NewPostgresRepository(env.pool)
		res, err := repo.ProvisionSSOSessionTx(t.Context(), ent.ProvisionSSOSessionTxParams{
			OrgID:              acmeOrgID,
			TenantID:           acmeTenant,
			ProviderID:         providerID,
			Subject:            "sub-sso-nopol-3538",
			Email:              "sso-nopol@example.com",
			EmailVerified:      true,
			DisplayName:        "SSO Member",
			MappedRole:         ent.RoleMember,
			SeatCap:            50,
			AllowNewSeats:      true,
			SessionTokenHash:   digest[:],
			SessionExpiresAt:   time.Now().UTC().Add(30 * 24 * time.Hour),
			SessionMaxLifetime: 90 * 24 * time.Hour,
			Audit: ent.AppendAuditInput{
				Category: "auth",
				Action:   "auth.sso_login",
				Outcome:  "success",
				Severity: "info",
			},
		})
		if err != nil {
			t.Fatalf("ProvisionSSOSessionTx without policy row: %v", err)
		}
		if remaining := time.Until(res.ExpiresAt); remaining < 29*24*time.Hour {
			t.Fatalf("SSO session without policy row remaining=%s, want > 29d", remaining)
		}
	})
}
