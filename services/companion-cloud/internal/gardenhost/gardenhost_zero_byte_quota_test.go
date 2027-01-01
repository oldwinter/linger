package gardenhost

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func totalUserGardenBilledBytes(t *testing.T, ctx context.Context, db *storage.DB, userID string) int64 {
	t.Helper()
	var used int64
	err := db.QueryRow(ctx,
		`SELECT COALESCE(SUM(`+gardenReleaseQuotaExpr(db.Driver())+`), 0)
		 FROM garden_releases r
		 JOIN gardens g ON g.id = r.garden_id
		 WHERE g.user_id = ?`,
		userID,
	).Scan(&used)
	if err != nil {
		t.Fatalf("sum garden_releases billed bytes: %v", err)
	}
	return used
}

func TestP1_1_ZeroByteMultiReleaseQuotaAndHTTP402(t *testing.T) {
	// Quota = 1000B. Seed one release to bring usage to exact 100% quota, then prove
	// 0-byte single-file, multi-file, and ZIP publishes are rejected with 0 orphan blobs.
	const quotaBytes int64 = 1000
	forEachGardenBackend(t, quotaBytes, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("p11-zbyte-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		if _, err := env.db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
			t.Fatalf("upgrade user to companion_pro: %v", err)
		}
		slug := "zbyte-" + suffix[:10]

		// First publish a tiny release to measure exact overhead, then republish v-fill to hit exact 100% quota.
		seedRes, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-fill",
			Files: []PublishFile{
				{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), 500))},
			},
		})
		if err != nil {
			t.Fatalf("initial seed publish failed: %v", err)
		}
		if seedRes.TotalBytes != 500 || seedRes.Garden.TotalBytes != 500 {
			t.Fatalf("PublishResult/Garden TotalBytes = (%d, %d), want exact content bytes 500", seedRes.TotalBytes, seedRes.Garden.TotalBytes)
		}
		billedAfterSeed := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
		overhead := billedAfterSeed - 500
		if overhead <= 0 {
			t.Fatalf("expected positive manifest+metadata overhead, got %d", overhead)
		}
		exactContentLen := int(quotaBytes - overhead)
		exactRes, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-fill",
			Files: []PublishFile{
				{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), exactContentLen))},
			},
		})
		if err != nil {
			t.Fatalf("republish exact-100%% quota failed: %v", err)
		}
		if exactRes.TotalBytes != int64(exactContentLen) {
			t.Fatalf("exactRes.TotalBytes = %d, want %d", exactRes.TotalBytes, exactContentLen)
		}
		if used := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID); used != quotaBytes {
			t.Fatalf("billed usage after exact fill = %d, want %d (100%% quota)", used, quotaBytes)
		}

		// Attack 1: 1-file 0-byte new release at 100% quota -> ErrStorageQuotaExceeded.
		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-zero-1",
			Files:   []PublishFile{{Path: "empty.txt", ContentBase64: ""}},
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("1-file 0-byte publish at 100%% quota err = %v, want ErrStorageQuotaExceeded", err)
		}

		// Attack 2: 200-file 0-byte new release at 100% quota -> ErrStorageQuotaExceeded.
		zeroFiles := make([]PublishFile, 200)
		for i := range zeroFiles {
			zeroFiles[i] = PublishFile{
				Path:          fmt.Sprintf("empty/%04d.txt", i),
				ContentBase64: "",
			}
		}
		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-zero-200",
			Files:   zeroFiles,
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("200-file 0-byte publish at 100%% quota err = %v, want ErrStorageQuotaExceeded", err)
		}

		// Attack 3: HTTP JSON and HTTP ZIP 0-byte publish at 100% quota -> HTTP 402 STORAGE_QUOTA_EXCEEDED.
		mux := http.NewServeMux()
		env.gardenSvc.RegisterRoutes(mux, env.authSvc)

		rawJSON, _ := json.Marshal(PublishRequest{
			Version: "v-zero-http",
			Files:   []PublishFile{{Path: "zero.html", ContentBase64: ""}},
		})
		reqJSON := httptest.NewRequest(http.MethodPut, "/v1/gardens/"+slug+"/publish", bytes.NewReader(rawJSON))
		reqJSON.Header.Set("Authorization", "Bearer "+reg.AccessToken)
		reqJSON.Header.Set("Content-Type", "application/json")
		recJSON := httptest.NewRecorder()
		mux.ServeHTTP(recJSON, reqJSON)
		if recJSON.Code != http.StatusPaymentRequired {
			t.Fatalf("HTTP JSON 0-byte publish status = %d, want 402 (body=%s)", recJSON.Code, recJSON.Body.String())
		}

		var zipBuf bytes.Buffer
		zw := zip.NewWriter(&zipBuf)
		if _, err := zw.Create("zero-zip.html"); err != nil {
			t.Fatalf("zip create: %v", err)
		}
		if err := zw.Close(); err != nil {
			t.Fatalf("zip close: %v", err)
		}
		reqZip := httptest.NewRequest(http.MethodPut, "/v1/gardens/"+slug+"/publish?version=v-zero-zip", bytes.NewReader(zipBuf.Bytes()))
		reqZip.Header.Set("Authorization", "Bearer "+reg.AccessToken)
		reqZip.Header.Set("Content-Type", "application/zip")
		recZip := httptest.NewRecorder()
		mux.ServeHTTP(recZip, reqZip)
		if recZip.Code != http.StatusPaymentRequired {
			t.Fatalf("HTTP ZIP 0-byte publish status = %d, want 402 (body=%s)", recZip.Code, recZip.Body.String())
		}

		// Verify DB still has strictly 1 release row and disk has strictly 1 committed blob (0 orphans).
		var relCount int
		if err := env.db.QueryRow(ctx, `SELECT COUNT(*) FROM garden_releases WHERE garden_id = ?`, exactRes.Garden.ID).Scan(&relCount); err != nil {
			t.Fatalf("count garden_releases: %v", err)
		}
		if relCount != 1 {
			t.Fatalf("garden_releases count = %d, want 1", relCount)
		}
		files := countGardenFiles(t, filepath.Join(env.blobRoot, "gardens", exactRes.Garden.ID))
		if len(files) != 1 {
			t.Fatalf("expected 1 committed blob file (0 orphans), found %d: %v", len(files), files)
		}
	})
}

