package memoryclient

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientSendsPublishedRevision(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/internal/v1/published-wiki-graph-updates" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer graph-token" {
			t.Fatal("unexpected authorization header")
		}
		if r.Header.Get("X-Internal-Deadline-Ms") != "" {
			t.Fatal("Memory reads no deadline header")
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if len(body) != 3 || body["tenant_id"] != "tenant_a" || body["owner_actor_id"] != "owner_a" || body["wiki_revision_id"] != "wiki_a" {
			t.Fatalf("published revision scope lost: %+v", body)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	client, err := New(server.URL, "graph-token")
	if err != nil {
		t.Fatal(err)
	}
	if err := client.UpdatePublishedWiki(t.Context(), "tenant_a", "owner_a", "wiki_a"); err != nil {
		t.Fatal(err)
	}
}

func TestClientRejectsInvalidConfiguration(t *testing.T) {
	for _, test := range []struct {
		name, baseURL, token string
	}{
		{name: "URL with path", baseURL: "https://memory.test/path", token: "token"},
		{name: "missing token", baseURL: "https://memory.test", token: ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			if _, err := New(test.baseURL, test.token); err == nil {
				t.Fatal("New accepted invalid configuration")
			}
		})
	}
}

func TestClientReadsActorScopedVisualization(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/internal/v1/personal-knowledge-graph-visualization" {
			t.Fatalf("unexpected request: %s %s", request.Method, request.URL.Path)
		}
		if request.Header.Get("Authorization") != "Bearer graph-token" || request.Header.Get("Accept") != "text/html" {
			t.Fatal("unexpected graph visualization request headers")
		}
		var body map[string]string
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body["tenant_id"] != "tenant_acme" || body["owner_actor_id"] != "actor_alice" {
			t.Fatalf("unexpected request body: %#v", body)
		}
		response.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = response.Write([]byte("<!doctype html><title>Knowledge Graph</title>"))
	}))
	defer server.Close()

	client, err := New(server.URL, "graph-token")
	if err != nil {
		t.Fatal(err)
	}
	html, err := client.GetPersonalKnowledgeGraphVisualization(context.Background(), "tenant_acme", "actor_alice")
	if err != nil {
		t.Fatal(err)
	}
	if string(html) != "<!doctype html><title>Knowledge Graph</title>" {
		t.Fatalf("unexpected visualization: %q", html)
	}
}

func TestClientMapsMissingVisualization(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.Header().Set("Content-Type", "application/json")
		response.WriteHeader(http.StatusNotFound)
		_, _ = response.Write([]byte(`{"error":{"code":"graph_not_found","message":"not found"}}`))
	}))
	defer server.Close()

	client, err := New(server.URL, "graph-token")
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.GetPersonalKnowledgeGraphVisualization(context.Background(), "tenant_acme", "actor_alice")
	if !errors.Is(err, ErrVisualizationNotFound) {
		t.Fatalf("GetPersonalKnowledgeGraphVisualization error=%v want ErrVisualizationNotFound", err)
	}
}

