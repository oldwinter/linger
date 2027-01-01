package gardenhost

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

func inspectGardenBlobTree(t *testing.T, root string) (fileCount int, dirCount int, emptyDirs []string) {
	t.Helper()
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if errors.Is(walkErr, os.ErrNotExist) {
				return nil
			}
			return walkErr
		}
		if p == root {
			return nil
		}
		if d.IsDir() {
			dirCount++
			entries, readErr := os.ReadDir(p)
			if readErr != nil {
				return readErr
			}
			if len(entries) == 0 {
				rel, _ := filepath.Rel(root, p)
				emptyDirs = append(emptyDirs, filepath.ToSlash(rel))
			}
		} else {
			fileCount++
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
	return fileCount, dirCount, emptyDirs
}

func TestP1_2_GardenRepublishAndRollingEvictionZeroEmptyDirs(t *testing.T) {
	forEachGardenBackend(t, 10*1024*1024, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		baseTime := time.Date(2026, 12, 31, 3, 0, 0, 0, time.UTC)
		var clockStep atomic.Int64
		env.gardenSvc.now = func() time.Time {
			return baseTime.Add(time.Duration(clockStep.Add(1)) * time.Second)
		}

		t.Run("20x_same_version_republish_deep_path", func(t *testing.T) {
			suffix, err := randomHexID("")
			if err != nil {
				t.Fatalf("random suffix: %v", err)
			}
			reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("prune-repub-%s@example.test", suffix),
				Password: "strong-password-123",
			})
			if err != nil {
				t.Fatalf("register: %v", err)
			}
			slug := "prune-repub-" + suffix[:8]
			deepAsset := strings.Repeat("d/", 200) + "index.html" // 410B <= 1024B

			firstRes, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
				Version: "v-same",
				Files: []PublishFile{{
					Path:          deepAsset,
					ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>rep-00</h1>")),
				}},
			})
			if err != nil {
				t.Fatalf("initial publish: %v", err)
			}
			gardenDir := filepath.Join(env.blobRoot, "gardens", firstRes.Garden.ID)
			baseFiles, baseDirs, baseEmpty := inspectGardenBlobTree(t, gardenDir)
			if baseFiles != 1 || len(baseEmpty) != 0 {
				t.Fatalf("baseline tree: files=%d dirs=%d empty=%d", baseFiles, baseDirs, len(baseEmpty))
			}

			// Tighten quota to exact single-release budget.
			exactBilled := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
			q := env.gardenSvc.cfg.Quotas[config.PlanCompanionPro]
			q.StorageQuotaBytes = exactBilled
			env.gardenSvc.cfg.Quotas[config.PlanCompanionPro] = q

			for i := 1; i <= 20; i++ {
				if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
					Version: "v-same",
					Files: []PublishFile{{
						Path:          deepAsset,
						ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>rep-%02d</h1>", i))),
					}},
				}); err != nil {
					t.Fatalf("republish #%d failed: %v", i, err)
				}
			}

			finalFiles, finalDirs, finalEmpty := inspectGardenBlobTree(t, gardenDir)
			if finalFiles != 1 {
				t.Fatalf("files after 20 republishes = %d, want 1", finalFiles)
			}
			if finalDirs != baseDirs || len(finalEmpty) != 0 {
				t.Fatalf("LEAKED EMPTY DIRS after 20 republishes: dirs=%d (want constant %d), emptyDirs=%d",
					finalDirs, baseDirs, len(finalEmpty))
			}

			mux := http.NewServeMux()
			env.gardenSvc.RegisterRoutes(mux, env.authSvc)
			srv := httptest.NewServer(env.gardenSvc.WrapCustomDomain(mux))
			defer srv.Close()

			resp, err := http.Get(srv.URL + "/g/" + slug + "/" + deepAsset)
			if err != nil {
				t.Fatalf("GET deep asset: %v", err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK || string(body) != "<h1>rep-20</h1>" {
				t.Fatalf("GET deep asset = %d %q, want 200 <h1>rep-20</h1>", resp.StatusCode, string(body))
			}
		})

		t.Run("20x_rolling_eviction_deep_path_under_tight_quota", func(t *testing.T) {
			// Restore generous quota for seeding 50 releases.
			q := env.gardenSvc.cfg.Quotas[config.PlanCompanionPro]
			q.StorageQuotaBytes = 10 * 1024 * 1024
			env.gardenSvc.cfg.Quotas[config.PlanCompanionPro] = q

			suffix, err := randomHexID("")
			if err != nil {
				t.Fatalf("random suffix: %v", err)
			}
			reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("prune-evict-%s@example.test", suffix),
				Password: "strong-password-123",
			})
			if err != nil {
				t.Fatalf("register: %v", err)
			}
			slug := "prune-evict-" + suffix[:8]
			deepAsset := strings.Repeat("e/", 200) + "index.html" // 200 nested dirs per release

			var gardenID string
			for i := 0; i < MaxReleasesPerGarden; i++ {
				res, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
					Version: fmt.Sprintf("ev-%03d", i),
					Files: []PublishFile{{
						Path:          deepAsset,
						ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>ev-%03d</h1>", i))),
					}},
				})
				if err != nil {
					t.Fatalf("seed ev-%03d: %v", i, err)
				}
				gardenID = res.Garden.ID
			}

			gardenDir := filepath.Join(env.blobRoot, "gardens", gardenID)
			capFiles, capDirs, capEmpty := inspectGardenBlobTree(t, gardenDir)
			if capFiles != MaxReleasesPerGarden || len(capEmpty) != 0 {
				t.Fatalf("at-cap tree: files=%d dirs=%d empty=%d", capFiles, capDirs, len(capEmpty))
			}

			// Lock quota to exact 100% of the 50 retained releases.
			exactCapBilled := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
			q.StorageQuotaBytes = exactCapBilled
			env.gardenSvc.cfg.Quotas[config.PlanCompanionPro] = q

			for i := MaxReleasesPerGarden; i < MaxReleasesPerGarden+20; i++ {
				if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
					Version: fmt.Sprintf("ev-%03d", i),
					Files: []PublishFile{{
						Path:          deepAsset,
						ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>ev-%03d</h1>", i))),
					}},
				}); err != nil {
					t.Fatalf("rolling eviction publish ev-%03d failed: %v", i, err)
				}
			}

			finalFiles, finalDirs, finalEmpty := inspectGardenBlobTree(t, gardenDir)
			if finalFiles != MaxReleasesPerGarden {
				t.Fatalf("files after 20 rolling evictions = %d, want %d", finalFiles, MaxReleasesPerGarden)
			}
			if finalDirs != capDirs || len(finalEmpty) != 0 {
				t.Fatalf("LEAKED EMPTY DIRS after 20 rolling evictions: dirs=%d (want constant %d), emptyDirs=%d",
					finalDirs, capDirs, len(finalEmpty))
			}
		})
	})
}