func TestP1_1_ManifestUTF8ByteParitySQLiteAndPG17(t *testing.T) {
	forEachGardenBackend(t, 1024*1024, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("p11-utf8-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		slug := "utf8-" + suffix[:10]

		// Multi-byte UTF-8 paths (2-byte accented Latin and 4-byte emoji) so UTF-8 octet length > rune length.
		utf8Path1 := "caf\u00e9/index.html"
		utf8Path2 := "\xf0\x9f\x8c\xb1/notes.txt"
		res, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-utf8",
			Files: []PublishFile{
				{Path: utf8Path1, ContentBase64: base64.StdEncoding.EncodeToString([]byte("hi"))},
				{Path: utf8Path2, ContentBase64: ""},
			},
		})
		if err != nil {
			t.Fatalf("publish UTF-8 paths failed: %v", err)
		}
		if res.TotalBytes != 2 || res.FileCount != 2 {
			t.Fatalf("unexpected publish result: %+v", res)
		}

		var manifestJSON string
		if err := env.db.QueryRow(ctx,
			`SELECT manifest_json FROM garden_releases WHERE garden_id = ? AND version = 'v-utf8'`,
			res.Garden.ID,
		).Scan(&manifestJSON); err != nil {
			t.Fatalf("query manifest_json: %v", err)
		}
		wantBilled, overflow := releaseQuotaBytes(2, []byte(manifestJSON), 2)
		if overflow {
			t.Fatal("unexpected overflow")
		}
		gotSQLBilled := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
		if gotSQLBilled != wantBilled {
			t.Fatalf("UTF-8 SQL billed bytes = %d, want exact Go byte length %d (driver=%s)", gotSQLBilled, wantBilled, env.driver)
		}
		// Prove rune length would have diverged from UTF-8 byte length (ensuring the test actually exercises multi-byte octets).
		if len(manifestJSON) == len([]rune(manifestJSON)) {
			t.Fatalf("expected multi-byte UTF-8 manifest_json where len(bytes) > len(runes), got %d", len(manifestJSON))
		}
	})
}

