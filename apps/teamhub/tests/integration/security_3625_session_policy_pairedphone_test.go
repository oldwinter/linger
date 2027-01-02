package integration_test

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

func newSecurity3625EnterpriseMobileEnv(t *testing.T, customize func(*config.Config)) (*testEnv, *http.Client) {
	t.Helper()
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatalf("generate mobile static key secret: %v", err)
	}
	return newSecurity3538EnterpriseEnv(t, func(c *config.Config) {
		c.SSEHeartbeatInterval = 30 * time.Second
		c.Mobile = config.MobileConfig{
			StaticKeySecret: secret,
			LANAddress:      "127.0.0.1:0",
			PushServiceURL:  "https://push.example.com",
		}
		if customize != nil {
			customize(c)
		}
	})
}

func requestPhonePairingCode(t *testing.T, env *testEnv, owner *http.Client) pairingCode {
	t.Helper()
	var code pairingCode
	deadline := time.Now().Add(10 * time.Second)
	for {
		status, _, body := env.request(owner, http.MethodPost, "/v0/me/phone-pairings", nil, "")
		if status != http.StatusCreated {
			t.Fatalf("POST /v0/me/phone-pairings status=%d body=%s", status, body)
		}
		var resp struct {
			PairingURI string `json:"pairing_uri"`
		}
		decode(t, body, &resp)
		raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(resp.PairingURI, "linger://pair?d="))
		if err != nil {
			t.Fatalf("decode pairing uri: %v", err)
		}
		decode(t, raw, &code)
		if len(code.LAN) > 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(code.LAN) == 0 || code.Invite == "" {
		t.Fatalf("pairing code missing LAN listener or invite: %+v", code)
	}
	return code
}

func pairAndApprovePhone(t *testing.T, env *testEnv, owner *http.Client, name, platform string) (*mobilePhone, noise.DHKey, []byte, string, string) {
	t.Helper()
	code := requestPhonePairingCode(t, env, owner)
	hostKey, err := base64.RawURLEncoding.DecodeString(code.HostKey)
	if err != nil {
		t.Fatalf("decode host key: %v", err)
	}
	staticKey, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatalf("generate phone noise keypair: %v", err)
	}
	phone := dialMobilePhone(t, code.LAN[0], hostKey, staticKey, map[string]any{
		"type":     "pair",
		"invite":   code.Invite,
		"name":     name,
		"platform": platform,
	})
	if phone.hello["type"] != "pending" {
		t.Fatalf("pair welcome = %v, want pending", phone.hello)
	}
	phoneID, _ := phone.hello["phone_id"].(string)
	if phoneID == "" {
		t.Fatalf("missing phone_id in pair welcome: %v", phone.hello)
	}
	if status, _, body := env.request(owner, http.MethodPost, "/v0/me/phones/"+phoneID+"/approve", nil, ""); status != http.StatusNoContent {
		t.Fatalf("approve phone %s status=%d body=%s", phoneID, status, body)
	}
	phone.awaitControl("approved")
	return phone, staticKey, hostKey, code.LAN[0], phoneID
}

func readPhoneSession(t *testing.T, env *testEnv, phoneID string) (sessionID string, createdAt, expiresAt time.Time) {
	t.Helper()
	if err := env.pool.QueryRow(t.Context(), `
		SELECT s.id, s.created_at, s.expires_at
		FROM paired_phones p
		JOIN auth_sessions s ON s.id = p.session_id
		WHERE p.id = $1`, phoneID,
	).Scan(&sessionID, &createdAt, &expiresAt); err != nil {
		t.Fatalf("query phone session(%s): %v", phoneID, err)
	}
	return sessionID, createdAt.UTC(), expiresAt.UTC()
}

