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
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/subscriptionpool"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func newAntigravityVaultHandlerTestRouter(
	t *testing.T,
	principal principal,
	computer agentruntimestate.LocalComputer,
	caller subscriptionpool.AntigravityVaultCaller,
) *gin.Engine {
	t.Helper()

	svc := subscriptionpool.New(nil)
	svc.SetLogger(slog.New(slog.NewTextHandler(io.Discard, nil)))
	if caller != nil {
		svc.SetAntigravityVaultCaller(caller)
	}

	a := &App{
		logger:               slog.New(slog.NewTextHandler(io.Discard, nil)),
		subscriptionAccounts: svc,
		localComputerGetter: func(_ context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
			if computerID != computer.ComputerID {
				return agentruntimestate.LocalComputer{}, agentruntimestate.ErrNotFound
			}
			return computer, nil
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) {
		c.Set("request_id", "req_test_antigravity")
		c.Set(principalKey, principal)
		c.Next()
	})
	base := "/v0/tenants/:tenantId/local-computers/:computerId/antigravity-accounts"
	engine.GET(base, a.listLocalComputerAntigravityAccounts)
	engine.POST(base+"/save-current", a.saveCurrentLocalComputerAntigravityAccount)
	engine.POST(base+"/select", a.selectLocalComputerAntigravityAccount)
	engine.POST(base+"/reorder", a.reorderLocalComputerAntigravityAccounts)
	engine.POST(base+"/reset-cooldown", a.resetLocalComputerAntigravityAccountCooldown)
	engine.PATCH(base+"/:accountId", a.updateLocalComputerAntigravityAccount)
	engine.DELETE(base+"/:accountId", a.deleteLocalComputerAntigravityAccount)
	return engine
}

func TestAntigravityVaultRoutesEnforceComputerOwnerOnly(t *testing.T) {
	t.Parallel()

	called := false
	computer := agentruntimestate.LocalComputer{
		ComputerID: "comp_owner",
		Status:     "online",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_owner"},
	}
	nonOwner := testPrincipal("acct_member", "ten_1", "actor_member", "tok_member", time.Now().Add(time.Hour))
	router := newAntigravityVaultHandlerTestRouter(t, nonOwner, computer, func(_ context.Context, _ subscriptionpool.AntigravityVaultRequest) (subscriptionpool.AntigravityVaultSnapshot, error) {
		called = true
		return subscriptionpool.AntigravityVaultSnapshot{}, nil
	})

	base := "/v0/tenants/ten_1/local-computers/comp_owner/antigravity-accounts"
	cases := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, base, ""},
		{http.MethodPost, base + "/save-current", `{}`},
		{http.MethodPost, base + "/select", `{"account_id":"agvacct_0123456789abcdef"}`},
		{http.MethodPost, base + "/reorder", `{"account_ids":["agvacct_0123456789abcdef"]}`},
		{http.MethodPost, base + "/reset-cooldown", `{"account_id":"agvacct_0123456789abcdef"}`},
		{http.MethodPatch, base + "/agvacct_0123456789abcdef", `{"display_name":"Hijack"}`},
		{http.MethodDelete, base + "/agvacct_0123456789abcdef", ""},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s status = %d body = %s, want 403", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
	if called {
		t.Fatal("non-owner request must never invoke AntigravityVaultCaller")
	}

	// Cross-space human receives 404.
	otherSpace := testPrincipal("acct_other", "ten_2", "actor_owner", "tok_other", time.Now().Add(time.Hour))
	otherRouter := newAntigravityVaultHandlerTestRouter(t, otherSpace, computer, func(_ context.Context, _ subscriptionpool.AntigravityVaultRequest) (subscriptionpool.AntigravityVaultSnapshot, error) {
		called = true
		return subscriptionpool.AntigravityVaultSnapshot{}, nil
	})
	rec := httptest.NewRecorder()
	otherRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, base, nil))
	if rec.Code != http.StatusNotFound || called {
		t.Fatalf("cross-space GET status = %d called=%v, want 404", rec.Code, called)
	}
}

