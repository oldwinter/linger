package api_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestParseWikiGraphPayloadHTMLAndJSON(t *testing.T) {
	html := `<!doctype html><html><body><script>const graph={"root":"Knowledge Graph","nodes":[{"id":"projects/alpha","title":"Alpha","category":"Project"}],"edges":[{"source":"projects/alpha","target":"topics/go"}]};</script></body></html>`
	g, err := api.ParseWikiGraphPayload([]byte(html))
	if err != nil {
		t.Fatalf("ParseWikiGraphPayload(html): %v", err)
	}
	if len(g.Nodes) != 1 || g.Nodes[0].ID != "projects/alpha" || len(g.Edges) != 1 {
		t.Fatalf("unexpected parsed HTML graph: %+v", g)
	}

	rawJSON := `{"nodes":[{"id":"a","title":"A"},{"id":"b","title":"B"}],"edges":[{"source":"a","target":"b"}]}`
	g2, err := api.ParseWikiGraphPayload([]byte(rawJSON))
	if err != nil {
		t.Fatalf("ParseWikiGraphPayload(json): %v", err)
	}
	if len(g2.Nodes) != 2 || len(g2.Edges) != 1 {
		t.Fatalf("unexpected parsed JSON graph: %+v", g2)
	}
}

func TestPocketNoteAndVoiceKeyDualDecoding(t *testing.T) {
	var teamhubNote api.PocketNoteRecord
	if err := json.Unmarshal([]byte(`{"date":"2026-11-24","text":"Hello"}`), &teamhubNote); err != nil {
		t.Fatalf("unmarshal teamhub note: %v", err)
	}
	if teamhubNote.Date != "2026-11-24" || teamhubNote.Text != "Hello" {
		t.Fatalf("unexpected teamhub note: %+v", teamhubNote)
	}

	var legacyNote api.PocketNoteRecord
	if err := json.Unmarshal([]byte(`{"note_date":"2026-11-23","body":"Legacy"}`), &legacyNote); err != nil {
		t.Fatalf("unmarshal legacy note: %v", err)
	}
	if legacyNote.Date != "2026-11-23" || legacyNote.Text != "Legacy" {
		t.Fatalf("unexpected legacy note: %+v", legacyNote)
	}

	var envKey api.VoiceProviderKeyStatusC2
	if err := json.Unmarshal([]byte(`{"source":"environment","can_save":false}`), &envKey); err != nil {
		t.Fatalf("unmarshal voice key: %v", err)
	}
	if !envKey.Configured || envKey.CanSave {
		t.Fatalf("unexpected voice key status: %+v", envKey)
	}
}

