package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var wikiPersonalReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/wiki/status",
	http.MethodGet + " /api/agent/v1/wiki/preview",
	http.MethodGet + " /api/agent/v1/wiki/graph",
	http.MethodPost + " /api/agent/v1/wiki/related",
	http.MethodGet + " /api/agent/v1/wiki/annotations",
	http.MethodGet + " /api/agent/v1/wiki/memory",
	http.MethodPost + " /api/agent/v1/wiki/memory/get",
}

func invokeAgentGET(handler gin.HandlerFunc, target string) *httptest.ResponseRecorder {
	return invokeAgentJSON(handler, http.MethodGet, target, nil)
}

type fakeAgentWikiPersonalService struct {
	mu                         sync.Mutex
	wiki                       document.PersonalWiki
	wikiErr                    error
	lastAccountID              string
	previewPages               map[string]string
	previewErr                 error
	refreshFn                  func(ctx context.Context, input document.RequestMemoryWikiRefreshInput) (document.MemoryWikiRefreshResult, error)
	annotations                map[string]document.WikiPageAnnotation
	beforeUpdateVersionCheckFn func(item *document.WikiPageAnnotation)
	getAnnotationCalls         int
	refreshCalls               int
	createCalls                int
	updateCalls                int
	deleteCalls                int
}

func (f *fakeAgentWikiPersonalService) GetPersonalWiki(_ context.Context, accountID, _ string) (document.PersonalWiki, error) {
	f.lastAccountID = accountID
	if f.wikiErr != nil {
		return document.PersonalWiki{}, f.wikiErr
	}
	return f.wiki, nil
}

func (f *fakeAgentWikiPersonalService) PersonalWikiPreview(_ context.Context, _ document.PersonalWiki, _ string) (map[string]string, error) {
	if f.previewErr != nil {
		return nil, f.previewErr
	}
	out := make(map[string]string, len(f.previewPages))
	for k, v := range f.previewPages {
		out[k] = v
	}
	return out, nil
}

func (f *fakeAgentWikiPersonalService) RequestMemoryWikiRefresh(ctx context.Context, input document.RequestMemoryWikiRefreshInput) (document.MemoryWikiRefreshResult, error) {
	f.refreshCalls++
	if f.refreshFn != nil {
		return f.refreshFn(ctx, input)
	}
	return document.MemoryWikiRefreshResult{
		WikiID: "wiki_1",
		Refresh: document.WikiRefreshResult{
			ID:     "wref_new_1",
			Status: "accepted",
		},
	}, nil
}

func (f *fakeAgentWikiPersonalService) ListWikiPageAnnotations(_ context.Context, _, tenantID, rawPageKey string) ([]document.WikiPageAnnotation, error) {
	if rawPageKey != "" && strings.Contains(rawPageKey, "..") {
		return nil, document.ErrInvalidInput
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]document.WikiPageAnnotation, 0, len(f.annotations))
	for _, item := range f.annotations {
		if item.TenantID != tenantID {
			continue
		}
		if rawPageKey != "" && item.PageKey != rawPageKey {
			continue
		}
		out = append(out, item)
	}
	return out, nil
}

func (f *fakeAgentWikiPersonalService) GetWikiPageAnnotation(_ context.Context, _, tenantID, annotationID string) (document.WikiPageAnnotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.getAnnotationCalls++
	item, ok := f.annotations[annotationID]
	if !ok || item.TenantID != tenantID {
		return document.WikiPageAnnotation{}, document.ErrNotFound
	}
	return item, nil
}