func TestSecurity3625UpdateSecurityPolicyClampsActiveSessionsAndSSE(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner := newSecurity3625EnterpriseMobileEnv(t, nil)

	// Start at 720h and establish multiple independent sessions for Alice.
	putSecurity3538MaxSessionTTL(t, env, owner, 720)
	roomID := env.createRoom(owner, acmeTenant, "Policy Clamp Room", "sec-3625-clamp-room")

	aged2hClient, aged2hSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	aged20dClient, aged20dSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	freshClient, freshSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	mildSkewClient, mildSkewSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	_, severeSkewSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)

	now := time.Now().UTC().Truncate(time.Microsecond)
	aged2hCreated := now.Add(-2 * time.Hour)
	aged20dCreated := now.Add(-20 * 24 * time.Hour)
	freshCreated := now.Add(-10 * time.Minute)
	mildSkewCreated := now.Add(5 * time.Minute)
	severeSkewCreated := now.Add(2 * time.Hour)

	for _, s := range []struct {
		id      string
		created time.Time
		expires time.Time
	}{
		{aged2hSess.ID, aged2hCreated, aged2hCreated.Add(720 * time.Hour)},
		{aged20dSess.ID, aged20dCreated, aged20dCreated.Add(720 * time.Hour)},
		{freshSess.ID, freshCreated, freshCreated.Add(720 * time.Hour)},
		{mildSkewSess.ID, mildSkewCreated, mildSkewCreated.Add(720 * time.Hour)},
		{severeSkewSess.ID, severeSkewCreated, severeSkewCreated.Add(720 * time.Hour)},
	} {
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			s.id, s.created, s.expires,
		); err != nil {
			t.Fatalf("seed session %s: %v", s.id, err)
		}
	}

	// Issue a real session-bound Document Preview URL for the aged 2h session
	// BEFORE tightening policy, proving it works at 720h and fails closed at 1h.
	previewDoc := uploadPreviewDocument(t, env, aged2hClient, "sec-3625-preview-doc", "", "note.txt", "text/plain", []byte("secret-preview-body"))
	statusPreviewCreate, _, previewCreateBody := env.request(aged2hClient, http.MethodPost,
		"/v0/document-versions/"+previewDoc.CurrentVersion.ID+"/preview-sessions", map[string]any{}, "")
	if statusPreviewCreate != http.StatusCreated {
		t.Fatalf("create preview session status=%d body=%s", statusPreviewCreate, previewCreateBody)
	}
	var previewResp documentPreviewSessionResponse
	decode(t, previewCreateBody, &previewResp)
	previewParsedURL, err := url.Parse(previewResp.PreviewURL)
	if err != nil {
		t.Fatalf("parse preview url %q: %v", previewResp.PreviewURL, err)
	}
	if statusPreviewBefore, _, previewContent := documentPreviewContentRequest(t, env.server.URL+previewParsedURL.Path, http.MethodGet, nil); statusPreviewBefore != http.StatusOK || string(previewContent) != "secret-preview-body" {
		t.Fatalf("preview before tighten status=%d body=%q, want 200", statusPreviewBefore, previewContent)
	}

	// Open live SSE streams BEFORE tightening policy (heartbeat is 30s, so
	// immediate disconnect proves instant revoker fan-out, not heartbeat poll).
	agedSSEResp := openSSE(t, aged2hClient, eventsStreamURL(env.server.URL, roomID, 0), 8*time.Second)
	defer agedSSEResp.Body.Close()
	agedSSEReader := bufio.NewReader(agedSSEResp.Body)
	_ = readSSERecord(t, agedSSEReader) // initial resync

	freshSSEResp := openSSE(t, freshClient, eventsStreamURL(env.server.URL, roomID, 0), 8*time.Second)
	defer freshSSEResp.Body.Close()
	freshSSEReader := bufio.NewReader(freshSSEResp.Body)
	_ = readSSERecord(t, freshSSEReader) // initial resync

	// Tighten max_session_ttl_hours from 720h to 1h WITHOUT calling POST /v0/session.
	putSecurity3538MaxSessionTTL(t, env, owner, 1)

	// 1. Aged 2h active SSE stream must receive session.expired immediately.
	sseDone := make(chan string, 1)
	sseErr := make(chan error, 1)
	go func() {
		for {
			rec, err := readSSERecordResult(agedSSEReader)
			if err != nil {
				sseErr <- err
				return
			}
			if rec.Event == "session.expired" {
				sseDone <- rec.Data
				return
			}
		}
	}()
	select {
	case data := <-sseDone:
		if !strings.Contains(data, `"SESSION_EXPIRED"`) {
			t.Fatalf("aged SSE session.expired payload = %s, want SESSION_EXPIRED", data)
		}
	case err := <-sseErr:
		t.Fatalf("aged 2h SSE stream closed before session.expired: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("aged 2h SSE stream did not disconnect immediately after UpdateSecurityPolicy lowered max_session_ttl_hours")
	}

	// 2. Aged 2h and 20d sessions must be rejected with 401 UNAUTHENTICATED across
	// all non-renew endpoints without ever calling POST /v0/session.
	for _, aged := range []struct {
		name   string
		client *http.Client
	}{
		{"aged_2h", aged2hClient},
		{"aged_20d", aged20dClient},
	} {
		for _, ep := range []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodGet, "/v0/session", nil},
			{http.MethodGet, "/v0/me", nil},
			{http.MethodGet, "/v0/tenants/" + acmeTenant + "/rooms", nil},
			{http.MethodPost, "/v0/tenants/" + acmeTenant + "/rooms", map[string]any{
				"name": "Blocked Room " + aged.name,
			}},
		} {
			status, _, body := env.request(aged.client, ep.method, ep.path, ep.body, "")
			if status != http.StatusUnauthorized || !strings.Contains(string(body), "UNAUTHENTICATED") {
				t.Fatalf("%s %s %s: status=%d body=%s, want 401 UNAUTHENTICATED", aged.name, ep.method, ep.path, status, body)
			}
		}
	}

	// 2b. Session-bound Document Preview URL (GET & HEAD) for aged 2h session must now return 404.
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		if statusPreviewAfter, _, _ := documentPreviewContentRequest(t, env.server.URL+previewParsedURL.Path, method, nil); statusPreviewAfter != http.StatusNotFound {
			t.Fatalf("aged preview %s after tighten status=%d, want 404", method, statusPreviewAfter)
		}
	}

	// 3. Fresh (<1h) session stays allowed, its live SSE stream stays open (not
	// killed by sibling session expiry), and GET /v0/session returns clamped expires_at.
	status, _, sessBody := env.request(freshClient, http.MethodGet, "/v0/session", nil, "")
	if status != http.StatusOK {
		t.Fatalf("fresh GET /v0/session status=%d body=%s, want 200", status, sessBody)
	}
	var gotFresh security3538SessionPayload
	decode(t, sessBody, &gotFresh)
	wantFreshExpiry := freshCreated.Add(time.Hour)
	if !gotFresh.ExpiresAt.UTC().Equal(wantFreshExpiry) {
		t.Fatalf("fresh GET /v0/session expires_at=%s, want clamped %s", gotFresh.ExpiresAt.UTC(), wantFreshExpiry)
	}
	if status, _, body := env.request(freshClient, http.MethodGet, "/v0/me", nil, ""); status != http.StatusOK {
		t.Fatalf("fresh GET /v0/me status=%d body=%s, want 200", status, body)
	}
	if status, _, body := env.request(freshClient, http.MethodGet, "/v0/tenants/"+acmeTenant+"/rooms", nil, ""); status != http.StatusOK {
		t.Fatalf("fresh GET rooms status=%d body=%s, want 200", status, body)
	}
	if status, _, body := env.request(freshClient, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "fresh-stream-alive-after-clamp",
		"segments":    []map[string]any{{"type": "text", "content": "fresh-stream-alive-after-clamp"}},
	}, "sec-3625-fresh-msg"); status != http.StatusCreated {
		t.Fatalf("fresh POST room message status=%d body=%s, want 201", status, body)
	}
	freshSSEEvent := make(chan sseRecord, 1)
	freshSSEErr := make(chan error, 1)
	go func() {
		for {
			rec, err := readSSERecordResult(freshSSEReader)
			if err != nil {
				freshSSEErr <- err
				return
			}
			if rec.Event == "session.expired" || rec.Event == "room.event" || rec.Event == "message.created" ||
				(rec.Event == "resource.invalidated" && strings.Contains(rec.Data, roomID)) {
				freshSSEEvent <- rec
				return
			}
		}
	}()
	select {
	case rec := <-freshSSEEvent:
		if rec.Event == "session.expired" {
			t.Fatalf("fresh <1h SSE stream was unexpectedly severed: %+v", rec)
		}
	case err := <-freshSSEErr:
		t.Fatalf("fresh <1h SSE stream closed unexpectedly after policy tighten: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("fresh <1h SSE stream did not receive live event after policy tighten")
	}

	// 4. Future-skew sessions were safely clamped without violating expires_at > created_at.
	_, mildExpires := readDBSessionTimes(t, env, mildSkewSess.ID)
	if !mildExpires.After(mildSkewCreated) || mildExpires.After(time.Now().UTC().Add(time.Hour+5*time.Second)) {
		t.Fatalf("mild future-skew expires_at=%s outside (%s, now+1h]", mildExpires, mildSkewCreated)
	}
	if status, _, body := env.request(mildSkewClient, http.MethodGet, "/v0/session", nil, ""); status != http.StatusOK {
		t.Fatalf("mild future-skew GET /v0/session status=%d body=%s", status, body)
	}
	_, severeExpires := readDBSessionTimes(t, env, severeSkewSess.ID)
	if !severeExpires.Equal(severeSkewCreated.Add(time.Hour)) {
		t.Fatalf("severe future-skew expires_at=%s, want %s", severeExpires, severeSkewCreated.Add(time.Hour))
	}

	// 5. Defense-in-depth: bypass UpdateSecurityPolicy by restoring stale 720h
	// expires_at directly in DB for both an aged session and a fresh session.
	// Without calling POST /v0/session or UpdateSecurityPolicy again, non-renew
	// endpoints must enforce created_at + 1h > now() and never leak stale expiry.
	if _, err := env.pool.Exec(t.Context(),
		`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
		aged2hSess.ID, aged2hCreated, now.Add(700*time.Hour),
	); err != nil {
		t.Fatalf("inject stale aged session: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(),
		`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
		freshSess.ID, freshCreated, now.Add(700*time.Hour),
	); err != nil {
		t.Fatalf("inject stale fresh session: %v", err)
	}

	for _, ep := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/v0/session", nil},
		{http.MethodGet, "/v0/me", nil},
		{http.MethodGet, "/v0/tenants/" + acmeTenant + "/rooms", nil},
		{http.MethodPost, "/v0/tenants/" + acmeTenant + "/rooms", map[string]any{"name": "Blocked DiD Room"}},
	} {
		status, _, body := env.request(aged2hClient, ep.method, ep.path, ep.body, "")
		if status != http.StatusUnauthorized || !strings.Contains(string(body), "UNAUTHENTICATED") {
			t.Fatalf("defense-in-depth aged %s %s: status=%d body=%s, want 401", ep.method, ep.path, status, body)
		}
	}
	_, agedAfterDiD := readDBSessionTimes(t, env, aged2hSess.ID)
	if !agedAfterDiD.Equal(aged2hCreated.Add(time.Hour)) {
		t.Fatalf("defense-in-depth did not self-heal stale aged DB expires_at=%s, want %s", agedAfterDiD, aged2hCreated.Add(time.Hour))
	}

	status, _, freshDiDBody := env.request(freshClient, http.MethodGet, "/v0/session", nil, "")
	if status != http.StatusOK {
		t.Fatalf("defense-in-depth fresh GET /v0/session status=%d body=%s", status, freshDiDBody)
	}
	var gotFreshDiD security3538SessionPayload
	decode(t, freshDiDBody, &gotFreshDiD)
	if !gotFreshDiD.ExpiresAt.UTC().Equal(wantFreshExpiry) {
		t.Fatalf("defense-in-depth fresh GET /v0/session leaked stale expires_at=%s, want %s", gotFreshDiD.ExpiresAt.UTC(), wantFreshExpiry)
	}

	// 6. Sibling direct-DB session paths (ChangePassword, ChangeEmail, Document Preview)
	// must also reject an aged stale session whose stored expires_at was not clamped.
	if _, err := env.pool.Exec(t.Context(),
		`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
		aged2hSess.ID, aged2hCreated, now.Add(700*time.Hour),
	); err != nil {
		t.Fatalf("re-inject stale aged session for sibling checks: %v", err)
	}
	lifecycle := account.NewLifecycle(env.pool)
	lifecycle.SetSessionMaxLifetimeResolver(func(context.Context, string) (time.Duration, bool, error) {
		return time.Hour, true, nil
	})
	if err := lifecycle.ChangePassword(t.Context(), account.PasswordChange{
		AccountID: aged2hSess.AccountID, SessionID: aged2hSess.ID,
		CurrentPassword: alicePassword, NewPassword: "NewStrongPassword123!",
	}); !errors.Is(err, account.ErrInactiveSession) {
		t.Fatalf("ChangePassword on stale aged session = %v, want ErrInactiveSession", err)
	}
	if _, err := lifecycle.ChangeEmail(t.Context(), account.EmailChange{
		AccountID: aged2hSess.AccountID, SessionID: aged2hSess.ID,
		CurrentPassword: alicePassword, NewEmail: "alice-changed@example.com",
	}); !errors.Is(err, account.ErrInactiveSession) {
		t.Fatalf("ChangeEmail on stale aged session = %v, want ErrInactiveSession", err)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		if statusPreviewDiD, _, _ := documentPreviewContentRequest(t, env.server.URL+previewParsedURL.Path, method, nil); statusPreviewDiD != http.StatusNotFound {
			t.Fatalf("aged preview %s defense-in-depth status=%d, want 404", method, statusPreviewDiD)
		}
	}
}

func TestSecurity3625PairedPhoneObeysEnterpriseMaxSessionTTL(t *testing.T) {
	allowParallelIntegrationTest(t)

	t.Run("enterprise_approve_resume_and_policy_clamp", func(t *testing.T) {
		env, owner := newSecurity3625EnterpriseMobileEnv(t, nil)
		putSecurity3538MaxSessionTTL(t, env, owner, 1)

		// 1. Phone Approve under max_session_ttl_hours=1 must cap session at <= 1h (NOT 90d).
		phone, staticKey, hostKey, lanURL, phoneID := pairAndApprovePhone(t, env, owner, "Corp iPhone", "ios")
		sessID, createdAt, expiresAt := readPhoneSession(t, env, phoneID)
		if !expiresAt.Equal(createdAt.Add(time.Hour)) {
			t.Fatalf("approved phone session expires_at=%s, want created_at+1h (%s)", expiresAt, createdAt.Add(time.Hour))
		}
		if remaining := time.Until(expiresAt); remaining < 55*time.Minute || remaining > time.Hour+time.Minute {
			t.Fatalf("approved phone remaining TTL=%s, want ~1h", remaining)
		}

		status, body, reset := phone.do(http.MethodGet, "/v0/session", nil)
		if status != http.StatusOK || reset != "" {
			t.Fatalf("phone GET /v0/session status=%d reset=%q body=%s", status, reset, body)
		}
		var phoneSess security3538SessionPayload
		decode(t, body, &phoneSess)
		if phoneSess.ExpiresAt.UTC().After(createdAt.Add(time.Hour)) {
			t.Fatalf("phone GET /v0/session expires_at=%s exceeds 1h cap %s", phoneSess.ExpiresAt, createdAt.Add(time.Hour))
		}
		if status, body, reset = phone.do(http.MethodGet, "/v0/me", nil); status != http.StatusOK || reset != "" {
			t.Fatalf("phone GET /v0/me status=%d reset=%q body=%s, want 200", status, reset, body)
		}
		if status, body, reset = phone.do(http.MethodPost, "/v0/tenants/"+acmeTenant+"/rooms", map[string]any{
			"name": "Phone Active Room",
		}); status != http.StatusCreated || reset != "" {
			t.Fatalf("phone POST /v0/tenants/%s/rooms status=%d reset=%q body=%s, want 201", acmeTenant, status, reset, body)
		}

		// 2. Noise Resume while fresh (<1h) succeeds and MUST NOT rotate or extend the session.
		resumed := dialMobilePhone(t, lanURL, hostKey, staticKey, map[string]any{"type": "resume"})
		if resumed.hello["type"] != "welcome" {
			t.Fatalf("fresh resume welcome = %v, want welcome", resumed.hello)
		}
		resumedSessID, resumedCreated, resumedExpires := readPhoneSession(t, env, phoneID)
		if resumedSessID != sessID || !resumedExpires.Equal(expiresAt) || !resumedCreated.Equal(createdAt) {
			t.Fatalf("fresh enterprise resume silently rotated session: got (%s, %s, %s), want (%s, %s, %s)",
				resumedSessID, resumedCreated, resumedExpires, sessID, createdAt, expiresAt)
		}

		// 3. Age the phone session past 1h (even with a stale 89d expires_at).
		// Active connection requests get 401 across GET /v0/session, GET /v0/me,
		// and POST /v0/tenants/:id/rooms, and Noise Resume MUST fail closed with
		// SESSION_EXPIRED instead of silently minting a fresh 90d session.
		agedCreated := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Microsecond)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			sessID, agedCreated, time.Now().UTC().Add(89*24*time.Hour),
		); err != nil {
			t.Fatalf("backdate phone session: %v", err)
		}
		for _, ep := range []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodGet, "/v0/session", nil},
			{http.MethodGet, "/v0/me", nil},
			{http.MethodPost, "/v0/tenants/" + acmeTenant + "/rooms", map[string]any{
				"name": "Phone Expired Room",
			}},
		} {
			status, body, _ = resumed.do(ep.method, ep.path, ep.body)
			if status != http.StatusUnauthorized || !strings.Contains(string(body), "UNAUTHENTICATED") {
				t.Fatalf("aged phone %s %s status=%d body=%s, want 401 UNAUTHENTICATED", ep.method, ep.path, status, body)
			}
		}

		var countBefore int
		if err := env.pool.QueryRow(t.Context(), `SELECT COUNT(*) FROM auth_sessions WHERE account_id = $1`, phoneSess.AccountID).Scan(&countBefore); err != nil {
			t.Fatalf("count auth_sessions before expired resume: %v", err)
		}
		expiredResume := dialMobilePhone(t, lanURL, hostKey, staticKey, map[string]any{"type": "resume"})
		if expiredResume.hello["type"] != "error" || expiredResume.hello["code"] != "SESSION_EXPIRED" {
			t.Fatalf("expired enterprise resume welcome = %v, want error SESSION_EXPIRED", expiredResume.hello)
		}
		var countAfter int
		if err := env.pool.QueryRow(t.Context(), `SELECT COUNT(*) FROM auth_sessions WHERE account_id = $1`, phoneSess.AccountID).Scan(&countAfter); err != nil {
			t.Fatalf("count auth_sessions after expired resume: %v", err)
		}
		if countAfter != countBefore {
			t.Fatalf("expired enterprise resume minted a new auth_sessions row (%d -> %d)", countBefore, countAfter)
		}

		// 4. UpdateSecurityPolicy clamping (P1-1) also clamps existing paired phone sessions.
		putSecurity3538MaxSessionTTL(t, env, owner, 720)
		phone2, staticKey2, hostKey2, lanURL2, phoneID2 := pairAndApprovePhone(t, env, owner, "Corp Pixel", "android")
		sessID2, created2, expires2 := readPhoneSession(t, env, phoneID2)
		if !expires2.Equal(created2.Add(720 * time.Hour)) {
			t.Fatalf("phone2 under 720h policy expires_at=%s, want created_at+720h (%s)", expires2, created2.Add(720*time.Hour))
		}
		// Backdate phone2 to 15m old (fresh under 1h) and pair phone3 aged 2h (expired under 1h).
		freshPhone2Created := time.Now().UTC().Add(-15 * time.Minute).Truncate(time.Microsecond)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			sessID2, freshPhone2Created, freshPhone2Created.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("backdate phone2: %v", err)
		}
		phone3, staticKey3, hostKey3, lanURL3, phoneID3 := pairAndApprovePhone(t, env, owner, "Aged Corp Phone", "ios")
		sessID3, _, _ := readPhoneSession(t, env, phoneID3)
		agedPhone3Created := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Microsecond)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			sessID3, agedPhone3Created, agedPhone3Created.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("backdate phone3: %v", err)
		}

		// Lower policy 720h -> 1h: phone2 clamped to created+1h (still works);
		// phone3 clamped to created+1h (expired: 401 on socket & SESSION_EXPIRED on resume).
		putSecurity3538MaxSessionTTL(t, env, owner, 1)

		_, _, clamped2 := readPhoneSession(t, env, phoneID2)
		if !clamped2.Equal(freshPhone2Created.Add(time.Hour)) {
			t.Fatalf("phone2 expires_at after policy tighten=%s, want %s", clamped2, freshPhone2Created.Add(time.Hour))
		}
		if status, _, _ := phone2.do(http.MethodGet, "/v0/me", nil); status != http.StatusOK {
			t.Fatalf("fresh phone2 GET /v0/me after clamp status=%d, want 200", status)
		}
		resumed2 := dialMobilePhone(t, lanURL2, hostKey2, staticKey2, map[string]any{"type": "resume"})
		if resumed2.hello["type"] != "welcome" {
			t.Fatalf("fresh phone2 resume welcome=%v, want welcome", resumed2.hello)
		}

		_, _, clamped3 := readPhoneSession(t, env, phoneID3)
		if !clamped3.Equal(agedPhone3Created.Add(time.Hour)) {
			t.Fatalf("phone3 expires_at after policy tighten=%s, want %s", clamped3, agedPhone3Created.Add(time.Hour))
		}
		// Policy tightening immediately severs aged phone3's live Noise socket
		// (closing active tunnels/streams), and Noise resume fails closed with
		// SESSION_EXPIRED.
		_ = phone3.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, err := phone3.next(); err == nil {
			t.Fatal("aged phone3 live Noise socket remained open after policy tighten")
		}
		resumed3 := dialMobilePhone(t, lanURL3, hostKey3, staticKey3, map[string]any{"type": "resume"})
		if resumed3.hello["type"] != "error" || resumed3.hello["code"] != "SESSION_EXPIRED" {
			t.Fatalf("aged phone3 resume welcome=%v, want error SESSION_EXPIRED", resumed3.hello)
		}
	})

	t.Run("non_enterprise_keeps_90d_and_sliding_resume", func(t *testing.T) {
		settings := config.ForTest()
		secret := make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			t.Fatalf("rand.Read: %v", err)
		}
		settings.Mobile = config.MobileConfig{
			StaticKeySecret: secret,
			LANAddress:      "127.0.0.1:0",
			PushServiceURL:  "https://push.example.com",
		}
		env := newPersistentSessionEnvWithConfig(t, settings)
		alice := env.login("alice", alicePassword)

		_, staticKey, hostKey, lanURL, phoneID := pairAndApprovePhone(t, env, alice, "Personal Phone", "android")
		sessID, _, expiresAt := readPhoneSession(t, env, phoneID)
		if remaining := time.Until(expiresAt); remaining < 89*24*time.Hour {
			t.Fatalf("non-enterprise phone remaining TTL=%s, want ~90d", remaining)
		}

		// Force <14d remaining so non-enterprise Resume rotates back to ~90d.
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET expires_at = now() + interval '5 days' WHERE id = $1`,
			sessID,
		); err != nil {
			t.Fatalf("backdate non-enterprise phone session: %v", err)
		}
		resumed := dialMobilePhone(t, lanURL, hostKey, staticKey, map[string]any{"type": "resume"})
		if resumed.hello["type"] != "welcome" {
			t.Fatalf("non-enterprise resume welcome=%v, want welcome", resumed.hello)
		}
		newSessID, _, newExpiresAt := readPhoneSession(t, env, phoneID)
		if newSessID == sessID {
			t.Fatal("non-enterprise resume did not rotate near-expiry phone session")
		}
		if remaining := time.Until(newExpiresAt); remaining < 89*24*time.Hour {
			t.Fatalf("non-enterprise rotated phone remaining TTL=%s, want ~90d", remaining)
		}
		if status, _, _ := resumed.do(http.MethodGet, "/v0/me", nil); status != http.StatusOK {
			t.Fatalf("non-enterprise resumed phone GET /v0/me status=%d, want 200", status)
		}
	})

	t.Run("paired_phone_policy_lookup_error_fails_closed", func(t *testing.T) {
		env, _ := newSecurity3625EnterpriseMobileEnv(t, nil)
		ctx := t.Context()

		var aliceAccountID string
		if err := env.pool.QueryRow(ctx, `SELECT id FROM accounts WHERE email = 'alice@example.com'`).Scan(&aliceAccountID); err != nil {
			t.Fatalf("lookup alice account: %v", err)
		}

		reviewToken := make([]byte, 32)
		if _, err := rand.Read(reviewToken); err != nil {
			t.Fatalf("rand.Read: %v", err)
		}
		encodedReview := base64.RawURLEncoding.EncodeToString(reviewToken)
		reviewInvite, err := pairedphone.NewReviewInvite(encodedReview, "alice@example.com", time.Now().UTC().Add(time.Hour))
		if err != nil {
			t.Fatalf("NewReviewInvite: %v", err)
		}

		svc := pairedphone.NewWithReviewInvite(env.pool, reviewInvite)
		policyErr := errors.New("simulated enterprise policy DB outage")
		failPolicy := true
		svc.SetSessionLifetimePolicy(func(context.Context, string) (time.Duration, bool, error) {
			if failPolicy {
				return 0, false, policyErr
			}
			return time.Hour, true, nil
		})

		// 1. Review-invite Pair must fail closed when policy lookup errors,
		// and clamp the issued device session to 1h once policy recovers.
		reviewKey := make([]byte, 32)
		reviewKey[0] = 0x91
		if _, err := svc.Pair(ctx, mobilegateway.PairRequest{
			PublicKey: reviewKey, Invite: encodedReview, Name: "Review Phone", Platform: "ios",
		}); !errors.Is(err, policyErr) {
			t.Fatalf("review Pair error = %v, want %v", err, policyErr)
		}
		failPolicy = false
		reviewPhone, err := svc.Pair(ctx, mobilegateway.PairRequest{
			PublicKey: reviewKey, Invite: encodedReview, Name: "Review Phone", Platform: "ios",
		})
		if err != nil || reviewPhone.Pending || reviewPhone.ID == "" {
			t.Fatalf("review Pair after recovery = (%+v, %v), want approved phone", reviewPhone, err)
		}
		_, reviewCreated, reviewExpires := readPhoneSession(t, env, reviewPhone.ID)
		if !reviewExpires.Equal(reviewCreated.Add(time.Hour)) {
			t.Fatalf("review-invite Pair session expires_at=%s, want created_at+1h (%s)", reviewExpires, reviewCreated.Add(time.Hour))
		}
		failPolicy = true

		// 2. Normal single-use invite Pair -> Approve must fail closed when policy lookup errors.
		normalSvc := pairedphone.New(env.pool)
		normalSvc.SetSessionLifetimePolicy(func(context.Context, string) (time.Duration, bool, error) {
			if failPolicy {
				return 0, false, policyErr
			}
			return time.Hour, true, nil
		})
		invite, err := normalSvc.CreateInvite(ctx, aliceAccountID)
		if err != nil {
			t.Fatalf("CreateInvite: %v", err)
		}
		phoneKey := make([]byte, 32)
		phoneKey[0] = 0x92
		pending, err := normalSvc.Pair(ctx, mobilegateway.PairRequest{
			PublicKey: phoneKey, Invite: invite.Token, Name: "Corp Android", Platform: "android",
		})
		if err != nil || !pending.Pending {
			t.Fatalf("normal Pair = (%+v, %v), want pending", pending, err)
		}
		if _, err := normalSvc.Approve(ctx, aliceAccountID, pending.ID); !errors.Is(err, policyErr) {
			t.Fatalf("Approve under policy outage = %v, want %v", err, policyErr)
		}

		// Recover policy -> Approve succeeds with 1h cap -> break policy again -> Resume fails closed.
		failPolicy = false
		if _, err := normalSvc.Approve(ctx, aliceAccountID, pending.ID); err != nil {
			t.Fatalf("Approve after policy recovery: %v", err)
		}
		failPolicy = true
		if _, err := normalSvc.Resume(ctx, phoneKey); !errors.Is(err, policyErr) {
			t.Fatalf("Resume under policy outage = %v, want %v", err, policyErr)
		}
	})
}

