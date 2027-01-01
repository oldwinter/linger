package gardenhost

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

type gardenBackendEnv struct {
	db        *storage.DB
	gardenSvc *Service
	authSvc   *auth.Service
	blobRoot  string
	driver    storage.Driver
}

func gardenTestPostgresURL() string {
	for _, envKey := range []string{"COMPANION_CLOUD_TEST_PG_URL", "TEST_POSTGRES_URL", "DATABASE_URL"} {
		v := strings.TrimSpace(os.Getenv(envKey))
		lower := strings.ToLower(v)
		if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
			return v
		}
	}
	return ""
}

func forEachGardenBackend(t *testing.T, storageQuota int64, maxGardens int, fn func(t *testing.T, env *gardenBackendEnv)) {
	t.Helper()
	t.Run("sqlite", func(t *testing.T) {
		env := newGardenBackendEnv(t, storage.DriverSQLite, "", storageQuota, maxGardens)
		fn(t, env)
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := gardenTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		env := newGardenBackendEnv(t, storage.DriverPostgres, pgURL, storageQuota, maxGardens)
		fn(t, env)
	})
}

func newGardenBackendEnv(t *testing.T, driver storage.Driver, pgURL string, storageQuota int64, maxGardens int) *gardenBackendEnv {
	t.Helper()
	ctx := context.Background()
	root := t.TempDir()
	blobRoot := filepath.Join(root, "blobs")

	dsn := "sqlite://" + filepath.Join(root, "companion.db")
	if driver == storage.DriverPostgres {
		dsn = pgURL
	}
	db, err := storage.Open(ctx, dsn)
	if err != nil {
		t.Fatalf("open %s: %v", driver, err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate %s: %v", driver, err)
	}
	blobs, err := storage.NewLocalBlobStore(blobRoot)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	q := cfg.Quotas[config.PlanCompanionPro]
	if storageQuota >= 0 {
		q.StorageQuotaBytes = storageQuota
	}
	if maxGardens >= 0 {
		q.MaxGardens = maxGardens
	}
	cfg.Quotas[config.PlanCompanionPro] = q

	authSvc := auth.NewService(db, cfg)
	authSvc.SetScryptCostForTest(128)
	gardenSvc := NewService(db, blobs, cfg, fakeTXTResolver{records: map[string][]string{}})

	return &gardenBackendEnv{
		db:        db,
		gardenSvc: gardenSvc,
		authSvc:   authSvc,
		blobRoot:  blobRoot,
		driver:    driver,
	}
}

func warmGardenPool(ctx context.Context, db *storage.DB, conns int) {
	if db.Driver() != storage.DriverPostgres {
		return
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < conns; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			var one int
			_ = db.QueryRow(ctx, `SELECT 1`).Scan(&one)
		}()
	}
	close(start)
	wg.Wait()
}

func countGardenFiles(t *testing.T, dir string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if errors.Is(walkErr, os.ErrNotExist) {
				return nil
			}
			return walkErr
		}
		if !d.IsDir() {
			rel, relErr := filepath.Rel(dir, p)
			if relErr != nil {
				return relErr
			}
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", dir, err)
	}
	return files
}