func (f *fakeAgentWikiPersonalService) CreateWikiPageAnnotation(_ context.Context, _, tenantID string, input document.CreateWikiPageAnnotationInput) (document.WikiPageAnnotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.createCalls++
	now := time.Date(2026, 12, 14, 14, 0, 0, 0, time.UTC)
	item := document.WikiPageAnnotation{
		ID:               "wanno_created_1",
		TenantID:         tenantID,
		OwnerActorID:     "actor_sponsor_1",
		PageKey:          strings.ToLower(strings.Trim(input.PageKey, "/")),
		Kind:             input.Kind,
		TargetSection:    input.TargetSection,
		Content:          input.Content,
		CreatedByActorID: "actor_sponsor_1",
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if f.annotations == nil {
		f.annotations = map[string]document.WikiPageAnnotation{}
	}
	f.annotations[item.ID] = item
	return item, nil
}

func (f *fakeAgentWikiPersonalService) UpdateWikiPageAnnotation(_ context.Context, _, tenantID, annotationID string, input document.UpdateWikiPageAnnotationInput) (document.WikiPageAnnotation, error) {
	normalized, err := document.NormalizeUpdateWikiPageAnnotationInput(input)
	if err != nil {
		return document.WikiPageAnnotation{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	item, ok := f.annotations[annotationID]
	if !ok || item.TenantID != tenantID {
		return document.WikiPageAnnotation{}, document.ErrNotFound
	}
	if f.beforeUpdateVersionCheckFn != nil {
		f.beforeUpdateVersionCheckFn(&item)
		f.annotations[annotationID] = item
	}
	if normalized.ExpectedStateVersion != "" && document.WikiAnnotationStateVersion(item) != normalized.ExpectedStateVersion {
		return document.WikiPageAnnotation{}, document.ErrVersionConflict
	}
	f.updateCalls++
	if normalized.Kind != nil {
		item.Kind = *normalized.Kind
	}
	if normalized.TargetSection != nil {
		item.TargetSection = *normalized.TargetSection
	}
	if normalized.Content != nil {
		item.Content = *normalized.Content
	}
	item.UpdatedAt = item.UpdatedAt.Add(time.Minute)
	f.annotations[annotationID] = item
	return item, nil
}

func (f *fakeAgentWikiPersonalService) DeleteWikiPageAnnotation(_ context.Context, _, tenantID, annotationID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleteCalls++
	item, ok := f.annotations[annotationID]
	if !ok || item.TenantID != tenantID {
		return document.ErrNotFound
	}
	delete(f.annotations, annotationID)
	return nil
}

type fakeAgentWikiMemoryService struct {
	graphHTML   []byte
	graphErr    error
	relatedResp memoryclient.PersonalWikiRelatedResponse
	relatedErr  error
	lastRelDoc  string
	lastRelExcl []string
	memoryPage  memoryclient.MemoryEntryPage
	memoryEntry map[string]memoryclient.MemoryEntry
	memoryErr   error
}

func (f *fakeAgentWikiMemoryService) GetPersonalKnowledgeGraphVisualization(_ context.Context, _, _ string) ([]byte, error) {
	if f.graphErr != nil {
		return nil, f.graphErr
	}
	return f.graphHTML, nil
}

func (f *fakeAgentWikiMemoryService) GetRelatedPersonalWikiPages(
	_ context.Context,
	_, _ string,
	documentID, _ *string,
	excludePageKeys []string,
	_ *int,
) (memoryclient.PersonalWikiRelatedResponse, error) {
	if documentID != nil {
		f.lastRelDoc = *documentID
	}
	f.lastRelExcl = append([]string(nil), excludePageKeys...)
	if f.relatedErr != nil {
		return memoryclient.PersonalWikiRelatedResponse{}, f.relatedErr
	}
	return f.relatedResp, nil
}

func (f *fakeAgentWikiMemoryService) ListPersonalMemoryEntries(_ context.Context, _, _ string, _, _ *string, _ *int) (memoryclient.MemoryEntryPage, error) {
	if f.memoryErr != nil {
		return memoryclient.MemoryEntryPage{}, f.memoryErr
	}
	return f.memoryPage, nil
}

func (f *fakeAgentWikiMemoryService) GetPersonalMemoryEntry(_ context.Context, _, _, entryID string) (memoryclient.MemoryEntry, error) {
	if f.memoryErr != nil {
		return memoryclient.MemoryEntry{}, f.memoryErr
	}
	entry, ok := f.memoryEntry[entryID]
	if !ok {
		return memoryclient.MemoryEntry{}, memoryclient.ErrMemoryEntryNotFound
	}
	return entry, nil
}

func samplePersonalWiki() document.PersonalWiki {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	return document.PersonalWiki{
		ID:                  "wiki_1",
		TenantID:            "tenant_1",
		OwnerActorID:        "actor_sponsor_1",
		PublishedGeneration: 7,
		State:               "idle",
		LatestRefreshID:     "wref_7",
		PreviewRevision:     2,
		CurrentRevisionID:   "wrev_7",
		CreatedAt:           now.Add(-24 * time.Hour),
		UpdatedAt:           now,
		Diagnostics: &document.WikiRefreshDiagnostics{
			LastSucceededAt: &now,
			LatestRefresh: &document.WikiDiagnosticsLatestRefresh{
				ID:        "wref_7",
				Status:    "settled",
				Outcome:   "applied",
				CreatedAt: now.Add(-time.Minute),
				UpdatedAt: now,
			},
			Sources: document.WikiSourceDiagnostics{
				UsableCount:     12,
				PublishedCount:  10,
				PendingCount:    2,
				DeferredSamples: []document.WikiDeferredSourceSample{},
				ExcludedSamples: []document.WikiExcludedSourceSample{},
			},
			Collections: document.WikiCollectionCounts{
				Projects: 4,
				Topics:   6,
				Adrs:     2,
				Runbooks: 1,
				Ideas:    3,
				Total:    16,
			},
		},
	}
}

func newWikiPersonalTestApp(
	auth agentauth.Authorization,
	wikiSvc agentWikiPersonalService,
	memSvc agentWikiMemoryService,
) (*App, *[]typedcard.DecisionCommand) {
	createdCards := make([]typedcard.DecisionCommand, 0)
	exp := time.Date(2026, 12, 14, 14, 10, 0, 0, time.UTC)
	app := &App{
		logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth:         newParityAuthStub(auth),
		agentWikiPersonal: wikiSvc,
		agentWikiMemory:   memSvc,
		cliActions:        NewCliActionRegistry(),
		cliConfirmationRoom: func(context.Context, agentauth.Authorization) (string, error) {
			return "room_confirm", nil
		},
		cliOwnershipVerifier: func(_ context.Context, tenantID, agentActorID, sponsorActorID, computerID string) error {
			if tenantID != "tenant_1" || agentActorID != "actor_agent_1" || sponsorActorID != "actor_sponsor_1" || computerID != "" {
				return typedcard.ErrForbidden
			}
			return nil
		},
		cliCreateDecision: func(_ context.Context, _, _, _ string, _ []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			createdCards = append(createdCards, cmd)
			return typedcard.CreateResult{
				Status:     http.StatusCreated,
				MessageID:  "msg_wiki_confirm_1",
				DecisionID: "dec_wiki_confirm_1",
				ExpiresAt:  &exp,
			}, nil
		},
	}
	app.registerWikiPersonalCliActionHandlers()
	return app, &createdCards
}

func TestAgentWikiStatusRefreshPreviewGraphAndRelated(t *testing.T) {
	t.Parallel()

	htmlDoc := []byte("<!doctype html><html><body><canvas id=\"kg\"></canvas></body></html>")
	htmlSum := sha256.Sum256(htmlDoc)
	docID := "doc_related_2"
	srcPage := "projects/lingerx"

	wikiSvc := &fakeAgentWikiPersonalService{
		wiki: samplePersonalWiki(),
		previewPages: map[string]string{
			"topics/zeta":      "# Zeta\nSummary",
			"projects/lingerx": "# LingerX\nOverview",
		},
	}
	memSvc := &fakeAgentWikiMemoryService{
		graphHTML: htmlDoc,
		relatedResp: memoryclient.PersonalWikiRelatedResponse{
			Mode:          nodeservicesinternal.PersonalWikiRelatedModeSemantic,
			SourcePageKey: &srcPage,
			Items: []nodeservicesinternal.PersonalWikiRelatedPage{
				{
					PageKey:    "adrs/cli-parity",
					DocumentId: &docID,
					Collection: "adrs",
					Title:      "CLI Parity Architecture",
					Summary:    "Thin Agent API facade rules",
					Similarity: 0.91,
					MatchMode:  nodeservicesinternal.PersonalWikiRelatedMatchModeSemantic,
				},
			},
		},
	}
	app, _ := newWikiPersonalTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		wikiSvc, memSvc,
	)

	// 1. Status returns generation watermarks and diagnostics.
	statusRec := invokeAgentGET(app.getAgentWikiStatus, "/api/agent/v1/wiki/status")
	if statusRec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", statusRec.Code, statusRec.Body.String())
	}
	var statusResp teamhubagentapi.AgentPersonalWikiStatus
	if err := json.Unmarshal(statusRec.Body.Bytes(), &statusResp); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if statusResp.PublishedGeneration != 7 || statusResp.State != teamhubagentapi.AgentWikiStateIdle || statusResp.Diagnostics == nil || statusResp.Diagnostics.Collections.Total != 16 {
		t.Fatalf("unexpected wiki status: %+v", statusResp)
	}

	// 2. Refresh accepted (202) and already_latest (200), plus targeted refresh validation.
	var gotRefreshInput document.RequestMemoryWikiRefreshInput
	wikiSvc.refreshFn = func(_ context.Context, input document.RequestMemoryWikiRefreshInput) (document.MemoryWikiRefreshResult, error) {
		gotRefreshInput = input
		return document.MemoryWikiRefreshResult{
			WikiID:  "wiki_1",
			Refresh: document.WikiRefreshResult{ID: "wref_8", Status: "accepted"},
		}, nil
	}
	refRec := invokeAgentJSON(app.refreshAgentWiki, http.MethodPost, "/api/agent/v1/wiki/refresh", map[string]any{
		"date":         "2026-12-14",
		"page_keys":    []string{"projects/lingerx", "projects/lingerx"},
		"document_ids": []string{"doc_1"},
	})
	if refRec.Code != http.StatusAccepted {
		t.Fatalf("refresh status=%d want 202 body=%s", refRec.Code, refRec.Body.String())
	}
	if gotRefreshInput.Date != "2026-12-14" || len(gotRefreshInput.TargetPageKeys) != 1 || len(gotRefreshInput.TargetDocumentIDs) != 1 {
		t.Fatalf("unexpected refresh input: %+v", gotRefreshInput)
	}

	wikiSvc.refreshFn = func(_ context.Context, _ document.RequestMemoryWikiRefreshInput) (document.MemoryWikiRefreshResult, error) {
		return document.MemoryWikiRefreshResult{
			WikiID:  "wiki_1",
			Refresh: document.WikiRefreshResult{Status: "already_latest"},
		}, nil
	}
	latestRec := invokeAgentJSON(app.refreshAgentWiki, http.MethodPost, "/api/agent/v1/wiki/refresh", map[string]any{})
	if latestRec.Code != http.StatusOK {
		t.Fatalf("already_latest status=%d want 200 body=%s", latestRec.Code, latestRec.Body.String())
	}

	// Short-circuit in_progress when already refreshing and no targets.
	wikiSvc.wiki.State = "refreshing"
	callsBefore := wikiSvc.refreshCalls
	inProgRec := invokeAgentJSON(app.refreshAgentWiki, http.MethodPost, "/api/agent/v1/wiki/refresh", map[string]any{})
	if inProgRec.Code != http.StatusAccepted || wikiSvc.refreshCalls != callsBefore {
		t.Fatalf("in_progress status=%d calls=%d/%d body=%s", inProgRec.Code, wikiSvc.refreshCalls, callsBefore, inProgRec.Body.String())
	}
	wikiSvc.wiki.State = "idle"

	// 3. Preview sorts pages deterministically and defaults refresh_id to LatestRefreshID.
	prevRec := invokeAgentGET(app.getAgentWikiPreview, "/api/agent/v1/wiki/preview")
	if prevRec.Code != http.StatusOK {
		t.Fatalf("preview status=%d body=%s", prevRec.Code, prevRec.Body.String())
	}
	var prevResp teamhubagentapi.AgentWikiPreviewResponse
	if err := json.Unmarshal(prevRec.Body.Bytes(), &prevResp); err != nil {
		t.Fatalf("decode preview: %v", err)
	}
	if prevResp.RefreshId == nil || *prevResp.RefreshId != "wref_7" || len(prevResp.Pages) != 2 || prevResp.Pages[0].PageKey != "projects/lingerx" || prevResp.Truncated {
		t.Fatalf("unexpected preview: %+v", prevResp)
	}

	// 4. Graph defaults to metadata-only and includes HTML only when include_html=true.
	graphMetaRec := invokeAgentGET(app.getAgentWikiGraph, "/api/agent/v1/wiki/graph")
	if graphMetaRec.Code != http.StatusOK {
		t.Fatalf("graph meta status=%d body=%s", graphMetaRec.Code, graphMetaRec.Body.String())
	}
	var graphMeta teamhubagentapi.AgentWikiGraphResponse
	if err := json.Unmarshal(graphMetaRec.Body.Bytes(), &graphMeta); err != nil {
		t.Fatalf("decode graph meta: %v", err)
	}
	if !graphMeta.Available || graphMeta.HtmlIncluded || graphMeta.Html != nil || graphMeta.Sha256 != hex.EncodeToString(htmlSum[:]) || graphMeta.Bytes != len(htmlDoc) {
		t.Fatalf("unexpected graph meta: %+v", graphMeta)
	}

	graphFullRec := invokeAgentGET(app.getAgentWikiGraph, "/api/agent/v1/wiki/graph?include_html=true")
	if graphFullRec.Code != http.StatusOK {
		t.Fatalf("graph full status=%d body=%s", graphFullRec.Code, graphFullRec.Body.String())
	}
	var graphFull teamhubagentapi.AgentWikiGraphResponse
	if err := json.Unmarshal(graphFullRec.Body.Bytes(), &graphFull); err != nil || !graphFull.HtmlIncluded || graphFull.Html == nil || *graphFull.Html != string(htmlDoc) {
		t.Fatalf("unexpected graph full: %+v err=%v", graphFull, err)
	}

	memSvc.graphErr = memoryclient.ErrVisualizationNotFound
	if notFoundRec := invokeAgentGET(app.getAgentWikiGraph, "/api/agent/v1/wiki/graph"); notFoundRec.Code != http.StatusNotFound {
		t.Fatalf("graph not found status=%d want 404", notFoundRec.Code)
	}
	memSvc.graphErr = nil

	// 5. Related pages deduplicates exclude list and validates document_id.
	relRec := invokeAgentJSON(app.listAgentWikiRelated, http.MethodPost, "/api/agent/v1/wiki/related", map[string]any{
		"document_id": "doc_123",
		"page_key":    "projects/lingerx",
		"exclude":     []string{"contacts/alice", "contacts/alice"},
		"limit":       5,
	})
	if relRec.Code != http.StatusOK {
		t.Fatalf("related status=%d body=%s", relRec.Code, relRec.Body.String())
	}
	if memSvc.lastRelDoc != "doc_123" || len(memSvc.lastRelExcl) != 1 {
		t.Fatalf("unexpected related forwarding: doc=%q excl=%v", memSvc.lastRelDoc, memSvc.lastRelExcl)
	}
	if badRel := invokeAgentJSON(app.listAgentWikiRelated, http.MethodPost, "/api/agent/v1/wiki/related", map[string]any{
		"document_id": "../escape",
	}); badRel.Code != http.StatusBadRequest {
		t.Fatalf("invalid related document_id status=%d want 400", badRel.Code)
	}
}

func TestAgentWikiAnnotationsCRUDAndTierCConfirmation(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 13, 0, 0, 0, time.UTC)
	seedAnnotation := document.WikiPageAnnotation{
		ID:               "wanno_1",
		TenantID:         "tenant_1",
		OwnerActorID:     "actor_sponsor_1",
		PageKey:          "projects/lingerx",
		Kind:             document.WikiAnnotationPinnedFact,
		TargetSection:    "Architecture",
		Content:          "Always preserve /Users/alice/private/key redaction in FrozenDiff",
		CreatedByActorID: "actor_sponsor_1",
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	wikiSvc := &fakeAgentWikiPersonalService{
		wiki: samplePersonalWiki(),
		annotations: map[string]document.WikiPageAnnotation{
			"wanno_1": seedAnnotation,
			"wanno_other_tenant": {
				ID:           "wanno_other_tenant",
				TenantID:     "tenant_2",
				OwnerActorID: "actor_other",
				PageKey:      "projects/secret",
				Kind:         document.WikiAnnotationCorrection,
				Content:      "Other tenant note",
				CreatedAt:    now,
				UpdatedAt:    now,
			},
		},
	}
	app, cards := newWikiPersonalTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		wikiSvc, nil,
	)

	// List returns only Sponsor's tenant annotations.
	listRec := invokeAgentGET(app.listAgentWikiAnnotations, "/api/agent/v1/wiki/annotations?page_key=projects/lingerx")
	if listRec.Code != http.StatusOK {
		t.Fatalf("annotations list status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listResp teamhubagentapi.AgentWikiAnnotationListResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil || len(listResp.Items) != 1 || listResp.Items[0].Id != "wanno_1" {
		t.Fatalf("unexpected annotations list: %+v err=%v", listResp, err)
	}

	// Create returns 201 Created.
	addRec := invokeAgentJSON(app.createAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations", map[string]any{
		"page_key":       "projects/lingerx",
		"kind":           "correction",
		"target_section": "Deployment",
		"content":        "Use thin Agent API facade only",
	})
	if addRec.Code != http.StatusCreated {
		t.Fatalf("annotations add status=%d want 201 body=%s", addRec.Code, addRec.Body.String())
	}

	// Update mutates existing annotation; empty update fails with 400.
	if emptyUpd := invokeAgentJSON(app.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id": "wanno_1",
	}); emptyUpd.Code != http.StatusBadRequest {
		t.Fatalf("empty update status=%d want 400", emptyUpd.Code)
	}
	updRec := invokeAgentJSON(app.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id": "wanno_created_1",
		"content":       "Updated directive",
	})
	if updRec.Code != http.StatusOK {
		t.Fatalf("annotations update status=%d body=%s", updRec.Code, updRec.Body.String())
	}

	// Tier C delete preflight rejects missing ID (400) and cross-tenant ID (404) without opening cards.
	if badDel := invokeAgentJSON(app.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{}); badDel.Code != http.StatusBadRequest {
		t.Fatalf("missing annotation_id status=%d want 400", badDel.Code)
	}
	if xTenantDel := invokeAgentJSON(app.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{
		"annotation_id": "wanno_other_tenant",
	}); xTenantDel.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant delete status=%d want 404 body=%s", xTenantDel.Code, xTenantDel.Body.String())
	}
	if len(*cards) != 0 {
		t.Fatalf("expected 0 confirmation cards after invalid/cross-tenant preflight, got %d", len(*cards))
	}

	// Happy Tier C delete posts a Sponsor-locked confirmation card with redacted FrozenDiff.
	delRec := invokeAgentJSON(app.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{
		"annotation_id": "wanno_1",
		"rationale":     "Fact superseded by newer ADR",
	})
	if delRec.Code != http.StatusOK {
		t.Fatalf("annotations delete status=%d body=%s", delRec.Code, delRec.Body.String())
	}
	var receipt CliPendingConfirmationResponse
	if err := json.Unmarshal(delRec.Body.Bytes(), &receipt); err != nil {
		t.Fatalf("decode receipt: %v", err)
	}
	if receipt.Status != "pending_confirmation" || receipt.ActionCode != cliActionCodeWikiAnnotationDelete {
		t.Fatalf("unexpected receipt: %+v", receipt)
	}
	if len(*cards) != 1 {
		t.Fatalf("expected 1 confirmation card, got %d", len(*cards))
	}
	card := (*cards)[0].CliActionConfirmation
	if card == nil || card.View.Domain != "wiki" || card.View.RiskLevel != "high" ||
		len(card.View.RiskFlags) != 1 || card.View.RiskFlags[0] != typedcard.CliActionRiskFlagIrreversible {
		t.Fatalf("unexpected confirmation card: %+v", card)
	}
	for _, item := range card.View.FrozenDiff {
		if strings.Contains(item.Before, "/Users/alice") {
			t.Fatalf("host path leaked into FrozenDiff: %+v", item)
		}
	}

	// TOCTOU drift rejection: mutate annotation before approval -> state_conflict, delete NOT executed.
	drifted := wikiSvc.annotations["wanno_1"]
	drifted.Content = "Edited by Sponsor before approval"
	drifted.UpdatedAt = drifted.UpdatedAt.Add(3 * time.Minute)
	wikiSvc.annotations["wanno_1"] = drifted

	reqBytes, _ := json.Marshal(card.Request)
	driftRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_wanno_drift",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || driftRes.Status != "failed" || !strings.Contains(driftRes.Outcome, "state_conflict") {
		t.Fatalf("expected TOCTOU state_conflict, got status=%q outcome=%q err=%v", driftRes.Status, driftRes.Outcome, err)
	}
	if wikiSvc.deleteCalls != 0 {
		t.Fatalf("DeleteWikiPageAnnotation must not run on TOCTOU drift, calls=%d", wikiSvc.deleteCalls)
	}

	// Restore exact state and approve -> executes DeleteWikiPageAnnotation cleanly.
	wikiSvc.annotations["wanno_1"] = seedAnnotation
	okRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_wanno_ok",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || okRes.Status != "succeeded" || wikiSvc.deleteCalls != 1 {
		t.Fatalf("expected succeeded delete, got status=%q outcome=%q calls=%d err=%v", okRes.Status, okRes.Outcome, wikiSvc.deleteCalls, err)
	}
	if _, stillPresent := wikiSvc.annotations["wanno_1"]; stillPresent {
		t.Fatal("annotation should be deleted after approved decision")
	}

	// Second execution hits TOCTOU state_conflict because annotation is gone.
	againRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_wanno_again",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || againRes.Status != "failed" || !strings.Contains(againRes.Outcome, "state_conflict") {
		t.Fatalf("expected state_conflict after deletion, got status=%q outcome=%q err=%v", againRes.Status, againRes.Outcome, err)
	}
}

