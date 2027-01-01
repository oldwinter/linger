package gardenhost

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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
	authSvc.SetScryptCostForTest(128)
	gardenSvc := NewService(db, blobs, cfg, fakeTXTResolver{records: map[string][]string{}})
	return gardenSvc, authSvc, db
}

func TestGardenPublishPathTraversalCSPDNSTXTCustomDomainAndUnpublish(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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

func TestGardenUnverifiedDomainSquattingBlocked(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gardenSvc, authSvc, db := setupGardenTestEnv(t, config.ModeCloud)

	var (
		ownerA, squatterB *auth.AuthResponse
		errA, errB        error
		regWG             sync.WaitGroup
	)
	regWG.Add(2)
	go func() {
		defer regWG.Done()
		ownerA, errA = authSvc.Register(ctx, auth.RegisterRequest{
			Email:    "owner-a@example.com",
			Password: "strong-password-123",
		})
	}()
	go func() {
		defer regWG.Done()
		squatterB, errB = authSvc.Register(ctx, auth.RegisterRequest{
			Email:    "squatter-b@example.com",
			Password: "strong-password-123",
		})
	}()
	regWG.Wait()
	if errA != nil {
		t.Fatalf("register A: %v", errA)
	}
	if errB != nil {
		t.Fatalf("register B: %v", errB)
	}
	for _, uid := range []string{ownerA.User.ID, squatterB.User.ID} {
		if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, uid); err != nil {
			t.Fatalf("upgrade %s: %v", uid, err)
		}
	}

	if _, err := gardenSvc.CreateGarden(ctx, ownerA.User.ID, config.PlanCompanionPro, "site-a"); err != nil {
		t.Fatalf("create site-a: %v", err)
	}
	if _, err := gardenSvc.CreateGarden(ctx, squatterB.User.ID, config.PlanCompanionPro, "site-b"); err != nil {
		t.Fatalf("create site-b: %v", err)
	}

	// User B submits an unverified claim on domain owned by A.
	bindB, err := gardenSvc.BindCustomDomain(ctx, squatterB.User.ID, config.PlanCompanionPro, "site-b", "docs.realowner.example")
	if err != nil || bindB.DomainVerified {
		t.Fatalf("squatter bind: %+v, %v", bindB, err)
	}

	// Legitimate DNS owner A must NOT be blocked by B's unverified claim.
	bindA, err := gardenSvc.BindCustomDomain(ctx, ownerA.User.ID, config.PlanCompanionPro, "site-a", "docs.realowner.example")
	if err != nil {
		t.Fatalf("legitimate owner bind blocked by unverified claim: %v", err)
	}

	// Owner A publishes DNS TXT and verifies -> succeeds and evicts B's stale unverified claim.
	gardenSvc.SetResolver(fakeTXTResolver{
		records: map[string][]string{
			bindA.TXTRecordHost: {bindA.TXTRecordValue},
		},
	})
	verifiedA, err := gardenSvc.VerifyCustomDomain(ctx, ownerA.User.ID, "site-a")
	if err != nil || !verifiedA.DomainVerified {
		t.Fatalf("owner A verify failed: %+v, %v", verifiedA, err)
	}

	// Once A holds a verified binding, B is rejected with ErrDomainTaken.
	if _, err := gardenSvc.BindCustomDomain(ctx, squatterB.User.ID, config.PlanCompanionPro, "site-b", "docs.realowner.example"); !errors.Is(err, ErrDomainTaken) {
		t.Fatalf("expected ErrDomainTaken after owner A verified domain, got %v", err)
	}
	if _, err := gardenSvc.VerifyCustomDomain(ctx, squatterB.User.ID, "site-b"); !errors.Is(err, ErrDomainNotConfigured) {
		t.Fatalf("expected B's stale unverified claim to be cleared (ErrDomainNotConfigured), got %v", err)
	}
}