func TestSecurity3625MultiTenantFailClosedConcurrencyAndExplain(t *testing.T) {
	allowParallelIntegrationTest(t)

	t.Run("multi_tenant_strict_clamp_and_offboarded_isolation", func(t *testing.T) {
		env, owner := newSecurity3625EnterpriseMobileEnv(t, nil)
		putSecurity3538MaxSessionTTL(t, env, owner, 720)

		const memberEmail = "multi-3625@example.com"
		const memberPass = "MultiPass3625!"
		passHash, err := account.HashPassword(memberPass)
		if err != nil {
			t.Fatalf("HashPassword: %v", err)
		}
		const memberAccountID = "account_multi_3625"
		const memberActorID = "actor_acme_multi_3625"
		if _, err := env.pool.Exec(t.Context(), `INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, $3)`, memberAccountID, memberEmail, passHash); err != nil {
			t.Fatalf("insert account: %v", err)
		}
		if _, err := env.pool.Exec(t.Context(), `INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Multi 3625', $3)`, memberActorID, acmeTenant, memberAccountID); err != nil {
			t.Fatalf("insert actor: %v", err)
		}
		var acmeOrgID string
		if err := env.pool.QueryRow(t.Context(), `SELECT id FROM enterprise_organizations WHERE tenant_id = $1`, acmeTenant).Scan(&acmeOrgID); err != nil {
			t.Fatalf("load acme org: %v", err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, joined_at)
			VALUES ('mem_acme_3625', $1, $2, $3, $4, 'member', 'active', true, now())`,
			acmeOrgID, acmeTenant, memberAccountID, memberActorID,
		); err != nil {
			t.Fatalf("insert acme membership: %v", err)
		}

		// Secondary tenant starts at 720h.
		seedMultiTenantOrgPolicyAndMembership(
			t, env,
			"org_strict_3625", "tenant_strict_3625", "strict-3625",
			memberAccountID, "mem_strict_3625",
			720, time.Now().UTC().Add(-time.Hour),
		)

		memberClient, memberSess, _ := loginAndDecodeSession(t, env, memberEmail, memberPass)
		agedCreated := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Microsecond)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			memberSess.ID, agedCreated, agedCreated.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("backdate multi-tenant session: %v", err)
		}

		// Seed a second active member who is offboarded from tenant_strict_3625
		// before policy tightening, proving offboarded strict memberships neither
		// get clamped by nor cap active standard-tenant sessions.
		const offboardedEmail = "offboarded-strict-3625@example.com"
		const offboardedAccountID = "account_offboarded_strict_3625"
		const offboardedActorID = "actor_acme_offboarded_3625"
		if _, err := env.pool.Exec(t.Context(), `INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, $3)`, offboardedAccountID, offboardedEmail, passHash); err != nil {
			t.Fatalf("insert offboarded-strict account: %v", err)
		}
		if _, err := env.pool.Exec(t.Context(), `INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Offboarded Strict', $3)`, offboardedActorID, acmeTenant, offboardedAccountID); err != nil {
			t.Fatalf("insert offboarded-strict actor: %v", err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, joined_at)
			VALUES ('mem_acme_offboarded_3625', $1, $2, $3, $4, 'member', 'active', true, now())`,
			acmeOrgID, acmeTenant, offboardedAccountID, offboardedActorID,
		); err != nil {
			t.Fatalf("insert offboarded-strict acme membership: %v", err)
		}
		offboardedClient, offboardedSess, _ := loginAndDecodeSession(t, env, offboardedEmail, memberPass)
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, joined_at, offboarded_at)
			VALUES ('mem_strict_offboarded_3625', 'org_strict_3625', 'tenant_strict_3625', $1, NULL, 'member', 'offboarded', false, now() - interval '2 hours', now() - interval '1 hour')`,
			offboardedAccountID,
		); err != nil {
			t.Fatalf("insert offboarded strict membership: %v", err)
		}

		// Lower secondary strict tenant to 1h via atomic UpsertSecurityPolicyAndClampSessions:
		// active multi-tenant member's aged session must be clamped into expiry,
		// while the member already offboarded from tenant_strict_3625 keeps 720h on tenant_acme.
		entRepo := ent.NewPostgresRepository(env.pool)
		upsertRes, err := entRepo.UpsertSecurityPolicyAndClampSessions(t.Context(), ent.SecurityPolicy{
			OrgID:              "org_strict_3625",
			TenantID:           "tenant_strict_3625",
			MaxSessionTTLHours: 1,
			AuditRetentionDays: 365,
		})
		if err != nil {
			t.Fatalf("UpsertSecurityPolicyAndClampSessions(tenant_strict_3625): %v", err)
		}
		clampedMember := false
		for _, cs := range upsertRes.ClampedSessions {
			if cs.SessionID == memberSess.ID && cs.ExpiredNow {
				clampedMember = true
			}
			if cs.SessionID == offboardedSess.ID {
				t.Fatalf("tenant_strict_3625 clamp unexpectedly touched offboarded member session %s", cs.SessionID)
			}
		}
		if !clampedMember {
			t.Fatalf("expected active multi-tenant session %s to be clamped & expired, got %+v", memberSess.ID, upsertRes.ClampedSessions)
		}
		if status, _, body := env.request(memberClient, http.MethodGet, "/v0/session", nil, ""); status != http.StatusUnauthorized || !strings.Contains(string(body), "UNAUTHENTICATED") {
			t.Fatalf("multi-tenant aged session GET /v0/session status=%d body=%s, want 401", status, body)
		}
		statusOff, _, bodyOff := env.request(offboardedClient, http.MethodGet, "/v0/session", nil, "")
		if statusOff != http.StatusOK {
			t.Fatalf("offboarded-strict member GET /v0/session on active tenant_acme status=%d body=%s, want 200", statusOff, bodyOff)
		}
		var offGot security3538SessionPayload
		decode(t, bodyOff, &offGot)
		if remaining := time.Until(offGot.ExpiresAt); remaining < 29*24*time.Hour {
			t.Fatalf("offboarded strict tenant capped active standard session: remaining=%s, want >29d", remaining)
		}
	})

	t.Run("concurrent_policy_updates_and_requests_zero_deadlocks", func(t *testing.T) {
		env, owner := newSecurity3625EnterpriseMobileEnv(t, nil)
		putSecurity3538MaxSessionTTL(t, env, owner, 720)

		phone, staticKey, hostKey, lanURL, _ := pairAndApprovePhone(t, env, owner, "Concurrent Phone", "ios")
		_ = phone

		clients := make([]*http.Client, 4)
		for i := range clients {
			c, _, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
			clients[i] = c
		}

		var wg sync.WaitGroup
		errCh := make(chan error, 64)

		// Concurrent policy tighten/loosen writers.
		for w := range 3 {
			wg.Add(1)
			go func(worker int) {
				defer wg.Done()
				for iter := range 6 {
					ttl := 24
					if (worker+iter)%2 == 0 {
						ttl = 1
					}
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
						"max_session_ttl_hours":        ttl,
						"audit_retention_days":         365,
						"dlp_redact_secrets":           true,
						"locked_fields":                []string{},
						"custom_rules":                 map[string]any{},
					}, "")
					if status != http.StatusOK {
						errCh <- fmt.Errorf("writer %d iter %d PUT security-policy status=%d body=%s", worker, iter, status, body)
						return
					}
				}
			}(w)
		}

		// Concurrent authenticated readers & renewers.
		for idx, c := range clients {
			wg.Add(1)
			go func(id int, client *http.Client) {
				defer wg.Done()
				for iter := range 8 {
					for _, path := range []string{"/v0/session", "/v0/me", "/v0/tenants/" + acmeTenant + "/rooms"} {
						status, _, body := env.request(client, http.MethodGet, path, nil, "")
						if status != http.StatusOK && status != http.StatusUnauthorized {
							errCh <- fmt.Errorf("reader %d iter %d GET %s status=%d body=%s", id, iter, path, status, body)
							return
						}
					}
					status, _, body := env.request(client, http.MethodPost, "/v0/session", nil, "")
					if status != http.StatusOK && status != http.StatusUnauthorized {
						errCh <- fmt.Errorf("reader %d iter %d POST /v0/session status=%d body=%s", id, iter, status, body)
						return
					}
				}
			}(idx, c)
		}

		// Concurrent phone Noise Resume callers.
		wg.Add(1)
		go func() {
			defer wg.Done()
			for iter := range 4 {
				p := dialMobilePhone(t, lanURL, hostKey, staticKey, map[string]any{"type": "resume"})
				if p.hello["type"] != "welcome" {
					errCh <- fmt.Errorf("concurrent phone resume iter %d hello=%v, want welcome", iter, p.hello)
					return
				}
				_ = p.conn.Close()
			}
		}()

		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}
	})

	t.Run("explain_analyze_buffers_zero_temp_spills", func(t *testing.T) {
		env, owner := newSecurity3625EnterpriseMobileEnv(t, nil)
		putSecurity3538MaxSessionTTL(t, env, owner, 24)
		_, sessPayload, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
		var (
			aliceAccountID string
			sessTokenHex   string
		)
		if err := env.pool.QueryRow(t.Context(), `SELECT account_id, encode(token_hash, 'hex') FROM auth_sessions WHERE id = $1`, sessPayload.ID).Scan(&aliceAccountID, &sessTokenHex); err != nil {
			t.Fatalf("lookup alice session: %v", err)
		}

		type explainNode struct {
			NodeType          string        `json:"Node Type"`
			TempReadBlocks    int64         `json:"Temp Read Blocks"`
			TempWrittenBlocks int64         `json:"Temp Written Blocks"`
			Plans             []explainNode `json:"Plans"`
		}
		type explainEnvelope struct {
			Plan          explainNode `json:"Plan"`
			ExecutionTime float64     `json:"Execution Time"`
		}
		var walkExplain func(n explainNode, fn func(explainNode))
		walkExplain = func(n explainNode, fn func(explainNode)) {
			fn(n)
			for _, child := range n.Plans {
				walkExplain(child, fn)
			}
		}

		conn, err := env.pool.Acquire(t.Context())
		if err != nil {
			t.Fatalf("acquire conn: %v", err)
		}
		defer conn.Release()

		cases := []struct {
			name string
			sql  string
			args string
		}{
			{
				name: "GetStrictestEnterpriseMaxSessionTTLHours",
				sql: `
					SELECT COALESCE(MIN(p.max_session_ttl_hours), 0)::int AS max_session_ttl_hours
					FROM enterprise_security_policies p
					WHERE p.max_session_ttl_hours > 0
					  AND p.tenant_id IN (
					      SELECT unnest($1::text[])
					      UNION
					      SELECT m.tenant_id
					      FROM enterprise_memberships m
					      WHERE $2::text <> ''
					        AND m.account_id = $2::text
					        AND m.status = 'active'
					      UNION
					      SELECT a.tenant_id
					      FROM actors a
					      WHERE $2::text <> ''
					        AND a.account_id = $2::text
					        AND NOT EXISTS (
					            SELECT 1
					            FROM enterprise_memberships m
					            WHERE m.tenant_id = a.tenant_id
					              AND m.account_id = $2::text
					              AND m.status <> 'active'
					        )
					  )`,
				args: fmt.Sprintf("ARRAY['%s']::text[], '%s'::text", acmeTenant, aliceAccountID),
			},
			{
				name: "ClampTenantAuthSessions",
				sql: `
					WITH target_accounts AS (
					    SELECT m.account_id
					    FROM enterprise_memberships m
					    WHERE m.tenant_id = $2::text
					      AND m.status = 'active'
					    UNION
					    SELECT a.account_id
					    FROM actors a
					    WHERE a.tenant_id = $2::text
					      AND a.account_id IS NOT NULL
					      AND NOT EXISTS (
					          SELECT 1
					          FROM enterprise_memberships m
					          WHERE m.tenant_id = $2::text
					            AND m.account_id = a.account_id
					            AND m.status <> 'active'
					      )
					),
					to_clamp AS (
					    SELECT s.id
					    FROM auth_sessions s
					    JOIN target_accounts ta ON ta.account_id = s.account_id
					    WHERE $1::interval > interval '0'
					      AND s.revoked_at IS NULL
					      AND s.expires_at > now()
					      AND s.expires_at > CASE
					          WHEN now() + $1::interval > s.created_at
					            THEN LEAST(s.created_at + $1::interval, now() + $1::interval)
					          ELSE s.created_at + $1::interval
					      END
					    ORDER BY s.id ASC
					    FOR UPDATE OF s
					)
					UPDATE auth_sessions s
					SET expires_at = CASE
					      WHEN now() + $1::interval > s.created_at
					        THEN LEAST(s.expires_at, s.created_at + $1::interval, now() + $1::interval)
					      ELSE LEAST(s.expires_at, s.created_at + $1::interval)
					    END
					FROM to_clamp
					WHERE s.id = to_clamp.id
					  AND s.revoked_at IS NULL
					  AND s.expires_at > CASE
					      WHEN now() + $1::interval > s.created_at
					        THEN LEAST(s.created_at + $1::interval, now() + $1::interval)
					      ELSE s.created_at + $1::interval
					    END
					RETURNING s.id, s.account_id, s.token_hash, s.expires_at, (s.expires_at <= now())::boolean AS expired_now`,
				args: fmt.Sprintf("interval '1 hour', '%s'::text", acmeTenant),
			},
			{
				name: "ClampAuthSessionExpiry",
				sql: `
					UPDATE auth_sessions
					SET expires_at = CASE
					      WHEN now() + $1::interval > created_at
					        THEN LEAST(expires_at, created_at + $1::interval, now() + $1::interval)
					      ELSE LEAST(expires_at, created_at + $1::interval)
					    END
					WHERE token_hash = $2::bytea
					  AND $1::interval > interval '0'
					  AND revoked_at IS NULL
					  AND expires_at > now()
					  AND expires_at > CASE
					      WHEN now() + $1::interval > created_at
					        THEN LEAST(created_at + $1::interval, now() + $1::interval)
					      ELSE created_at + $1::interval
					    END
					RETURNING expires_at`,
				args: fmt.Sprintf("interval '1 hour', decode('%s', 'hex')", sessTokenHex),
			},
			{
				name: "ClampPhoneSessionExpiry",
				sql: `
					UPDATE auth_sessions
					SET expires_at = CASE
					      WHEN now() + $1::interval > created_at
					        THEN LEAST(expires_at, created_at + $1::interval, now() + $1::interval)
					      ELSE LEAST(expires_at, created_at + $1::interval)
					    END
					WHERE id = $2::text
					  AND $1::interval > interval '0'
					  AND revoked_at IS NULL
					  AND expires_at > CASE
					      WHEN now() + $1::interval > created_at
					        THEN LEAST(created_at + $1::interval, now() + $1::interval)
					      ELSE created_at + $1::interval
					    END`,
				args: fmt.Sprintf("interval '1 hour', '%s'::text", sessPayload.ID),
			},
		}

		modes := []struct {
			name    string
			mode    string
			warmups int
		}{
			{"force_custom", "force_custom_plan", 0},
			{"force_generic", "force_generic_plan", 0},
			{"auto_warm", "auto", 7},
		}

		for i, tc := range cases {
			for j, pm := range modes {
				stmt := fmt.Sprintf("s3625_ex_%d_%d", i, j)
				if _, err := conn.Exec(t.Context(), "SET plan_cache_mode = "+pm.mode, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("SET plan_cache_mode=%s: %v", pm.mode, err)
				}
				if _, err := conn.Exec(t.Context(), "PREPARE "+stmt+" AS "+tc.sql, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("PREPARE %s (%s): %v", tc.name, pm.mode, err)
				}
				execSQL := "EXECUTE " + stmt + "(" + tc.args + ")"
				for w := 0; w < pm.warmups; w++ {
					tx, err := conn.Begin(t.Context())
					if err != nil {
						t.Fatalf("warmup begin %s (%s): %v", tc.name, pm.mode, err)
					}
					rows, err := tx.Query(t.Context(), execSQL, pgx.QueryExecModeSimpleProtocol)
					if err != nil {
						_ = tx.Rollback(t.Context())
						t.Fatalf("warmup %s (%s): %v", tc.name, pm.mode, err)
					}
					for rows.Next() {
					}
					rows.Close()
					_ = tx.Rollback(t.Context())
				}
				tx, err := conn.Begin(t.Context())
				if err != nil {
					t.Fatalf("explain begin %s (%s): %v", tc.name, pm.mode, err)
				}
				var raw []byte
				explainErr := tx.QueryRow(t.Context(), "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw)
				_ = tx.Rollback(t.Context())
				_, _ = conn.Exec(t.Context(), "DEALLOCATE "+stmt, pgx.QueryExecModeSimpleProtocol)
				if explainErr != nil {
					t.Fatalf("EXPLAIN %s (%s): %v", tc.name, pm.mode, explainErr)
				}
				var envs []explainEnvelope
				if err := json.Unmarshal(raw, &envs); err != nil || len(envs) != 1 {
					t.Fatalf("unmarshal EXPLAIN %s (%s): %v raw=%s", tc.name, pm.mode, err, string(raw))
				}
				var tempRead, tempWritten int64
				walkExplain(envs[0].Plan, func(n explainNode) {
					tempRead += n.TempReadBlocks
					tempWritten += n.TempWrittenBlocks
				})
				if tempRead != 0 || tempWritten != 0 {
					t.Fatalf("EXPLAIN %s [%s] spilled temp storage: temp_read=%d temp_written=%d\n%s",
						tc.name, pm.name, tempRead, tempWritten, string(raw))
				}
				t.Logf("EXPLAIN %-42s [%-13s]: root=%s exec=%.3fms temp_read=0 temp_written=0",
					tc.name, pm.name, envs[0].Plan.NodeType, envs[0].ExecutionTime)
			}
		}
		_, _ = conn.Exec(t.Context(), "SET plan_cache_mode = auto", pgx.QueryExecModeSimpleProtocol)
	})
}