func TestP1_1_SanitizeAssetPathLengthAndSegmentCaps(t *testing.T) {
	// Boundary accepted: exact 255B segment and exact 1024B multi-segment path.
	seg255 := strings.Repeat("a", maxAssetSegmentBytes)
	if got, err := sanitizeAssetPath(seg255); err != nil || len(got) != maxAssetSegmentBytes {
		t.Fatalf("exact 255B segment failed: gotLen=%d err=%v", len(got), err)
	}
	// Build an exact 1024B path from <=255B segments: 4*200 + 4*'/' + 220 = 1024B.
	exact1024 := strings.Repeat(strings.Repeat("b", 200)+"/", 4) + strings.Repeat("c", 220)
	if len(exact1024) != maxAssetPathBytes {
		t.Fatalf("test bug: exact1024 len = %d", len(exact1024))
	}
	if got, err := sanitizeAssetPath(exact1024); err != nil || len(got) != maxAssetPathBytes {
		t.Fatalf("exact 1024B path failed: gotLen=%d err=%v", len(got), err)
	}

	// Boundary rejected: 256B segment, 1025B path, 1209B path, 3619B path, invalid UTF-8.
	badPaths := []string{
		strings.Repeat("a", maxAssetSegmentBytes+1),
		exact1024 + "x",
		strings.Repeat("d/", 600) + "index.html",  // 1210B
		strings.Repeat("e/", 1805) + "index.html", // 3620B
		"dir/\xffinvalid/index.html",
	}
	for i, bad := range badPaths {
		if _, err := sanitizeAssetPath(bad); !errors.Is(err, ErrInvalidAssetPath) {
			t.Fatalf("bad path #%d (len=%d) err = %v, want ErrInvalidAssetPath", i, len(bad), err)
		}
	}

	// End-to-end Publish and HTTP 400 check on both SQLite and PG17.
	forEachGardenBackend(t, 1024*1024, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("p11-path-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		if _, err := env.db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
			t.Fatalf("upgrade plan: %v", err)
		}
		slug := "path-" + suffix[:10]

		overlong := strings.Repeat("p/", 605) + "index.html" // 1220B > 1024B
		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-long",
			Files:   []PublishFile{{Path: overlong, ContentBase64: ""}},
		}); !errors.Is(err, ErrInvalidAssetPath) {
			t.Fatalf("Publish overlong path err = %v, want ErrInvalidAssetPath", err)
		}

		mux := http.NewServeMux()
		env.gardenSvc.RegisterRoutes(mux, env.authSvc)
		raw, _ := json.Marshal(PublishRequest{
			Version: "v-long-http",
			Files:   []PublishFile{{Path: overlong, ContentBase64: ""}},
		})
		req := httptest.NewRequest(http.MethodPut, "/v1/gardens/"+slug+"/publish", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("HTTP overlong path status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
		}
	})
}