func TestClientForwardsKnowledgeWithinItsResponseLimit(t *testing.T) {
	body := `{"items":[]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths := map[string]bool{
			"/internal/v1/query":                       true,
			"/internal/v1/personal-knowledge/evidence": true,
		}
		if !paths[r.URL.Path] || r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer token" {
			t.Errorf("unexpected knowledge request: %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	defer server.Close()
	client, err := New(server.URL, "token")
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range []string{"search_knowledge", "read_knowledge"} {
		status, result, err := client.Knowledge(t.Context(), tool, []byte(`{}`))
		if err != nil || status != http.StatusOK || string(result) != body {
			t.Fatalf("%s: status=%d body=%q err=%v", tool, status, result, err)
		}
	}
	body = `"` + strings.Repeat("a", knowledgeResponseLimit) + `"`
	if _, _, err := client.Knowledge(t.Context(), "search_knowledge", []byte(`{}`)); err == nil {
		t.Fatal("a knowledge answer over 4 MiB was accepted")
	}
	if _, _, err := client.Knowledge(t.Context(), "list_tracking_items", []byte(`{}`)); err == nil {
		t.Fatal("an unknown knowledge tool was forwarded")
	}
}

func TestClientNeverFollowsARedirectWithItsToken(t *testing.T) {
	elsewhere := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the Memory token followed a redirect")
	}))
	defer elsewhere.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, elsewhere.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	client, err := New(server.URL, "token")
	if err != nil {
		t.Fatal(err)
	}
	status, _, err := client.Knowledge(t.Context(), "search_knowledge", []byte(`{}`))
	if err != nil || status != http.StatusTemporaryRedirect {
		t.Fatalf("status=%d err=%v", status, err)
	}
}

func TestClientSearchesPersonalWikiAndReadsRelatedPages(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer wiki-token" {
			t.Errorf("unexpected authorization header: %q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/internal/v1/wiki/search":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			if body["tenant_id"] != "tenant_acme" || body["owner_actor_id"] != "actor_alice" || body["query"] != "memory budget" || body["collection"] != "decisions" {
				t.Fatalf("unexpected search body: %+v", body)
			}
			_, _ = w.Write([]byte(`{"mode":"hybrid","reranked":true,"latency_ms":24,"items":[{"page_key":"decisions/adr-001.md","document_id":"doc_adr_1","collection":"decisions","title":"ADR-001","snippet":"24 GB Mac budget","score":0.93,"match_source":"semantic"}]}`))
		case "/internal/v1/wiki/related":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			if body["document_id"] != "doc_atlas" || body["page_key"] != "projects/atlas" {
				t.Fatalf("unexpected related body: %+v", body)
			}
			_, _ = w.Write([]byte(`{"mode":"semantic","source_page_key":"projects/atlas.md","items":[{"page_key":"topics/omlx.md","document_id":"doc_omlx","collection":"topics","title":"oMLX Tuning","summary":"Shared unified memory constraints","similarity":0.84,"match_mode":"semantic"}]}`))
		default:
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
	}))
	defer server.Close()

	client, err := New(server.URL, "wiki-token")
	if err != nil {
		t.Fatal(err)
	}
	collection := "decisions"
	limit := 10
	searchResp, err := client.SearchPersonalWiki(t.Context(), "tenant_acme", "actor_alice", "memory budget", &collection, &limit)
	if err != nil {
		t.Fatal(err)
	}
	if searchResp.Mode != "hybrid" || !searchResp.Reranked || len(searchResp.Items) != 1 || searchResp.Items[0].PageKey != "decisions/adr-001.md" {
		t.Fatalf("unexpected search response: %+v", searchResp)
	}

	docID := "doc_atlas"
	pageKey := "projects/atlas"
	relLimit := 5
	relatedResp, err := client.GetRelatedPersonalWikiPages(t.Context(), "tenant_acme", "actor_alice", &docID, &pageKey, []string{"contacts/maya"}, &relLimit)
	if err != nil {
		t.Fatal(err)
	}
	if relatedResp.Mode != "semantic" || len(relatedResp.Items) != 1 || relatedResp.Items[0].PageKey != "topics/omlx.md" {
		t.Fatalf("unexpected related response: %+v", relatedResp)
	}
}

func TestClientRegenerateMeetingSummaryMapsResponses(t *testing.T) {
	var (
		statusCode int
		respBody   string
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/internal/v1/memory/meetings/capture_1/regenerate" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer token" {
			t.Error("unexpected authorization header")
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body["tenant_id"] != "tenant_a" || body["owner_actor_id"] != "owner_a" {
			t.Errorf("unexpected body: %+v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(statusCode)
		_, _ = w.Write([]byte(respBody))
	}))
	defer server.Close()

	client, err := New(server.URL, "token")
	if err != nil {
		t.Fatal(err)
	}

	statusCode, respBody = http.StatusOK, `{"capture_id":"capture_1","summary_status":"pending"}`
	result, err := client.RegenerateMeetingSummary(t.Context(), "tenant_a", "owner_a", "capture_1")
	if err != nil || result.CaptureId != "capture_1" || result.SummaryStatus != "pending" {
		t.Fatalf("got (%+v, %v), want pending result", result, err)
	}

	for _, tc := range []struct {
		code int
		want error
	}{
		{http.StatusBadRequest, ErrInvalidMeetingRequest},
		{http.StatusNotFound, ErrMemoryEntryNotFound},
		{http.StatusConflict, ErrMeetingRegenerationUnavailable},
	} {
		statusCode, respBody = tc.code, `{"error":{"code":"err","message":"msg"}}`
		_, err := client.RegenerateMeetingSummary(t.Context(), "tenant_a", "owner_a", "capture_1")
		if !errors.Is(err, tc.want) {
			t.Fatalf("status %d: got err=%v, want %v", tc.code, err, tc.want)
		}
	}
}

func TestClientRegenerateMeetingSummaryWithOptionsEncodesCustomTemplateAndAcceptedAt(t *testing.T) {
	var seenBody map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&seenBody); err != nil {
			t.Errorf("decode body: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"capture_id":"capture_1","summary_status":"pending","template_id":"tpl_custom","length_mode":"detailed","accepted_at":"2026-12-29T10:00:00.123456Z"}`))
	}))
	defer server.Close()

	client, err := New(server.URL, "token")
	if err != nil {
		t.Fatal(err)
	}
	guidance := "Lead with risks"
	result, err := client.RegenerateMeetingSummaryWithOptions(
		t.Context(),
		"tenant_a",
		"owner_a",
		"capture_1",
		MeetingSummaryRegenerateOptions{
			OptionsExplicit: true,
			TemplateID:      "tpl_custom",
			LengthMode:      "detailed",
			TemplateNameEn:  "Exec Brief",
			TemplateSections: []MeetingSummaryTemplateSection{
				{Key: "risks", HeadingEn: "Risks", Guidance: &guidance},
			},
			TemplatePromptInstructions: "Summarize {{meeting_title}}.",
			TemplateAllowedVariables:   []string{"meeting_title"},
			Force:                      true,
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if seenBody["options_explicit"] != true ||
		seenBody["template_id"] != "tpl_custom" ||
		seenBody["length_mode"] != "detailed" ||
		seenBody["template_name_en"] != "Exec Brief" ||
		seenBody["template_prompt_instructions"] != "Summarize {{meeting_title}}." ||
		seenBody["force"] != true {
		t.Fatalf("unexpected encoded request body: %+v", seenBody)
	}
	if result.AcceptedAt == nil || result.AcceptedAt.UTC().Format("2006-01-02T15:04:05.000000Z") != "2026-12-29T10:00:00.123456Z" {
		t.Fatalf("unexpected AcceptedAt: %v", result.AcceptedAt)
	}
}
