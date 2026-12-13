package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/billing"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

func TestFullHTTPFlowCloudMode(t *testing.T) {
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
	ctx := context.Background()
	root := t.TempDir()

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	cfg.DataDir = root
	cfg.DatabaseURL = "sqlite://" + filepath.Join(root, "companion.db")
	cfg.MaxBlobBytes = 512
	q := cfg.Quotas[config.PlanFree]
	q.StorageQuotaBytes = 400
	cfg.Quotas[config.PlanFree] = q

	app, err := New(ctx, cfg)
	if err != nil {
		t.Fatalf("new app: %v", err)
	}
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
