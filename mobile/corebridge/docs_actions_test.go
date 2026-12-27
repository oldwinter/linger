package corebridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func startAuthenticatedDocsRuntime(t *testing.T) (*Runtime, *testutil.FakeServer, string, string) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	dataDir := t.TempDir()
	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  dataDir,
		CacheDir: cacheDir,
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt, srv, dataDir, cacheDir
}

func dispatchDocsJSON(t *testing.T, rt *Runtime, typ string, payload any) (ActionResponse, []byte, error) {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		rawPayload, _ = json.Marshal(payload)
	}
	req, _ := json.Marshal(ActionRequest{ID: typ, Type: typ, Payload: rawPayload})
	rawResp, err := rt.Dispatch(req)
	var env ActionResponse
	if uErr := json.Unmarshal(rawResp, &env); uErr != nil {
		t.Fatalf("%s: unmarshal response: %v (%s)", typ, uErr, string(rawResp))
	}
	return env, rawResp, err
}

type fakeDocsDetailClient struct {
	doc         api.Document
	docErr      error
	content     []byte
	contentType string
	contentErr  error
	versions    []api.DocumentVersion
	versionsErr error
	history     api.DocumentHistoryPage
	historyErr  error
	comments    []api.DocumentCommentThread
	commentsErr error
}

func (f *fakeDocsDetailClient) GetDocument(_ context.Context, _ string) (api.Document, error) {
	return f.doc, f.docErr
}

func (f *fakeDocsDetailClient) DownloadLatestDocument(_ context.Context, _ string) ([]byte, string, error) {
	return f.content, f.contentType, f.contentErr
}

func (f *fakeDocsDetailClient) ListDocumentVersions(_ context.Context, _ string) ([]api.DocumentVersion, error) {
	return f.versions, f.versionsErr
}

func (f *fakeDocsDetailClient) ListDocumentHistory(_ context.Context, _ string, _ int) (api.DocumentHistoryPage, error) {
	return f.history, f.historyErr
}

func (f *fakeDocsDetailClient) ListDocumentCommentThreads(_ context.Context, _ string) ([]api.DocumentCommentThread, error) {
	return f.comments, f.commentsErr
}

func TestFetchDocDetailConcurrentlyReportsPartialErrors(t *testing.T) {
	t.Parallel()
	client := &fakeDocsDetailClient{
		doc: api.Document{
			ID: "doc_1", Title: "Guide.md", Format: "markdown", RepresentationFormat: "markdown", Status: "active",
		},
		content:     []byte("# Hello\n\nBody text"),
		contentType: "text/markdown; charset=utf-8",
		versions: []api.DocumentVersion{
			{ID: "dv_1", DocumentID: "doc_1", VersionNumber: 1, Filename: "Guide.md", MediaType: "text/markdown"},
		},
		historyErr:  errors.New("history unavailable"),
		commentsErr: errors.New("comments timeout"),
	}
	cached := ""
	got := fetchDocDetailConcurrently(t.Context(), client, state.Snapshot{}, func(_, _, _ string, _ []byte) (string, error) {
		cached = "/tmp/cache/doc_1.md"
		return cached, nil
	}, "doc_1")

	if got.Document == nil || got.Document.Title != "Guide.md" {
		t.Fatalf("expected resolved document, got %+v", got.Document)
	}
	if got.Content == nil || got.Content.Kind != "markdown" || got.Content.LocalPath != cached || !strings.Contains(got.Content.Text, "# Hello") {
		t.Fatalf("unexpected content: %+v", got.Content)
	}
	if len(got.Versions) != 1 || got.Versions[0].ID != "dv_1" {
		t.Fatalf("expected 1 version, got %+v", got.Versions)
	}
	if got.Errors.History == "" || got.Errors.Comments == "" {
		t.Fatalf("expected partial errors for history & comments, got %+v", got.Errors)
	}
	if got.Errors.Document != "" || got.Errors.Content != "" || got.Errors.Versions != "" {
		t.Fatalf("unexpected non-failing section errors: %+v", got.Errors)
	}
	if got.History == nil || got.Comments == nil {
		t.Fatalf("expected non-nil empty slices on partial failure")
	}
}