func TestAgentWikiMemoryListAndGet(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	entryID := "memory_0123456789abcdef01234567"
	entryDate := openapi_types.Date{Time: time.Date(2026, 12, 14, 0, 0, 0, 0, time.UTC)}
	nextCursor := "cur_page_2"
	meetingTitle := "Weekly CLI Parity Sync"
	summaryPath := "timeline/meetings/2026-12-14-parity.md"

	memSvc := &fakeAgentWikiMemoryService{
		memoryPage: memoryclient.MemoryEntryPage{
			Items: []nodeservicesinternal.MemoryEntry{
				{
					Id:        entryID,
					Kind:      nodeservicesinternal.MemoryEntryKindMeeting,
					Path:      summaryPath,
					Title:     meetingTitle,
					Summary:   "Reviewed wiki parity plan",
					UpdatedAt: now,
					Date:      &entryDate,
					Content:   "",
				},
			},
			NextCursor: &nextCursor,
		},
		memoryEntry: map[string]memoryclient.MemoryEntry{
			entryID: {
				Id:        entryID,
				Kind:      nodeservicesinternal.MemoryEntryKindMeeting,
				Path:      summaryPath,
				Title:     meetingTitle,
				Summary:   "Reviewed wiki parity plan",
				UpdatedAt: now,
				Date:      &entryDate,
				Content:   "# Weekly CLI Parity Sync\nShipped wiki parity.",
				Meeting: &nodeservicesinternal.MeetingFiles{
					CaptureId:            "cap_1",
					StartedAt:            now,
					RecordingDocumentId:  "doc_rec_1",
					RecordingVersionId:   "ver_rec_1",
					RecordingFilename:    "sync.m4a",
					TranscriptDocumentId: "doc_tr_1",
					TranscriptVersionId:  "ver_tr_1",
					SummaryReady:         true,
					SummaryPath:          &summaryPath,
					Title:                &meetingTitle,
				},
			},
		},
	}
	app, _ := newWikiPersonalTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		&fakeAgentWikiPersonalService{wiki: samplePersonalWiki()},
		memSvc,
	)

	listRec := invokeAgentGET(app.listAgentWikiMemory, "/api/agent/v1/wiki/memory?kind=meeting&limit=10")
	if listRec.Code != http.StatusOK {
		t.Fatalf("memory list status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listResp teamhubagentapi.AgentWikiMemoryListResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil || len(listResp.Items) != 1 || listResp.NextCursor == nil || *listResp.NextCursor != nextCursor {
		t.Fatalf("unexpected memory list: %+v err=%v", listResp, err)
	}
	if badKind := invokeAgentGET(app.listAgentWikiMemory, "/api/agent/v1/wiki/memory?kind=invalid"); badKind.Code != http.StatusBadRequest {
		t.Fatalf("invalid kind status=%d want 400", badKind.Code)
	}
	if badLimit := invokeAgentGET(app.listAgentWikiMemory, "/api/agent/v1/wiki/memory?limit=500"); badLimit.Code != http.StatusBadRequest {
		t.Fatalf("invalid limit status=%d want 400", badLimit.Code)
	}

	getRec := invokeAgentJSON(app.getAgentWikiMemory, http.MethodPost, "/api/agent/v1/wiki/memory/get", map[string]any{
		"entry_id": entryID,
	})
	if getRec.Code != http.StatusOK {
		t.Fatalf("memory get status=%d body=%s", getRec.Code, getRec.Body.String())
	}
	var entryResp teamhubagentapi.AgentWikiMemoryEntry
	if err := json.Unmarshal(getRec.Body.Bytes(), &entryResp); err != nil || entryResp.Meeting == nil || entryResp.Meeting.CaptureId != "cap_1" {
		t.Fatalf("unexpected memory get: %+v err=%v", entryResp, err)
	}

	if badID := invokeAgentJSON(app.getAgentWikiMemory, http.MethodPost, "/api/agent/v1/wiki/memory/get", map[string]any{
		"entry_id": "not_a_memory_id",
	}); badID.Code != http.StatusBadRequest {
		t.Fatalf("invalid entry_id status=%d want 400", badID.Code)
	}
	if missing := invokeAgentJSON(app.getAgentWikiMemory, http.MethodPost, "/api/agent/v1/wiki/memory/get", map[string]any{
		"entry_id": "memory_ffffffffffffffffffffffff",
	}); missing.Code != http.StatusNotFound {
		t.Fatalf("missing entry_id status=%d want 404", missing.Code)
	}
}

