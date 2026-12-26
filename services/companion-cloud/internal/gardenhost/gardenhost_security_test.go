package gardenhost

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

type hookBlobStore struct {
	storage.BlobStore
	mu          sync.Mutex
	beforePut   func(ctx context.Context, key string, data []byte) error
	afterPut    func(ctx context.Context, key string, data []byte) error
	putKeys     []string
	deletedKeys []string
}

func (h *hookBlobStore) Put(ctx context.Context, key string, data []byte) error {
	h.mu.Lock()
	before := h.beforePut
	after := h.afterPut
	h.mu.Unlock()
	if before != nil {
		if err := before(ctx, key, data); err != nil {
			return err
		}
	}
	if err := h.BlobStore.Put(ctx, key, data); err != nil {
		return err
	}
	h.mu.Lock()
	h.putKeys = append(h.putKeys, key)
	h.mu.Unlock()
	if after != nil {
		return after(ctx, key, data)
	}
	return nil
}

func (h *hookBlobStore) Delete(ctx context.Context, key string) error {
	h.mu.Lock()
	h.deletedKeys = append(h.deletedKeys, key)
	h.mu.Unlock()
	return h.BlobStore.Delete(ctx, key)
}

func setupQuotaGardenEnv(t *testing.T, storageQuota int64) (*Service, *auth.Service, *storage.DB, *hookBlobStore) {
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
	localBlobs, err := storage.NewLocalBlobStore(filepath.Join(t.TempDir(), "blobs"))
	if err != nil {
		t.Fatalf("new blob store: %v", err)
	}
	blobs := &hookBlobStore{BlobStore: localBlobs}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	q := cfg.Quotas[config.PlanCompanionPro]
	q.StorageQuotaBytes = storageQuota
	cfg.Quotas[config.PlanCompanionPro] = q

	authSvc := auth.NewService(db, cfg)
	gardenSvc := NewService(db, blobs, cfg, nil)
	return gardenSvc, authSvc, db, blobs
}

func registerProUser(t *testing.T, authSvc *auth.Service, db *storage.DB, email string) *auth.AuthResponse {
	t.Helper()
	ctx := context.Background()
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    email,
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register %s: %v", email, err)
	}
	if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
		t.Fatalf("upgrade plan for %s: %v", email, err)
	}
	return reg
}

func TestRepublishFailurePreservesLiveActiveReleaseAndCleansOrphans(t *testing.T) {
	ctx := context.Background()
	gardenSvc, authSvc, db, blobs := setupQuotaGardenEnv(t, 120)
	reg := registerProUser(t, authSvc, db, "repub-guard@example.com")

	liveHTML := "<h1>Live Production Site V1</h1>" // 32 bytes
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-a", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte(liveHTML))},
		},
	}); err != nil {
		t.Fatalf("initial publish site-a v1: %v", err)
	}

	blobs.mu.Lock()
	if len(blobs.putKeys) != 1 {
		t.Fatalf("expected 1 initial blob put, got %d", len(blobs.putKeys))
	}
	liveKey := blobs.putKeys[0]
	blobs.mu.Unlock()

	// Simulate a concurrent publish to site-b exhausting account quota right
	// after site-a republish writes its candidate blob, before WithTx runs.
	var (
		triggerOnce  sync.Once
		candidateKey string
	)
	blobs.mu.Lock()
	blobs.afterPut = func(putCtx context.Context, key string, _ []byte) error {
		triggerOnce.Do(func() {
			candidateKey = key
			blobs.mu.Lock()
			blobs.afterPut = nil
			blobs.mu.Unlock()
			payloadB := bytes.Repeat([]byte("B"), 80)
			if _, err := gardenSvc.Publish(putCtx, reg.User.ID, config.PlanCompanionPro, "site-b", PublishRequest{
				Version: "v1",
				Files: []PublishFile{
					{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString(payloadB)},
				},
			}); err != nil {
				t.Errorf("concurrent publish site-b failed: %v", err)
			}
		})
		return nil
	}
	blobs.mu.Unlock()

	repubPayload := bytes.Repeat([]byte("A"), 60)
	_, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-a", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString(repubPayload)},
		},
	})
	if !errors.Is(err, ErrStorageQuotaExceeded) {
		t.Fatalf("expected ErrStorageQuotaExceeded on site-a republish, got %v", err)
	}

	if candidateKey == "" || candidateKey == liveKey {
		t.Fatalf("expected distinct immutable candidate key, got live=%q candidate=%q", liveKey, candidateKey)
	}
	if exists, err := blobs.Exists(ctx, liveKey); err != nil || !exists {
		t.Fatalf("live blob %q must remain intact after failed republish (exists=%v err=%v)", liveKey, exists, err)
	}
	if exists, err := blobs.Exists(ctx, candidateKey); err != nil || exists {
		t.Fatalf("failed candidate blob %q must be cleaned up on rollback (exists=%v err=%v)", candidateKey, exists, err)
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
		t.Fatalf("failed republish corrupted live release: status=%d body=%q, want 200 %q", resp.StatusCode, string(body), liveHTML)
	}

	respB, err := http.Get(srv.URL + "/g/site-b/")
	if err != nil {
		t.Fatalf("GET /g/site-b/: %v", err)
	}
	bodyB, _ := io.ReadAll(respB.Body)
	_ = respB.Body.Close()
	if respB.StatusCode != http.StatusOK || len(bodyB) != 80 {
		t.Fatalf("site-b should remain live: status=%d len=%d", respB.StatusCode, len(bodyB))
	}
}