func TestC2ExtendedEndpointsEndToEnd(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(true)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	client, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	// Work item create -> comment -> timeline -> transition -> archive
	wi, err := client.CreateWorkItemIdempotent(ctx, srv.TenantID, api.WorkItemCreateInput{
		Kind:  "issue",
		Title: "Verify idempotency",
	}, "")
	if err != nil || wi.Title != "Verify idempotency" {
		t.Fatalf("CreateWorkItemIdempotent: %+v (%v)", wi, err)
	}
	c, err := client.CreateWorkItemCommentIdempotent(ctx, wi.ID, "First comment", "")
	if err != nil || c.Body != "First comment" {
		t.Fatalf("CreateWorkItemCommentIdempotent: %+v (%v)", c, err)
	}
	if _, err := client.UpdateWorkItemComment(ctx, wi.ID, c.ID, "Edited comment", c.Version, ""); err != nil {
		t.Fatalf("UpdateWorkItemComment: %v", err)
	}
	if _, err := client.DeleteWorkItemComment(ctx, wi.ID, c.ID, c.Version+1, ""); err != nil {
		t.Fatalf("DeleteWorkItemComment: %v", err)
	}

	// Document upload multipart
	uploaded, err := client.UploadTenantDocument(ctx, srv.TenantID, "notes.txt", "file", "text/plain", nil, []byte("hello upload"), "")
	if err != nil || uploaded.Title != "notes.txt" {
		t.Fatalf("UploadTenantDocument: %+v (%v)", uploaded, err)
	}

	// Pocket note optimistic concurrency conflict detection (stale timestamp & empty-day precondition)
	stale := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC).Format(time.RFC3339Nano)
	_, conflictErr := client.PutTodayPocketNoteWithExpected(ctx, srv.TenantID, "stale write", "2026-11-24", &stale)
	var apiErr *api.APIError
	if !errors.As(conflictErr, &apiErr) || !apiErr.IsCode("POCKET_NOTE_CONFLICT") {
		t.Fatalf("expected POCKET_NOTE_CONFLICT on stale expected_updated_at, got %v", conflictErr)
	}
	emptyExpected := ""
	_, emptyConflictErr := client.PutTodayPocketNoteWithExpected(ctx, srv.TenantID, "empty day write", "2026-11-24", &emptyExpected)
	var emptyAPIErr *api.APIError
	if !errors.As(emptyConflictErr, &emptyAPIErr) || !emptyAPIErr.IsCode("POCKET_NOTE_CONFLICT") {
		t.Fatalf("expected POCKET_NOTE_CONFLICT when expected_updated_at=\"\" on populated day, got %v", emptyConflictErr)
	}

	// External connection agent write_policy grant
	updatedGrant, err := client.SetExternalConnectionAgentGrantWithPolicy(ctx, "conn_1", "act_agent_1", true, "always_ask")
	if err != nil || !updatedGrant.Granted || updatedGrant.WritePolicy != "always_ask" {
		t.Fatalf("SetExternalConnectionAgentGrantWithPolicy: %+v (%v)", updatedGrant, err)
	}

	// Wiki graph
	graph, err := client.GetPersonalWikiGraphData(ctx, srv.TenantID)
	if err != nil || len(graph.Nodes) < 3 {
		t.Fatalf("GetPersonalWikiGraphData: %+v (%v)", graph, err)
	}

	// Proactive rules shadow promotion
	book, err := client.PromoteProactiveRuleBook(ctx, srv.TenantID, "rule_shadow_1")
	if err != nil || len(book.Rules) != 2 {
		t.Fatalf("PromoteProactiveRuleBook: %+v (%v)", book, err)
	}
	if book.Rules[1].Status != "active" {
		t.Fatalf("expected promoted rule active, got %+v", book.Rules[1])
	}
}