func TestValidateDocPreviewURLSecurityPolicy(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		preview   string
		host      string
		allowHTTP bool
		wantOK    bool
	}{
		{"same https origin", "https://hub.example.com/v0/document-previews/tok/index.html", "https://hub.example.com", false, true},
		{"explicit default 443", "https://hub.example.com:443/v0/document-previews/tok/index.html", "https://hub.example.com", false, true},
		{"same http when allowed", "http://127.0.0.1:8080/v0/document-previews/tok/index.html", "http://127.0.0.1:8080", true, true},
		{"plain http blocked under tls", "http://hub.example.com/v0/document-previews/tok/index.html", "http://hub.example.com", false, false},
		{"different host blocked", "https://evil.example.com/v0/document-previews/tok/index.html", "https://hub.example.com", false, false},
		{"different port blocked", "https://hub.example.com:9443/v0/document-previews/tok/index.html", "https://hub.example.com", false, false},
		{"javascript scheme blocked", "javascript:alert(1)", "https://hub.example.com", true, false},
		{"file scheme blocked", "file:///etc/passwd", "https://hub.example.com", true, false},
		{"data scheme blocked", "data:text/html,<h1>x</h1>", "https://hub.example.com", true, false},
		{"linger scheme blocked", "linger://room/r1", "https://hub.example.com", true, false},
		{"empty blocked", "", "https://hub.example.com", true, false},
		{"userinfo credentials blocked", "https://attacker:secret@hub.example.com/v0/preview/1", "https://hub.example.com", false, false},
		{"userinfo empty user blocked", "https://@hub.example.com/v0/preview/1", "https://hub.example.com", false, false},
		{"empty hostBaseURL fails closed on external url", "https://evil.attacker.invalid/phish", "", false, false},
		{"whitespace hostBaseURL fails closed", "https://hub.example.com/v0/preview/1", "   ", false, false},
		{"hostBaseURL with userinfo blocked", "https://hub.example.com/v0/preview/1", "https://user:pass@hub.example.com", false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateDocPreviewURL(tc.preview, tc.host, tc.allowHTTP)
			if tc.wantOK && err != nil {
				t.Fatalf("expected ok, got err: %v", err)
			}
			if !tc.wantOK && err == nil {
				t.Fatalf("expected error for %q, got nil", tc.preview)
			}
		})
	}
}

func TestClassifyDocKind(t *testing.T) {
	t.Parallel()
	if got := classifyDocKind(api.Document{Title: "notes.md", Format: "markdown"}, "notes.md", "text/markdown", []byte("# hi")); got != "markdown" {
		t.Fatalf("markdown got %q", got)
	}
	if got := classifyDocKind(api.Document{Title: "main.go", Format: "code"}, "main.go", "text/plain", []byte("package main")); got != "code" {
		t.Fatalf("code got %q", got)
	}
	if got := classifyDocKind(api.Document{Title: "logo.svg"}, "logo.svg", "image/svg+xml", []byte("<svg></svg>")); got != "code" {
		t.Fatalf("svg should classify as code not raster image, got %q", got)
	}
	if got := classifyDocKind(api.Document{Title: "photo.png"}, "photo.png", "image/png", generateDemoSwatchPNG()); got != "image" {
		t.Fatalf("png got %q", got)
	}
	if got := classifyDocKind(api.Document{Title: "report.html", Format: "html"}, "report.html", "text/html", []byte("<h1>hi</h1>")); got != "html" {
		t.Fatalf("html got %q", got)
	}
	if got := classifyDocKind(api.Document{Title: "archive.bin"}, "archive.bin", "application/octet-stream", []byte{0x00, 0xFF, 0x01, 0xFE}); got != "binary" {
		t.Fatalf("binary got %q", got)
	}
}

