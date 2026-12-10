package app

import (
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/antigravityaccounts"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func newAntigravityAccountsHandlerTestRouter(
	t *testing.T,
	principal principal,
	computer agentruntimestate.LocalComputer,
	caller antigravityaccounts.Caller,
) *gin.Engine {
	t.Helper()

	a := &App{
		logger:                    slog.New(slog.NewTextHandler(io.Discard, nil)),
		antigravityAccountsCaller: caller,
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
	engine.GET(
		"/v0/tenants/:tenantId/local-computers/:computerId/antigravity-accounts",
		a.listLocalComputerAntigravityAccounts,
	)
	return engine
}

func TestAntigravityAccountsRouteEnforcesComputerOwnerOnly(t *testing.T) {
	t.Parallel()

	called := false
	computer := agentruntimestate.LocalComputer{
		ComputerID: "comp_owner",
		Status:     "online",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_owner"},
	}
	nonOwner := testPrincipal("acct_member", "ten_1", "actor_member", "tok_member", time.Now().Add(time.Hour))
	router := newAntigravityAccountsHandlerTestRouter(t, nonOwner, computer, func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
		called = true
		return antigravityaccounts.Snapshot{}, nil
	})

	path := "/v0/tenants/ten_1/local-computers/comp_owner/antigravity-accounts"
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("GET non-owner status = %d body = %s, want 403", rec.Code, rec.Body.String())
	}
	if called {
		t.Fatal("non-owner request must never invoke antigravityAccountsCaller")
	}

	otherSpace := testPrincipal("acct_other", "ten_2", "actor_owner", "tok_other", time.Now().Add(time.Hour))
	otherRouter := newAntigravityAccountsHandlerTestRouter(t, otherSpace, computer, func(_ context.Context, _ antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
		called = true
		return antigravityaccounts.Snapshot{}, nil
	})
	rec = httptest.NewRecorder()
	otherRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	if rec.Code != http.StatusNotFound || called {
		t.Fatalf("cross-space GET status = %d called=%v, want 404", rec.Code, called)
	}
}

