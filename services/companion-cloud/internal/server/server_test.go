package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/billing"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

func TestFullHTTPFlowCloudMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := t.TempDir()

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	cfg.DataDir = root
	cfg.DatabaseURL = "sqlite://" + filepath.Join(root, "companion.db")

	app, err := New(ctx, cfg)
	if err != nil {
		t.Fatalf("new app: %v", err)
	}
	app.Auth.SetScryptCostForTest(128)
	defer app.Close()

	srv := httptest.NewServer(app.Handler())
	defer srv.Close()

	// 1. Health & readiness.
	resp := mustReq(t, http.MethodGet, srv.URL+"/readyz", "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/readyz status = %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// 2. Register account.
	regResp := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/auth/register", "", map[string]any{
		"email":       "fullflow@example.com",
		"password":    "passphrase-1234",
		"device_name": "Desktop",
		"platform":    "darwin",
	})
	if regResp.StatusCode != http.StatusCreated {
		t.Fatalf("register status = %d", regResp.StatusCode)
	}
	var regData struct {
		AccessToken string `json:"access_token"`
		Device      struct {
			ID string `json:"id"`
		} `json:"device"`
	}
	mustDecode(t, regResp.Body, &regData)
	token := regData.AccessToken

	// 3. Create and redeem a companion_pro code -> upgrades plan.
	codes, err := app.Billing.RedeemProvider().CreateBatch(ctx, billing.BatchCreateRequest{
		Plan:         config.PlanCompanionPro,
		DurationDays: 365,
		Count:        1,
	})
	if err != nil {
		t.Fatalf("create redeem code: %v", err)
	}
	redeemResp := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/billing/redeem", token, map[string]any{
		"code": codes[0],
	})
	if redeemResp.StatusCode != http.StatusOK {
		t.Fatalf("redeem status = %d", redeemResp.StatusCode)
	}
	var redeemData struct {
		Plan  string `json:"plan"`
		Token string `json:"token"`
	}
	mustDecode(t, redeemResp.Body, &redeemData)
	if redeemData.Plan != config.PlanCompanionPro || !strings.HasPrefix(redeemData.Token, "LGRENT1.") {
		t.Fatalf("redeem response missing signed LGRENT1 token: %+v", redeemData)
	}

	// 4. Fetch signed LGRENT1 entitlement token and verify offline.
	entResp := mustReq(t, http.MethodGet, srv.URL+"/v1/entitlements/current", token, nil)
	if entResp.StatusCode != http.StatusOK {
		t.Fatalf("entitlement status = %d", entResp.StatusCode)
	}
	var entData struct {
		Token  string `json:"token"`
		Claims struct {
			Plan string `json:"plan"`
		} `json:"claims"`
	}
	mustDecode(t, entResp.Body, &entData)
	if entData.Claims.Plan != config.PlanCompanionPro {
		t.Fatalf("entitlement plan = %q, want companion_pro", entData.Claims.Plan)
	}

	// 5. Vault header -> missing blobs -> PUT blob -> POST commit -> 409 conflict.
	hdrResp := mustReqJSON(t, http.MethodPut, srv.URL+"/v1/sync/vaults/v1/header", token, map[string]any{
		"header_version":         1,
		"kdf_params":             map[string]any{"alg": "argon2id"},
		"wrapped_vmk_passphrase": "wrap-p",
		"wrapped_vmk_recovery":   "wrap-r",
		"key_check":              "check-1",
	})
	if hdrResp.StatusCode != http.StatusOK {
		t.Fatalf("put header status = %d", hdrResp.StatusCode)
	}
	_ = hdrResp.Body.Close()

	putBlobResp := mustReq(t, http.MethodPut, srv.URL+"/v1/sync/vaults/v1/blobs/blob01", token, []byte("ciphertext-blob-bytes"))
	if putBlobResp.StatusCode != http.StatusCreated {
		t.Fatalf("put blob status = %d", putBlobResp.StatusCode)
	}
	_ = putBlobResp.Body.Close()

	cmt1Resp := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/sync/vaults/v1/commits", token, map[string]any{
		"expected_parent_commit_id": "",
		"commit_id":                 "cmt_1",
		"device_id":                 regData.Device.ID,
		"ciphertext_commit":         "Y210MQ",
		"blob_refs":                 []string{"blob01"},
		"snapshot_meta":             map[string]any{"file_count": 1, "total_bytes": 21, "device_id": regData.Device.ID, "kind": "sync"},
	})
	if cmt1Resp.StatusCode != http.StatusCreated {
		t.Fatalf("post commit 1 status = %d", cmt1Resp.StatusCode)
	}
	_ = cmt1Resp.Body.Close()

	snapsResp := mustReq(t, http.MethodGet, srv.URL+"/v1/sync/vaults/v1/snapshots", token, nil)
	if snapsResp.StatusCode != http.StatusOK {
		t.Fatalf("list snapshots status = %d", snapsResp.StatusCode)
	}
	var snapsBody struct {
		Snapshots []struct {
			CommitID         string `json:"commit_id"`
			DeviceID         string `json:"device_id"`
			CiphertextCommit string `json:"ciphertext_commit"`
			SnapshotMeta     struct {
				FileCount int `json:"file_count"`
			} `json:"snapshot_meta"`
		} `json:"snapshots"`
	}
	mustDecode(t, snapsResp.Body, &snapsBody)
	if len(snapsBody.Snapshots) != 1 || snapsBody.Snapshots[0].CommitID != "cmt_1" ||
		snapsBody.Snapshots[0].CiphertextCommit != "Y210MQ" || snapsBody.Snapshots[0].SnapshotMeta.FileCount != 1 {
		t.Fatalf("unexpected snapshots response: %+v", snapsBody)
	}

	conflictResp := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/sync/vaults/v1/commits", token, map[string]any{
		"expected_parent_commit_id": "",
		"commit_id":                 "cmt_stale",
		"device_id":                 regData.Device.ID,
		"ciphertext_commit":         "c3RhbGU",
	})
	if conflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("stale commit status = %d, want 409", conflictResp.StatusCode)
	}
	var conflictBody struct {
		Code          string `json:"code"`
		HeadCommitID  string `json:"head_commit_id"`
		HeadServerSeq int64  `json:"head_server_seq"`
		Commits       []any  `json:"commits"`
	}
	mustDecode(t, conflictResp.Body, &conflictBody)
	if conflictBody.Code != "COMMIT_CONFLICT" || conflictBody.HeadCommitID != "cmt_1" || conflictBody.HeadServerSeq != 1 || len(conflictBody.Commits) != 1 {
		t.Fatalf("unexpected 409 conflict payload: %+v", conflictBody)
	}

	// 6. Publish Public Garden over PUT /v1/gardens/{slug}/publish -> serve -> DELETE -> 404.
	pubResp := mustReqJSON(t, http.MethodPut, srv.URL+"/v1/gardens/demo-site/publish", token, map[string]any{
		"version": "v1",
		"files": []map[string]any{
			{"path": "index.html", "content_base64": base64.StdEncoding.EncodeToString([]byte("<h1>Demo</h1>"))},
		},
	})
	if pubResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(pubResp.Body)
		t.Fatalf("publish garden status = %d: %s", pubResp.StatusCode, body)
	}
	_ = pubResp.Body.Close()

	getGarden := mustReq(t, http.MethodGet, srv.URL+"/g/demo-site/", "", nil)
	if getGarden.StatusCode != http.StatusOK {
		t.Fatalf("GET /g/demo-site/ status = %d", getGarden.StatusCode)
	}
	_ = getGarden.Body.Close()

	delGarden := mustReq(t, http.MethodDelete, srv.URL+"/v1/gardens/demo-site", token, nil)
	if delGarden.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /v1/gardens/demo-site status = %d", delGarden.StatusCode)
	}
	_ = delGarden.Body.Close()

	afterDel := mustReq(t, http.MethodGet, srv.URL+"/g/demo-site/", "", nil)
	if afterDel.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after DELETE garden, got %d", afterDel.StatusCode)
	}
	_ = afterDel.Body.Close()
}