func TestPutTodayPocketNoteExpectedUpdatedAtTriStateWire(t *testing.T) {
	var rawBodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.URL.Query().Get("expected_date"); got != "2026-11-24" {
			t.Errorf("expected_date=%q", got)
		}
		b, _ := io.ReadAll(r.Body)
		var decoded map[string]any
		if err := json.Unmarshal(b, &decoded); err != nil {
			t.Fatalf("unmarshal body: %v", err)
		}
		rawBodies = append(rawBodies, decoded)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"date":"2026-11-24","text":"ok","updated_at":"2026-11-24T12:00:00Z"}`))
	}))
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	// 1. nil -> omits expected_updated_at (unconditional overwrite)
	if _, err := cl.PutTodayPocketNoteWithExpected(ctx, "ten_1", "force", "2026-11-24", nil); err != nil {
		t.Fatalf("nil expected: %v", err)
	}
	// 2. ptr("") -> sends explicit "expected_updated_at": "" (empty-day precondition)
	empty := ""
	if _, err := cl.PutTodayPocketNoteWithExpected(ctx, "ten_1", "first note", "2026-11-24", &empty); err != nil {
		t.Fatalf("empty expected: %v", err)
	}
	// 3. ptr(ts) -> sends explicit timestamp precondition
	ts := "2026-11-24T12:00:00Z"
	if _, err := cl.PutTodayPocketNoteWithExpected(ctx, "ten_1", "updated", "2026-11-24", &ts); err != nil {
		t.Fatalf("timestamp expected: %v", err)
	}

	if len(rawBodies) != 3 {
		t.Fatalf("expected 3 PUT bodies, got %d", len(rawBodies))
	}
	if _, has := rawBodies[0]["expected_updated_at"]; has {
		t.Fatalf("nil expected should omit expected_updated_at, got %v", rawBodies[0])
	}
	if v, has := rawBodies[1]["expected_updated_at"]; !has || v != "" {
		t.Fatalf("empty expected must send expected_updated_at:\"\", got %v", rawBodies[1])
	}
	if v, has := rawBodies[2]["expected_updated_at"]; !has || v != ts {
		t.Fatalf("timestamp expected mismatch: got %v", rawBodies[2])
	}
}

func TestUploadDocumentVersionAndDraftTitle(t *testing.T) {
	var (
		gotIdemKey      string
		gotExpectedVer  string
		gotFilename     string
		gotReprFormat   string
		gotMediaType    string
		gotPartCT       string
		gotContentBytes []byte
		gotDraftTitle   string
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v0/documents/doc_42/versions":
			gotIdemKey = r.Header.Get("Idempotency-Key")
			if len(gotIdemKey) < 8 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"code":"INVALID_REQUEST","message":"Idempotency-Key too short"}`))
				return
			}
			if err := r.ParseMultipartForm(4 << 20); err != nil {
				t.Fatalf("ParseMultipartForm: %v", err)
			}
			gotExpectedVer = r.FormValue("expected_current_version_id")
			gotFilename = r.FormValue("filename")
			gotReprFormat = r.FormValue("representation_format")
			gotMediaType = r.FormValue("media_type")
			f, hdr, err := r.FormFile("content")
			if err != nil {
				t.Fatalf("FormFile(content): %v", err)
			}
			gotPartCT = hdr.Header.Get("Content-Type")
			gotContentBytes, _ = io.ReadAll(f)
			_ = f.Close()

			w.Header().Set("Content-Type", "application/json")
			if gotExpectedVer == "dv_stale" {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"code":"DOCUMENT_VERSION_CONFLICT","message":"Document current Version changed"}`))
				return
			}
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"dv_2","document_id":"doc_42","version_number":2,"filename":"Notes.md","representation_format":"md","media_type":"text/markdown","size_bytes":16,"source":"replacement_upload","created_at":"2026-12-12T06:00:00Z"}`))

		case r.Method == http.MethodPatch && r.URL.Path == "/v0/documents/doc_42/draft-title":
			var body struct {
				Title string `json:"title"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatalf("decode draft-title: %v", err)
			}
			gotDraftTitle = body.Title
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"doc_42","tenant_id":"ten_1","title":"Updated Draft","format":"blocknote","representation_format":"markdown","status":"active"}`))

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	ver, err := cl.UploadDocumentVersion(ctx, "doc_42", "dv_1", "Notes.md", "md", "text/markdown", []byte("# Updated Notes\n"), "idem_save_0001")
	if err != nil {
		t.Fatalf("UploadDocumentVersion: %v", err)
	}
	if ver.ID != "dv_2" || ver.VersionNumber != 2 || ver.Filename != "Notes.md" {
		t.Fatalf("unexpected decoded version: %+v", ver)
	}
	if gotIdemKey != "idem_save_0001" {
		t.Fatalf("expected Idempotency-Key idem_save_0001, got %q", gotIdemKey)
	}
	if gotExpectedVer != "dv_1" || gotFilename != "Notes.md" || gotReprFormat != "md" || gotMediaType != "text/markdown" || gotPartCT != "text/markdown" {
		t.Fatalf("unexpected multipart fields: expected=%q filename=%q repr=%q media=%q partCT=%q", gotExpectedVer, gotFilename, gotReprFormat, gotMediaType, gotPartCT)
	}
	if string(gotContentBytes) != "# Updated Notes\n" {
		t.Fatalf("unexpected content bytes: %q", string(gotContentBytes))
	}

	// Empty / short idempotency key must auto-generate >= 8 chars and 409 Conflict must propagate as APIError.
	_, conflictErr := cl.UploadDocumentVersion(ctx, "doc_42", "dv_stale", "Notes.md", "md", "text/markdown", []byte("stale"), "")
	if len(gotIdemKey) < 8 {
		t.Fatalf("expected auto-generated Idempotency-Key len >= 8, got %q", gotIdemKey)
	}
	var apiErr *api.APIError
	if !errors.As(conflictErr, &apiErr) || apiErr.StatusCode != http.StatusConflict || !apiErr.IsConflict() {
		t.Fatalf("expected 409 conflict APIError, got %v", conflictErr)
	}

	// PATCH draft-title
	doc, err := cl.UpdateDocumentDraftTitle(ctx, "doc_42", "Updated Draft")
	if err != nil {
		t.Fatalf("UpdateDocumentDraftTitle: %v", err)
	}
	if gotDraftTitle != "Updated Draft" || doc.Title != "Updated Draft" {
		t.Fatalf("unexpected draft title update: req=%q doc=%+v", gotDraftTitle, doc)
	}
}
