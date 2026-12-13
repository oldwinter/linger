package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestPersonalWikiLintWarningsWritebackPersistenceAndGuards(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	objectRoot := t.TempDir()
	objects, err := artifactstore.NewLocalStore(objectRoot, 16<<20)
	if err != nil {
		t.Fatal(err)
	}

	original := []byte("---\n{\n  \"type\": \"Project\",\n  \"title\": \"Alpha\",\n  \"publish\": false,\n  \"generated\": {\n    \"by\": \"linger-llm-wiki/1\",\n    \"model\": \"claude-sonnet-4-6\"\n  }\n}\n---\n\n# Alpha\n\nShips May 1 and July 9.\n")
	origDigest := sha256.Sum256(original)
	origSHA := hex.EncodeToString(origDigest[:])
	origObjectKey := "object_wikilint000000000000000000000001"
	if _, _, err := objects.PutIfAbsent(ctx, origObjectKey, bytes.NewReader(original), int64(len(original)), origDigest); err != nil {
		t.Fatal(err)
	}

	_, pool := newUnifiedWikiFixture(t, `
		UPDATE agent_registrations
		SET agent_type='anotherme',receives_all_messages=true,represented_human_actor_id='actor_human_a'
		WHERE actor_id='actor_agent_a';
		UPDATE personal_wikis
		SET current_revision_id='wiki_rev_lint_1',published_generation=1,published_at=clock_timestamp()
		WHERE id='wiki_document_a';
		INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
		VALUES('doc_wiki_alpha','tenant_document_a','Alpha','markdown','actor_agent_a','agent','actor_agent_a','agent','active');
		INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
		VALUES('ver_wiki_alpha_1','tenant_document_a','doc_wiki_alpha',1,'alpha.md','markdown','text/markdown',$1,$2,$3,'wiki_page','actor_agent_a');
		UPDATE documents SET current_version_id='ver_wiki_alpha_1' WHERE id='doc_wiki_alpha';
		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role)
		VALUES('bind_wiki_alpha','tenant_document_a','doc_wiki_alpha','wiki_page','wiki_document_a','active','viewer');
		INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id)
		VALUES('wiki_document_a','tenant_document_a','projects/alpha.md','doc_wiki_alpha');
	`, int64(len(original)), origSHA, origObjectKey)

	application, err := newTestApp(ctx, config.ForTest(func(c *config.Config) {
		c.DatabaseURL = pool.Config().ConnString()
		c.TeamHubInternalToken = teamHubInternalToken
		c.ArtifactStorageRoot = objectRoot
	}), skipping(app.SkillInstall), skipping(app.PersonalWikiJobs), skipping(app.JobQueue))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)

	postWriteback := func(payload map[string]any) *httptest.ResponseRecorder {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/v0/personal-wikis/actor_human_a/lint-warnings", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+teamHubInternalToken)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		application.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. Body or publish flag mutation must be rejected with 400.
	tampered := strings.Replace(string(original), "\"publish\": false", "\"publish\": true", 1)
	if rec := postWriteback(map[string]any{
		"wiki_revision_id": "wiki_rev_lint_1",
		"updates": []map[string]any{
			{
				"page_key":                     "projects/alpha.md",
				"expected_document_version_id": "ver_wiki_alpha_1",
				"expected_sha256":              origSHA,
				"markdown":                     tampered,
			},
		},
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("publish tamper status=%d want=400 body=%s", rec.Code, rec.Body.String())
	}

	// 2. Stale wiki_revision_id must return 409 Conflict.
	withWarnings := "---\n{\n  \"type\": \"Project\",\n  \"title\": \"Alpha\",\n  \"publish\": false,\n  \"generated\": {\n    \"by\": \"linger-llm-wiki/1\",\n    \"model\": \"claude-sonnet-4-6\"\n  },\n  \"lint_warnings\": [\n    {\n      \"id\": \"lint_1\",\n      \"claim\": \"Date mismatch\",\n      \"concern\": \"May 1 vs July 9\",\n      \"source_ref\": \"projects/alpha.md:L3\",\n      \"source_line\": 3,\n      \"severity\": \"high\",\n      \"checked_by\": \"qwen3-14b (heterogeneous)\"\n    }\n  ]\n}\n---\n\n# Alpha\n\nShips May 1 and July 9.\n"
	if rec := postWriteback(map[string]any{
		"wiki_revision_id": "wiki_rev_stale",
		"updates": []map[string]any{
			{
				"page_key":                     "projects/alpha.md",
				"expected_document_version_id": "ver_wiki_alpha_1",
				"expected_sha256":              origSHA,
				"markdown":                     withWarnings,
			},
		},
	}); rec.Code != http.StatusConflict {
		t.Fatalf("stale revision status=%d want=409 body=%s", rec.Code, rec.Body.String())
	}

	// 3. Valid lint_warnings writeback persists a new Document Version and increments published_generation.
	rec := postWriteback(map[string]any{
		"wiki_revision_id": "wiki_rev_lint_1",
		"updates": []map[string]any{
			{
				"page_key":                     "projects/alpha.md",
				"expected_document_version_id": "ver_wiki_alpha_1",
				"expected_sha256":              origSHA,
				"markdown":                     withWarnings,
			},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("valid writeback status=%d want=200 body=%s", rec.Code, rec.Body.String())
	}
	var writebackResp struct {
		WikiRevisionID string   `json:"wiki_revision_id"`
		UpdatedPages   []string `json:"updated_pages"`
		SkippedPages   []string `json:"skipped_pages"`
	}
	decode(t, rec.Body.Bytes(), &writebackResp)
	if writebackResp.WikiRevisionID != "wiki_rev_lint_1" || len(writebackResp.UpdatedPages) != 1 || writebackResp.UpdatedPages[0] != "projects/alpha.md" || len(writebackResp.SkippedPages) != 0 {
		t.Fatalf("unexpected writeback response: %+v", writebackResp)
	}

	// 4. Subsequent document-revision & content read returns the new version with lint_warnings persisted.
	revReq := httptest.NewRequest(http.MethodGet, "/v0/personal-wikis/actor_human_a/document-revision", nil)
	revReq.Header.Set("Authorization", "Bearer "+teamHubInternalToken)
	revRec := httptest.NewRecorder()
	application.Handler().ServeHTTP(revRec, revReq)
	if revRec.Code != http.StatusOK {
		t.Fatalf("document-revision status=%d body=%s", revRec.Code, revRec.Body.String())
	}
	var rev struct {
		WikiRevisionID string `json:"wiki_revision_id"`
		Pages          []struct {
			PageKey           string `json:"page_key"`
			DocumentID        string `json:"document_id"`
			DocumentVersionID string `json:"document_version_id"`
		} `json:"pages"`
	}
	decode(t, revRec.Body.Bytes(), &rev)
	if len(rev.Pages) != 1 || rev.Pages[0].DocumentVersionID == "ver_wiki_alpha_1" {
		t.Fatalf("expected updated document_version_id, got %+v", rev)
	}

	dlReq := httptest.NewRequest(
		http.MethodGet,
		"/v0/personal-wikis/actor_human_a/document-revisions/"+rev.WikiRevisionID+"/documents/"+rev.Pages[0].DocumentID+"/versions/"+rev.Pages[0].DocumentVersionID+"/content",
		nil,
	)
	dlReq.Header.Set("Authorization", "Bearer "+teamHubInternalToken)
	dlRec := httptest.NewRecorder()
	application.Handler().ServeHTTP(dlRec, dlReq)
	if dlRec.Code != http.StatusOK || dlRec.Body.String() != withWarnings {
		t.Fatalf("downloaded content mismatch status=%d body=%q", dlRec.Code, dlRec.Body.String())
	}

	var generation int64
	if err := pool.QueryRow(ctx, `SELECT published_generation FROM personal_wikis WHERE id='wiki_document_a'`).Scan(&generation); err != nil || generation != 2 {
		t.Fatalf("expected published_generation=2, got %d err=%v", generation, err)
	}

	// 5. Re-sending with the old expected_document_version_id skips cleanly instead of overwriting.
	stalePageRec := postWriteback(map[string]any{
		"wiki_revision_id": "wiki_rev_lint_1",
		"updates": []map[string]any{
			{
				"page_key":                     "projects/alpha.md",
				"expected_document_version_id": "ver_wiki_alpha_1",
				"expected_sha256":              origSHA,
				"markdown":                     withWarnings,
			},
		},
	})
	if stalePageRec.Code != http.StatusOK {
		t.Fatalf("stale page version status=%d body=%s", stalePageRec.Code, stalePageRec.Body.String())
	}
	var skippedResp struct {
		UpdatedPages []string `json:"updated_pages"`
		SkippedPages []string `json:"skipped_pages"`
	}
	decode(t, stalePageRec.Body.Bytes(), &skippedResp)
	if len(skippedResp.UpdatedPages) != 0 || len(skippedResp.SkippedPages) != 1 || skippedResp.SkippedPages[0] != "projects/alpha.md" {
		t.Fatalf("expected stale page version to be skipped, got %+v", skippedResp)
	}
}