func TestAntigravityAccountsOwnerReadOnlyHappyPathAndErrors(t *testing.T) {
	t.Parallel()

	resetAt := time.Now().UTC().Add(25 * time.Minute).Truncate(time.Second)
	computer := agentruntimestate.LocalComputer{
		ComputerID: "comp_1",
		Status:     "online",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_owner"},
	}
	owner := testPrincipal("acct_owner", "ten_1", "actor_owner", "tok_owner", time.Now().Add(time.Hour))

	var lastReq antigravityaccounts.Request
	var nextSnap antigravityaccounts.Snapshot
	var nextErr error
	selected := true
	nextSnap = antigravityaccounts.Snapshot{
		Source:        "orca",
		OrcaInstalled: true,
		StorageMode:   "orca",
		CurrentAccount: antigravityaccounts.CurrentAccount{
			Present:     true,
			AccountID:   "acct_1",
			Email:       "owner@example.com",
			DisplayName: "Work",
			StorageMode: "orca",
		},
		Accounts: []antigravityaccounts.Account{
			{
				ID:          "acct_1",
				Email:       "owner@example.com",
				DisplayName: "Work",
				IsActive:    true,
				IsSelected:  &selected,
				QuotaBuckets: []antigravityaccounts.QuotaBucket{
					{
						ID:          "gemini-5h",
						Bucket:      "gemini",
						Window:      "5h",
						UsedPercent: 35,
						ResetsAt:    &resetAt,
					},
				},
			},
		},
	}

	caller := func(_ context.Context, req antigravityaccounts.Request) (antigravityaccounts.Snapshot, error) {
		lastReq = req
		if nextErr != nil {
			return antigravityaccounts.Snapshot{}, nextErr
		}
		return nextSnap, nil
	}

	router := newAntigravityAccountsHandlerTestRouter(t, owner, computer, caller)
	path := "/v0/tenants/ten_1/local-computers/comp_1/antigravity-accounts"

	// 1. Orca mode
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET orca = %d %s", rec.Code, rec.Body.String())
	}
	if lastReq.TenantID != "ten_1" || lastReq.OwnerActorID != "actor_owner" || lastReq.ComputerID != "comp_1" {
		t.Fatalf("req = %+v", lastReq)
	}
	var view httpapi.AntigravityNativeVaultView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode view: %v", err)
	}
	if !view.ViewerIsOwner || !view.OrcaInstalled || view.Source != httpapi.AntigravityAccountSourceOrca || view.StorageMode != httpapi.AntigravityStorageModeOrca {
		t.Fatalf("unexpected view: %+v", view)
	}
	if len(view.Accounts) != 1 || view.Accounts[0].QuotaBuckets == nil || len(*view.Accounts[0].QuotaBuckets) != 1 {
		t.Fatalf("unexpected accounts: %+v", view.Accounts)
	}
	b := (*view.Accounts[0].QuotaBuckets)[0]
	if b.Bucket != httpapi.AntigravityQuotaBucketNameGemini || b.Window != httpapi.AntigravityQuotaWindow5h || b.UsedPercent != 35 || b.ResetsAt == nil || !b.ResetsAt.Equal(resetAt) {
		t.Fatalf("unexpected bucket: %+v", b)
	}
	lowerBody := strings.ToLower(rec.Body.String())
	for _, secretKey := range []string{"access_token", "refresh_token", "id_token"} {
		if strings.Contains(lowerBody, secretKey) {
			t.Fatalf("wire response leaked %q: %s", secretKey, rec.Body.String())
		}
	}

	// 2. Native single-account fallback mode
	nextSnap = antigravityaccounts.Snapshot{
		Source:        "native_single",
		OrcaInstalled: false,
		StorageMode:   "keychain",
		CurrentAccount: antigravityaccounts.CurrentAccount{
			Present:     true,
			Email:       "solo@example.com",
			StorageMode: "keychain",
		},
		Accounts: nil,
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET native_single = %d %s", rec.Code, rec.Body.String())
	}
	view = httpapi.AntigravityNativeVaultView{}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode native_single view: %v", err)
	}
	if view.Source != httpapi.AntigravityAccountSourceNativeSingle || view.OrcaInstalled || view.StorageMode != httpapi.AntigravityStorageModeKeychain || !view.CurrentAccount.Present || view.CurrentAccount.Email == nil || *view.CurrentAccount.Email != "solo@example.com" || len(view.Accounts) != 0 {
		t.Fatalf("unexpected native_single view: %+v", view)
	}

	// 3. Structured error mapping
	for _, tc := range []struct {
		err        error
		wantStatus int
		wantCode   string
	}{
		{&antigravityaccounts.Error{StatusCode: 503, Code: "LOCAL_COMPUTER_OFFLINE", Message: "offline"}, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE"},
		{&antigravityaccounts.Error{StatusCode: 409, Code: "ANTIGRAVITY_VAULT_UNSUPPORTED", Message: "old daemon"}, http.StatusConflict, "ANTIGRAVITY_VAULT_UNSUPPORTED"},
		{&antigravityaccounts.Error{StatusCode: 504, Code: "ANTIGRAVITY_VAULT_TIMEOUT", Message: "timeout"}, http.StatusServiceUnavailable, "ANTIGRAVITY_VAULT_TIMEOUT"},
		{antigravityaccounts.ErrUnavailable, http.StatusServiceUnavailable, "ANTIGRAVITY_VAULT_UNAVAILABLE"},
	} {
		nextErr = tc.err
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), tc.wantCode) {
			t.Fatalf("err=%v -> status=%d body=%s, want %d %s", tc.err, rec.Code, rec.Body.String(), tc.wantStatus, tc.wantCode)
		}
	}
}