func TestP1_1_PerGardenReleaseRetentionCapBlobCleanupAndRollback(t *testing.T) {
	forEachGardenBackend(t, 10*1024*1024, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		baseTime := time.Date(2026, 12, 31, 0, 0, 0, 0, time.UTC)
		var clockStep atomic.Int64
		env.gardenSvc.now = func() time.Time {
			return baseTime.Add(time.Duration(clockStep.Add(1)) * time.Second)
		}

		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("p11-ret-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		slug := "ret-" + suffix[:10]

		var gardenID string
		totalPublishes := MaxReleasesPerGarden + 5
		for i := 0; i < totalPublishes; i++ {
			res, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
				Version: fmt.Sprintf("v-%03d", i),
				Files: []PublishFile{
					{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>%03d</h1>", i)))},
				},
			})
			if err != nil {
				t.Fatalf("publish v-%03d: %v", i, err)
			}
			gardenID = res.Garden.ID
		}

		// Strictly MaxReleasesPerGarden rows retained and strictly MaxReleasesPerGarden blobs on disk.
		var relCount int
		if err := env.db.QueryRow(ctx, `SELECT COUNT(*) FROM garden_releases WHERE garden_id = ?`, gardenID).Scan(&relCount); err != nil {
			t.Fatalf("count garden_releases: %v", err)
		}
		if relCount != MaxReleasesPerGarden {
			t.Fatalf("retained release count = %d, want %d", relCount, MaxReleasesPerGarden)
		}
		files := countGardenFiles(t, filepath.Join(env.blobRoot, "gardens", gardenID))
		if len(files) != MaxReleasesPerGarden {
			t.Fatalf("retained blob file count = %d, want %d (oldest evicted blobs must be cleaned)", len(files), MaxReleasesPerGarden)
		}

		// Oldest 5 releases (v-000..v-004) were evicted; v-005..v-054 remain switchable.
		for i := 0; i < 5; i++ {
			if _, err := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, fmt.Sprintf("v-%03d", i)); !errors.Is(err, ErrReleaseNotFound) {
				t.Fatalf("evicted version v-%03d SwitchVersion err = %v, want ErrReleaseNotFound", i, err)
			}
		}
		if _, err := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, "v-005"); err != nil {
			t.Fatalf("retained oldest surviving version v-005 SwitchVersion failed: %v", err)
		}
		if _, err := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, fmt.Sprintf("v-%03d", totalPublishes-1)); err != nil {
			t.Fatalf("newest version SwitchVersion failed: %v", err)
		}

		// Overwriting an existing retained version (v-025) MUST NOT evict v-005.
		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-025",
			Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>updated</h1>"))}},
		}); err != nil {
			t.Fatalf("overwrite v-025 failed: %v", err)
		}
		if _, err := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, "v-005"); err != nil {
			t.Fatalf("v-005 was unexpectedly evicted on overwrite of existing version: %v", err)
		}

		// Tight-quota eviction semantics at exact 100% quota with MaxReleasesPerGarden releases:
		// 1) A new release larger than the evicted oldest release fails with ErrStorageQuotaExceeded AND preserves v-005!
		// 2) A new release equal/smaller than the evicted oldest release succeeds, evicts v-005, and stays <= quota!
		exactCurrentBilled := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
		q := env.gardenSvc.cfg.Quotas[config.PlanCompanionPro]
		q.StorageQuotaBytes = exactCurrentBilled
		env.gardenSvc.cfg.Quotas[config.PlanCompanionPro] = q

		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-too-big",
			Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("Z"), 500))}},
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("oversized publish at cap+100%% quota err = %v, want ErrStorageQuotaExceeded", err)
		}
		// Verify rollback left v-005 intact and zero orphan blobs leaked!
		if _, err := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, "v-005"); err != nil {
			t.Fatalf("failed over-quota publish corrupted v-005: %v", err)
		}
		if filesAfterFail := countGardenFiles(t, filepath.Join(env.blobRoot, "gardens", gardenID)); len(filesAfterFail) != MaxReleasesPerGarden {
			t.Fatalf("blob file count after rolled-back publish = %d, want %d", len(filesAfterFail), MaxReleasesPerGarden)
		}

		// Now publish a same-size release (same version length "v-999" and 12B payload) -> evicts v-005 atomically!
		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "v-999",
			Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>999</h1>"))}},
		}); err != nil {
			t.Fatalf("same-size publish replacing evicted release at 100%% quota failed: %v", err)
		}
		if _, err := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, "v-005"); !errors.Is(err, ErrReleaseNotFound) {
			t.Fatalf("expected v-005 to be evicted after v-999 committed, got err=%v", err)
		}
		if usedAfter := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID); usedAfter > exactCurrentBilled {
			t.Fatalf("billed usage after cap replacement = %d > quota %d", usedAfter, exactCurrentBilled)
		}
		if filesAfterOK := countGardenFiles(t, filepath.Join(env.blobRoot, "gardens", gardenID)); len(filesAfterOK) != MaxReleasesPerGarden {
			t.Fatalf("blob file count after replacement = %d, want %d", len(filesAfterOK), MaxReleasesPerGarden)
		}
	})
}