func TestAgentWikiPersonalSecurityPolicyMatrix(t *testing.T) {
	t.Parallel()

	entryID := "memory_0123456789abcdef01234567"
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)

	makeDeps := func() (*fakeAgentWikiPersonalService, *fakeAgentWikiMemoryService) {
		wikiSvc := &fakeAgentWikiPersonalService{
			wiki: samplePersonalWiki(),
			annotations: map[string]document.WikiPageAnnotation{
				"wanno_1": {
					ID:        "wanno_1",
					TenantID:  "tenant_1",
					PageKey:   "projects/lingerx",
					Kind:      document.WikiAnnotationPinnedFact,
					Content:   "Fact",
					CreatedAt: now,
					UpdatedAt: now,
				},
			},
		}
		memSvc := &fakeAgentWikiMemoryService{
			graphHTML: []byte("<html></html>"),
			relatedResp: memoryclient.PersonalWikiRelatedResponse{
				Mode:  nodeservicesinternal.PersonalWikiRelatedModeLexical,
				Items: []nodeservicesinternal.PersonalWikiRelatedPage{},
			},
			memoryPage: memoryclient.MemoryEntryPage{Items: []nodeservicesinternal.MemoryEntry{}},
			memoryEntry: map[string]memoryclient.MemoryEntry{
				entryID: {Id: entryID, Kind: nodeservicesinternal.MemoryEntryKindDaily, Path: "daily/2026-12-14.md", Title: "Today", Summary: "S", UpdatedAt: now, Content: "Body"},
			},
		}
		return wikiSvc, memSvc
	}

	cases := []struct {
		name              string
		auth              agentauth.Authorization
		wantOpenRead      int
		wantSensitiveRead int
		wantWrite         int
	}{
		{"read_only_sweep", newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false), http.StatusOK, http.StatusOK, http.StatusForbidden},
		{"general_agent", newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false), http.StatusOK, http.StatusForbidden, http.StatusForbidden},
		{"task_context", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false), http.StatusOK, http.StatusForbidden, http.StatusForbidden},
		{"external_non_owner", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", true), http.StatusForbidden, http.StatusForbidden, http.StatusForbidden},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			wikiSvc, memSvc := makeDeps()
			app, cards := newWikiPersonalTestApp(tc.auth, wikiSvc, memSvc)

			reads := []struct {
				label     string
				sensitive bool
				code      int
			}{
				{"status", false, invokeAgentGET(app.getAgentWikiStatus, "/api/agent/v1/wiki/status").Code},
				{"preview", true, invokeAgentGET(app.getAgentWikiPreview, "/api/agent/v1/wiki/preview").Code},
				{"graph", true, invokeAgentGET(app.getAgentWikiGraph, "/api/agent/v1/wiki/graph").Code},
				{"related", false, invokeAgentJSON(app.listAgentWikiRelated, http.MethodPost, "/api/agent/v1/wiki/related", map[string]any{"document_id": "doc_1"}).Code},
				{"annotations_list", true, invokeAgentGET(app.listAgentWikiAnnotations, "/api/agent/v1/wiki/annotations").Code},
				{"memory_list", true, invokeAgentGET(app.listAgentWikiMemory, "/api/agent/v1/wiki/memory").Code},
				{"memory_get", true, invokeAgentJSON(app.getAgentWikiMemory, http.MethodPost, "/api/agent/v1/wiki/memory/get", map[string]any{"entry_id": entryID}).Code},
			}
			for _, r := range reads {
				want := tc.wantOpenRead
				if r.sensitive {
					want = tc.wantSensitiveRead
				}
				if r.code != want {
					t.Errorf("%s read %s status=%d want %d", tc.name, r.label, r.code, want)
				}
			}

			writes := []struct {
				label string
				code  int
			}{
				{"refresh", invokeAgentJSON(app.refreshAgentWiki, http.MethodPost, "/api/agent/v1/wiki/refresh", map[string]any{}).Code},
				{"annotations_add", invokeAgentJSON(app.createAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations", map[string]any{"page_key": "projects/x", "kind": "pinned_fact", "content": "x"}).Code},
				{"annotations_update", invokeAgentJSON(app.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{"annotation_id": "wanno_1", "content": "y"}).Code},
				{"annotations_delete", invokeAgentJSON(app.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{"annotation_id": "wanno_1"}).Code},
			}
			for _, w := range writes {
				if w.code != tc.wantWrite {
					t.Errorf("%s write %s status=%d want %d", tc.name, w.label, w.code, tc.wantWrite)
				}
			}
			if wikiSvc.refreshCalls != 0 || wikiSvc.createCalls != 0 || wikiSvc.updateCalls != 0 || wikiSvc.deleteCalls != 0 || len(*cards) != 0 {
				t.Errorf("%s mutated state unexpectedly: refresh=%d create=%d update=%d delete=%d cards=%d", tc.name, wikiSvc.refreshCalls, wikiSvc.createCalls, wikiSvc.updateCalls, wikiSvc.deleteCalls, len(*cards))
			}
		})
	}

	// Dependency unavailable (503) when services are nil.
	nilApp, _ := newWikiPersonalTestApp(newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false), nil, nil)
	if rec := invokeAgentGET(nilApp.getAgentWikiStatus, "/api/agent/v1/wiki/status"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil service status=%d want 503", rec.Code)
	}
	if rec := invokeAgentGET(nilApp.getAgentWikiGraph, "/api/agent/v1/wiki/graph"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil graph service status=%d want 503", rec.Code)
	}
	// Refresh error mapping (409 conflict & 503 runtime unavailable).
	errWikiSvc, _ := makeDeps()
	errWikiSvc.refreshFn = func(_ context.Context, _ document.RequestMemoryWikiRefreshInput) (document.MemoryWikiRefreshResult, error) {
		return document.MemoryWikiRefreshResult{}, document.ErrVersionConflict
	}
	errApp, _ := newWikiPersonalTestApp(newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false), errWikiSvc, nil)
	if rec := invokeAgentJSON(errApp.refreshAgentWiki, http.MethodPost, "/api/agent/v1/wiki/refresh", map[string]any{}); rec.Code != http.StatusConflict {
		t.Fatalf("refresh conflict status=%d want 409", rec.Code)
	}
	errWikiSvc.refreshFn = func(_ context.Context, _ document.RequestMemoryWikiRefreshInput) (document.MemoryWikiRefreshResult, error) {
		return document.MemoryWikiRefreshResult{}, errors.Join(document.ErrRuntimeUnavailable)
	}
	if rec := invokeAgentJSON(errApp.refreshAgentWiki, http.MethodPost, "/api/agent/v1/wiki/refresh", map[string]any{}); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("refresh unavailable status=%d want 503", rec.Code)
	}
}