func TestP1_3_GardenPublishConcurrentStorageQuota(t *testing.T) {
	// Each single-file 60B index.html release bills 60B content + ~247B manifest_json + 64B file metadata (~371B),
	// so 500B permits strictly 1 concurrent publish and rejects the rest.
	forEachGardenBackend(t, 500, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		warmGardenPool(ctx, env.db, 16)

		t.Run("existing_garden_12_concurrent_60B_publishes", func(t *testing.T) {
			suffix, err := randomHexID("")
			if err != nil {
				t.Fatalf("random suffix: %v", err)
			}
			reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("gpub-%s@example.test", suffix),
				Password: "strong-password-123",
			})
			if err != nil {
				t.Fatalf("register: %v", err)
			}
			slug := "pub-race-" + suffix[:10]
			if _, err := env.gardenSvc.CreateGarden(ctx, reg.User.ID, config.PlanCompanionPro, slug); err != nil {
				t.Fatalf("create garden: %v", err)
			}

			const workers = 12
			payloadB64 := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("G"), 60))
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
					_, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
						Version: fmt.Sprintf("v%02d", idx),
						Files:   []PublishFile{{Path: "index.html", ContentBase64: payloadB64}},
					})
					switch {
					case err == nil:
						succeeded.Add(1)
					case errors.Is(err, ErrStorageQuotaExceeded):
						quotaErrs.Add(1)
					default:
						t.Errorf("publish worker %d unexpected err: %v", idx, err)
					}
				}(i)
			}
			close(start)
			wg.Wait()

			var committedBytes int64
			if err := env.db.QueryRow(ctx,
				`SELECT COALESCE(SUM(r.total_bytes), 0)
				 FROM garden_releases r
				 JOIN gardens g ON g.id = r.garden_id
				 WHERE g.user_id = ?`,
				reg.User.ID,
			).Scan(&committedBytes); err != nil {
				t.Fatalf("sum garden_releases: %v", err)
			}
			if succeeded.Load() != 1 || quotaErrs.Load() != workers-1 || committedBytes != 60 {
				t.Fatalf("Publish race: succeeded=%d quotaErrs=%d committedBytes=%d (want 1/%d/60)",
					succeeded.Load(), quotaErrs.Load(), committedBytes, workers-1)
			}

			// Verify rejected publish blobs were rolled back cleanly (only 1 committed asset remains).
			var gardenID string
			if err := env.db.QueryRow(ctx, `SELECT id FROM gardens WHERE slug = ?`, slug).Scan(&gardenID); err != nil {
				t.Fatalf("query garden id: %v", err)
			}
			files := countGardenFiles(t, filepath.Join(env.blobRoot, "gardens", gardenID))
			if len(files) != 1 {
				t.Fatalf("expected 1 committed garden asset file (0 orphans), found %d: %v", len(files), files)
			}
		})

		t.Run("auto_create_same_slug_concurrent_publishes", func(t *testing.T) {
			suffix, err := randomHexID("")
			if err != nil {
				t.Fatalf("random suffix: %v", err)
			}
			reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("gauto-%s@example.test", suffix),
				Password: "strong-password-123",
			})
			if err != nil {
				t.Fatalf("register: %v", err)
			}
			slug := "auto-race-" + suffix[:10]

			const workers = 12
			payloadB64 := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), 60))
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
					_, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
						Version: fmt.Sprintf("v%02d", idx),
						Files:   []PublishFile{{Path: "index.html", ContentBase64: payloadB64}},
					})
					switch {
					case err == nil:
						succeeded.Add(1)
					case errors.Is(err, ErrStorageQuotaExceeded):
						quotaErrs.Add(1)
					default:
						t.Errorf("auto-create publish worker %d unexpected err: %v", idx, err)
					}
				}(i)
			}
			close(start)
			wg.Wait()

			var committedBytes int64
			if err := env.db.QueryRow(ctx,
				`SELECT COALESCE(SUM(r.total_bytes), 0)
				 FROM garden_releases r
				 JOIN gardens g ON g.id = r.garden_id
				 WHERE g.user_id = ?`,
				reg.User.ID,
			).Scan(&committedBytes); err != nil {
				t.Fatalf("sum garden_releases: %v", err)
			}
			if succeeded.Load() != 1 || quotaErrs.Load() != workers-1 || committedBytes != 60 {
				t.Fatalf("auto-create Publish race: succeeded=%d quotaErrs=%d committedBytes=%d (want 1/%d/60)",
					succeeded.Load(), quotaErrs.Load(), committedBytes, workers-1)
			}
		})
	})
}

func TestP1_3_GardenCreateConcurrentMaxGardensAndFailClosed(t *testing.T) {
	forEachGardenBackend(t, 1024*1024, 1, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		warmGardenPool(ctx, env.db, 16)

		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("gmax-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}

		const workers = 8
		start := make(chan struct{})
		var (
			succeeded atomic.Int32
			planErrs  atomic.Int32
			wg        sync.WaitGroup
		)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.gardenSvc.CreateGarden(ctx, reg.User.ID, config.PlanCompanionPro, fmt.Sprintf("max-%s-%02d", suffix[:8], idx))
				switch {
				case err == nil:
					succeeded.Add(1)
				case errors.Is(err, ErrPlanUpgradeRequired):
					planErrs.Add(1)
				default:
					t.Errorf("CreateGarden worker %d unexpected err: %v", idx, err)
				}
			}(i)
		}
		close(start)
		wg.Wait()

		var count int
		if err := env.db.QueryRow(ctx, `SELECT COUNT(*) FROM gardens WHERE user_id = ? AND status != 'deleted'`, reg.User.ID).Scan(&count); err != nil {
			t.Fatalf("count gardens: %v", err)
		}
		if succeeded.Load() != 1 || planErrs.Load() != workers-1 || count != 1 {
			t.Fatalf("CreateGarden MaxGardens=1 race: succeeded=%d planErrs=%d count=%d (want 1/%d/1)",
				succeeded.Load(), planErrs.Load(), count, workers-1)
		}

		// Missing user fails closed on CreateGarden and Publish.
		if _, err := env.gardenSvc.CreateGarden(ctx, "usr_nonexistent", config.PlanCompanionPro, "ghost-"+suffix[:8]); !errors.Is(err, ErrGardenNotFound) {
			t.Fatalf("missing user CreateGarden err = %v, want ErrGardenNotFound", err)
		}
		if _, err := env.gardenSvc.Publish(ctx, "usr_nonexistent", config.PlanCompanionPro, "ghost-pub-"+suffix[:8], PublishRequest{
			Version: "v1",
			Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("hi"))}},
		}); !errors.Is(err, ErrGardenNotFound) {
			t.Fatalf("missing user Publish err = %v, want ErrGardenNotFound", err)
		}
	})
}