func TestP1_1_ConcurrentZeroByteAndReleaseCapRace(t *testing.T) {
	// Pre-populate 48 releases, then fire 20 concurrent publishes (mix of 0-byte and small files)
	// under tight quota & release cap to verify strict <= MaxReleasesPerGarden, <= quota, 0 orphans, 0 deadlocks.
	forEachGardenBackend(t, 100*1024, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		warmGardenPool(ctx, env.db, 16)

		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("p11-race-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		slug := "race-" + suffix[:10]

		var gardenID string
		for i := 0; i < MaxReleasesPerGarden-2; i++ {
			res, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
				Version: fmt.Sprintf("pre-%02d", i),
				Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("seed"))}},
			})
			if err != nil {
				t.Fatalf("seed pre-%02d: %v", i, err)
			}
			gardenID = res.Garden.ID
		}

		// Set quota tight enough for exactly MaxReleasesPerGarden small/0-byte releases (~320B each) plus small margin.
		billedBefore := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
		tightQuota := billedBefore + 700
		q := env.gardenSvc.cfg.Quotas[config.PlanCompanionPro]
		q.StorageQuotaBytes = tightQuota
		env.gardenSvc.cfg.Quotas[config.PlanCompanionPro] = q

		const workers = 20
		start := make(chan struct{})
		var (
			succeeded atomic.Int32
			quotaErrs atomic.Int32
			wg        sync.WaitGroup
		)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				payload := ""
				if idx%3 == 0 {
					// Oversized relative to remaining headroom -> hits quota.
					payload = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("X"), 800))
				}
				_, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
					Version: fmt.Sprintf("conc-%02d", idx),
					Files:   []PublishFile{{Path: "index.html", ContentBase64: payload}},
				})
				switch {
				case err == nil:
					succeeded.Add(1)
				case errors.Is(err, ErrStorageQuotaExceeded):
					quotaErrs.Add(1)
				default:
					t.Errorf("concurrent publish %d unexpected err: %v", idx, err)
				}
			}(i)
		}
		close(start)
		wg.Wait()

		var relCount int
		if err := env.db.QueryRow(ctx, `SELECT COUNT(*) FROM garden_releases WHERE garden_id = ?`, gardenID).Scan(&relCount); err != nil {
			t.Fatalf("count releases: %v", err)
		}
		usedAfter := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
		if relCount > MaxReleasesPerGarden {
			t.Fatalf("concurrent release count = %d > cap %d", relCount, MaxReleasesPerGarden)
		}
		if usedAfter > tightQuota {
			t.Fatalf("concurrent billed bytes = %d > quota %d", usedAfter, tightQuota)
		}
		if succeeded.Load() == 0 || quotaErrs.Load() == 0 {
			t.Fatalf("expected both successes and quota rejections, got ok=%d quotaErrs=%d", succeeded.Load(), quotaErrs.Load())
		}
		files := countGardenFiles(t, filepath.Join(env.blobRoot, "gardens", gardenID))
		if len(files) != relCount {
			t.Fatalf("blob file count = %d != retained release count %d (orphan leak)", len(files), relCount)
		}
	})
}