func TestSyncHTTPQuota402AndBlobTooLarge413(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := t.TempDir()

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	cfg.DataDir = root
	cfg.DatabaseURL = "sqlite://" + filepath.Join(root, "companion.db")
	cfg.MaxBlobBytes = 512
	q := cfg.Quotas[config.PlanFree]
	// Vault header (6B) + 300B blob row (300B + 156B metadata = 456B) = 462B <= 600B;
	// adding a second 200B blob row (356B) exceeds 600B -> 402.
	q.StorageQuotaBytes = 600
	cfg.Quotas[config.PlanFree] = q

	app, err := New(ctx, cfg)
	if err != nil {
		t.Fatalf("new app: %v", err)
	}
	app.Auth.SetScryptCostForTest(128)
	defer app.Close()

	srv := httptest.NewServer(app.Handler())
	defer srv.Close()

	regResp := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/auth/register", "", map[string]any{
		"email":    "quota@example.com",
		"password": "password-12345",
	})
	var regData struct {
		AccessToken string `json:"access_token"`
	}
	mustDecode(t, regResp.Body, &regData)
	token := regData.AccessToken

	hdrResp := mustReqJSON(t, http.MethodPut, srv.URL+"/v1/sync/vaults/vq1/header", token, map[string]any{
		"wrapped_vmk_passphrase": "wp",
		"key_check":              "kc",
	})
	if hdrResp.StatusCode != http.StatusOK {
		t.Fatalf("put header status = %d", hdrResp.StatusCode)
	}
	_ = hdrResp.Body.Close()

	// Exceeding MaxBlobBytes -> 413 Payload Too Large.
	resp413 := mustReq(t, http.MethodPut, srv.URL+"/v1/sync/vaults/vq1/blobs/huge", token, bytes.Repeat([]byte("A"), 600))
	if resp413.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized blob status = %d, want 413", resp413.StatusCode)
	}
	_ = resp413.Body.Close()

	// First blob within quota -> 201 Created.
	resp201 := mustReq(t, http.MethodPut, srv.URL+"/v1/sync/vaults/vq1/blobs/b1", token, bytes.Repeat([]byte("B"), 300))
	if resp201.StatusCode != http.StatusCreated {
		t.Fatalf("first blob status = %d, want 201", resp201.StatusCode)
	}
	_ = resp201.Body.Close()

	// Second blob pushing past plan StorageQuotaBytes -> 402 Payment Required.
	resp402 := mustReq(t, http.MethodPut, srv.URL+"/v1/sync/vaults/vq1/blobs/b2", token, bytes.Repeat([]byte("C"), 200))
	if resp402.StatusCode != http.StatusPaymentRequired {
		t.Fatalf("quota exceeded blob status = %d, want 402", resp402.StatusCode)
	}
	_ = resp402.Body.Close()
}

