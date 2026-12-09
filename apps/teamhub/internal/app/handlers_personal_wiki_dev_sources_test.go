package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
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

func TestWikiDevSourcePolicyAndIngestModels(t *testing.T) {
	t.Parallel()

	updatedAt := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	policyModel := wikiDevSourcePolicyModel(document.WikiDevSourcePolicy{
		TenantID:                "tenant_1",
		OwnerActorID:            "actor_1",
		EnabledKinds:            []document.WikiDevSourceKind{document.WikiDevSourceAgentReport, document.WikiDevSourceGitHubPR},
		AllowedGitHubRepos:      []string{"oldwinter/linger"},
		AllowedWebDomains:       []string{"postgresql.org"},
		BlockedExtensions:       []string{"snap"},
		MaxContentBytes:         262144,
		MinProseBytes:           64,
		RequireFinalizedReports: true,
		UpdatedAt:               updatedAt,
	})
	if policyModel.TenantId != "tenant_1" || policyModel.OwnerActorId != "actor_1" {
		t.Fatalf("unexpected identity fields: %+v", policyModel)
	}
	if len(policyModel.EnabledKinds) != 2 || policyModel.EnabledKinds[0] != httpapi.WikiDevSourceKind("agent_report") {
		t.Fatalf("unexpected enabled kinds: %+v", policyModel.EnabledKinds)
	}
	if policyModel.MaxContentBytes != 262144 || policyModel.MinProseBytes != 64 || !policyModel.RequireFinalizedReports {
		t.Fatalf("unexpected thresholds: %+v", policyModel)
	}

	rejected := wikiDevSourceIngestResponseModel(document.IngestWikiDevSourceResult{
		Outcome:         document.WikiDevSourceOutcomeRejected,
		SourceKey:       "dev:agent_report:draft-1234",
		RejectionReason: document.WikiDevRejectNotFinalized,
	})
	if rejected.Outcome != httpapi.WikiDevSourceIngestOutcome("rejected") || rejected.RejectionReason == nil || *rejected.RejectionReason != httpapi.WikiDevSourceRejectionReason("not_finalized") {
		t.Fatalf("unexpected rejected model: %+v", rejected)
	}
	if rejected.DocumentId != nil || rejected.VersionId != nil || rejected.WikiId != nil {
		t.Fatalf("rejected model should omit document IDs: %+v", rejected)
	}

	ingested := wikiDevSourceIngestResponseModel(document.IngestWikiDevSourceResult{
		Outcome:    document.WikiDevSourceOutcomeIngested,
		SourceKey:  "dev:github_pr:oldwinter/linger#512",
		DocumentID: "document_wiki_dev_1",
		VersionID:  "document_version_wiki_dev_1",
		WikiID:     "wiki_1",
	})
	if ingested.Outcome != httpapi.WikiDevSourceIngestOutcome("ingested") || ingested.RejectionReason != nil {
		t.Fatalf("unexpected ingested model: %+v", ingested)
	}
	if ingested.DocumentId == nil || *ingested.DocumentId != "document_wiki_dev_1" || ingested.WikiId == nil || *ingested.WikiId != "wiki_1" {
		t.Fatalf("missing document IDs on ingested model: %+v", ingested)
	}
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