func TestSecurity3625FreshStreamPullsDeadlineInOnPolicyTighten(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner := newSecurity3625EnterpriseMobileEnv(t, func(c *config.Config) {
		// Long heartbeat guarantees expiry disconnect comes from pulling the
		// live stream timer in on session.revoked, not from heartbeat polling.
		c.SSEHeartbeatInterval = 30 * time.Second
	})

	putSecurity3538MaxSessionTTL(t, env, owner, 720)
	roomID := env.createRoom(owner, acmeTenant, "Tighten Pull-In Room", "sec-3625-pullin-room")

	freshClient, freshSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	// Backdate created_at so that under 720h the session has ~30 days left,
	// while under 1h it remains VALID for ~900ms after UpdateSecurityPolicy.
	createdAt := time.Now().UTC().Add(-time.Hour + 900*time.Millisecond).Truncate(time.Microsecond)
	if _, err := env.pool.Exec(t.Context(),
		`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
		freshSess.ID, createdAt, createdAt.Add(720*time.Hour),
	); err != nil {
		t.Fatalf("seed near-boundary fresh session: %v", err)
	}

	sseResp := openSSE(t, freshClient, eventsStreamURL(env.server.URL, roomID, 0), 10*time.Second)
	defer sseResp.Body.Close()
	sseReader := bufio.NewReader(sseResp.Body)
	_ = readSSERecord(t, sseReader) // initial stream.resync

	// Tighten max_session_ttl_hours from 720h to 1h. The session is still
	// valid (~900ms remaining), so UpdateSecurityPolicy clamps expires_at and
	// emits session.revoked; the live SSE stream must survive while within 1h
	// AND pull its 30d expiry timer in to expire ~900ms later without waiting
	// for the 30s heartbeat.
	putSecurity3538MaxSessionTTL(t, env, owner, 1)

	_, clampedExpires := readDBSessionTimes(t, env, freshSess.ID)
	wantClamped := createdAt.Add(time.Hour)
	if !clampedExpires.Equal(wantClamped) {
		t.Fatalf("clamped expires_at=%s, want %s", clampedExpires, wantClamped)
	}

	// Prove the stream stays open and delivers live traffic while still within 1h.
	if status, _, body := env.request(freshClient, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "alive-before-clamped-deadline",
		"segments":    []map[string]any{{"type": "text", "content": "alive-before-clamped-deadline"}},
	}, "sec-3625-pullin-msg"); status != http.StatusCreated {
		t.Fatalf("POST room message within tightened TTL status=%d body=%s", status, body)
	}

	type streamOutcome struct {
		sawLive    bool
		sawExpired bool
		err        error
	}
	outcomeCh := make(chan streamOutcome, 1)
	go func() {
		var out streamOutcome
		for {
			rec, err := readSSERecordResult(sseReader)
			if err != nil {
				out.err = err
				outcomeCh <- out
				return
			}
			if rec.Event == "room.event" || rec.Event == "message.created" ||
				(rec.Event == "resource.invalidated" && strings.Contains(rec.Data, roomID)) {
				out.sawLive = true
			}
			if rec.Event == "session.expired" && strings.Contains(rec.Data, `"SESSION_EXPIRED"`) {
				out.sawExpired = true
				outcomeCh <- out
				return
			}
		}
	}()

	select {
	case out := <-outcomeCh:
		if !out.sawExpired {
			t.Fatalf("SSE stream ended before session.expired: %+v", out)
		}
		if !out.sawLive {
			t.Fatalf("SSE stream did not survive to deliver live event before clamped deadline: %+v", out)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("fresh-but-clamped SSE stream kept old 30d timer instead of pulling deadline in on session.revoked")
	}

	// Also prove /v0/voice-sessions/:id/events/stream pulls its expiry timer in
	// immediately on session.revoked without waiting for the 5s voice heartbeat.
	t.Run("voice_events_sse_pulls_deadline_in", func(t *testing.T) {
		databaseURL := newIntegrationDatabase(t)
		pool, err := pgxpool.New(context.Background(), databaseURL)
		if err != nil {
			t.Fatalf("connect voice enterprise db: %v", err)
		}
		t.Cleanup(pool.Close)

		pub, priv, err := license.GenerateKeyPair()
		if err != nil {
			t.Fatalf("generate voice license keypair: %v", err)
		}
		secretKey := make([]byte, 32)
		if _, err := rand.Read(secretKey); err != nil {
			t.Fatalf("generate voice secretbox key: %v", err)
		}
		const keyID = "sec3625-voice-k1"
		cfg := config.ForTest(func(c *config.Config) {
			c.DatabaseURL = databaseURL
			c.ArtifactStorageRoot = integrationArtifactRoot(t)
			c.SessionTTL = config.DefaultSessionTTL
			c.CookieName = "teamhub_session"
			c.CookieSecure = false
			c.SSEHeartbeatInterval = 30 * time.Second
			c.Enterprise.Mode = true
			c.Enterprise.OrgSlug = "acme-voice"
			c.Enterprise.OrgName = "Acme Voice Enterprise"
			c.Enterprise.LicensePublicKey = keyID + "=" + license.EncodePublicKey(pub)
			c.Enterprise.AuditRetentionDays = 365
			c.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(secretKey)
		})
		media := &voiceEventReadMedia{}
		application, err := newIntegrationApp(context.Background(), cfg, withVoiceMedia(media))
		if err != nil {
			t.Fatalf("newIntegrationApp voice enterprise: %v", err)
		}
		t.Cleanup(application.Close)
		media.service = voicemedia.New(pool, nil, nil)
		server := httptest.NewServer(application.Handler())
		registerIntegrationServerCleanup(t, server)
		voiceEnv := &testEnv{
			t:           t,
			databaseURL: databaseURL,
			pool:        pool,
			server:      server,
			application: application,
		}

		voiceOwner := voiceEnv.login("alice", alicePassword)
		if status, _, meBody := voiceEnv.request(voiceOwner, http.MethodGet, "/v0/me", nil, ""); status != http.StatusOK || !strings.Contains(string(meBody), `"org_role":"owner"`) {
			t.Fatalf("bootstrap voice owner /v0/me status=%d body=%s", status, meBody)
		}
		now := time.Now().UTC()
		envelope, _, err := license.SignPayload(keyID, priv, license.Payload{
			Schema:            license.PayloadSchemaV1,
			LicenseID:         fmt.Sprintf("lic_sec3625_voice_%d", now.UnixNano()),
			CustomerName:      "Acme Voice Enterprise",
			CustomerOrgID:     "org_acme_sec3625_voice",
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
			t.Fatalf("sign voice license: %v", err)
		}
		if status, _, body := voiceEnv.request(voiceOwner, http.MethodPut, "/v0/tenants/"+acmeTenant+"/enterprise/license", map[string]any{
			"envelope": map[string]any{
				"envelope_version": envelope.EnvelopeVersion,
				"key_id":           envelope.KeyID,
				"payload_b64":      envelope.PayloadB64,
				"signature_b64":    envelope.SignatureB64,
			},
		}, ""); status != http.StatusOK || !strings.Contains(string(body), `"state":"active"`) {
			t.Fatalf("activate voice enterprise license status=%d body=%s", status, body)
		}
		putSecurity3538MaxSessionTTL(t, voiceEnv, voiceOwner, 720)

		voiceRoom := voiceEnv.createRoom(voiceOwner, acmeTenant, "Voice Pull-In Room", "sec-3625-voice-pullin")
		voiceClient, voiceSess, _ := loginAndDecodeSession(t, voiceEnv, "alice@example.com", alicePassword)
		voiceCreated := time.Now().UTC().Add(-time.Hour + 900*time.Millisecond).Truncate(time.Microsecond)
		if _, err := voiceEnv.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			voiceSess.ID, voiceCreated, voiceCreated.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("seed voice session: %v", err)
		}
		vs, err := store.New(voiceEnv.pool).CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client:              "web",
			ID:                  "voice_3625_pullin",
			AccountID:           voiceSess.AccountID,
			AuthSessionID:       textForVoiceTest(voiceSess.ID),
			RoomID:              voiceRoom,
			ProviderRoomName:    "voice-3625-pullin",
			ParticipantIdentity: "voice-3625-pullin",
			Purpose:             "hardware_control",
		})
		if err != nil {
			t.Fatalf("create voice session: %v", err)
		}
		baseline := readVoiceEvents(t, voiceEnv, voiceClient, vs.ID, "")
		voiceStreamURL := voiceEnv.server.URL + "/v0/voice-sessions/" + vs.ID + "/events/stream?after=" + url.QueryEscape(baseline.NextCursor)
		voiceResp := openSSE(t, voiceClient, voiceStreamURL, 10*time.Second)
		defer voiceResp.Body.Close()
		voiceReader := bufio.NewReader(voiceResp.Body)
		nextSSEEvent(t, voiceReader, "voice.ready")

		// Tighten policy from 720h to 1h; voice session still has ~900ms left.
		// Must expire well before the 5s voice heartbeat!
		tightenAt := time.Now()
		putSecurity3538MaxSessionTTL(t, voiceEnv, voiceOwner, 1)

		expiredCh := make(chan sseRecord, 1)
		errCh := make(chan error, 1)
		go func() {
			for {
				rec, readErr := readSSERecordResult(voiceReader)
				if readErr != nil {
					errCh <- readErr
					return
				}
				if rec.Event == "session.expired" {
					expiredCh <- rec
					return
				}
			}
		}()

		select {
		case rec := <-expiredCh:
			if !strings.Contains(rec.Data, `"SESSION_EXPIRED"`) {
				t.Fatalf("voice session.expired payload = %s, want SESSION_EXPIRED", rec.Data)
			}
			if elapsed := time.Since(tightenAt); elapsed >= 4*time.Second {
				t.Fatalf("voice SSE waited %s (heartbeat range) instead of pulling expiry timer in", elapsed)
			}
		case readErr := <-errCh:
			t.Fatalf("voice SSE closed before session.expired: %v", readErr)
		case <-time.After(4 * time.Second):
			t.Fatal("fresh-but-clamped voice SSE stream did not pull expiry timer in before 5s heartbeat")
		}
	})
}