func TestDocsActionsEndToEndAgainstFakeServer(t *testing.T) {
	t.Parallel()
	rt, srv, _, cacheDir := startAuthenticatedDocsRuntime(t)

	// 1. docs.tree (my, shared, room, invalid)
	env, raw, err := dispatchDocsJSON(t, rt, "docs.tree", map[string]any{"view": "my"})
	if err != nil || !env.OK {
		t.Fatalf("docs.tree(my): %v (%s)", err, string(raw))
	}
	var myTreeResp struct {
		Data DocsTreeDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &myTreeResp); err != nil {
		t.Fatalf("unmarshal my tree: %v", err)
	}
	if myTreeResp.Data.View != "my" || len(myTreeResp.Data.Nodes) < 3 {
		t.Fatalf("expected seeded my tree nodes, got %+v", myTreeResp.Data)
	}

	env, raw, err = dispatchDocsJSON(t, rt, "docs.tree", map[string]any{"view": "shared"})
	if err != nil || !env.OK {
		t.Fatalf("docs.tree(shared): %v (%s)", err, string(raw))
	}
	var sharedTreeResp struct {
		Data DocsTreeDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &sharedTreeResp)
	if len(sharedTreeResp.Data.Nodes) == 0 {
		t.Fatalf("expected seeded shared tree nodes, got %+v", sharedTreeResp.Data)
	}

	env, raw, err = dispatchDocsJSON(t, rt, "docs.tree", map[string]any{"view": "room", "room_id": "room_1"})
	if err != nil || !env.OK {
		t.Fatalf("docs.tree(room): %v (%s)", err, string(raw))
	}
	var roomTreeResp struct {
		Data DocsTreeDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &roomTreeResp)
	if len(roomTreeResp.Data.Documents) < 2 {
		t.Fatalf("expected room_1 documents, got %+v", roomTreeResp.Data)
	}

	if env, _, _ := dispatchDocsJSON(t, rt, "docs.tree", map[string]any{"view": "room"}); env.OK || env.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for view=room without room_id, got %+v", env)
	}

	// 2. docs.get on markdown, code, and html docs
	env, raw, err = dispatchDocsJSON(t, rt, "docs.get", map[string]any{"doc_id": "doc_1"})
	if err != nil || !env.OK {
		t.Fatalf("docs.get(doc_1): %v (%s)", err, string(raw))
	}
	var doc1Resp struct {
		Data DocDetailDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &doc1Resp); err != nil {
		t.Fatalf("unmarshal doc_1: %v", err)
	}
	if doc1Resp.Data.Document == nil || doc1Resp.Data.Document.Title != "Mobile Architecture.md" {
		t.Fatalf("unexpected doc_1 metadata: %+v", doc1Resp.Data.Document)
	}
	if doc1Resp.Data.Content == nil || doc1Resp.Data.Content.Kind != "markdown" || doc1Resp.Data.Content.Text == "" || doc1Resp.Data.Content.LocalPath == "" {
		t.Fatalf("unexpected doc_1 content: %+v", doc1Resp.Data.Content)
	}
	if _, statErr := os.Stat(doc1Resp.Data.Content.LocalPath); statErr != nil {
		t.Fatalf("expected cached local file for doc_1: %v", statErr)
	}
	if len(doc1Resp.Data.Versions) == 0 || len(doc1Resp.Data.History) == 0 || len(doc1Resp.Data.Comments) == 0 {
		t.Fatalf("expected versions, history, and comments on doc_1: %+v", doc1Resp.Data)
	}

	// 3. docs.versionContent
	env, raw, err = dispatchDocsJSON(t, rt, "docs.versionContent", map[string]any{
		"doc_id":     "doc_2",
		"version_id": "dv_2",
		"filename":   "main.go",
		"format":     "code",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.versionContent: %v (%s)", err, string(raw))
	}
	var verResp struct {
		Data struct {
			VersionID string        `json:"version_id"`
			Content   DocContentDTO `json:"content"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &verResp)
	if verResp.Data.VersionID != "dv_2" || verResp.Data.Content.Kind != "code" || !strings.Contains(verResp.Data.Content.Text, "package main") {
		t.Fatalf("unexpected versionContent: %+v", verResp.Data)
	}

	// 4. docs.restoreHistory
	env, raw, err = dispatchDocsJSON(t, rt, "docs.restoreHistory", map[string]any{
		"doc_id":           "doc_1",
		"history_entry_id": "dh_1",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.restoreHistory: %v (%s)", err, string(raw))
	}

	// 5. docs.comments.create, reply, setResolved
	env, raw, err = dispatchDocsJSON(t, rt, "docs.comments.create", map[string]any{
		"doc_id": "doc_1",
		"body":   "Check Android FileProvider path.",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.comments.create: %v (%s)", err, string(raw))
	}
	var createThreadResp struct {
		Data struct {
			Thread api.DocumentCommentThread `json:"thread"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &createThreadResp)
	threadID := createThreadResp.Data.Thread.ID
	if threadID == "" || len(createThreadResp.Data.Thread.Comments) != 1 {
		t.Fatalf("unexpected created thread: %+v", createThreadResp.Data.Thread)
	}

	env, raw, err = dispatchDocsJSON(t, rt, "docs.comments.reply", map[string]any{
		"thread_id": threadID,
		"body":      "Verified under linger-core/shares.",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.comments.reply: %v (%s)", err, string(raw))
	}

	env, raw, err = dispatchDocsJSON(t, rt, "docs.comments.setResolved", map[string]any{
		"thread_id": threadID,
		"resolved":  true,
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.comments.setResolved: %v (%s)", err, string(raw))
	}
	var resolveResp struct {
		Data struct {
			Thread api.DocumentCommentThread `json:"thread"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &resolveResp)
	if !resolveResp.Data.Thread.Resolved {
		t.Fatalf("expected resolved thread, got %+v", resolveResp.Data.Thread)
	}

	// 6. docs.previewSession for HTML doc
	env, raw, err = dispatchDocsJSON(t, rt, "docs.previewSession", map[string]any{
		"doc_id":     "doc_3",
		"version_id": "dv_3",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.previewSession: %v (%s)", err, string(raw))
	}
	var prevResp struct {
		Data DocPreviewSessionDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &prevResp)
	if !strings.HasPrefix(prevResp.Data.PreviewURL, srv.URL) || !strings.Contains(prevResp.Data.HTML, "<h1>Preview</h1>") {
		t.Fatalf("unexpected previewSession: %+v", prevResp.Data)
	}

	// 7. docs.create, docs.update, docs.delete
	env, raw, err = dispatchDocsJSON(t, rt, "docs.create", map[string]any{
		"title":                 "Sprint Notes.md",
		"parent_id":             "fold_1",
		"representation_format": "markdown",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.create: %v (%s)", err, string(raw))
	}
	var createDocResp struct {
		Data struct {
			Document api.Document `json:"document"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &createDocResp)
	createdID := createDocResp.Data.Document.ID
	if createdID == "" || createDocResp.Data.Document.Title != "Sprint Notes.md" {
		t.Fatalf("unexpected created document: %+v", createDocResp.Data.Document)
	}

	env, raw, err = dispatchDocsJSON(t, rt, "docs.update", map[string]any{
		"doc_id": createdID,
		"title":  "Sprint Notes Final.md",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.update: %v (%s)", err, string(raw))
	}
	var updateDocResp struct {
		Data struct {
			Document api.Document `json:"document"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &updateDocResp)
	if updateDocResp.Data.Document.Title != "Sprint Notes Final.md" {
		t.Fatalf("expected renamed title, got %+v", updateDocResp.Data.Document)
	}

	env, raw, err = dispatchDocsJSON(t, rt, "docs.delete", map[string]any{"doc_id": createdID})
	if err != nil || !env.OK {
		t.Fatalf("docs.delete: %v (%s)", err, string(raw))
	}

	// 8. docs.upload happy path + confinement / symlink / size / regular-file guards
	uploadDir := filepath.Join(cacheDir, "uploads")
	if err := os.MkdirAll(uploadDir, 0o700); err != nil {
		t.Fatalf("mkdir uploads: %v", err)
	}
	imgBytes := generateDemoSwatchPNG()
	stagedImg := filepath.Join(uploadDir, "diagram.png")
	if err := os.WriteFile(stagedImg, imgBytes, 0o600); err != nil {
		t.Fatalf("write staged image: %v", err)
	}
	env, raw, err = dispatchDocsJSON(t, rt, "docs.upload", map[string]any{
		"path":       stagedImg,
		"filename":   "diagram.png",
		"media_type": "image/png",
		"parent_id":  "fold_1",
	})
	if err != nil || !env.OK {
		t.Fatalf("docs.upload: %v (%s)", err, string(raw))
	}
	var upResp struct {
		Data struct {
			Document api.Document `json:"document"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &upResp)
	if upResp.Data.Document.ID == "" || upResp.Data.Document.Title != "diagram.png" {
		t.Fatalf("unexpected uploaded document: %+v", upResp.Data.Document)
	}

	// Fetch the uploaded image via docs.get and verify image kind + local cached file
	env, raw, err = dispatchDocsJSON(t, rt, "docs.get", map[string]any{"doc_id": upResp.Data.Document.ID})
	if err != nil || !env.OK {
		t.Fatalf("docs.get uploaded image: %v (%s)", err, string(raw))
	}
	var imgDetailResp struct {
		Data DocDetailDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &imgDetailResp)
	if imgDetailResp.Data.Content == nil || imgDetailResp.Data.Content.Kind != "image" || imgDetailResp.Data.Content.LocalPath == "" || imgDetailResp.Data.Content.Text != "" {
		t.Fatalf("unexpected uploaded image content: %+v", imgDetailResp.Data.Content)
	}
	cachedBytes, rErr := os.ReadFile(imgDetailResp.Data.Content.LocalPath)
	if rErr != nil || !bytes.Equal(cachedBytes, imgBytes) {
		t.Fatalf("cached image bytes mismatch: err=%v len=%d", rErr, len(cachedBytes))
	}

	// Guard: outside cache_dir/data_dir rejected
	outsideFile := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outsideFile, []byte("secret"), 0o600)
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.upload", map[string]any{"path": outsideFile}); env.OK || env.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for outside file, got %+v", env)
	}

	// Guard: symlink escaping cache_dir rejected
	symlinkPath := filepath.Join(uploadDir, "escape.txt")
	if err := os.Symlink(outsideFile, symlinkPath); err == nil {
		if env, _, _ := dispatchDocsJSON(t, rt, "docs.upload", map[string]any{"path": symlinkPath}); env.OK || env.Code != "INVALID_PATH" {
			t.Fatalf("expected INVALID_PATH for escaping symlink, got %+v", env)
		}
	}

	// Guard: directory (non-regular file) rejected
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.upload", map[string]any{"path": uploadDir}); env.OK || env.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for directory upload, got %+v", env)
	}

	// Guard: empty file rejected
	emptyFile := filepath.Join(uploadDir, "empty.txt")
	_ = os.WriteFile(emptyFile, nil, 0o600)
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.upload", map[string]any{"path": emptyFile}); env.OK || env.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for empty file, got %+v", env)
	}
}