func TestRepublishMidUploadFailureCleansOrphansAndPreservesLive(t *testing.T) {
	ctx := context.Background()
	gardenSvc, authSvc, db, blobs := setupQuotaGardenEnv(t, 4096)
	reg := registerProUser(t, authSvc, db, "mid-upload@example.com")

	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-mid", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>Live</h1>"))},
			{Path: "style.css", ContentBase64: base64.StdEncoding.EncodeToString([]byte("body{color:black}"))},
		},
	}); err != nil {
		t.Fatalf("initial publish: %v", err)
	}

	var (
		putCount     int
		firstCandKey string
	)
	blobs.mu.Lock()
	blobs.beforePut = func(_ context.Context, key string, _ []byte) error {
		putCount++
		if putCount == 1 {
			firstCandKey = key
			return nil
		}
		return errors.New("simulated blob store write failure")
	}
	blobs.mu.Unlock()

	_, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "site-mid", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>Partial</h1>"))},
			{Path: "style.css", ContentBase64: base64.StdEncoding.EncodeToString([]byte("body{color:red}"))},
		},
	})
	if err == nil {
		t.Fatal("expected publish to fail on 2nd blob Put error")
	}
	if firstCandKey == "" {
		t.Fatal("expected first candidate key to be recorded")
	}
	if exists, err := blobs.Exists(ctx, firstCandKey); err != nil || exists {
		t.Fatalf("partially uploaded blob %q must be cleaned up on Put failure (exists=%v err=%v)", firstCandKey, exists, err)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(gardenSvc.WrapCustomDomain(mux))
	defer srv.Close()

	for path, want := range map[string]string{
		"/g/site-mid/":          "<h1>Live</h1>",
		"/g/site-mid/style.css": "body{color:black}",
	} {
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || string(body) != want {
			t.Fatalf("GET %s = %d %q, want 200 %q", path, resp.StatusCode, string(body), want)
		}
	}
}

