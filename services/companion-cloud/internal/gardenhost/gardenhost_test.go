package gardenhost

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

type fakeTXTResolver struct {
	records map[string][]string
}

func (f fakeTXTResolver) LookupTXT(_ context.Context, name string) ([]string, error) {
	recs, ok := f.records[strings.ToLower(name)]
	if !ok {
		return nil, errors.New("nxdomain")
	}
	return recs, nil
}

func setupGardenTestEnv(t *testing.T, mode string) (*Service, *auth.Service, *storage.DB) {
	t.Helper()
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	blobs, err := storage.NewLocalBlobStore(filepath.Join(t.TempDir(), "blobs"))
	if err != nil {
		t.Fatalf("new blob store: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.Mode = mode
	authSvc := auth.NewService(db, cfg)
	gardenSvc := NewService(db, blobs, cfg, fakeTXTResolver{records: map[string][]string{}})
	return gardenSvc, authSvc, db
}

func TestGardenPublishPathTraversalCSPDNSTXTCustomDomainAndUnpublish(t *testing.T) {
	ctx := context.Background()
	gardenSvc, authSvc, db := setupGardenTestEnv(t, config.ModeCloud)

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "gardener@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	// Free plan has max_gardens = 0 -> publishing fails with ErrPlanUpgradeRequired.
	_, err = gardenSvc.Publish(ctx, reg.User.ID, config.PlanFree, "my-notes", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>v1</h1>"))},
		},
	})
	if !errors.Is(err, ErrPlanUpgradeRequired) {
		t.Fatalf("expected ErrPlanUpgradeRequired on free plan, got %v", err)
	}

	// Upgrade user to companion_pro.
	if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
		t.Fatalf("upgrade plan: %v", err)
	}

	// Reject path traversal during publish.
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "my-notes", PublishRequest{
		Version: "bad",
		Files: []PublishFile{
			{Path: "../etc/passwd", ContentBase64: base64.StdEncoding.EncodeToString([]byte("nope"))},
		},
	}); !errors.Is(err, ErrInvalidAssetPath) {
		t.Fatalf("expected ErrInvalidAssetPath for traversal path, got %v", err)
	}

	// Publish v1 and v2.
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "my-notes", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>Garden V1</h1>"))},
			{Path: "posts/hello.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<p>Hello World</p>"))},
		},
	}); err != nil {
		t.Fatalf("publish v1: %v", err)
	}
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "my-notes", PublishRequest{
		Version: "v2",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>Garden V2</h1>"))},
		},
	}); err != nil {
		t.Fatalf("publish v2: %v", err)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	handler := gardenSvc.WrapCustomDomain(mux)
	srv := httptest.NewServer(handler)
	defer srv.Close()

	// Serve /g/my-notes/ -> v2 + strict CSP and nosniff headers.
	resp, err := http.Get(srv.URL + "/g/my-notes/")
	if err != nil {
		t.Fatalf("GET /g/my-notes/: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "<h1>Garden V2</h1>" {
		t.Fatalf("unexpected v2 response: status=%d body=%q", resp.StatusCode, body)
	}
	if resp.Header.Get("Content-Security-Policy") != StrictGardenCSP {
		t.Fatalf("missing strict CSP header: %q", resp.Header.Get("Content-Security-Policy"))
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header: %q", resp.Header.Get("X-Content-Type-Options"))
	}

	// Path traversal probes must be rejected (400 or 404, never 200).
	for _, probe := range []string{
		"/g/my-notes/%2e%2e/secret",
		"/g/my-notes/..%2fetc/passwd",
		"/g/my-notes/posts/../../secret",
	} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+probe, nil)
		rec := httptest.NewRecorder()
		req.RequestURI = probe
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			t.Fatalf("path traversal probe %q unexpectedly succeeded with 200", probe)
		}
	}

	// Switch back to v1 -> serves v1 content immediately.
	if _, err := gardenSvc.SwitchVersion(ctx, reg.User.ID, "my-notes", "v1"); err != nil {
		t.Fatalf("switch to v1: %v", err)
	}
	respV1, err := http.Get(srv.URL + "/g/my-notes/posts/hello.html")
	if err != nil {
		t.Fatalf("GET v1 subpage: %v", err)
	}
	bodyV1, _ := io.ReadAll(respV1.Body)
	_ = respV1.Body.Close()
	if respV1.StatusCode != http.StatusOK || string(bodyV1) != "<p>Hello World</p>" {
		t.Fatalf("unexpected v1 subpage: %d %q", respV1.StatusCode, bodyV1)
	}

	// Bind custom domain and verify DNS TXT failure before DNS record exists.
	binding, err := gardenSvc.BindCustomDomain(ctx, reg.User.ID, config.PlanCompanionPro, "my-notes", "notes.example.org")
	if err != nil {
		t.Fatalf("bind custom domain: %v", err)
	}
	if _, err := gardenSvc.VerifyCustomDomain(ctx, reg.User.ID, "my-notes"); !errors.Is(err, ErrDomainVerifyFailed) {
		t.Fatalf("expected ErrDomainVerifyFailed before TXT record, got %v", err)
	}

	// Unverified custom domain must not route yet.
	unverifiedReq := httptest.NewRequest(http.MethodGet, "http://notes.example.org/", nil)
	unverifiedRec := httptest.NewRecorder()
	handler.ServeHTTP(unverifiedRec, unverifiedReq)
	if unverifiedRec.Code != http.StatusNotFound {
		t.Fatalf("unverified custom domain returned %d, want 404", unverifiedRec.Code)
	}

	// Install matching TXT record on _linger-garden.notes.example.org and verify.
	gardenSvc.SetResolver(fakeTXTResolver{
		records: map[string][]string{
			binding.TXTRecordHost: {binding.TXTRecordValue},
		},
	})
	verified, err := gardenSvc.VerifyCustomDomain(ctx, reg.User.ID, "my-notes")
	if err != nil || !verified.DomainVerified {
		t.Fatalf("verify custom domain: %+v, %v", verified, err)
	}

	// Custom domain Host header now routes directly to the garden with strict CSP.
	customReq := httptest.NewRequest(http.MethodGet, "http://notes.example.org/posts/hello.html", nil)
	customRec := httptest.NewRecorder()
	handler.ServeHTTP(customRec, customReq)
	if customRec.Code != http.StatusOK || customRec.Body.String() != "<p>Hello World</p>" {
		t.Fatalf("custom domain route failed: status=%d body=%q", customRec.Code, customRec.Body.String())
	}
	if customRec.Header().Get("Content-Security-Policy") != StrictGardenCSP {
		t.Fatalf("custom domain missing CSP header")
	}

	// One-click withdraw (Unpublish) -> both /g/my-notes/* and custom domain immediately return 404.
	if err := gardenSvc.Unpublish(ctx, reg.User.ID, "my-notes"); err != nil {
		t.Fatalf("unpublish: %v", err)
	}
	respGone, err := http.Get(srv.URL + "/g/my-notes/")
	if err != nil {
		t.Fatalf("GET after unpublish: %v", err)
	}
	_ = respGone.Body.Close()
	if respGone.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after unpublish on /g/my-notes/, got %d", respGone.StatusCode)
	}
	customGoneReq := httptest.NewRequest(http.MethodGet, "http://notes.example.org/", nil)
	customGoneRec := httptest.NewRecorder()
	handler.ServeHTTP(customGoneRec, customGoneReq)
	if customGoneRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after unpublish on custom domain, got %d", customGoneRec.Code)
	}
}

func TestGardenZipBundlePublishOverHTTP(t *testing.T) {
	ctx := context.Background()
	gardenSvc, authSvc, _ := setupGardenTestEnv(t, config.ModeSelfHosted)

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "zipper@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("index.html")
	if err != nil {
		t.Fatalf("zip create: %v", err)
	}
	_, _ = w.Write([]byte("<h1>Zip Garden</h1>"))
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(gardenSvc.WrapCustomDomain(mux))
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPut, srv.URL+"/v1/gardens/zip-site/publish?version=z1", bytes.NewReader(buf.Bytes()))
	req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
	req.Header.Set("Content-Type", "application/zip")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PUT zip publish: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("zip publish status = %d, want 200", resp.StatusCode)
	}

	getResp, err := http.Get(srv.URL + "/g/zip-site/")
	if err != nil {
		t.Fatalf("GET /g/zip-site/: %v", err)
	}
	body, _ := io.ReadAll(getResp.Body)
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK || string(body) != "<h1>Zip Garden</h1>" {
		t.Fatalf("unexpected zip garden body: %d %q", getResp.StatusCode, body)
	}
}