func TestSecurityRegressionsIssue1093EndToEndHTTP(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := t.TempDir()

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	cfg.DataDir = root
	cfg.DatabaseURL = "sqlite://" + filepath.Join(root, "companion.db")
	proQuota := cfg.Quotas[config.PlanCompanionPro]
	// Two 900B single-file releases bill ~2422B (content + manifest_json + file metadata); 3rd exceeds 3000B -> 402.
	proQuota.StorageQuotaBytes = 3000
	cfg.Quotas[config.PlanCompanionPro] = proQuota

	app, err := New(ctx, cfg)
	if err != nil {
		t.Fatalf("new app: %v", err)
	}
	app.Auth.SetScryptCostForTest(128)
	defer app.Close()

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	app.Auth.SetClock(func() time.Time { return now })
	app.Entitlements.SetClock(func() time.Time { return now })

	srv := httptest.NewServer(app.Handler())
	defer srv.Close()

	registerUser := func(email string) (userID, token string) {
		t.Helper()
		resp := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/auth/register", "", map[string]any{
			"email":    email,
			"password": "strong-password-1234",
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("register %s status = %d", email, resp.StatusCode)
		}
		var out struct {
			AccessToken string `json:"access_token"`
			User        struct {
				ID string `json:"id"`
			} `json:"user"`
		}
		mustDecode(t, resp.Body, &out)
		return out.User.ID, out.AccessToken
	}

	var (
		userAID, tokenA string
		userBID, tokenB string
		regWG           sync.WaitGroup
	)
	regWG.Add(2)
	go func() {
		defer regWG.Done()
		userAID, tokenA = registerUser("user-a@example.com")
	}()
	go func() {
		defer regWG.Done()
		userBID, tokenB = registerUser("user-b@example.com")
	}()
	regWG.Wait()

	// 1. Cross-tenant / unknown relay host revoke IDOR must fail with 404 (not 200).
	const victimHostID = "0123456789abcdef0123456789abcdef"
	revokeResp := mustReq(t, http.MethodPost, srv.URL+"/v1/relay/hosts/"+victimHostID+"/revoke", tokenB, nil)
	if revokeResp.StatusCode != http.StatusNotFound {
		body, _ := io.ReadAll(revokeResp.Body)
		t.Fatalf("unknown host revoke status = %d, want 404 (body=%s)", revokeResp.StatusCode, body)
	}
	_ = revokeResp.Body.Close()
	if app.Relay.IsHostRevoked(victimHostID) {
		t.Fatal("attacker revoked victim host via IDOR")
	}

	// 2. Expired active Pro subscription (1 year past periodEnd and graceUntil) must degrade to free
	// across BOTH /v1/entitlements/current and /v1/auth/me (and block Pro garden APIs).
	pastEnd := now.Add(-365 * 24 * time.Hour).Format(time.RFC3339Nano)
	pastGrace := now.Add(-351 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := app.DB.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, userBID); err != nil {
		t.Fatalf("upgrade userB: %v", err)
	}
	if _, err := app.DB.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_1093_exp', ?, 'redeem_code', 'ext_1093_exp', ?, 'active', ?, ?, ?, ?)`,
		userBID, config.PlanCompanionPro, pastEnd, pastGrace, pastEnd, pastEnd,
	); err != nil {
		t.Fatalf("insert expired sub: %v", err)
	}

	entResp := mustReq(t, http.MethodGet, srv.URL+"/v1/entitlements/current", tokenB, nil)
	if entResp.StatusCode != http.StatusOK {
		t.Fatalf("/v1/entitlements/current status = %d", entResp.StatusCode)
	}
	var entBody struct {
		Claims struct {
			Plan string `json:"plan"`
		} `json:"claims"`
	}
	mustDecode(t, entResp.Body, &entBody)
	if entBody.Claims.Plan != config.PlanFree {
		t.Fatalf("expired sub minted plan = %q, want free", entBody.Claims.Plan)
	}

	meResp := mustReq(t, http.MethodGet, srv.URL+"/v1/auth/me", tokenB, nil)
	if meResp.StatusCode != http.StatusOK {
		t.Fatalf("/v1/auth/me status = %d", meResp.StatusCode)
	}
	var meBody struct {
		Plan string `json:"plan"`
	}
	mustDecode(t, meResp.Body, &meBody)
	if meBody.Plan != config.PlanFree {
		t.Fatalf("/v1/auth/me plan = %q after expiry, want free", meBody.Plan)
	}

	// 3. Upgrade both users to active Pro to test Public Garden controls.
	futureEnd := now.Add(30 * 24 * time.Hour).Format(time.RFC3339Nano)
	futureGrace := now.Add(44 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := app.DB.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, userAID); err != nil {
		t.Fatalf("upgrade userA: %v", err)
	}
	if _, err := app.DB.Exec(ctx,
		`UPDATE subscriptions SET current_period_end = ?, grace_until = ?, updated_at = ? WHERE id = 'sub_1093_exp'`,
		futureEnd, futureGrace, now.Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("renew userB sub: %v", err)
	}

	// Create gardens for A and B.
	for _, item := range []struct{ tok, slug string }{{tokenA, "garden-a"}, {tokenB, "garden-b"}} {
		r := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/gardens", item.tok, map[string]any{"slug": item.slug})
		if r.StatusCode != http.StatusCreated {
			body, _ := io.ReadAll(r.Body)
			t.Fatalf("create %s status = %d: %s", item.slug, r.StatusCode, body)
		}
		_ = r.Body.Close()
	}

	// 3a. Unverified custom domain claim by B must NOT block A with 409.
	bindB := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/gardens/garden-b/custom-domain", tokenB, map[string]any{
		"domain": "shared-target.example.org",
	})
	if bindB.StatusCode != http.StatusOK {
		t.Fatalf("bind B status = %d, want 200", bindB.StatusCode)
	}
	_ = bindB.Body.Close()

	bindA := mustReqJSON(t, http.MethodPost, srv.URL+"/v1/gardens/garden-a/custom-domain", tokenA, map[string]any{
		"domain": "shared-target.example.org",
	})
	if bindA.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(bindA.Body)
		t.Fatalf("bind A blocked by B's unverified claim: status=%d body=%s", bindA.StatusCode, body)
	}
	_ = bindA.Body.Close()

	// 3b. Spoofed Content-Type on JSON publish must NOT be reflected when served.
	pubSpoof := mustReqJSON(t, http.MethodPut, srv.URL+"/v1/gardens/garden-a/publish", tokenA, map[string]any{
		"version": "v1",
		"files": []map[string]any{
			{
				"path":           "index.html",
				"content_type":   "application/x-custom-spoofed; foo=bar",
				"content_base64": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), 900)),
			},
		},
	})
	if pubSpoof.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(pubSpoof.Body)
		t.Fatalf("publish v1 status = %d: %s", pubSpoof.StatusCode, body)
	}
	_ = pubSpoof.Body.Close()

	served := mustReq(t, http.MethodGet, srv.URL+"/g/garden-a/", "", nil)
	if served.StatusCode != http.StatusOK {
		t.Fatalf("GET /g/garden-a/ status = %d", served.StatusCode)
	}
	if ct := served.Header.Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Fatalf("served Content-Type = %q, want text/html; charset=utf-8 (must not reflect spoofed MIME)", ct)
	}
	_ = served.Body.Close()

	// 3c. Repeated releases <=50% of 2048B quota must hit 402 once retained releases exceed 2048B.
	pub2 := mustReqJSON(t, http.MethodPut, srv.URL+"/v1/gardens/garden-a/publish", tokenA, map[string]any{
		"version": "v2",
		"files": []map[string]any{
			{"path": "index.html", "content_base64": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("b"), 900))},
		},
	})
	if pub2.StatusCode != http.StatusOK {
		t.Fatalf("publish v2 status = %d, want 200", pub2.StatusCode)
	}
	_ = pub2.Body.Close()

	pub3 := mustReqJSON(t, http.MethodPut, srv.URL+"/v1/gardens/garden-a/publish", tokenA, map[string]any{
		"version": fmt.Sprintf("v%d", 3),
		"files": []map[string]any{
			{"path": "index.html", "content_base64": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("c"), 900))},
		},
	})
	if pub3.StatusCode != http.StatusPaymentRequired {
		body, _ := io.ReadAll(pub3.Body)
		t.Fatalf("publish v3 expected 402 STORAGE_QUOTA_EXCEEDED, got %d: %s", pub3.StatusCode, body)
	}
	_ = pub3.Body.Close()
}

func mustReq(t *testing.T, method, url, bearer string, body []byte) *http.Response {
	t.Helper()
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, url, err)
	}
	return resp
}

func mustReqJSON(t *testing.T, method, url, bearer string, payload any) *http.Response {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal json: %v", err)
	}
	req, err := http.NewRequest(method, url, bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, url, err)
	}
	return resp
}

func mustDecode(t *testing.T, r io.ReadCloser, dst any) {
	t.Helper()
	defer r.Close()
	if err := json.NewDecoder(r).Decode(dst); err != nil {
		t.Fatalf("decode json: %v", err)
	}
}