func TestRepublishLegacyKeysSupersededCleanupAndSharedBlobSafety(t *testing.T) {
	ctx := context.Background()
	gardenSvc, authSvc, db, blobs := setupQuotaGardenEnv(t, 4096)
	reg := registerProUser(t, authSvc, db, "legacy-repub@example.com")

	resV1, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "legacy-site", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>Legacy V1</h1>"))},
			{Path: "shared.css", ContentBase64: base64.StdEncoding.EncodeToString([]byte("body{}"))},
		},
	})
	if err != nil {
		t.Fatalf("publish v1: %v", err)
	}
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "legacy-site", PublishRequest{
		Version: "v2",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>V2</h1>"))},
		},
	}); err != nil {
		t.Fatalf("publish v2: %v", err)
	}

	// Simulate a legacy release using pre-fix deterministic keys and a shared
	// blob key also referenced by v2.
	legacyKey := fmt.Sprintf("gardens/%s/v1/index.html", resV1.Garden.ID)
	sharedKey := fmt.Sprintf("gardens/%s/v1/shared.css", resV1.Garden.ID)
	if err := blobs.Put(ctx, legacyKey, []byte("<h1>Legacy V1</h1>")); err != nil {
		t.Fatalf("put legacy blob: %v", err)
	}
	if err := blobs.Put(ctx, sharedKey, []byte("body{}")); err != nil {
		t.Fatalf("put shared blob: %v", err)
	}
	legacyManifest, _ := json.Marshal(map[string]manifestEntry{
		"index.html": {StorageKey: legacyKey, ContentType: "text/html; charset=utf-8", SizeBytes: 18, SHA256: "abc"},
		"shared.css": {StorageKey: sharedKey, ContentType: "text/css; charset=utf-8", SizeBytes: 6, SHA256: "def"},
	})
	if _, err := db.Exec(ctx, `UPDATE garden_releases SET manifest_json = ? WHERE garden_id = ? AND version = 'v1'`, string(legacyManifest), resV1.Garden.ID); err != nil {
		t.Fatalf("update v1 manifest: %v", err)
	}
	var v2ManifestRaw string
	if err := db.QueryRow(ctx, `SELECT manifest_json FROM garden_releases WHERE garden_id = ? AND version = 'v2'`, resV1.Garden.ID).Scan(&v2ManifestRaw); err != nil {
		t.Fatalf("select v2 manifest: %v", err)
	}
	var v2Manifest map[string]manifestEntry
	if err := json.Unmarshal([]byte(v2ManifestRaw), &v2Manifest); err != nil {
		t.Fatalf("unmarshal v2 manifest: %v", err)
	}
	v2Manifest["shared.css"] = manifestEntry{StorageKey: sharedKey, ContentType: "text/css; charset=utf-8", SizeBytes: 6, SHA256: "def"}
	v2ManifestUpdated, _ := json.Marshal(v2Manifest)
	if _, err := db.Exec(ctx, `UPDATE garden_releases SET manifest_json = ? WHERE garden_id = ? AND version = 'v2'`, string(v2ManifestUpdated), resV1.Garden.ID); err != nil {
		t.Fatalf("update v2 manifest: %v", err)
	}

	// Successful republish of v1 must replace v1, delete unreferenced legacyKey,
	// and preserve sharedKey because v2 still references it.
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "legacy-site", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>Fresh V1</h1>"))},
		},
	}); err != nil {
		t.Fatalf("republish v1: %v", err)
	}

	if exists, err := blobs.Exists(ctx, legacyKey); err != nil || exists {
		t.Fatalf("unreferenced superseded legacy blob %q should be deleted (exists=%v err=%v)", legacyKey, exists, err)
	}
	if exists, err := blobs.Exists(ctx, sharedKey); err != nil || !exists {
		t.Fatalf("shared blob %q referenced by v2 must NOT be deleted (exists=%v err=%v)", sharedKey, exists, err)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(gardenSvc.WrapCustomDomain(mux))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/g/legacy-site/")
	if err != nil {
		t.Fatalf("GET /g/legacy-site/: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "<h1>Fresh V1</h1>" {
		t.Fatalf("expected updated v1 content, got %d %q", resp.StatusCode, string(body))
	}

	if _, err := gardenSvc.SwitchVersion(ctx, reg.User.ID, "legacy-site", "v2"); err != nil {
		t.Fatalf("switch to v2: %v", err)
	}
	respShared, err := http.Get(srv.URL + "/g/legacy-site/shared.css")
	if err != nil {
		t.Fatalf("GET v2 shared.css: %v", err)
	}
	bodyShared, _ := io.ReadAll(respShared.Body)
	_ = respShared.Body.Close()
	if respShared.StatusCode != http.StatusOK || string(bodyShared) != "body{}" {
		t.Fatalf("v2 shared asset corrupted: %d %q", respShared.StatusCode, string(bodyShared))
	}
}

func TestConcurrentFailedRepublishesNeverCause404Race(t *testing.T) {
	ctx := context.Background()
	gardenSvc, authSvc, db, _ := setupQuotaGardenEnv(t, 64)
	reg := registerProUser(t, authSvc, db, "race-repub@example.com")

	liveHTML := "<h1>Stable V1</h1>"
	if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "race-site", PublishRequest{
		Version: "v1",
		Files: []PublishFile{
			{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte(liveHTML))},
		},
	}); err != nil {
		t.Fatalf("initial publish: %v", err)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(gardenSvc.WrapCustomDomain(mux))
	defer srv.Close()

	var wg sync.WaitGroup
	errCh := make(chan error, 32)
	oversize := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("X"), 100))

	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 8; j++ {
				_, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "race-site", PublishRequest{
					Version: "v1",
					Files:   []PublishFile{{Path: "index.html", ContentBase64: oversize}},
				})
				if !errors.Is(err, ErrStorageQuotaExceeded) {
					errCh <- fmt.Errorf("expected ErrStorageQuotaExceeded, got %v", err)
					return
				}
			}
		}()
	}

	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 15; j++ {
				resp, err := http.Get(srv.URL + "/g/race-site/")
				if err != nil {
					errCh <- err
					return
				}
				body, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK || string(body) != liveHTML {
					errCh <- fmt.Errorf("unexpected response during concurrent failed republish: %d %q", resp.StatusCode, string(body))
					return
				}
			}
		}()
	}

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func TestUnpackZipBundleRejectsSymlinksSpecialFilesAndTraversal(t *testing.T) {
	makeModeZip := func(t *testing.T, name string, mode os.FileMode, payload []byte) []byte {
		t.Helper()
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		hdr := &zip.FileHeader{
			Name:   name,
			Method: zip.Deflate,
		}
		hdr.SetMode(mode)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatalf("create header %q: %v", name, err)
		}
		if len(payload) > 0 {
			if _, err := w.Write(payload); err != nil {
				t.Fatalf("write payload %q: %v", name, err)
			}
		}
		if err := zw.Close(); err != nil {
			t.Fatalf("close zip: %v", err)
		}
		return buf.Bytes()
	}

	cases := []struct {
		name    string
		build   func(t *testing.T) []byte
		wantErr error
	}{
		{
			name: "unix_symlink_file",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "leak.txt", os.ModeSymlink|0o777, []byte("/etc/passwd"))
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "unix_symlink_trailing_slash",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "linkdir/", os.ModeSymlink|0o777, nil)
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "dos_creator_with_raw_posix_symlink_bits",
			build: func(t *testing.T) []byte {
				var buf bytes.Buffer
				zw := zip.NewWriter(&buf)
				hdr := &zip.FileHeader{
					Name:           "spoofed-link.txt",
					Method:         zip.Deflate,
					CreatorVersion: 20, // MS-DOS creator with raw POSIX S_IFLNK in upper 16 bits
					ExternalAttrs:  (0o120777 << 16),
				}
				w, err := zw.CreateHeader(hdr)
				if err != nil {
					t.Fatalf("create header: %v", err)
				}
				_, _ = w.Write([]byte("/etc/shadow"))
				_ = zw.Close()
				return buf.Bytes()
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "fifo_named_pipe",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "pipe.fifo", os.ModeNamedPipe|0o644, nil)
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "unix_socket",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "app.sock", os.ModeSocket|0o644, nil)
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "char_device",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "devnull", os.ModeDevice|os.ModeCharDevice|0o600, nil)
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "path_traversal_dotdot",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "../etc/passwd", 0o644, []byte("nope"))
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "absolute_path",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "/etc/passwd", 0o644, []byte("nope"))
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "backslash_traversal",
			build: func(t *testing.T) []byte {
				return makeModeZip(t, "..\\etc\\passwd", 0o644, []byte("nope"))
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "traversal_directory_entry",
			build: func(t *testing.T) []byte {
				var buf bytes.Buffer
				zw := zip.NewWriter(&buf)
				_, _ = zw.Create("../evil/")
				w, _ := zw.Create("index.html")
				_, _ = w.Write([]byte("ok"))
				_ = zw.Close()
				return buf.Bytes()
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "duplicate_entry_path",
			build: func(t *testing.T) []byte {
				var buf bytes.Buffer
				zw := zip.NewWriter(&buf)
				w1, _ := zw.Create("index.html")
				_, _ = w1.Write([]byte("one"))
				w2, _ := zw.Create("index.html")
				_, _ = w2.Write([]byte("two"))
				_ = zw.Close()
				return buf.Bytes()
			},
			wantErr: ErrInvalidAssetPath,
		},
		{
			name: "corrupt_zip",
			build: func(t *testing.T) []byte {
				return []byte("not a valid zip archive")
			},
			wantErr: ErrInvalidZipBundle,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			files, err := unpackZipBundle(tc.build(t), 1024*1024)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("expected error %v, got err=%v files=%d", tc.wantErr, err, len(files))
			}
		})
	}
}