func TestGardenHistoricalReleasesCountedAgainstStorageQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	blobs, err := storage.NewLocalBlobStore(filepath.Join(t.TempDir(), "blobs"))
	if err != nil {
		t.Fatalf("blobs: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	q := cfg.Quotas[config.PlanCompanionPro]
	// Each single-file 900B index.html release bills 900B content + ~247B manifest_json + 64B file metadata (~1211B),
	// so 3000B permits 2 retained releases (~2422B) and rejects the 3rd (~3633B).
	q.StorageQuotaBytes = 3000
	cfg.Quotas[config.PlanCompanionPro] = q

	authSvc := auth.NewService(db, cfg)
	gardenSvc := NewService(db, blobs, cfg, nil)
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "quota-garden@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	chunk := bytes.Repeat([]byte("A"), 900) // <50% of 2048B quota
	b64 := base64.StdEncoding.EncodeToString(chunk)

	for i := 1; i <= 2; i++ {
		if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "quota-site", PublishRequest{
			Version: fmt.Sprintf("v%d", i),
			Files:   []PublishFile{{Path: "index.html", ContentBase64: b64}},
		}); err != nil {
			t.Fatalf("publish v%d failed unexpectedly: %v", i, err)
		}
	}

	// 3rd distinct release exceeds the 3000B quota -> must fail!
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "quota-site", PublishRequest{
		Version: "v3",
		Files:   []PublishFile{{Path: "index.html", ContentBase64: b64}},
	}); !errors.Is(err, ErrStorageQuotaExceeded) {
		t.Fatalf("expected ErrStorageQuotaExceeded on v3 (>3000B), got %v", err)
	}

	// Overwriting an existing release version (v2) replaces its size instead of double-counting it.
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "quota-site", PublishRequest{
		Version: "v2",
		Files:   []PublishFile{{Path: "index.html", ContentBase64: b64}},
	}); err != nil {
		t.Fatalf("overwriting existing release v2 within quota failed: %v", err)
	}
}

func TestGardenContentTypeSpoofingBlockedAndAllowlisted(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gardenSvc, authSvc, db := setupGardenTestEnv(t, config.ModeSelfHosted)

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "mime-guard@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanSelfHosted, "mime-site", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{
				Path:          "index.html",
				ContentType:   "application/x-custom-spoofed; foo=bar",
				ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>Safe</h1>")),
			},
			{
				Path:          "notes.txt",
				ContentType:   "text/html; charset=utf-8",
				ContentBase64: base64.StdEncoding.EncodeToString([]byte("<script>alert(1)</script>")),
			},
			{
				Path:          "payload.xhtml",
				ContentType:   "application/xhtml+xml",
				ContentBase64: base64.StdEncoding.EncodeToString([]byte("<html/>")),
			},
			{
				Path:          "bundle.js",
				ContentType:   "application/javascript",
				ContentBase64: base64.StdEncoding.EncodeToString([]byte("alert(1)")),
			},
		},
	}); err != nil {
		t.Fatalf("publish: %v", err)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(gardenSvc.WrapCustomDomain(mux))
	defer srv.Close()

	cases := []struct {
		path     string
		wantMIME string
	}{
		{"/g/mime-site/", "text/html; charset=utf-8"},
		{"/g/mime-site/notes.txt", "text/plain; charset=utf-8"},
		{"/g/mime-site/payload.xhtml", "application/octet-stream"},
		{"/g/mime-site/bundle.js", "application/octet-stream"},
	}
	for _, tc := range cases {
		resp, err := http.Get(srv.URL + tc.path)
		if err != nil {
			t.Fatalf("GET %s: %v", tc.path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d", tc.path, resp.StatusCode)
		}
		if got := resp.Header.Get("Content-Type"); got != tc.wantMIME {
			t.Fatalf("GET %s Content-Type = %q, want %q", tc.path, got, tc.wantMIME)
		}
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("GET %s missing X-Content-Type-Options: nosniff", tc.path)
		}
		if resp.Header.Get("Content-Security-Policy") != StrictGardenCSP {
			t.Fatalf("GET %s CSP mismatch", tc.path)
		}
	}

	// Defense-in-depth: even if a legacy persisted manifest row contains a spoofed Content-Type,
	// serveReleaseAsset must recompute the allowlisted Content-Type from the sanitized file path.
	var rawManifest string
	if err := db.QueryRow(ctx, `SELECT manifest_json FROM garden_releases LIMIT 1`).Scan(&rawManifest); err != nil {
		t.Fatalf("select manifest: %v", err)
	}
	var parsed map[string]manifestEntry
	if err := json.Unmarshal([]byte(rawManifest), &parsed); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	e := parsed["notes.txt"]
	e.ContentType = "text/html; spoofed=1"
	parsed["notes.txt"] = e
	tamperedBytes, _ := json.Marshal(parsed)
	if _, err := db.Exec(ctx, `UPDATE garden_releases SET manifest_json = ?`, string(tamperedBytes)); err != nil {
		t.Fatalf("tamper manifest: %v", err)
	}

	respTampered, err := http.Get(srv.URL + "/g/mime-site/notes.txt")
	if err != nil {
		t.Fatalf("GET tampered notes.txt: %v", err)
	}
	_ = respTampered.Body.Close()
	if got := respTampered.Header.Get("Content-Type"); got != "text/plain; charset=utf-8" {
		t.Fatalf("serve-time defense-in-depth failed: got Content-Type=%q, want text/plain; charset=utf-8", got)
	}
}

