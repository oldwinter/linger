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

func ownerProposalGinContext(method, path, body string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Params = gin.Params{
		{Key: "tenantId", Value: "tenant_1"},
		{Key: "proposalId", Value: "wprop_1"},
	}
	c.Set("request_id", "req_wiki_proposal_test")
	c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct_owner_1"}})
	c.Request = httptest.NewRequest(method, path, strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	return c, rec
}

func TestWikiProposalModels(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 1, 0, 0, 0, time.UTC)
	decidedAt := now.Add(5 * time.Minute)
	proposal := document.WikiProposal{
		ID:                  "wprop_abc",
		TenantID:            "tenant_1",
		OwnerActorID:        "actor_owner",
		ProposerActorID:     "actor_arch",
		ProposerDisplayName: "Architecture Bot",
		PageKey:             "adrs/river-queue",
		Kind:                document.WikiProposalAddADR,
		Title:               "Adopt River on Postgres",
		TargetSection:       "Decision",
		Content:             "Use River for background jobs.",
		SourceRefs:          []string{"PR #789"},
		Status:              document.WikiProposalAccepted,
		DecisionNote:        "Looks good",
		DecidedByActorID:    "actor_owner",
		DecidedAt:           &decidedAt,
		MergedAnnotationID:  "wanno_123",
		CreatedAt:           now,
		UpdatedAt:           decidedAt,
	}

	agentModel := agentWikiProposalModel(proposal)
	if agentModel.Id != "wprop_abc" || agentModel.PageKey != "adrs/river-queue" || len(agentModel.SourceRefs) != 1 {
		t.Fatalf("unexpected agentWikiProposalModel: %+v", agentModel)
	}

	publicResp := decideWikiProposalResponseModel(document.DecideWikiProposalResult{
		Proposal: proposal,
		Annotation: &document.WikiPageAnnotation{
			ID:               "wanno_123",
			TenantID:         "tenant_1",
			OwnerActorID:     "actor_owner",
			PageKey:          "adrs/river-queue",
			Kind:             document.WikiAnnotationPinnedFact,
			TargetSection:    "Decision",
			Content:          "[add_adr] Adopt River on Postgres",
			CreatedByActorID: "actor_owner",
			CreatedAt:        decidedAt,
			UpdatedAt:        decidedAt,
		},
		RefreshQueued: true,
	})
	if !publicResp.RefreshQueued || publicResp.Annotation == nil || publicResp.Annotation.Id != "wanno_123" {
		t.Fatalf("unexpected decide response: %+v", publicResp)
	}
	if publicResp.Proposal.Status != httpapi.WikiProposalStatus("accepted") ||
		publicResp.Proposal.MergedAnnotationId == nil || *publicResp.Proposal.MergedAnnotationId != "wanno_123" {
		t.Fatalf("unexpected public proposal model: %+v", publicResp.Proposal)
	}
}

func TestCreateAgentWikiProposalRejectsUnauthenticatedBeforeBodyDecode(t *testing.T) {
	t.Parallel()

	application := &App{}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("request_id", "req_unauth_proposal")
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/proposals", strings.NewReader("{bad json"))
	application.createAgentWikiProposal(c)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestDecidePersonalWikiProposalRejectsMalformedBody(t *testing.T) {
	t.Parallel()

	application := &App{}
	c, rec := ownerProposalGinContext(
		http.MethodPost,
		"/v0/tenants/tenant_1/personal-wiki/proposals/wprop_1/decision",
		`{"decision":"accept","unknown":true}`,
	)
	application.decidePersonalWikiProposal(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestWritePersonalWikiProposalErrorDistinguishesAnnotationLimitFromStateConflict(t *testing.T) {
	t.Parallel()

	application := &App{}

	cLimit, recLimit := ownerProposalGinContext(
		http.MethodPost,
		"/v0/tenants/tenant_1/personal-wiki/proposals/wprop_1/decision",
		`{"decision":"accept"}`,
	)
	if !application.writePersonalWikiProposalError(cLimit, "decide Personal Wiki proposal", document.ErrWikiAnnotationLimitReached) {
		t.Fatalf("expected error to be handled")
	}
	if recLimit.Code != http.StatusConflict || !strings.Contains(recLimit.Body.String(), `"ANNOTATION_LIMIT_REACHED"`) {
		t.Fatalf("annotation limit response = %d %s, want 409 ANNOTATION_LIMIT_REACHED", recLimit.Code, recLimit.Body.String())
	}

	cConflict, recConflict := ownerProposalGinContext(
		http.MethodPost,
		"/v0/tenants/tenant_1/personal-wiki/proposals/wprop_1/decision",
		`{"decision":"accept"}`,
	)
	if !application.writePersonalWikiProposalError(cConflict, "decide Personal Wiki proposal", document.ErrConflict) {
		t.Fatalf("expected error to be handled")
	}
	if recConflict.Code != http.StatusConflict || !strings.Contains(recConflict.Body.String(), `"CONFLICT"`) {
		t.Fatalf("conflict response = %d %s, want 409 CONFLICT", recConflict.Code, recConflict.Body.String())
	}
}
