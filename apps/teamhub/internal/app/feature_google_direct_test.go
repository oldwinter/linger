package app

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestGoogleDirectOAuthHandlersRoundTrip(t *testing.T) {
	gin.SetMode(gin.TestMode)
	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_abc", "acct_owner")

	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 7)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}

	application := &App{
		googleDirect: directgoogle.NewWithRepository(repo, box, nil, slog.New(slog.DiscardHandler)),
		logger:       slog.New(slog.DiscardHandler),
	}

	router := gin.New()
	injectSession := func(accountID string) gin.HandlerFunc {
		return func(c *gin.Context) {
			c.Set("request_id", "req_test_google_direct")
			c.Set(principalKey, principal{
				Session: store.GetActiveSessionRow{AccountID: accountID},
			})
			c.Next()
		}
	}
	router.GET("/v0/tenants/:tenantId/connectors/google-direct", injectSession("acct_owner"), application.getGoogleDirectOAuthConfig)
	router.PUT("/v0/tenants/:tenantId/connectors/google-direct", injectSession("acct_owner"), application.saveGoogleDirectOAuthConfig)
	router.DELETE("/v0/tenants/:tenantId/connectors/google-direct", injectSession("acct_owner"), application.deleteGoogleDirectOAuthConfig)
	router.GET("/v0/tenants/:tenantId/connectors/google-direct-forbidden", injectSession("acct_other"), application.getGoogleDirectOAuthConfig)

	// 1. Forbidden for non-member.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_abc/connectors/google-direct-forbidden", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-member GET status = %d, want 403", rec.Code)
	}

	// 2. PUT saves config and seals client secret without echoing plaintext.
	syntheticSecret := strings.Join([]string{"handler", "sec", "999"}, "-")
	payload, _ := json.Marshal(httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:     "333444555666-web.apps.googleusercontent.com",
		ClientSecret: &syntheticSecret,
		Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly, httpapi.GoogleDirectOAuthScopeDriveReadonly},
	})
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/v0/tenants/tenant_abc/connectors/google-direct", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", rec.Header().Get("Cache-Control"))
	}
	if strings.Contains(rec.Body.String(), syntheticSecret) {
		t.Fatalf("PUT response leaked plaintext secret: %s", rec.Body.String())
	}

	// 3. GET reflects saved state.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_abc/connectors/google-direct", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var view httpapi.GoogleDirectOAuthConfigView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode view: %v", err)
	}
	if !view.Configured || !view.ClientSecretConfigured || len(view.Scopes) != 2 {
		t.Fatalf("unexpected GET view: %+v", view)
	}

	// 4. DELETE removes configuration cleanly.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v0/tenants/tenant_abc/connectors/google-direct", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE status = %d, want 204", rec.Code)
	}
}