type hookedBlobStore struct {
	storage.BlobStore
	mu       sync.Mutex
	onPut    func(key string)
	onDelete func(context.Context)
}

func (h *hookedBlobStore) Put(ctx context.Context, key string, data []byte) error {
	if err := h.BlobStore.Put(ctx, key, data); err != nil {
		return err
	}
	h.mu.Lock()
	cb := h.onPut
	h.mu.Unlock()
	if cb != nil {
		cb(key)
	}
	return nil
}

func (h *hookedBlobStore) Delete(ctx context.Context, key string) error {
	if h.onDelete != nil {
		h.onDelete(ctx)
	}
	return h.BlobStore.Delete(ctx, key)
}

func TestGardenPublishCleanupSurvivesCancellation(t *testing.T) {
	for _, phase := range []string{"rollback", "post-commit"} {
		t.Run(phase, func(t *testing.T) {
			svc, authSvc, _ := setupGardenTestEnv(t, config.ModeCloud)
			reg, err := authSvc.Register(t.Context(), auth.RegisterRequest{
				Email: "cleanup@example.com", Password: "strong-password-123",
			})
			if err != nil {
				t.Fatal(err)
			}
			publish := func(ctx context.Context) error {
				_, err := svc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-a", PublishRequest{
					Version: "v1",
					Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("home"))}},
				})
				return err
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var firstKey string
			svc.blobs = &hookedBlobStore{
				BlobStore: svc.blobs,
				onPut: func(key string) {
					if firstKey == "" {
						firstKey = key
					}
					if phase == "rollback" {
						cancel()
					}
				},
				onDelete: func(cleanup context.Context) {
					// A disconnect during deletion must not interrupt a committed replacement.
					cancel()
					if deadline, ok := cleanup.Deadline(); !ok || time.Until(deadline) > 10*time.Second || cleanup.Err() != nil {
						t.Errorf("expected active bounded cleanup, deadline %v, error %v", deadline, cleanup.Err())
					}
				},
			}
			if phase == "post-commit" {
				if err := publish(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			if err := publish(ctx); !errors.Is(err, context.Canceled) {
				t.Fatalf("expected canceled publish request, got %v", err)
			}
			if exists, err := svc.blobs.Exists(t.Context(), firstKey); err != nil || exists {
				t.Fatalf("obsolete blob after cancellation: exists=%t, err=%v", exists, err)
			}
		})
	}
}