func TestUnpackZipBundleAndPublishFileCountAndSizeBounds(t *testing.T) {
	t.Run("zip_5000_zero_byte_files_rejected", func(t *testing.T) {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for i := 0; i < 5000; i++ {
			if _, err := zw.Create(fmt.Sprintf("f%04d.txt", i)); err != nil {
				t.Fatalf("create entry %d: %v", i, err)
			}
		}
		if err := zw.Close(); err != nil {
			t.Fatalf("close zip: %v", err)
		}

		files, err := unpackZipBundle(buf.Bytes(), 64*1024*1024)
		if !errors.Is(err, ErrTooManyFiles) {
			t.Fatalf("expected ErrTooManyFiles for 5000 zero-byte files, got err=%v files=%d", err, len(files))
		}
	})

	t.Run("zip_directory_flood_rejected", func(t *testing.T) {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for i := 0; i < MaxGardenZipEntries+1; i++ {
			if _, err := zw.Create(fmt.Sprintf("d%04d/", i)); err != nil {
				t.Fatalf("create dir %d: %v", i, err)
			}
		}
		w, _ := zw.Create("index.html")
		_, _ = w.Write([]byte("hi"))
		_ = zw.Close()

		if _, err := unpackZipBundle(buf.Bytes(), 64*1024*1024); !errors.Is(err, ErrTooManyFiles) {
			t.Fatalf("expected ErrTooManyFiles for directory flood, got %v", err)
		}
	})

	t.Run("json_publish_file_count_limit_enforced", func(t *testing.T) {
		ctx := context.Background()
		gardenSvc, authSvc, db, _ := setupQuotaGardenEnv(t, 64*1024*1024)
		reg := registerProUser(t, authSvc, db, "json-count@example.com")

		files := make([]PublishFile, MaxGardenFiles+1)
		for i := range files {
			files[i] = PublishFile{
				Path:          fmt.Sprintf("f%04d.txt", i),
				ContentBase64: "",
			}
		}
		if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "too-many-json", PublishRequest{
			Version: "v1",
			Files:   files,
		}); !errors.Is(err, ErrTooManyFiles) {
			t.Fatalf("expected ErrTooManyFiles on JSON publish with %d files, got %v", len(files), err)
		}
	})

	t.Run("single_file_size_limit_enforced_zip_and_json", func(t *testing.T) {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		w, _ := zw.Create("big.txt")
		_, _ = w.Write(bytes.Repeat([]byte("A"), 513))
		_ = zw.Close()

		if _, err := unpackZipBundleWithLimits(buf.Bytes(), 4096, 100, 512); !errors.Is(err, ErrBundleTooLarge) {
			t.Fatalf("expected ErrBundleTooLarge for single file > maxFileBytes in ZIP, got %v", err)
		}

		ctx := context.Background()
		gardenSvc, authSvc, db, _ := setupQuotaGardenEnv(t, 64*1024*1024)
		gardenSvc.cfg.MaxGardenFileBytes = 512
		reg := registerProUser(t, authSvc, db, "single-file@example.com")

		if _, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, "single-big", PublishRequest{
			Version: "v1",
			Files: []PublishFile{
				{Path: "big.txt", ContentBase64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), 513))},
			},
		}); !errors.Is(err, ErrBundleTooLarge) {
			t.Fatalf("expected ErrBundleTooLarge for single file > MaxGardenFileBytes in JSON, got %v", err)
		}
	})

	t.Run("zip_bomb_and_spoofed_header_uncompressed_size_blocked", func(t *testing.T) {
		// Compress 128 KiB of zeros (tiny compressed payload, huge expansion).
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		w, err := zw.CreateHeader(&zip.FileHeader{
			Name:   "bomb.txt",
			Method: zip.Deflate,
		})
		if err != nil {
			t.Fatalf("create bomb entry: %v", err)
		}
		if _, err := w.Write(bytes.Repeat([]byte{0}, 128*1024)); err != nil {
			t.Fatalf("write bomb payload: %v", err)
		}
		if err := zw.Close(); err != nil {
			t.Fatalf("close bomb zip: %v", err)
		}

		rawZip := append([]byte(nil), buf.Bytes()...)
		// 1) Normal bomb exceeds maxTotal via header + stream cap.
		if _, err := unpackZipBundleWithLimits(rawZip, 4096, 100, 4096); !errors.Is(err, ErrBundleTooLarge) {
			t.Fatalf("expected ErrBundleTooLarge for zip bomb, got %v", err)
		}

		// 2) Spoof the Central Directory uncompressed size to 1 byte (Go's
		//    zip.Writer uses a data descriptor so LFH stays 0 and zip.Reader
		//    populates f.UncompressedSize64 from the Central Directory). Even
		//    though f.UncompressedSize64 == 1 passes header checks,
		//    io.LimitReader must halt decompression at limit+1 and reject.
		spoofed := append([]byte(nil), rawZip...)
		cdhSig := []byte{0x50, 0x4b, 0x01, 0x02}
		cdhIdx := bytes.Index(spoofed, cdhSig)
		if cdhIdx < 0 {
			t.Fatalf("failed to locate zip central directory header")
		}
		// Central directory header uncompressed size is at offset +24 (uint32 LE).
		binary.LittleEndian.PutUint32(spoofed[cdhIdx+24:cdhIdx+28], 1)

		// Verify the spoofed archive actually reports UncompressedSize64 == 1.
		zrCheck, err := zip.NewReader(bytes.NewReader(spoofed), int64(len(spoofed)))
		if err != nil || len(zrCheck.File) != 1 || zrCheck.File[0].UncompressedSize64 != 1 {
			t.Fatalf("expected spoofed zip UncompressedSize64 == 1, got err=%v files=%d", err, len(zrCheck.File))
		}

		if _, err := unpackZipBundleWithLimits(spoofed, 4096, 100, 1024); !errors.Is(err, ErrBundleTooLarge) && !errors.Is(err, ErrInvalidZipBundle) {
			t.Fatalf("expected ErrBundleTooLarge or ErrInvalidZipBundle for spoofed-header zip bomb, got %v", err)
		}

		// 3) Cumulative total-size overflow across multiple small files (each
		//    below maxFileBytes, but sum exceeds maxTotal).
		var multiBuf bytes.Buffer
		multiZW := zip.NewWriter(&multiBuf)
		for i := 0; i < 5; i++ {
			mw, err := multiZW.Create(fmt.Sprintf("part%d.txt", i))
			if err != nil {
				t.Fatalf("create part %d: %v", i, err)
			}
			_, _ = mw.Write(bytes.Repeat([]byte("Z"), 1000))
		}
		_ = multiZW.Close()
		if _, err := unpackZipBundleWithLimits(multiBuf.Bytes(), 4096, 100, 1024); !errors.Is(err, ErrBundleTooLarge) {
			t.Fatalf("expected ErrBundleTooLarge for cumulative total overflow (5000 > 4096), got %v", err)
		}
	})
}

