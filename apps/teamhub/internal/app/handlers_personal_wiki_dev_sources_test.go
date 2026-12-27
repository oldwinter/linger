package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func ownerDevSourceGinContext(method, path, body string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Params = gin.Params{{Key: "tenantId", Value: "tenant_1"}}
	c.Set("request_id", "req_dev_source_test")
	c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct_owner_1"}})
	c.Request = httptest.NewRequest(method, path, strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	return c, rec
}

func TestPutPersonalWikiDevSourcePolicyRejectsOutOfRangeBounds(t *testing.T) {
	t.Parallel()

	app := &App{}
	c, rec := ownerDevSourceGinContext(
		http.MethodPut,
		"/v0/tenants/tenant_1/personal-wiki/dev-sources/policy",
		`{"enabled_kinds":["agent_report"],"allowed_github_repos":[],"allowed_web_domains":[],"blocked_extensions":[],"max_content_bytes":100,"min_prose_bytes":40,"require_finalized_reports":true}`,
	)
	app.putPersonalWikiDevSourcePolicy(c)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestIngestPersonalWikiDevSourceRejectsInvalidJSON(t *testing.T) {
	t.Parallel()

	app := &App{}
	c, rec := ownerDevSourceGinContext(
		http.MethodPost,
		"/v0/tenants/tenant_1/personal-wiki/dev-sources",
		`{"unknown_field":true}`,
	)
	app.ingestPersonalWikiDevSource(c)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
}