func TestGardenFailedRepublishPreservesLiveActiveRelease(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	innerBlobs, err := storage.NewLocalBlobStore(filepath.Join(t.TempDir(), "blobs"))
	if err != nil {
		t.Fatalf("blobs: %v", err)
	}
	hooked := &hookedBlobStore{BlobStore: innerBlobs}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	q := cfg.Quotas[config.PlanCompanionPro]
	// site-a v1 (32B content, ~342B billed) + site-b v1 (80B content, ~390B billed) = ~732B <= 740B;
	// site-b v1 (~390B) + site-a republish (60B content, ~370B billed) = ~760B > 740B.
	q.StorageQuotaBytes = 740
	cfg.Quotas[config.PlanCompanionPro] = q

	authSvc := auth.NewService(db, cfg)
	gardenSvc := NewService(db, hooked, cfg, nil)
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "republish-safe@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	liveHTML := "<h1>Live Production Site V1</h1>"
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-a", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte(liveHTML))},
		},
	}); err != nil {
		t.Fatalf("initial publish site-a v1: %v", err)
	}

	// Simulate a concurrent publish to site-b consuming quota between site-a's blob Put and WithTx.
	var siteBErr error
	hooked.mu.Lock()
	hooked.onPut = func(_ string) {
		hooked.mu.Lock()
		hooked.onPut = nil
		hooked.mu.Unlock()
		_, siteBErr = gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-b", PublishRequest{
			Version: "v1",
			Files: []PublishFile{
				{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("B"), 80))},
			},
		})
	}
	hooked.mu.Unlock()

	_, republishErr := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-a", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), 60))},
		},
	})
	if siteBErr != nil {
		t.Fatalf("concurrent publish site-b failed unexpectedly: %v", siteBErr)
	}
	if !errors.Is(republishErr, ErrStorageQuotaExceeded) {
		t.Fatalf("expected ErrStorageQuotaExceeded on site-a republish, got %v", republishErr)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(gardenSvc.WrapCustomDomain(mux))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/g/site-a/")
	if err != nil {
		t.Fatalf("GET /g/site-a/: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != liveHTML {
		t.Fatalf("failed republish destroyed live active release: status=%d body=%q, want 200 %q", resp.StatusCode, string(body), liveHTML)
	}
}

func TestUnpackZipBundleRejectsSymlinksAndCapsFileCount(t *testing.T) {
	t.Run("rejects symlink entry", func(t *testing.T) {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		fh := &zip.FileHeader{
			Name:   "leak.txt",
			Method: zip.Deflate,
		}
		fh.SetMode(os.ModeSymlink | 0o777)
		w, err := zw.CreateHeader(fh)
		if err != nil {
			t.Fatalf("create symlink entry: %v", err)
		}
		_, _ = w.Write([]byte("/etc/passwd"))
		if err := zw.Close(); err != nil {
			t.Fatalf("close zip: %v", err)
		}

		files, err := unpackZipBundle(buf.Bytes(), 1024*1024)
		if !errors.Is(err, ErrInvalidAssetPath) {
			t.Fatalf("expected ErrInvalidAssetPath for symlink zip entry, got files=%d err=%v", len(files), err)
		}
	})

	t.Run("caps zero-byte file count", func(t *testing.T) {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for i := 0; i < 5000; i++ {
			w, err := zw.Create(fmt.Sprintf("empty-%04d.txt", i))
			if err != nil {
				t.Fatalf("create entry %d: %v", i, err)
			}
			_ = w
		}
		if err := zw.Close(); err != nil {
			t.Fatalf("close zip: %v", err)
		}

		files, err := unpackZipBundle(buf.Bytes(), 64*1024*1024)
		if !errors.Is(err, ErrTooManyFiles) {
			t.Fatalf("expected ErrTooManyFiles for 5000 zero-byte files, got files=%d err=%v", len(files), err)
		}
	})

	t.Run("rejects JSON Publish exceeding MaxGardenFiles", func(t *testing.T) {
		ctx := context.Background()
		gardenSvc, authSvc, _ := setupGardenTestEnv(t, config.ModeSelfHosted)
		reg, err := authSvc.Register(ctx, auth.RegisterRequest{
			Email:    "many-files@example.com",
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		files := make([]PublishFile, MaxGardenFiles+1)
		for i := range files {
			files[i] = PublishFile{
				Path:          fmt.Sprintf("f-%04d.txt", i),
				ContentBase64: "",
			}
		}
		if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanSelfHosted, "too-many", PublishRequest{
			Version: "v1",
			Files:   files,
		}); !errors.Is(err, ErrTooManyFiles) {
			t.Fatalf("expected ErrTooManyFiles from Publish, got %v", err)
		}
	})
}