func TestGardenZipPublishHTTPFailClosedAndValidBundle(t *testing.T) {
	ctx := context.Background()
	gardenSvc, authSvc, _ := setupGardenTestEnv(t, config.ModeSelfHosted)
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "zip-http@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	mux := http.NewServeMux()
	gardenSvc.RegisterRoutes(mux, authSvc)
	srv := httptest.NewServer(gardenSvc.WrapCustomDomain(mux))
	defer srv.Close()

	putZip := func(slug, version string, payload []byte) *http.Response {
		req, err := http.NewRequest(http.MethodPut, srv.URL+"/v1/gardens/"+slug+"/publish?version="+version, bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
		req.Header.Set("Content-Type", "application/zip")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("PUT zip: %v", err)
		}
		return resp
	}

	// 1) Symlink ZIP -> 400 Bad Request
	var symBuf bytes.Buffer
	symZW := zip.NewWriter(&symBuf)
	hdr := &zip.FileHeader{Name: "leak.txt", Method: zip.Deflate}
	hdr.SetMode(os.ModeSymlink | 0o777)
	w, _ := symZW.CreateHeader(hdr)
	_, _ = w.Write([]byte("/etc/passwd"))
	_ = symZW.Close()

	symResp := putZip("sec-site", "v1", symBuf.Bytes())
	_ = symResp.Body.Close()
	if symResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("symlink zip HTTP status = %d, want 400", symResp.StatusCode)
	}

	// 2) 5,000 zero-byte files ZIP -> 413 Request Entity Too Large
	var floodBuf bytes.Buffer
	floodZW := zip.NewWriter(&floodBuf)
	for i := 0; i < 5000; i++ {
		_, _ = floodZW.Create(fmt.Sprintf("f%04d.txt", i))
	}
	_ = floodZW.Close()

	floodResp := putZip("sec-site", "v1", floodBuf.Bytes())
	_ = floodResp.Body.Close()
	if floodResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("5000-file zip HTTP status = %d, want 413", floodResp.StatusCode)
	}

	// 3) Valid ZIP with directory entry and nested asset -> 200 OK and serves cleanly
	var okBuf bytes.Buffer
	okZW := zip.NewWriter(&okBuf)
	dirHdr := &zip.FileHeader{Name: "assets/", Method: zip.Store}
	dirHdr.SetMode(os.ModeDir | 0o755)
	_, _ = okZW.CreateHeader(dirHdr)
	wIdx, _ := okZW.Create("index.html")
	_, _ = wIdx.Write([]byte("<h1>Clean Garden</h1>"))
	wCSS, _ := okZW.Create("assets/app.css")
	_, _ = wCSS.Write([]byte("body{margin:0}"))
	_ = okZW.Close()

	okResp := putZip("sec-site", "v1", okBuf.Bytes())
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("valid zip HTTP status = %d, want 200", okResp.StatusCode)
	}

	// Republish valid v1 -> still 200 OK and serves updated content
	var okBuf2 bytes.Buffer
	okZW2 := zip.NewWriter(&okBuf2)
	wIdx2, _ := okZW2.Create("index.html")
	_, _ = wIdx2.Write([]byte("<h1>Clean Garden Updated</h1>"))
	_ = okZW2.Close()

	okResp2 := putZip("sec-site", "v1", okBuf2.Bytes())
	_ = okResp2.Body.Close()
	if okResp2.StatusCode != http.StatusOK {
		t.Fatalf("valid republish zip HTTP status = %d, want 200", okResp2.StatusCode)
	}

	getResp, err := http.Get(srv.URL + "/g/sec-site/")
	if err != nil {
		t.Fatalf("GET /g/sec-site/: %v", err)
	}
	body, _ := io.ReadAll(getResp.Body)
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK || string(body) != "<h1>Clean Garden Updated</h1>" {
		t.Fatalf("unexpected republished content: %d %q", getResp.StatusCode, string(body))
	}
}