func TestDocsActionsDemoModeFullFlow(t *testing.T) {
	t.Parallel()
	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: cacheDir,
		Platform: "android",
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions demo: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	// Tree views: my, shared, room
	env, raw, err := dispatchDocsJSON(t, rt, "docs.tree", map[string]any{"view": "my"})
	if err != nil || !env.OK {
		t.Fatalf("demo docs.tree(my): %v (%s)", err, string(raw))
	}
	var myResp struct {
		Data DocsTreeDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &myResp)
	if !myResp.Data.Demo || len(myResp.Data.Nodes) < 4 {
		t.Fatalf("unexpected demo my tree: %+v", myResp.Data)
	}

	// Room Inspector demo doc opens cleanly
	env, raw, err = dispatchDocsJSON(t, rt, "docs.get", map[string]any{"doc_id": "doc_demo_room_acme"})
	if err != nil || !env.OK {
		t.Fatalf("demo docs.get(doc_demo_room_acme): %v (%s)", err, string(raw))
	}

	// Demo image doc caches a valid PNG on disk
	env, raw, err = dispatchDocsJSON(t, rt, "docs.get", map[string]any{"doc_id": "doc_demo_swatch"})
	if err != nil || !env.OK {
		t.Fatalf("demo docs.get(doc_demo_swatch): %v (%s)", err, string(raw))
	}
	var imgResp struct {
		Data DocDetailDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &imgResp)
	if imgResp.Data.Content == nil || imgResp.Data.Content.Kind != "image" || imgResp.Data.Content.LocalPath == "" {
		t.Fatalf("expected cached demo image, got %+v", imgResp.Data.Content)
	}

	// Demo version content, history restore, comments, previewSession
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.versionContent", map[string]any{"doc_id": "doc_demo_arch", "version_id": "dv_demo_arch_1"}); !env.OK {
		t.Fatalf("demo versionContent failed: %+v", env)
	}
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.restoreHistory", map[string]any{"doc_id": "doc_demo_arch", "history_entry_id": "dh_demo_arch_1"}); !env.OK {
		t.Fatalf("demo restoreHistory failed: %+v", env)
	}
	env, raw, _ = dispatchDocsJSON(t, rt, "docs.comments.create", map[string]any{"doc_id": "doc_demo_arch", "body": "Demo note"})
	if !env.OK {
		t.Fatalf("demo comments.create failed: %+v", env)
	}
	var thResp struct {
		Data struct {
			Thread api.DocumentCommentThread `json:"thread"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &thResp)
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.comments.reply", map[string]any{"thread_id": thResp.Data.Thread.ID, "body": "Reply"}); !env.OK {
		t.Fatalf("demo comments.reply failed: %+v", env)
	}
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.comments.setResolved", map[string]any{"thread_id": thResp.Data.Thread.ID, "resolved": true}); !env.OK {
		t.Fatalf("demo comments.setResolved failed: %+v", env)
	}
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.previewSession", map[string]any{"doc_id": "doc_demo_report", "version_id": "dv_demo_report_1"}); !env.OK {
		t.Fatalf("demo previewSession failed: %+v", env)
	}

	// Demo create, rename, upload, delete
	env, raw, _ = dispatchDocsJSON(t, rt, "docs.create", map[string]any{"title": "New Demo Note.md"})
	if !env.OK {
		t.Fatalf("demo docs.create failed: %+v", env)
	}
	var created struct {
		Data struct {
			Document api.Document `json:"document"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &created)
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.update", map[string]any{"doc_id": created.Data.Document.ID, "title": "Renamed Demo.md"}); !env.OK {
		t.Fatalf("demo docs.update failed: %+v", env)
	}
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.delete", map[string]any{"doc_id": created.Data.Document.ID}); !env.OK {
		t.Fatalf("demo docs.delete failed: %+v", env)
	}

	staged := filepath.Join(cacheDir, "demo-upload.md")
	_ = os.WriteFile(staged, []byte("# Uploaded"), 0o600)
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.upload", map[string]any{"path": staged, "filename": "demo-upload.md"}); !env.OK {
		t.Fatalf("demo docs.upload failed: %+v", env)
	}

	// Demo seeded Markdown & code docs expose current_version_id and support saveContent + optimistic concurrency
	env, raw, err = dispatchDocsJSON(t, rt, "docs.get", map[string]any{"doc_id": "doc_demo_arch"})
	if err != nil || !env.OK {
		t.Fatalf("demo docs.get(doc_demo_arch): %v (%s)", err, string(raw))
	}
	var archDetail struct {
		Data DocDetailDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &archDetail)
	if archDetail.Data.CurrentVersionID != "dv_demo_arch_2" {
		t.Fatalf("expected seeded current_version_id dv_demo_arch_2, got %q", archDetail.Data.CurrentVersionID)
	}

	env, raw, err = dispatchDocsJSON(t, rt, "docs.saveContent", map[string]any{
		"doc_id":                      "doc_demo_arch",
		"content":                     "# Updated Mobile Architecture\n\nSaved from demo editor.\n",
		"expected_current_version_id": "dv_demo_arch_2",
	})
	if err != nil || !env.OK {
		t.Fatalf("demo docs.saveContent: %v (%s)", err, string(raw))
	}
	var saveResp struct {
		Data struct {
			Document api.Document        `json:"document"`
			Version  api.DocumentVersion `json:"version"`
			Content  DocContentDTO       `json:"content"`
			Demo     bool                `json:"demo"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &saveResp)
	if !saveResp.Data.Demo || saveResp.Data.Version.VersionNumber != 3 || saveResp.Data.Version.ID == "" || saveResp.Data.Version.ID == "dv_demo_arch_2" {
		t.Fatalf("unexpected demo saveContent version: %+v", saveResp.Data)
	}
	if !strings.Contains(saveResp.Data.Content.Text, "Saved from demo editor.") {
		t.Fatalf("unexpected demo saveContent body: %+v", saveResp.Data.Content)
	}

	// Re-saving with stale expected_current_version_id returns VERSION_CONFLICT
	if env, _, _ := dispatchDocsJSON(t, rt, "docs.saveContent", map[string]any{
		"doc_id":                      "doc_demo_arch",
		"content":                     "# Stale edit",
		"expected_current_version_id": "dv_demo_arch_2",
	}); env.OK || env.Code != "VERSION_CONFLICT" {
		t.Fatalf("expected VERSION_CONFLICT on stale demo save, got %+v", env)
	}

	// Demo editable_file create appends .md, stores initial_content, and is immediately editable
	env, raw, err = dispatchDocsJSON(t, rt, "docs.create", map[string]any{
		"title":           "Field Notes",
		"initial_content": "# Field Notes\n\nInitial body.\n",
		"editable_file":   true,
	})
	if err != nil || !env.OK {
		t.Fatalf("demo editable docs.create: %v (%s)", err, string(raw))
	}
	var createdEditable struct {
		Data struct {
			Document api.Document `json:"document"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw, &createdEditable)
	if createdEditable.Data.Document.Title != "Field Notes.md" {
		t.Fatalf("expected .md suffix on editable demo create, got %+v", createdEditable.Data.Document)
	}
	env, raw, _ = dispatchDocsJSON(t, rt, "docs.get", map[string]any{"doc_id": createdEditable.Data.Document.ID})
	var editableDetail struct {
		Data DocDetailDTO `json:"data"`
	}
	_ = json.Unmarshal(raw, &editableDetail)
	if editableDetail.Data.CurrentVersionID == "" || !strings.Contains(editableDetail.Data.Content.Text, "Initial body.") {
		t.Fatalf("expected initial_content and current_version_id, got %+v", editableDetail.Data)
	}
}