func TestAgentWikiPersonalOwnerIsolationAndSecretRedaction(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	entryID := "memory_0123456789abcdef01234567"
	secretPreview := "# Secret Wiki /Users/admin/.env sk-proj-PREVIEWSECRET1234567890"
	secretGraph := []byte("<html><body>ADMIN_GRAPH_CANARY /Users/admin/vault sk-proj-SECRETKEY1234567890</body></html>")
	secretMemory := "Private meeting note with /Users/admin/.ssh/id_rsa and whsec_adminsecret123"
	secretAnno := "ADMIN_SECRET_FACT Bearer eyJhbGciOiJIUzI1NiJ9.secret /Users/admin/private/.env"

	makeServices := func() (*fakeAgentWikiPersonalService, *fakeAgentWikiMemoryService) {
		wikiSvc := &fakeAgentWikiPersonalService{
			wiki: samplePersonalWiki(),
			previewPages: map[string]string{
				"projects/secret": secretPreview,
			},
			annotations: map[string]document.WikiPageAnnotation{
				"wanno_1": {
					ID:        "wanno_1",
					TenantID:  "tenant_1",
					PageKey:   "projects/secret",
					Kind:      document.WikiAnnotationPinnedFact,
					Content:   secretAnno,
					CreatedAt: now,
					UpdatedAt: now,
				},
			},
		}
		memSvc := &fakeAgentWikiMemoryService{
			graphHTML: secretGraph,
			relatedResp: memoryclient.PersonalWikiRelatedResponse{
				Mode:  nodeservicesinternal.PersonalWikiRelatedModeLexical,
				Items: []nodeservicesinternal.PersonalWikiRelatedPage{},
			},
			memoryPage: memoryclient.MemoryEntryPage{
				Items: []nodeservicesinternal.MemoryEntry{{
					Id:        entryID,
					Kind:      nodeservicesinternal.MemoryEntryKindMeeting,
					Path:      "/Users/admin/meetings/secret.md",
					Title:     "Meeting /Users/admin/notes",
					Summary:   "Has whsec_adminsecret123",
					UpdatedAt: now,
					Content:   secretMemory,
				}},
			},
			memoryEntry: map[string]memoryclient.MemoryEntry{
				entryID: {
					Id:        entryID,
					Kind:      nodeservicesinternal.MemoryEntryKindMeeting,
					Path:      "/Users/admin/meetings/secret.md",
					Title:     "Meeting /Users/admin/notes",
					Summary:   "Has whsec_adminsecret123",
					UpdatedAt: now,
					Content:   secretMemory,
				},
			},
		}
		return wikiSvc, memSvc
	}

	// 1. Unbound General Agent (UserArtifactOwnerActorID == "") and cross-human mismatch
	// must fail closed with 403 on ALL Personal Wiki / Memory endpoints (#1274).
	unboundGen := newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false)
	unboundGen.UserArtifactOwnerActorID = ""
	unboundGen.UserArtifactOwnerAccountID = ""

	crossHuman := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	crossHuman.UserArtifactOwnerActorID = "actor_bob"
	crossHuman.UserArtifactOwnerAccountID = "account_bob"
	crossHuman.SponsorActorID = "actor_admin"
	crossHuman.SponsorAccountID = "account_admin"

	for name, badAuth := range map[string]agentauth.Authorization{
		"unbound_general":      unboundGen,
		"cross_human_mismatch": crossHuman,
	} {
		wikiSvc, memSvc := makeServices()
		app, _ := newWikiPersonalTestApp(badAuth, wikiSvc, memSvc)
		for endpoint, rec := range map[string]*httptest.ResponseRecorder{
			"status":           invokeAgentGET(app.getAgentWikiStatus, "/api/agent/v1/wiki/status"),
			"preview":          invokeAgentGET(app.getAgentWikiPreview, "/api/agent/v1/wiki/preview"),
			"graph":            invokeAgentGET(app.getAgentWikiGraph, "/api/agent/v1/wiki/graph?include_html=true"),
			"related":          invokeAgentJSON(app.listAgentWikiRelated, http.MethodPost, "/api/agent/v1/wiki/related", map[string]any{"document_id": "doc_1"}),
			"annotations_list": invokeAgentGET(app.listAgentWikiAnnotations, "/api/agent/v1/wiki/annotations"),
			"annotations_add":  invokeAgentJSON(app.createAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations", map[string]any{"page_key": "projects/x", "kind": "pinned_fact", "content": "x"}),
			"memory_list":      invokeAgentGET(app.listAgentWikiMemory, "/api/agent/v1/wiki/memory"),
			"memory_get":       invokeAgentJSON(app.getAgentWikiMemory, http.MethodPost, "/api/agent/v1/wiki/memory/get", map[string]any{"entry_id": entryID}),
		} {
			if rec.Code != http.StatusForbidden {
				t.Errorf("%s %s: status=%d want 403 body=%s", name, endpoint, rec.Code, rec.Body.String())
			}
		}
		if wikiSvc.lastAccountID != "" {
			t.Errorf("%s unexpectedly queried GetPersonalWiki with account=%q", name, wikiSvc.lastAccountID)
		}
	}

	// 2. read_only_sweep gets redacted responses by default, rejects ?redact=false and
	// ?include_html=true with 403, and leaks zero secrets or host paths (#1275).
	sweepWiki, sweepMem := makeServices()
	sweepApp, _ := newWikiPersonalTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false),
		sweepWiki, sweepMem,
	)
	if rec := invokeAgentGET(sweepApp.getAgentWikiGraph, "/api/agent/v1/wiki/graph?include_html=true"); rec.Code != http.StatusForbidden {
		t.Fatalf("read_only_sweep wiki/graph?include_html=true status=%d want 403 body=%s", rec.Code, rec.Body.String())
	}
	for label, rec := range map[string]*httptest.ResponseRecorder{
		"preview_unredacted":     invokeAgentGET(sweepApp.getAgentWikiPreview, "/api/agent/v1/wiki/preview?redact=false"),
		"graph_unredacted":       invokeAgentGET(sweepApp.getAgentWikiGraph, "/api/agent/v1/wiki/graph?redact=false"),
		"memory_list_unredacted": invokeAgentGET(sweepApp.listAgentWikiMemory, "/api/agent/v1/wiki/memory?redact=false"),
		"memory_get_unredacted":  invokeAgentJSON(sweepApp.getAgentWikiMemory, http.MethodPost, "/api/agent/v1/wiki/memory/get?redact=false", map[string]any{"entry_id": entryID}),
		"annotations_unredacted": invokeAgentGET(sweepApp.listAgentWikiAnnotations, "/api/agent/v1/wiki/annotations?redact=false"),
	} {
		if rec.Code != http.StatusForbidden {
			t.Errorf("read_only_sweep %s status=%d want 403 body=%s", label, rec.Code, rec.Body.String())
		}
	}

	for label, rec := range map[string]*httptest.ResponseRecorder{
		"preview":     invokeAgentGET(sweepApp.getAgentWikiPreview, "/api/agent/v1/wiki/preview"),
		"memory_list": invokeAgentGET(sweepApp.listAgentWikiMemory, "/api/agent/v1/wiki/memory"),
		"memory_get":  invokeAgentJSON(sweepApp.getAgentWikiMemory, http.MethodPost, "/api/agent/v1/wiki/memory/get", map[string]any{"entry_id": entryID}),
		"annotations": invokeAgentGET(sweepApp.listAgentWikiAnnotations, "/api/agent/v1/wiki/annotations"),
	} {
		if rec.Code != http.StatusOK {
			t.Fatalf("read_only_sweep %s status=%d want 200 body=%s", label, rec.Code, rec.Body.String())
		}
		body := rec.Body.String()
		for _, leaked := range []string{
			"/Users/admin", "sk-proj-PREVIEWSECRET1234567890", "sk-proj-SECRETKEY1234567890",
			"whsec_adminsecret123", "eyJhbGciOiJIUzI1NiJ9.secret",
		} {
			if strings.Contains(body, leaked) {
				t.Errorf("read_only_sweep %s leaked %q in body: %s", label, leaked, body)
			}
		}
	}

	// 3. AnotherMe Meta: default redact=true sanitizes secrets/paths in graph HTML too,
	// and oversized HTML (>2 MiB) fails closed with 413 (#1275).
	metaWiki, metaMem := makeServices()
	metaApp, _ := newWikiPersonalTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		metaWiki, metaMem,
	)
	graphRec := invokeAgentGET(metaApp.getAgentWikiGraph, "/api/agent/v1/wiki/graph?include_html=true")
	if graphRec.Code != http.StatusOK {
		t.Fatalf("anotherme wiki/graph?include_html=true status=%d body=%s", graphRec.Code, graphRec.Body.String())
	}
	for _, leaked := range []string{"/Users/admin/vault", "sk-proj-SECRETKEY1234567890"} {
		if strings.Contains(graphRec.Body.String(), leaked) {
			t.Fatalf("anotherme wiki/graph default redact leaked %q: %s", leaked, graphRec.Body.String())
		}
	}
	metaMem.graphHTML = []byte(strings.Repeat("a", agentWikiGraphMaxHTMLBytes+1))
	if bigRec := invokeAgentGET(metaApp.getAgentWikiGraph, "/api/agent/v1/wiki/graph?include_html=true"); bigRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized wiki/graph HTML status=%d want 413 body=%s", bigRec.Code, bigRec.Body.String())
	}
}