func TestAntigravityVaultOwnerEndpointsHappyPathAndErrors(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC().Truncate(time.Second)
	futureGemini := now.Add(25 * time.Minute)
	computer := agentruntimestate.LocalComputer{
		ComputerID: "comp_1",
		Status:     "online",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_owner"},
	}
	owner := testPrincipal("acct_owner", "ten_1", "actor_owner", "tok_owner", time.Now().Add(time.Hour))

	var lastReq subscriptionpool.AntigravityVaultRequest
	var nextErr error
	caller := func(_ context.Context, req subscriptionpool.AntigravityVaultRequest) (subscriptionpool.AntigravityVaultSnapshot, error) {
		lastReq = req
		if nextErr != nil {
			return subscriptionpool.AntigravityVaultSnapshot{}, nextErr
		}
		changed := req.Action == "select"
		invalidated := req.Action == "select"
		return subscriptionpool.AntigravityVaultSnapshot{
			StorageMode: "keychain",
			Revision:    "rev-42",
			CurrentAccount: subscriptionpool.AntigravityVaultCurrentAccount{
				Present:     true,
				Saved:       true,
				AccountID:   "agvacct_0123456789abcdef",
				Email:       "owner@example.com",
				DisplayName: "Work",
				StorageMode: "keychain",
				Revision:    "rev-42",
			},
			Accounts: []subscriptionpool.AntigravityVaultAccount{
				{
					ID:              "agvacct_0123456789abcdef",
					Email:           "owner@example.com",
					DisplayName:     "Work",
					Subject:         "sub-owner",
					AccountKeyHash:  "hash-owner",
					IsActive:        true,
					StorageMode:     "keychain",
					Priority:        1,
					Enabled:         true,
					Status:          "rate_limited",
					CooldownUntil:   &futureGemini,
					BucketCooldowns: map[string]time.Time{"gemini": futureGemini},
					CreatedAt:       now,
					UpdatedAt:       now,
				},
			},
			Changed:         &changed,
			TargetAccountID: req.AccountID,
			InvalidatedOK:   &invalidated,
		}, nil
	}

	router := newAntigravityVaultHandlerTestRouter(t, owner, computer, caller)
	base := "/v0/tenants/ten_1/local-computers/comp_1/antigravity-accounts"

	doReq := func(method, path, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// 1. GET list
	rec := doReq(http.MethodGet, base, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET list = %d %s", rec.Code, rec.Body.String())
	}
	if lastReq.Action != "list" || lastReq.OwnerActorID != "actor_owner" {
		t.Fatalf("list req = %+v", lastReq)
	}
	var view httpapi.AntigravityNativeVaultView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode view: %v", err)
	}
	if !view.ViewerIsOwner || view.StorageMode != httpapi.SubscriptionAccountStorageModeKeychain || len(view.Accounts) != 1 {
		t.Fatalf("unexpected view: %+v", view)
	}
	if view.Accounts[0].BucketCooldowns == nil || !(*view.Accounts[0].BucketCooldowns)["gemini"].Equal(futureGemini) {
		t.Fatalf("missing gemini bucket_cooldown: %+v", view.Accounts[0].BucketCooldowns)
	}
	lowerBody := strings.ToLower(rec.Body.String())
	for _, secretKey := range []string{"access_token", "refresh_token", "id_token"} {
		if strings.Contains(lowerBody, secretKey) {
			t.Fatalf("wire response leaked %q: %s", secretKey, rec.Body.String())
		}
	}

	// 2. POST save-current with empty body and with display_name
	rec = doReq(http.MethodPost, base+"/save-current", "")
	if rec.Code != http.StatusOK || lastReq.Action != "save_current" || lastReq.DisplayName != "" {
		t.Fatalf("empty save-current = %d req=%+v", rec.Code, lastReq)
	}
	rec = doReq(http.MethodPost, base+"/save-current", `{"display_name":"Personal Pro"}`)
	if rec.Code != http.StatusOK || lastReq.DisplayName != "Personal Pro" {
		t.Fatalf("named save-current = %d req=%+v", rec.Code, lastReq)
	}

	// 3. POST select
	rec = doReq(http.MethodPost, base+"/select", `{"account_id":"agvacct_0123456789abcdef","expected_revision":"rev-41"}`)
	if rec.Code != http.StatusOK || lastReq.Action != "select" || lastReq.ExpectedRevision != "rev-41" {
		t.Fatalf("select = %d req=%+v", rec.Code, lastReq)
	}

	// 4. POST reorder
	rec = doReq(http.MethodPost, base+"/reorder", `{"account_ids":["agvacct_b","agvacct_a"]}`)
	if rec.Code != http.StatusOK || lastReq.Action != "reorder" || len(lastReq.AccountIDs) != 2 {
		t.Fatalf("reorder = %d req=%+v", rec.Code, lastReq)
	}

	// 5. POST reset-cooldown
	rec = doReq(http.MethodPost, base+"/reset-cooldown", `{"account_id":"agvacct_0123456789abcdef"}`)
	if rec.Code != http.StatusOK || lastReq.Action != "reset_cooldown" {
		t.Fatalf("reset-cooldown = %d req=%+v", rec.Code, lastReq)
	}

	// 6. PATCH update (empty rejected, valid accepted)
	rec = doReq(http.MethodPatch, base+"/agvacct_0123456789abcdef", `{}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty PATCH = %d, want 400", rec.Code)
	}
	rec = doReq(http.MethodPatch, base+"/agvacct_0123456789abcdef", `{"display_name":"Renamed","enabled":false,"priority":2}`)
	if rec.Code != http.StatusOK || lastReq.Action != "update" || lastReq.DisplayName != "Renamed" || lastReq.Enabled == nil || *lastReq.Enabled || lastReq.Priority == nil || *lastReq.Priority != 2 {
		t.Fatalf("PATCH = %d req=%+v", rec.Code, lastReq)
	}

	// 7. DELETE remove
	rec = doReq(http.MethodDelete, base+"/agvacct_0123456789abcdef", "")
	if rec.Code != http.StatusOK || lastReq.Action != "remove" || lastReq.AccountID != "agvacct_0123456789abcdef" {
		t.Fatalf("DELETE = %d req=%+v", rec.Code, lastReq)
	}

	// 8. Structured error mapping
	for _, tc := range []struct {
		err        error
		wantStatus int
		wantCode   string
	}{
		{&subscriptionpool.AntigravityVaultError{StatusCode: 409, Code: "ANTIGRAVITY_ACCOUNT_ACTIVE", Message: "active"}, http.StatusConflict, "ANTIGRAVITY_ACCOUNT_ACTIVE"},
		{&subscriptionpool.AntigravityVaultError{StatusCode: 409, Code: "ANTIGRAVITY_NOT_SIGNED_IN", Message: "signed out"}, http.StatusConflict, "ANTIGRAVITY_NOT_SIGNED_IN"},
		{&subscriptionpool.AntigravityVaultError{StatusCode: 409, Code: "ANTIGRAVITY_CAS_CONFLICT", Message: "conflict"}, http.StatusConflict, "ANTIGRAVITY_CAS_CONFLICT"},
		{&subscriptionpool.AntigravityVaultError{StatusCode: 503, Code: "LOCAL_COMPUTER_OFFLINE", Message: "offline"}, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE"},
		{&subscriptionpool.AntigravityVaultError{StatusCode: 409, Code: "ANTIGRAVITY_VAULT_UNSUPPORTED", Message: "old daemon"}, http.StatusConflict, "ANTIGRAVITY_VAULT_UNSUPPORTED"},
		{subscriptionpool.ErrAntigravityVaultUnavailable, http.StatusServiceUnavailable, "ANTIGRAVITY_VAULT_UNAVAILABLE"},
	} {
		nextErr = tc.err
		rec = doReq(http.MethodGet, base, "")
		if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), tc.wantCode) {
			t.Fatalf("err=%v -> status=%d body=%s, want %d %s", tc.err, rec.Code, rec.Body.String(), tc.wantStatus, tc.wantCode)
		}
	}
}

func TestPublicAndAgentSubscriptionAccountOptionalNativeFields(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC().Truncate(time.Second)
	future := now.Add(time.Hour)
	acct := subscriptionpool.Account{
		ID:              "subacct_native",
		ComputerID:      "comp_1",
		Runtime:         "antigravity",
		Label:           "Native Work",
		Priority:        1,
		Enabled:         true,
		Status:          "rate_limited",
		CooldownUntil:   &future,
		BucketCooldowns: map[string]time.Time{"gemini": future},
		AccountEmail:    "work@example.com",
		AccountSubject:  "sub-work",
		IsNativeActive:  true,
		StorageMode:     "keychain",
		CreatedAt:       now,
		UpdatedAt:       now,
	}

	pub := publicSubscriptionAccount(acct)
	if pub.BucketCooldowns == nil || !(*pub.BucketCooldowns)["gemini"].Equal(future) ||
		pub.AccountEmail == nil || *pub.AccountEmail != "work@example.com" ||
		pub.AccountSubject == nil || *pub.AccountSubject != "sub-work" ||
		pub.IsNativeActive == nil || !*pub.IsNativeActive ||
		pub.StorageMode == nil || *pub.StorageMode != httpapi.SubscriptionAccountStorageModeKeychain {
		t.Fatalf("publicSubscriptionAccount = %+v", pub)
	}

	ag := agentSubscriptionAccount(acct)
	if ag.BucketCooldowns == nil || !(*ag.BucketCooldowns)["gemini"].Equal(future) ||
		ag.AccountEmail == nil || *ag.AccountEmail != "work@example.com" ||
		ag.IsNativeActive == nil || !*ag.IsNativeActive ||
		ag.StorageMode == nil || string(*ag.StorageMode) != "keychain" {
		t.Fatalf("agentSubscriptionAccount = %+v", ag)
	}
}