func TestDocsSaveContentAndEditableCreateConnected(t *testing.T) {
	t.Parallel()
	baseSrv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(baseSrv.Close)
	baseSrv.SeedAllFixtures()

	targetURL, err := url.Parse(baseSrv.URL)
	if err != nil {
		t.Fatalf("parse base URL: %v", err)
	}
	proxy := httputil.NewSingleHostReverseProxy(targetURL)

	var (
		mu             sync.Mutex
		currentVerID   = "dv_1"
		currentVerNum  = 1
		lastIdemKey    string
		lastReprFormat string
		lastUploadRepr string
		lastUploadName string
		lastUploadBody string
	)

	wrapper := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v0/documents/") && strings.HasSuffix(r.URL.Path, "/versions"):
			docID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v0/documents/"), "/versions")
			idemKey := r.Header.Get("Idempotency-Key")
			if len(idemKey) < 8 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"code":"INVALID_REQUEST","message":"Idempotency-Key must be at least 8 characters"}`))
				return
			}
			if err := r.ParseMultipartForm(4 << 20); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			expectedVer := r.FormValue("expected_current_version_id")
			filename := r.FormValue("filename")
			repr := r.FormValue("representation_format")
			mediaType := r.FormValue("media_type")
			f, _, err := r.FormFile("content")
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			body, _ := io.ReadAll(f)
			_ = f.Close()

			mu.Lock()
			lastIdemKey = idemKey
			lastReprFormat = repr
			if expectedVer != currentVerID {
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"code":"DOCUMENT_VERSION_CONFLICT","message":"Document current Version changed"}`))
				return
			}
			currentVerNum++
			newVerID := "dv_saved_2"
			currentVerID = newVerID
			ver := api.DocumentVersion{
				ID:                   newVerID,
				DocumentID:           docID,
				VersionNumber:        currentVerNum,
				Filename:             filename,
				RepresentationFormat: repr,
				MediaType:            mediaType,
				SizeBytes:            int64(len(body)),
				Source:               "replacement_upload",
				CreatedAt:            time.Now().UTC(),
			}
			mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(ver)
			return

		case r.Method == http.MethodGet && r.URL.Path == "/v0/documents/doc_blocknote":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"doc_blocknote","tenant_id":"ten_1","title":"Live Spec","format":"blocknote","representation_format":"markdown","status":"active","can_edit_native_content":true}`))
			return

		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/documents/uploads"):
			rawBody, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(rawBody))
			reqClone := r.Clone(r.Context())
			reqClone.Body = io.NopCloser(bytes.NewReader(rawBody))
			if err := reqClone.ParseMultipartForm(4 << 20); err == nil {
				mu.Lock()
				lastUploadName = reqClone.FormValue("filename")
				lastUploadRepr = reqClone.FormValue("representation_format")
				if f, _, fErr := reqClone.FormFile("content"); fErr == nil {
					b, _ := io.ReadAll(f)
					lastUploadBody = string(b)
					_ = f.Close()
				}
				mu.Unlock()
			}
			proxy.ServeHTTP(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(wrapper.Close)

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              wrapper.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	// 1. Connected docs.saveContent happy path
	env, raw, err := dispatchDocsJSON(t, rt, "docs.saveContent", map[string]any{
		"doc_id":                      "doc_1",
		"content":                     "# Mobile Architecture\n\nUpdated via mobile editor.\n",
		"expected_current_version_id": "dv_1",
		"filename":                    "Mobile Architecture.md",
		"representation_format":       "markdown",
		"media_type":                  "text/markdown",
	})
	if err != nil || !env.OK {
		t.Fatalf("connected docs.saveContent: %v (%s)", err, string(raw))
	}
	var saveResp struct {
		Data struct {
			Document api.Document        `json:"document"`
			Version  api.DocumentVersion `json:"version"`
			Content  DocContentDTO       `json:"content"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &saveResp); err != nil {
		t.Fatalf("unmarshal saveContent: %v", err)
	}
	if saveResp.Data.Version.ID != "dv_saved_2" || saveResp.Data.Version.VersionNumber != 2 {
		t.Fatalf("unexpected saved version: %+v", saveResp.Data.Version)
	}
	if saveResp.Data.Content.Kind != "markdown" || !strings.Contains(saveResp.Data.Content.Text, "Updated via mobile editor.") {
		t.Fatalf("unexpected saved content DTO: %+v", saveResp.Data.Content)
	}
	mu.Lock()
	gotIdem, gotRepr := lastIdemKey, lastReprFormat
	mu.Unlock()
	if len(gotIdem) < 8 || gotRepr != "markdown" {
		t.Fatalf("unexpected upload headers/fields: idem=%q repr=%q", gotIdem, gotRepr)
	}

	// 2. Stale expected_current_version_id -> HTTP 409 -> VERSION_CONFLICT
	env, _, _ = dispatchDocsJSON(t, rt, "docs.saveContent", map[string]any{
		"doc_id":                      "doc_1",
		"content":                     "# Conflicting edit",
		"expected_current_version_id": "dv_1",
		"filename":                    "Mobile Architecture.md",
		"representation_format":       "markdown",
		"media_type":                  "text/markdown",
	})
	if env.OK || env.Code != "VERSION_CONFLICT" {
		t.Fatalf("expected VERSION_CONFLICT on 409, got %+v", env)
	}

	// 3. BlockNote doc -> EDIT_UNSUPPORTED
	env, _, _ = dispatchDocsJSON(t, rt, "docs.saveContent", map[string]any{
		"doc_id":  "doc_blocknote",
		"content": "# Cannot overwrite collaborative doc",
	})
	if env.OK || env.Code != "EDIT_UNSUPPORTED" {
		t.Fatalf("expected EDIT_UNSUPPORTED for blocknote doc, got %+v", env)
	}

	// 4. Connected docs.create with editable_file=true uploads ordinary .md file
	env, raw, err = dispatchDocsJSON(t, rt, "docs.create", map[string]any{
		"title":           "Quick Scratchpad",
		"initial_content": "# Quick Scratchpad\n\nHello mobile!\n",
		"editable_file":   true,
	})
	if err != nil || !env.OK {
		t.Fatalf("connected editable docs.create: %v (%s)", err, string(raw))
	}
	mu.Lock()
	upName, upRepr, upBody := lastUploadName, lastUploadRepr, lastUploadBody
	mu.Unlock()
	if upName != "Quick Scratchpad.md" || upRepr != "md" || !strings.Contains(upBody, "Hello mobile!") {
		t.Fatalf("unexpected editable upload: name=%q repr=%q body=%q", upName, upRepr, upBody)
	}
}
